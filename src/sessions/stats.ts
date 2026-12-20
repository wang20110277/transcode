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
      /** Model-call duration (main stream / compaction / image transcription);
       * absent on old sessions or untimed calls — the tok/s rate stays
       * honestly missing rather than guessing. */
      streamMs?: number;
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
      /** Classified object (same as toolCall) — powers the report's
       * "asked repeatedly → suggest an always rule" sediment signal.
       * Absent in v1-era events; readers degrade to no signal. */
      object?: string;
      ts: number;
    }
  | { type: 'slash'; name: string; ts: number }
  | { type: 'roundEnd'; durationMs: number; ts: number }
  | { type: 'compaction'; ts: number }
  /** A background bash task's observed exit (close hook or poll backstop).
   * The launching bash toolCall counts the *launch*; this counts the
   * *outcome*. exitCode 0 = success, null = killed by signal (both are
   * failures); only exits observed while the session was alive appear. */
  | { type: 'bgTask'; object?: string; durationMs: number; exitCode: number | null; ts: number };

export interface SessionStats {
  schema: 2;
  sessionId: string;
  cwd: string;
  title: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  rounds: number;
  coverage: 'full' | 'partial';
  tokens: { input: number; output: number; cacheRead: number; unknownCalls: number; streamMs?: number };
  /** Per-model call counts AND tokens (v1 files carry counts only — coerceStats upgrades). */
  models: Record<string, { count: number; input: number; output: number; cacheRead: number }>;
  tools: Record<string, { count: number; errors: number; objects: string[] }>;
  permissions: {
    ask: number;
    allowed: number;
    denied: number;
    alwaysAllowed: number;
    alwaysDenied: number;
    byTool: Record<string, number>;
    /** Same (tool, object) answered more than once = asked repeatedly —
     * the always-rule sediment signal. Each recorded answer implies one
     * ask. Empty for v1-era files (no object on their events). */
    repeatAsks: Array<{ name: string; object: string; count: number }>;
  };
  skills: Record<string, number>;
  compactions: number;
  /** Folded bgTask exits. Optional on the interface: stats files written
   * before this field lack it — readers degrade to zero. foldRecord
   * always writes it. Failure = exitCode !== 0 (null included). */
  bgTasks?: { count: number; failures: number; durationMs: number };
}

/** Reads an on-disk stats file: v2 passthrough (load-bearing fields
 * validated — one malformed file must not sink the report), v1 upgraded
 * (models keep their counts with zero tokens, repeatAsks empty), anything
 * else null. */
export function coerceStats(raw: unknown): SessionStats | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<SessionStats> & { schema?: unknown };
  if (candidate.schema === 2) {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);
    const ok =
      typeof candidate.sessionId === 'string' &&
      typeof candidate.cwd === 'string' &&
      typeof candidate.endedAt === 'number' &&
      typeof candidate.durationMs === 'number' &&
      typeof candidate.rounds === 'number' &&
      (candidate.coverage === 'full' || candidate.coverage === 'partial') &&
      isRecord(candidate.tokens) &&
      isRecord(candidate.models) &&
      isRecord(candidate.tools) &&
      isRecord(candidate.permissions) &&
      Array.isArray(candidate.permissions.repeatAsks) &&
      isRecord(candidate.skills) &&
      typeof candidate.compactions === 'number' &&
      (candidate.bgTasks === undefined || isRecord(candidate.bgTasks));
    return ok ? (raw as SessionStats) : null;
  }
  if (candidate.schema !== 1) return null;
  const v1 = raw as Omit<SessionStats, 'schema' | 'models' | 'permissions'> & {
    models: Record<string, number>;
    permissions: Omit<SessionStats['permissions'], 'repeatAsks'>;
  };
  return {
    ...v1,
    schema: 2,
    models: Object.fromEntries(
      Object.entries(v1.models ?? {}).map(([name, count]) => [
        name,
        { count, input: 0, output: 0, cacheRead: 0 },
      ]),
    ),
    permissions: { ...v1.permissions, repeatAsks: [] },
  };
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
  input: number; output: number; cacheRead: number; unknownCalls: number; streamMs: number;
} {
  const totals = { input: 0, output: 0, cacheRead: 0, unknownCalls: 0, streamMs: 0 };
  for (const event of events) {
    if (event.type !== 'usage') continue;
    if (event.inputTokens === undefined && event.outputTokens === undefined) totals.unknownCalls += 1;
    totals.input += event.inputTokens ?? 0;
    totals.output += event.outputTokens ?? 0;
    totals.cacheRead += event.cacheReadTokens ?? 0;
    totals.streamMs += event.streamMs ?? 0;
  }
  return totals;
}

/** The (name, input)-derived object fields for a permission event — the
 * sediment signal's grouping key ("asked repeatedly → suggest an always
 * rule"). Spread at every emission site; absent when the input classifies
 * to nothing. */
export function permissionObject(
  name: string,
  input: Record<string, unknown> | undefined,
): { object: string } | Record<string, never> {
  const object = input !== undefined ? classifyToolObject(name, input) : undefined;
  return object !== undefined ? { object } : {};
}

export function foldRecord(record: SessionRecord): SessionStats {
  const events = record.events ?? [];
  const tokens = usageTotals(events);
  const models: SessionStats['models'] = {};
  const tools: SessionStats['tools'] = {};
  const repeatAsks = new Map<string, { name: string; object: string; count: number }>();
  const permissions = { ask: 0, allowed: 0, denied: 0, alwaysAllowed: 0, alwaysDenied: 0, byTool: {} as Record<string, number> };
  const skills: Record<string, number> = {};
  let rounds = 0;
  let compactions = 0;
  const bg: { count: number; failures: number; durationMs: number } = { count: 0, failures: 0, durationMs: 0 };

  for (const event of events) {
    switch (event.type) {
      case 'usage': {
        const entry = (models[event.model] ??= { count: 0, input: 0, output: 0, cacheRead: 0 });
        entry.count += 1;
        entry.input += event.inputTokens ?? 0;
        entry.output += event.outputTokens ?? 0;
        entry.cacheRead += event.cacheReadTokens ?? 0;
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
        if (event.object !== undefined) {
          const key = `${event.name}\u0000${event.object}`;
          const entry = repeatAsks.get(key) ?? { name: event.name, object: event.object, count: 0 };
          entry.count += 1;
          repeatAsks.set(key, entry);
        }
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
      case 'bgTask':
        bg.count += 1;
        if (event.exitCode !== 0) bg.failures += 1;
        bg.durationMs += event.durationMs;
        break;
    }
  }
  permissions.ask = permissions.allowed + permissions.denied + permissions.alwaysAllowed + permissions.alwaysDenied;

  return {
    schema: 2,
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
    permissions: {
      ...permissions,
      repeatAsks: [...repeatAsks.values()].sort((a, b) => b.count - a.count),
    },
    skills,
    compactions,
    bgTasks: bg,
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
