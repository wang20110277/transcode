/**
 * bg-task monitor: pure helpers shared by the monitor tool (Task: monitorTool)
 * and the host-side exit dispatchers (REPL wake, ACP notice). Session-level
 * state (bgExits/bgMonitors/onBgExit) lives on ToolSession; this module
 * holds the derivations.
 */
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { loadConfig, normalizeMonitor } from '../../config.js';
import { classifyToolObject, type SessionEvent } from '../../sessions/stats.js';
import { processAlive } from './bash.js';
import { recordBgExit, consumeMonitor, type BackgroundTask, type ToolSession } from './session.js';
import type { AgentTool } from './types.js';

/** Default monitor poll cadence (seconds): read from ~/.transcode.json
 * (`monitor.intervalSeconds`) at each call, this is the fallback when the
 * config is absent/garbage. Backstop only — the spawn's close hook makes
 * most exits instant; the poll covers a lost handle. */
export const MONITOR_DEFAULT_INTERVAL_SECONDS = 180;

/** The interval the monitor tool uses when the call passes none: the
 * user's `monitor.intervalSeconds` config, else the built-in default. The
 * config is read per call (not cached on the session) so `transcode config
 * set` + a new call is enough to see it — no restart of a live task needed. */
export function monitorIntervalSeconds(): number {
  try {
    return normalizeMonitor(loadConfig().monitor).intervalSeconds;
  } catch {
    return MONITOR_DEFAULT_INTERVAL_SECONDS;
  }
}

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
 * the terminal's one-line echo for the injected turn. The text is prefixed
 * `[系统通告]` — an injected wake is NOT something the user typed, and the
 * transcript must not read as if it were (the REPL renders the display form
 * without the `> ` user-input gutter for the same reason). */
export function syntheticMonitorMessage(
  id: string,
  code: number | null,
): { text: string; display: string } {
  const shown = code === null ? 'null' : String(code);
  return {
    text:
      `[系统通告] 后台任务 ${id} 已退出（exit ${shown}）。` +
      `用 bash_output(task_id="${id}") 读取输出并继续处理。`,
    display: `🔔 ${id} 已退出 (exit ${shown})`,
  };
}

/** True when a queued/late injection is still wanted: the exit result has
 * NOT already been consumed in-turn (monitor wait / bash_output / a dead
 * re-register / an explicit cancel — see consumeMonitor). The REPL calls
 * this at every delivery point (direct injection, busy re-queue, queue
 * replay): a wake consumed between enqueue and delivery would only echo
 * news the model already has, so it is dropped instead of injected. Judged
 * against the session's consumed set, NOT the registration entry: entries
 * are garbage-collected by the backstop tick once the exit is recorded, and
 * a frozen queue (cancelled/errored turn, resumed by Enter) can deliver
 * long after that GC — an unconsumed wake must survive it. */
export function monitorWakeStillWanted(
  session: ToolSession,
  injectedText: string,
): boolean {
  const id = monitorWakeTaskId(injectedText);
  if (id === undefined) return true; // not a monitor wake — caller decides
  return !session.consumedMonitorWakes.has(id);
}

/** True when text is a synthetic monitor wake prompt in its FULL injected
 * form (not the one-line display). The REPL's busy queue stores this form:
 * the replay must hand the model the complete wake instruction, and the
 * queue-drain staleness check above matches on it. */
export function isMonitorWakeText(text: string): boolean {
  return monitorWakeTaskId(text) !== undefined;
}

/**
 * The terminal's one-line notice for an injected wake, recovered FROM the
 * full wake text. The busy-queue replay path carries only the full text (the
 * display form is dropped so the model gets the complete instruction), so the
 * replay needs this to land the same one-line echo a direct injection lands
 * — otherwise a replayed wake would print the raw instruction as if the user
 * had typed it. undefined when `text` is not a wake.
 */
export function monitorWakeDisplay(text: string): string | undefined {
  const match = /^(?:\[系统通告\]|\[task-notification\]) 后台任务 (bg-\d+) 已退出（exit ([^）]+)）/.exec(text);
  if (!match) return undefined;
  return `🔔 ${match[1]} 已退出 (exit ${match[2]})`;
}

/** Extract the bg task id from a synthetic wake text; undefined when the
 * text is not one. Kept tight (prefix + exit marker) so arbitrary prompts
 * never match. Both the current `[系统通告]` prefix and the pre-0.40
 * `[task-notification]` one are recognized: a queue is in-memory, so a text
 * minted by an older build can only reach the matcher through a test
 * fixture, but accepting both costs nothing and keeps the staleness screen
 * from silently passing an old-form wake through as a plain prompt. */
