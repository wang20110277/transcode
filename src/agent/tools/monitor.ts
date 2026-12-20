/**
 * bg-task monitor: pure helpers shared by the monitor tool (Task: monitorTool)
 * and the host-side exit dispatchers (REPL wake, ACP notice). Session-level
 * state (bgExits/bgMonitors/onBgExit) lives on ToolSession; this module
 * holds the derivations.
 */
import { classifyToolObject, type SessionEvent } from '../../sessions/stats.js';
import type { BackgroundTask } from './session.js';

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