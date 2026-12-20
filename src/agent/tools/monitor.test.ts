import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bashTool } from './bash.js';
import {
  createReplBgExitHandler,
  monitorTool,
  bgTaskEventFor,
  parseExitCode,
  syntheticMonitorMessage,
} from './monitor.js';
import { createToolSession, type BackgroundTask, type ToolSession } from './session.js';
import type { ToolContext } from './types.js';
import type { SessionEvent } from '../../sessions/stats.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'transcode-monitor-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(session: ToolSession): ToolContext {
  return { cwd: session.cwd, session };
}

/** 条件等待:10ms 轮询,超时抛错(bash.test.ts 的 until 同款——固定时长
 * 的 sleep 断言在全量负载下会挂)。 */
async function until(cond: () => boolean, what: string, deadline = Date.now() + 4_000): Promise<void> {
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`test condition timeout: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('parseExitCode', () => {
  test('reads the LAST [exit] marker; number / null / absent each distinct', () => {
    expect(parseExitCode('out\n[exit] code=0\n')).toBe(0);
    expect(parseExitCode('[exit] code=127')).toBe(127);
    expect(parseExitCode('out\n[exit] code=null\n')).toBe(null);
    expect(parseExitCode('no marker')).toBe(undefined);
  });

  test('multiple markers: the last one wins (the close hook appends once, be lenient)', () => {
    expect(parseExitCode('[exit] code=1\n[exit] code=0\n')).toBe(0);
    expect(parseExitCode('[exit] code=null\n[exit] code=3\n')).toBe(3);
  });
});

describe('syntheticMonitorMessage', () => {
  test('wake text enters the conversation; display is the one-line terminal echo', () => {
    expect(syntheticMonitorMessage('bg-1', 0)).toEqual({
      text: '[task-notification] 后台任务 bg-1 已退出（exit 0）。用 bash_output(task_id="bg-1") 读取输出并继续处理。',
      display: '🔔 bg-1 已退出 (exit 0)',
    });
  });

  test('null exit code shows as exit null, not 0', () => {
    expect(syntheticMonitorMessage('bg-2', null).display).toBe('🔔 bg-2 已退出 (exit null)');
  });
});

describe('bgTaskEventFor', () => {
  test('object is the bash command head; durationMs from startedAt; exitCode passes through', () => {
    const task: BackgroundTask = {
      id: 'bg-1', pid: 123, logPath: '/tmp/x.log',
      command: 'npm test --all', startedAt: 1_000,
    };
    expect(bgTaskEventFor(task, 1, 61_000)).toEqual({
      type: 'bgTask', object: 'npm test', durationMs: 60_000, exitCode: 1, ts: 61_000,
    });
  });

  test('unclassifiable command head leaves object absent, not empty', () => {
    const task: BackgroundTask = {
      id: 'bg-3', pid: 9, logPath: '/tmp/y.log',
      command: '   ', startedAt: 5,
    };
    expect(bgTaskEventFor(task, 0, 105)).not.toHaveProperty('object');
    expect(bgTaskEventFor(task, 0, 105).durationMs).toBe(100);
  });
});
describe('monitorTool', () => {
  test('wait:true returns the exit summary once the task finishes', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute(
      { command: 'sleep 0.3; echo marker-done-XYZ', run_in_background: true },
      ctx(session),
    );
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    expect(String(summary)).toContain('marker-done-XYZ');
  });

  test('wait:true honors ctx.signal and returns a running summary, not a hang', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx(session));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const summary = await monitorTool.execute(
      { task_id: 'bg-1', wait: true },
      { cwd: session.cwd, session, signal: controller.signal },
    );
    expect(String(summary)).toMatch(/^running bg-1 /);
    // 到 cap/被打断时说不因:引导注册监控接棒,而不是再烧一轮 10 分钟等待。
    expect(String(summary)).toContain('still running');
    expect(String(summary)).toContain('Register monitor(task_id="bg-1")');
  });

  test('monitor rejects unknown task_id', async () => {
    const session = createToolSession(workspace());
    await expect(monitorTool.execute({ task_id: 'bg-9' }, ctx(session)))
      .rejects.toThrow('Unknown task_id bg-9');
  });

  test('register mode: confirmation text; exit fires the hook once; entry cleaned after', async () => {
    const session = createToolSession(workspace());
    const fired: Array<[string, number | null]> = [];
    session.onBgExit = (id, code) => fired.push([id, code]);
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));

    const confirm = await monitorTool.execute(
      { task_id: 'bg-1', interval_seconds: 1 },
      ctx(session),
    );
    expect(String(confirm)).toContain('已挂监控：bg-1');

    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    expect(fired).toEqual([['bg-1', 0]]);
    expect(session.bgExits.get('bg-1')?.code).toBe(0);
    await until(() => !session.bgMonitors.has('bg-1'), 'monitor entry cleaned');
  });
});

describe('createReplBgExitHandler', () => {
  test('event+bell always; inject only when registered; stale session and unknown id are silent', () => {
    const session = createToolSession('/tmp');
    const t = (id: string): BackgroundTask =>
      ({ id, pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    session.bgTasks.set('bg-1', t('bg-1'));
    session.bgTasks.set('bg-2', t('bg-2'));
    session.bgMonitors.set('bg-2', { intervalMs: 30_000 });
    const events: SessionEvent[] = [];
    const bells: string[] = [];
    const injections: Array<[string, string]> = [];
    let current: ToolSession = session;
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => current,
      pushEvent: (e) => events.push(e),
      bell: (m) => bells.push(m),
      inject: (text2, d) => injections.push([text2, d]),
    });

    handler('bg-1', 0);   // 未注册监控:事件+铃,不注入
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('bgTask');
    expect(bells).toEqual(['后台任务 bg-1 完成 · exit 0']);
    expect(injections).toEqual([]);

    handler('bg-2', 1);   // 已注册监控:再注入
    expect(injections).toHaveLength(1);
    expect(injections[0]![1]).toContain('bg-2 已退出');
    expect(bells[1]).toBe('后台任务 bg-2 出错 · exit 1');

    session.bgTasks.set('bg-3', t('bg-3'));
    current = createToolSession('/other');   // 会话已切换:事件与注入丢弃,兜底铃仍响
    handler('bg-3', 0);
    expect(events).toHaveLength(2);           // 陈旧事件不进新会话的统计
    expect(bells).toHaveLength(3);            // 兜底铃是终端级通道,陈旧退出也报
    expect(bells[2]).toBe('后台任务 bg-3 完成 · exit 0');
    expect(injections).toHaveLength(1);       // 注入不串话到新会话

    handler('bg-404', 0);  // 查无任务:静默
    expect(events).toHaveLength(2);
    expect(bells).toHaveLength(3);
  });
});