function monitorWakeTaskId(text: string): string | undefined {
  const match = /^(?:\[系统通告\]|\[task-notification\]) 后台任务 (bg-\d+) 已退出/.exec(text);
  return match?.[1];
}
/** Remove a monitor entry and stop its backstop timer. Pure cleanup
 * (register-replace, task gone, tick done): says nothing about whether a
 * queued wake is still wanted — that is the consumed set's job. */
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
    'cadence (default from the user\'s monitor.intervalSeconds config, 180s); ' +
    'exits are detected instantly. wait=true instead blocks this call ' +
    'until the task exits (up to 10 minutes) and returns its output summary — ' +
    'use that to get the result within the same turn; the wait consumes any ' +
    'prior registration (no wake-up fires on top of a result you just ' +
    'received). If the wait ends while the task is still running (cap or ' +
    'cancel), the summary says so — register without wait to be woken on ' +
    'exit instead of waiting again. cancel=true withdraws your registration: ' +
    'no wake-up will fire when the task exits. Use it when you already have ' +
    'the result by another route (you read the log yourself, the task was ' +
    'superseded) and would otherwise be woken for news you already have.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    task_id: z.string().describe('Background task id (bg-N) to watch'),
    interval_seconds: z.number().int().min(1).max(3600).nullable().optional()
      .describe('Backstop poll cadence in seconds (default: monitor.intervalSeconds config, else 180)'),
    wait: z.boolean().nullable().optional()
      .describe('Block this call until the task exits (max 10 minutes)'),
    cancel: z.boolean().nullable().optional()
      .describe('Withdraw the registration: no wake-up fires on exit'),
  }),
  title: (input) =>
    `monitor: ${String(input.task_id)}${input.wait === true ? ' (wait)' : ''}${input.cancel === true ? ' (cancel)' : ''}`,
  async execute(input, ctx) {
    const session = ctx.session;
    const id = String(input.task_id);
    const task = session.bgTasks.get(id);
    if (!task) {
      throw new Error(
        `Unknown task_id ${id}. Known: ${[...session.bgTasks.keys()].join(', ') || '(none)'}`,
      );
    }

    if (input.cancel === true) {
      // Withdraw: consume rather than merely clear, so a wake already QUEUED
      // by the exit (or one that would fire later) is dropped at delivery —
      // clearMonitor alone would leave an enqueued injection standing, which
      // is exactly the noise this form exists to stop.
      const had = session.bgMonitors.has(id);
      consumeMonitor(session, id);
      return had
        ? `已撤监控：${id} 退出时不再唤醒你。`
        : `${id} 没有挂着的监控（本就无需取消）。`;
    }

    if (input.wait === true) {
      const deadline = Date.now() + MONITOR_WAIT_CAP_MS;
      while (processAlive(task.pid) && Date.now() < deadline && !ctx.signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
      const summary = bgTaskSummary(task, log);
      if (!processAlive(task.pid)) {
        // The result is being handed to the model IN this turn: the exit
        // event has already queued (or is about to fire) the idle wake
        // injection for any prior registration — consume it so the agent
        // is not woken again for a result it just received (register-then-
        // wait echo). The exit itself stays recorded: stats/bell already
        // fired, one event per task, untouched.
        consumeMonitor(session, id);
        return summary;
      }
      // Still running at the end of the wait (cap hit, or cancelled): keep
      // the registration alive — it is exactly what should wake the agent
      // later. Say WHY and point at the register form — an unexplained
      // "running" invites another 10-minute round of waiting.
      const why = ctx.signal?.aborted
        ? 'cancelled'
        : `${MONITOR_WAIT_CAP_MS / 60_000}-minute wait cap hit`;
      return (
        `${summary}\n(wait returned while the task was still running: ${why}. ` +
        `Register monitor(task_id="${id}") — without wait — to be woken on exit instead of waiting again.)`
      );
    }

    // execute sees Record<string, unknown> (the zod schema validates the
    // model's input upstream): null/absent interval both mean the default —
    // which is the user's monitor.intervalSeconds config, else 180s.
    const seconds = Number(input.interval_seconds ?? monitorIntervalSeconds());
    const exited = session.bgExits.has(id) || !processAlive(task.pid);
    if (exited) {
      // Registering on a dead task means "wake me now": recordBgExit fires
      // the host handler for an unrecorded exit; an already-recorded one
      // just returns the summary (no duplicate fire). Either way the
      // summary lands IN this turn, so any prior registration is consumed
      // (same echo rule as the wait branch).
      const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
      const code = session.bgExits.get(id)?.code ?? parseExitCode(log) ?? null;
      recordBgExit(session, id, code);
      consumeMonitor(session, id);
      return bgTaskSummary(task, log);
    }
    // Replace any previous registration's timer before starting a new one.
    clearMonitor(session, id);
    // A FRESH registration on a still-running task re-arms the wake: drop any
    // consumed mark for it, or a prior `cancel` (or wait/bash_output on a
    // task that has since been restarted under the same id) would leave the
    // new monitor permanently deaf. Safe against the echo case: an exit is
    // recorded in bgExits, which routes a re-register to the branch above —
    // so no queued echo wake can be resurrected here.
    session.consumedMonitorWakes.delete(id);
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
 * monitor on. A stale session's exits keep the bell (terminal-level
 * channel, belongs to no conversation) but drop the event and the wake
 * prompt; unknown tasks are silent. */
export function createReplBgExitHandler(
  deps: ReplBgExitDeps,
): (id: string, code: number | null) => void {
  return (id, code) => {
    const task = deps.session.bgTasks.get(id);
    if (!task) return;
    // 会话已切换(新对话/恢复):统计事件与注入必须丢弃——事件不该进新会话
    // 的统计,注入不能串话到新会话的对话上。但兜底铃是终端级通道,不污染
    // 任何会话:陈旧任务的退出也响(spec:"所有 bg 任务"兜底默认开——切了
    // 会话,用户仍然想知道旧任务崩没崩)。
    const stale = deps.currentSession() !== deps.session;
    if (!stale) deps.pushEvent(bgTaskEventFor(task, code, Date.now()));
    deps.bell(`后台任务 ${id} ${code === 0 ? '完成' : '出错'} · exit ${code ?? 'null'}`);
    if (stale) return;
    if (!deps.session.bgMonitors.has(id)) return;
    const message = syntheticMonitorMessage(id, code);
    deps.inject(message.text, message.display);
  };
}
