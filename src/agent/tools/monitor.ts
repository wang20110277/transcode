/**
 * bg-task monitor: pure helpers shared by the monitor tool (Task: monitorTool)
 * and the host-side exit dispatchers (REPL wake, ACP notice). Session-level
 * state (bgExits/bgMonitors/onBgExit) lives on ToolSession; this module
 * holds the derivations.
 */
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { classifyToolObject, type SessionEvent } from '../../sessions/stats.js';
import { processAlive } from './bash.js';
import { recordBgExit, type BackgroundTask, type ToolSession } from './session.js';
import type { AgentTool } from './types.js';

/** Default monitor poll cadence (seconds). Backstop only — the spawn's
 * close hook makes most exits instant; the poll covers a lost handle. */
export const MONITOR_DEFAULT_INTERVAL_SECONDS = 30;

/** Cap for the monitor tool's wait:true mode (10 minutes): a blocked turn
 * must not hang forever; the host can cancel via the turn's signal. */
export const MONITOR_WAIT_CAP_MS = 600_000;

/** Exit code from a bg task's log: the LAST `[exit] code=…` line the
 * spawn's close hook appends. number → that code; 'null' → killed by
 * signal; undefined → no marker yet (never guess zero). */
export function parseExitCode(log: string): number | null | undefined {
  const lines = log.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^\[exit\] code=(null|-?\d+)$/.exec(lines[index]!.trim());
    if (!match) continue;
    return match[1] === 'null' ? null : Number(match[1]);
  }
  return undefined;
}

/** The bgTask SessionEvent for one observed exit: object follows the
 * classifyToolObject privacy rule (bash command head only, absent when it
 * classifies to nothing); durationMs is wall time from the task's start. */
export function bgTaskEventFor(
  task: BackgroundTask,
  code: number | null,
  ts: number,
): SessionEvent {
  const object = classifyToolObject('bash', { command: task.command });
  return {
    type: 'bgTask',
    ...(object !== undefined ? { object } : {}),
    durationMs: ts - task.startedAt,
    exitCode: code,
    ts,
  };
}

/** The synthetic prompt that wakes the agent when a monitored task exits.
 * `text` enters the conversation (model-facing instruction); `display` is
 * the terminal's one-line echo for the injected turn. */
export function syntheticMonitorMessage(
  id: string,
  code: number | null,
): { text: string; display: string } {
  const shown = code === null ? 'null' : String(code);
  return {
    text: `[task-notification] 后台任务 ${id} 已退出（exit ${shown}）。用 bash_output(task_id="${id}") 读取输出并继续处理。`,
    display: `🔔 ${id} 已退出 (exit ${shown})`,
  };
}
/** Remove a monitor entry and stop its backstop timer. */
function clearMonitor(session: ToolSession, id: string): void {
  const entry = session.bgMonitors.get(id);
  if (entry?.timer) clearInterval(entry.timer);
  session.bgMonitors.delete(id);
}

/** Backstop tick for one registered monitor: the close hook usually fires
 * first; this covers the lost-handle case, then cleans the entry either way
 * (its work is done the moment the exit is recorded). */
async function monitorTick(session: ToolSession, id: string): Promise<void> {
  const task = session.bgTasks.get(id);
  if (!task) {
    clearMonitor(session, id);
    return;
  }
  if (session.bgExits.has(id)) {
    clearMonitor(session, id);
    return;
  }
  if (processAlive(task.pid)) return;
  const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
  recordBgExit(session, id, parseExitCode(log) ?? null);
  clearMonitor(session, id);
}

function bgTaskSummary(task: BackgroundTask, log: string): string {
  const tail = log.split('\n').slice(-200).join('\n');
  return `${processAlive(task.pid) ? 'running' : 'exited'} ${task.id} (pid ${task.pid})\n${tail || '(no output yet)'}`;
}

/** The monitor tool: register interest in a background bash task, or block
 * until it exits. One tool, two forms —
 * - register (default): the task's exit wakes the agent (REPL) / notifies
 *   the host (ACP notice); the interval is only the backstop poll cadence,
 *   exits are normally detected instantly via the spawn's close hook.
 * - wait=true: blocks THIS call until the task exits (capped, abortable via
 *   the turn's signal) and returns the bash_output-style summary — the
 *   in-turn handoff under hosts that drive every turn. */
