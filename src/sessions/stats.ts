import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { projectSlugDir, type SessionRecord } from './store.js';
import { splitTurns } from './compact.js';
import { commandStatsHead } from '../agent/permission-rules.js';

/** One observation inside a conversation; persisted on the session record. */
export type SessionEvent =
  | {
      type: 'usage';
      /** Model spec actually used for this call (routed role or session model). */
      model: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      ts: number;
    }
  | {
      type: 'toolCall';
      name: string;
      /** Classified object: bash command head (assignment values stripped) / file path / url hostname / pattern / role. */
      object?: string;
      error: boolean;
      durationMs: number;
      ts: number;
    }
  | {
      type: 'permission';
      name: string;
      decision: 'allowed' | 'denied' | 'alwaysAllowed' | 'alwaysDenied';
      ts: number;
    }
  | { type: 'slash'; name: string; ts: number }
  | { type: 'roundEnd'; durationMs: number; ts: number }
  | { type: 'compaction'; ts: number };

export interface SessionStats {
  schema: 1;
  sessionId: string;
  cwd: string;
  title: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  rounds: number;
  coverage: 'full' | 'partial';
  tokens: { input: number; output: number; cacheRead: number; unknownCalls: number };
  models: Record<string, number>;
  tools: Record<string, { count: number; errors: number; objects: string[] }>;
  permissions: {
    ask: number;
    allowed: number;
    denied: number;
    alwaysAllowed: number;
    alwaysDenied: number;
    byTool: Record<string, number>;
  };
  skills: Record<string, number>;
  compactions: number;
}

const MAX_OBJECTS_PER_TOOL = 50;

function firstWords(text: unknown, count = 2): string | undefined {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean).slice(0, count).join(' ');
  return words || undefined;
}

/** Tuning-oriented object classification (privacy: no full commands, paths only). */
export function classifyToolObject(name: string, input: Record<string, unknown>): string | undefined {
  switch (name) {
    case 'bash':
      // Same reduction the permission "always" rule uses (assignments
      // stripped, second word only when plain): `export KEY=sk-…` records
      // `export`, never the value.
      return commandStatsHead(String(input.command ?? ''));
    case 'read_file': {
      const value = String(input.path ?? '');
      if (!value) return undefined;
      const dir = path.dirname(value);
      return dir === '.' ? undefined : dir;
    }
    case 'write_file':
    case 'edit_file':
      return String(input.path ?? '') || undefined;
    case 'glob':
    case 'grep':
      return String(input.pattern ?? '') || undefined;
    case 'web_fetch':
      try {
        return new URL(String(input.url ?? '')).hostname || undefined;
      } catch {
        return undefined;
      }
    case 'web_search':
      return firstWords(input.query);
    case 'ask_model':
    case 'dispatch_agent':
      return String(input.role ?? '') || undefined;
    default:
      return undefined;
  }
}

/** Usage totals over events; the same accounting foldRecord applies to tokens. */
export function usageTotals(events: SessionEvent[]): {
  input: number; output: number; cacheRead: number; unknownCalls: number;
} {
  const totals = { input: 0, output: 0, cacheRead: 0, unknownCalls: 0 };
  for (const event of events) {
    if (event.type !== 'usage') continue;
    if (event.inputTokens === undefined && event.outputTokens === undefined) totals.unknownCalls += 1;
    totals.input += event.inputTokens ?? 0;
    totals.output += event.outputTokens ?? 0;
    totals.cacheRead += event.cacheReadTokens ?? 0;
  }
  return totals;
}

export function foldRecord(record: SessionRecord): SessionStats {
  const events = record.events ?? [];
  const tokens = usageTotals(events);
  const models: Record<string, number> = {};
  const tools: SessionStats['tools'] = {};
  const permissions = { ask: 0, allowed: 0, denied: 0, alwaysAllowed: 0, alwaysDenied: 0, byTool: {} as Record<string, number> };
  const skills: Record<string, number> = {};
  let rounds = 0;
  let compactions = 0;

  for (const event of events) {
    switch (event.type) {
      case 'usage': {
        models[event.model] = (models[event.model] ?? 0) + 1;
        break;
      }
      case 'toolCall': {
        const entry = (tools[event.name] ??= { count: 0, errors: 0, objects: [] });
        entry.count += 1;
        if (event.error) entry.errors += 1;
        if (event.object && !entry.objects.includes(event.object) && entry.objects.length < MAX_OBJECTS_PER_TOOL) {
          entry.objects.push(event.object);
        }
        break;
      }
      case 'permission': {
        permissions[event.decision] += 1;
        permissions.byTool[event.name] = (permissions.byTool[event.name] ?? 0) + 1;
        break;
      }
      case 'slash':
        skills[event.name] = (skills[event.name] ?? 0) + 1;
        break;
      case 'roundEnd':
        rounds += 1;
        break;
      case 'compaction':
        compactions += 1;
        break;
    }
  }
  permissions.ask = permissions.allowed + permissions.denied + permissions.alwaysAllowed + permissions.alwaysDenied;

  return {
    schema: 1,
    sessionId: record.id,
    cwd: record.cwd,
    title: record.title,
    startedAt: record.createdAt,
    endedAt: record.updatedAt,
    durationMs: Math.max(0, record.updatedAt - record.createdAt),
    rounds,
    // 旧会话恢复后继续用:恢复前的轮次无事件,如实标注。
    coverage: events.length === 0 && splitTurns(record.messages).turns.length > 0 ? 'partial' : 'full',
    tokens,
    models,
    tools,
    permissions,
    skills,
    compactions,
  };
}

const statsRoot = (): string =>
  process.env.TRANSCODE_STATS_DIR ?? path.join(homedir(), '.transcode', 'stats');

export function statsFilePath(cwd: string, sessionId: string): string {
  return path.join(statsRoot(), projectSlugDir(cwd), `${sessionId}.json`);
}

/** Atomic write, same tmp+rename pattern as saveSession. Returns the target path. */
export function writeStatsFile(stats: SessionStats, cwd: string): string {
  const target = statsFilePath(cwd, stats.sessionId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stats, null, 2));
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
  return target;
}
