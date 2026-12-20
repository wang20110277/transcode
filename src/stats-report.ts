import { coerceStats, type SessionStats } from './sessions/stats.js';

/**
 * The `transcode stats [--days N]` efficiency report (roadmap stats
 * stage 1): aggregates the per-session folded files under the stats root
 * into a human-readable, read-only report. Pure rendering — the CLI
 * branch owns disk enumeration.
 */

const DAY_MS = 24 * 3600 * 1000;

/** `--days` parsing: absent → default 7; a positive integer passes;
 * anything else is null (the CLI refuses loudly). */
export function parseDaysFlag(value: string | undefined): number | null {
  if (value === undefined) return 7;
  if (!/^\d+$/.test(value) || Number(value) < 1) return null;
  return Number(value);
}

interface ProjectRollup {
  cwd: string;
  sessions: number;
  rounds: number;
  durationMs: number;
  tokens: { input: number; output: number; cacheRead: number; unknownCalls: number };
  modelCalls: number;
  tools: Array<{ name: string; count: number; errors: number }>;
  permissions: { ask: number; allowed: number; denied: number; always: number };
  repeatAsks: Array<{ name: string; object: string; count: number }>;
  compactions: number;
  sessionsWithCompaction: number;
  /** Folded bgTask exits across sessions (absent field on old files reads zero). */
  bgTasks: { count: number; failures: number; durationMs: number };
  models: Array<{
    name: string; count: number; input: number; output: number; cacheRead: number;
    /** Sessions where this model had calls but zero attributed tokens while
     * the session itself carried tokens (v1-era files, or a gateway that
     * reported nothing for this model) — their usage is in the project
     * totals but not in this line. */
    unattributed: number;
  }>;
}

function rollup(cwd: string, stats: SessionStats[]): ProjectRollup {
  const r: ProjectRollup = {
    cwd,
    sessions: stats.length,
    rounds: 0,
    durationMs: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, unknownCalls: 0 },
    modelCalls: 0,
    tools: [],
    permissions: { ask: 0, allowed: 0, denied: 0, always: 0 },
    repeatAsks: [],
    compactions: 0,
    sessionsWithCompaction: 0,
    bgTasks: { count: 0, failures: 0, durationMs: 0 },
    models: [],
  };
  const tools = new Map<string, { count: number; errors: number }>();
  const models = new Map<string, { count: number; input: number; output: number; cacheRead: number; unattributed: number }>();
  const asks = new Map<string, { name: string; object: string; count: number }>();
  for (const s of stats) {
    r.rounds += s.rounds;
    r.durationMs += s.durationMs;
    r.tokens.input += s.tokens.input;
    r.tokens.output += s.tokens.output;
    r.tokens.cacheRead += s.tokens.cacheRead;
    r.tokens.unknownCalls += s.tokens.unknownCalls;
    r.permissions.ask += s.permissions.ask;
    r.permissions.allowed += s.permissions.allowed;
    r.permissions.denied += s.permissions.denied;
    r.permissions.always += s.permissions.alwaysAllowed + s.permissions.alwaysDenied;
    r.compactions += s.compactions;
    if (s.compactions > 0) r.sessionsWithCompaction += 1;
    const bg = s.bgTasks ?? { count: 0, failures: 0, durationMs: 0 };
    r.bgTasks.count += bg.count;
    r.bgTasks.failures += bg.failures;
    r.bgTasks.durationMs += bg.durationMs;
    for (const [name, entry] of Object.entries(s.tools)) {
      const t = tools.get(name) ?? { count: 0, errors: 0 };
      t.count += entry.count;
      t.errors += entry.errors;
      tools.set(name, t);
    }
    for (const [name, entry] of Object.entries(s.models)) {
      const m = models.get(name) ?? { count: 0, input: 0, output: 0, cacheRead: 0, unattributed: 0 };
      m.count += entry.count;
      m.input += entry.input;
      m.output += entry.output;
      m.cacheRead += entry.cacheRead;
      // The model line would otherwise silently under-report against the
      // project totals: this session has usage somewhere, but none of it
      // landed on this model's entry.
      if (
        entry.count > 0 &&
        entry.input + entry.output + entry.cacheRead === 0 &&
        s.tokens.input + s.tokens.output + s.tokens.cacheRead > 0
      ) {
        m.unattributed += 1;
      }
      models.set(name, m);
    }
    for (const ask of s.permissions.repeatAsks) {
      if (ask.count < 2) continue;
      const key = `${ask.name}\u0000${ask.object}`;
      const a = asks.get(key) ?? { name: ask.name, object: ask.object, count: 0 };
      a.count += ask.count;
      asks.set(key, a);
    }
  }
  r.tools = [...tools.entries()].map(([name, t]) => ({ name, ...t })).sort((a, b) => b.count - a.count);
  r.models = [...models.entries()].map(([name, m]) => ({ name, ...m })).sort((a, b) => b.count - a.count);
  r.repeatAsks = [...asks.values()].sort((a, b) => b.count - a.count);
  r.modelCalls = r.models.reduce((sum, m) => sum + m.count, 0);
  return r;
}