export const monitorTool: AgentTool = {
  name: 'monitor',
  description:
    'Watch a background bash task (started with bash run_in_background). ' +
    'Register (default): when the task exits you are woken to read its output ' +
    'and continue the work — use this before ending your turn on long tasks ' +
    '(test suites, builds). interval_seconds only sets the backstop poll ' +
    'cadence; exits are detected instantly. wait=true instead blocks this call ' +
    'until the task exits (up to 10 minutes) and returns its output summary — ' +
    'use that to get the result within the same turn.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    task_id: z.string().describe('Background task id (bg-N) to watch'),
    interval_seconds: z.number().int().min(1).max(3600).nullable().optional()
      .describe('Backstop poll cadence in seconds (default 30)'),
    wait: z.boolean().nullable().optional()
      .describe('Block this call until the task exits (max 10 minutes)'),
  }),
  title: (input) =>
    `monitor: ${String(input.task_id)}${input.wait === true ? ' (wait)' : ''}`,
  async execute(input, ctx) {
    const session = ctx.session;
    const id = String(input.task_id);
    const task = session.bgTasks.get(id);
    if (!task) {
      throw new Error(
        `Unknown task_id ${id}. Known: ${[...session.bgTasks.keys()].join(', ') || '(none)'}`,
      );
    }

    if (input.wait === true) {
      const deadline = Date.now() + MONITOR_WAIT_CAP_MS;
      while (processAlive(task.pid) && Date.now() < deadline && !ctx.signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
      return bgTaskSummary(task, log);
    }

    // execute sees Record<string, unknown> (the zod schema validates the
    // model's input upstream): null/absent interval both mean the default.
    const seconds = Number(input.interval_seconds ?? MONITOR_DEFAULT_INTERVAL_SECONDS);
    const exited = session.bgExits.has(id) || !processAlive(task.pid);
    if (exited) {
      // Registering on a dead task means "wake me now": recordBgExit fires
      // the host handler for an unrecorded exit; an already-recorded one
      // just returns the summary (no duplicate fire).
      const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
      const code = session.bgExits.get(id)?.code ?? parseExitCode(log) ?? null;
      recordBgExit(session, id, code);
      return bgTaskSummary(task, log);
    }
    // Replace any previous registration's timer before starting a new one.
    clearMonitor(session, id);
    const timer = setInterval(() => void monitorTick(session, id), seconds * 1000);
    timer.unref?.();
    session.bgMonitors.set(id, { intervalMs: seconds * 1000, timer });
    return `已挂监控：${id} 每隔 ${seconds}s 检查，退出时你会收到通知并接手处理。`;
  },
};

export interface ReplBgExitDeps {
  /** The session this handler was installed on; a stale timer (the REPL
   * has since switched conversations) is dropped whole — see the handler. */
  session: ToolSession;
  /** Reads the REPL's CURRENT session (a ref): !== deps.session means the
   * conversation was reset/resumed and this handler must not fire. */
  currentSession: () => ToolSession;
  pushEvent: (event: SessionEvent) => void;
  bell: (message: string) => void;
  inject: (text: string, display: string) => void;
}

/** REPL dispatch for one observed bg-task exit: the stats event and the
 * user-facing bell always fire (background work should never be silent);
 * the synthetic wake prompt fires ONLY for tasks the agent registered a
 * monitor on. Stale-session and unknown-task exits are silent. */
export function createReplBgExitHandler(
  deps: ReplBgExitDeps,
): (id: string, code: number | null) => void {
  return (id, code) => {
    // 会话已切换(新对话/恢复):旧会话的 timer 可能还活着,注入必须整体丢弃,
    // 不能落在新会话的对话上。
    if (deps.currentSession() !== deps.session) return;
    const task = deps.session.bgTasks.get(id);
    if (!task) return;
    deps.pushEvent(bgTaskEventFor(task, code, Date.now()));
    deps.bell(`后台任务 ${id} ${code === 0 ? '完成' : '出错'} · exit ${code ?? 'null'}`);
    if (!deps.session.bgMonitors.has(id)) return;
    const message = syntheticMonitorMessage(id, code);
    deps.inject(message.text, message.display);
  };
}
