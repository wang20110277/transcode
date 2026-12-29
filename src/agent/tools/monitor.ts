/** Background task monitoring: REPL/ACP notices are not model prompts. */
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { loadConfig, normalizeMonitor } from '../../config.js';
import { classifyToolObject, type SessionEvent } from '../../sessions/stats.js';
import { processAlive } from './bash.js';
import { recordBgExit, consumeMonitor, type BackgroundTask, type ToolSession } from './session.js';
import type { AgentTool } from './types.js';

export const MONITOR_DEFAULT_INTERVAL_SECONDS = 180;

/** Read per registration so a config change does not require a restart. */
export function monitorIntervalSeconds(): number {
  try {
    return normalizeMonitor(loadConfig().monitor).intervalSeconds;
  } catch {
    return MONITOR_DEFAULT_INTERVAL_SECONDS;
  }
}

export const MONITOR_WAIT_CAP_MS = 600_000;

/** Last exit marker wins. null means killed by signal; undefined means no marker. */
export function parseExitCode(log: string): number | null | undefined {
  const lines = log.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = /^\[exit\] code=(null|-?\d+)$/.exec(lines[index]!.trim());
    if (!match) continue;
    return match[1] === 'null' ? null : Number(match[1]);
  }
  return undefined;
}

/** Stats retain the classified command head, never the full command. */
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

/** Timer cleanup must not discard a deferred display notice. */
function clearMonitor(session: ToolSession, id: string): void {
  const entry = session.bgMonitors.get(id);
  if (entry?.timer) clearInterval(entry.timer);
  session.bgMonitors.delete(id);
}

/** The spawn close hook normally fires first. Poll only as a backstop. */
async function monitorTick(session: ToolSession, id: string): Promise<void> {
  const task = session.bgTasks.get(id);
  if (!task || session.bgExits.has(id)) {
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

export const monitorTool: AgentTool = {
  name: 'monitor',
  description:
    'Watch a background bash task (started with bash run_in_background). ' +
    'Register (default): notify the user on exit. This does NOT resume the agent or start a new turn. ' +
    'If you need the result to continue, use wait=true to wait up to 10 minutes and get the output ' +
    'in this turn, or read it with bash_output. interval_seconds sets the backstop poll cadence ' +
    '(monitor.intervalSeconds, default 180s). cancel=true withdraws the registration.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    task_id: z.string().describe('Background task id (bg-N) to watch'),
    interval_seconds: z.number().int().min(1).max(3600).nullable().optional()
      .describe('Backstop poll cadence in seconds (default: monitor.intervalSeconds config, else 180)'),
    wait: z.boolean().nullable().optional()
      .describe('Block this call until the task exits (max 10 minutes)'),
    cancel: z.boolean().nullable().optional()
      .describe('Withdraw the monitor registration'),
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
      const had = session.bgMonitors.has(id) || session.pendingMonitorNotices.has(id);
      consumeMonitor(session, id);
      return had
        ? `已撤监控：${id}。`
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
        consumeMonitor(session, id);
        return summary;
      }
      // Still running: leave any existing registration intact.
      const why = ctx.signal?.aborted
        ? 'cancelled'
        : `${MONITOR_WAIT_CAP_MS / 60_000}-minute wait cap hit`;
      return (
        `${summary}\n(wait returned while the task was still running: ${why}. ` +
        `Register monitor(task_id="${id}") — without wait — to notify the user on exit. This will not resume the agent.)`
      );
    }

    const seconds = Number(input.interval_seconds ?? monitorIntervalSeconds());
    const exited = session.bgExits.has(id) || !processAlive(task.pid);
    if (exited) {
      // Already exited: return the result in this turn without a second notice.
      const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
      const code = session.bgExits.get(id)?.code ?? parseExitCode(log) ?? null;
      recordBgExit(session, id, code);
      consumeMonitor(session, id);
      return bgTaskSummary(task, log);
    }
    clearMonitor(session, id);
    const timer = setInterval(() => void monitorTick(session, id), seconds * 1000);
    timer.unref?.();
    session.bgMonitors.set(id, { intervalMs: seconds * 1000, timer });
    return `已挂监控：${id} 每隔 ${seconds}s 检查，退出时仅通知用户，不会自动继续。`;
  },
};

export interface ReplBgExitDeps {
  session: ToolSession;
  currentSession: () => ToolSession;
  pushEvent: (event: SessionEvent) => void;
  bell: (message: string) => void;
  busy: () => boolean;
  notice: (display: string) => void;
}

/** A notice is display-only, even if the task exits during another turn. */
export function createReplBgExitHandler(
  deps: ReplBgExitDeps,
): (id: string, code: number | null) => void {
  return (id, code) => {
    const task = deps.session.bgTasks.get(id);
    if (!task) return;
    // The terminal bell survives a session switch; stats and notices do not.
    const stale = deps.currentSession() !== deps.session;
    if (!stale) deps.pushEvent(bgTaskEventFor(task, code, Date.now()));
    deps.bell(`后台任务 ${id} ${code === 0 ? '完成' : '出错'} · exit ${code ?? 'null'}`);
    if (stale || !deps.session.bgMonitors.has(id)) return;
    const display = `🔔 ${id} 已退出 (exit ${code ?? 'null'})`;
    if (deps.busy()) deps.session.pendingMonitorNotices.set(id, display);
    else deps.notice(display);
  };
}