function renderProject(r: ProjectRollup): string[] {
  const lines: string[] = [];
  lines.push(`◆ ${r.cwd}`);
  const minutes = Math.round(r.durationMs / 60000);
  lines.push(`  会话 ${r.sessions} · 轮次 ${r.rounds} · 用时 ${minutes}m`);
  const unknownPct = r.modelCalls > 0 ? ((r.tokens.unknownCalls / r.modelCalls) * 100).toFixed(1) : '0.0';
  lines.push(
    `  tokens in ${r.tokens.input} · out ${r.tokens.output} · cache ${r.tokens.cacheRead} · unknownCalls ${unknownPct}%`,
  );
  if (r.tools.length > 0) {
    lines.push('  工具(按调用数,前 10):');
    for (const t of r.tools.slice(0, 10)) {
      const rate = t.count > 0 ? ((t.errors / t.count) * 100).toFixed(1) : '0.0';
      lines.push(`    ${t.name} × ${t.count} · 错误 ${t.errors}(${rate}%)`);
    }
  }
  if (r.bgTasks.count > 0) {
    const bg = r.bgTasks;
    const rate = ((bg.failures / bg.count) * 100).toFixed(1);
    const avg = (bg.durationMs / bg.count / 60_000).toFixed(1);
    lines.push(`  后台任务: ${bg.count} 个 · 失败 ${bg.failures} (${rate}%) · 平均 ${avg}m`);
  }
  const p = r.permissions;
  const permParts: string[] = [];
  if (p.ask > 0) permParts.push(`问 ${p.ask}`);
  if (p.allowed > 0) permParts.push(`允许 ${p.allowed}`);
  if (p.denied > 0) permParts.push(`拒绝 ${p.denied}`);
  if (p.always > 0) permParts.push(`总是 ${p.always}`);
  lines.push(`  权限:${permParts.length > 0 ? permParts.join(' · ') : '无权限交互'}`);
  if (r.repeatAsks.length > 0) {
    lines.push('  反复问(≥2 次,可沉淀为 always 规则):');
    for (const a of r.repeatAsks.slice(0, 5)) {
      lines.push(`    ${a.name} ${a.object} × ${a.count}`);
    }
  }
  lines.push(`  压缩:${r.compactions} 次 · 发生压缩的会话 ${r.sessionsWithCompaction}/${r.sessions}`);
  if (r.models.length > 0) {
    lines.push('  模型:');
    for (const m of r.models) {
      if (m.input + m.output + m.cacheRead === 0) {
        lines.push(`    ${m.name} × ${m.count}(无 token 数据:v1 或网关未报)`);
      } else if (m.unattributed > 0) {
        lines.push(
          `    ${m.name} × ${m.count} · in ${m.input} · out ${m.output} · cache ${m.cacheRead}` +
            `(另有 ${m.unattributed} 个会话未归因:v1 或网关未报)`,
        );
      } else {
        lines.push(`    ${m.name} × ${m.count} · in ${m.input} · out ${m.output} · cache ${m.cacheRead}`);
      }
    }
  }
  return lines;
}

export function renderStatsReport(
  files: Array<{ path: string; raw: unknown }>,
  now: number,
  days: number,
): string {
  const windowStart = now - days * DAY_MS;
  const windowed = files
    .map(file => coerceStats(file.raw))
    .filter((s): s is SessionStats => s !== null && s.endedAt >= windowStart);
  // #83 读侧去重:历史上跨项目恢复的会话可能在两个项目目录各留一份
  // (写侧已钉出生项目,新数据不再双写)。同一 sessionId 只计 endedAt
  // 最新的那份——它的事件折叠是累计的,即最完整的一次。
  const newest = new Map<string, SessionStats>();
  for (const s of windowed) {
    const prev = newest.get(s.sessionId);
    if (!prev || s.endedAt > prev.endedAt) newest.set(s.sessionId, s);
  }
  const sessions = [...newest.values()];
  if (sessions.length === 0) {
    return `最近 ${days} 天无会话记录(${files.length} 个文件在库)。`;
  }
  const byProject = new Map<string, SessionStats[]>();
  for (const s of sessions) {
    const list = byProject.get(s.cwd) ?? [];
    list.push(s);
    byProject.set(s.cwd, list);
  }
  const lines: string[] = [`transcode stats · 最近 ${days} 天 · ${sessions.length} 个会话`, ''];
  for (const [cwd, list] of byProject) {
    lines.push(...renderProject(rollup(cwd, list)));
    lines.push('');
  }
  return lines.join('\n');
}
