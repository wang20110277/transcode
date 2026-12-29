import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createReplBgExitHandler,
  monitorIntervalSeconds,
  monitorTool,
  bgTaskEventFor,
  parseExitCode,
} from './monitor.js';
import { bashOutputTool, bashTool } from './bash.js';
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

function busyHandler(session: ToolSession) {
  return createReplBgExitHandler({
    session,
    currentSession: () => session,
    pushEvent: () => {},
    bell: () => {},
    busy: () => true,
    notice: () => { throw new Error('must defer display while busy'); },
  });
}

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
describe('monitorIntervalSeconds(配置读取)', () => {
  const withConfig = (monitor: unknown): void => {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-monitor-cfg-'));
    cleanups.push(() => {
      delete process.env.TRANSCODE_CONFIG_PATH;
      rmSync(dir, { recursive: true, force: true });
    });
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ monitor }));
    process.env.TRANSCODE_CONFIG_PATH = file;
  };

  test('未配置 → 默认 180(3 分钟)', () => {
    withConfig(undefined);
    expect(monitorIntervalSeconds()).toBe(180);
  });

  test('monitor.intervalSeconds 300 → 透传', () => {
    withConfig({ intervalSeconds: 300 });
    expect(monitorIntervalSeconds()).toBe(300);
  });

  test('坏值(越界/非数)回默认 180,不抛', () => {
    withConfig({ intervalSeconds: 9999 });
    expect(monitorIntervalSeconds()).toBe(180);
    withConfig({ intervalSeconds: 'fast' });
    expect(monitorIntervalSeconds()).toBe(180);
  });

  test('register 不传 interval 时用配置值', async () => {
    withConfig({ intervalSeconds: 5 });
    const session = createToolSession(workspace());
    // Only the registration cadence is under test; use a known live pid instead
    // of relying on how long the user's login shell takes to start.
    session.bgTasks.set('bg-1', { id: 'bg-1', pid: process.pid, logPath: '/unused', command: 'test', startedAt: 1 });
    cleanups.push(() => clearInterval(session.bgMonitors.get('bg-1')?.timer));
    const confirm = await monitorTool.execute({ task_id: 'bg-1' }, ctx(session));
    expect(String(confirm)).toContain('每隔 5s 检查');
    expect(session.bgMonitors.get('bg-1')?.intervalMs).toBe(5_000);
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
    // 到 cap 或被打断时，说明注册只能通知用户。
    expect(String(summary)).toContain('still running');
    expect(String(summary)).toContain('Register monitor(task_id="bg-1")');
    expect(String(summary)).toContain('will not resume the agent');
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

  test('register-then-wait: wait 拿到结果后不再重复显示退出通知', async () => {
    const session = createToolSession(workspace());
    const fired: Array<[string, number | null]> = [];
    const handler = busyHandler(session);
    session.onBgExit = (id, code) => {
      fired.push([id, code]);
      handler(id, code);
    };
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));

    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    await until(() => fired.length > 0, 'exit observed');
    expect(session.pendingMonitorNotices.size).toBe(0);
    // 退出事件本身只火一次(统计/铃不受消费影响)
    expect(fired.filter(([id]) => id === 'bg-1')).toHaveLength(1);
  });

  test('wait 拿到结果后,对已退出任务再 register 也消费(摘要回本回合,不再挂新监控)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    const summary = await monitorTool.execute({ task_id: 'bg-1', wait: true }, ctx(session));
    expect(String(summary)).toContain('exited bg-1');
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });

  test('bash_output 读到已退出任务也消费注册(turn 内拿到结果,唤醒不再回声)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    session.onBgExit = busyHandler(session);
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    expect(session.pendingMonitorNotices.has('bg-1')).toBe(true);
    const out = await bashOutputTool.execute({ task_id: 'bg-1' }, ctx(session));
    expect(String(out)).toContain('exited bg-1');
    expect(session.pendingMonitorNotices.size).toBe(0);
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });

  test('busy: 只暂存退出状态，不带命令或后续指令', () => {
    const session = createToolSession('/tmp');
    session.bgTasks.set('bg-1', { id: 'bg-1', pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    session.bgMonitors.set('bg-1', { intervalMs: 1000 });
    busyHandler(session)('bg-1', null);
    expect([...session.pendingMonitorNotices]).toEqual([['bg-1', '🔔 bg-1 已退出 (exit null)']]);
  });
});

describe('monitor cancel', () => {
  test('退出前取消，退出后不再显示监控通知', async () => {
    const session = createToolSession(workspace());
    session.onBgExit = busyHandler(session);
    await bashTool.execute({ command: 'sleep 0.3', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));

    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('已撤监控：bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    // 退出统计不受影响。
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    expect(session.pendingMonitorNotices.size).toBe(0);
  });

  test('cancel 也清除已暂存的退出通知，即使定时器已清理', async () => {
    const session = createToolSession(workspace());
    session.onBgExit = busyHandler(session);
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    await until(() => session.pendingMonitorNotices.size > 0, 'notice deferred');
    clearInterval(session.bgMonitors.get('bg-1')?.timer);
    session.bgMonitors.delete('bg-1');
    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('已撤监控：bg-1');
    expect(session.pendingMonitorNotices.size).toBe(0);
  });

  test('没挂监控时 cancel 如实说明,不是假装撤了', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx(session));
    const out = await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(String(out)).toContain('没有挂着的监控');
  });

  test('cancel 后对仍在跑的任务重新注册会 re-arm(取消不是单向门)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 3', run_in_background: true }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    expect(session.bgMonitors.has('bg-1')).toBe(false);
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('已挂监控：bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(true);
    busyHandler(session)('bg-1', 0);
    expect(session.pendingMonitorNotices.has('bg-1')).toBe(true);
  });

  test('cancel 对已退出任务不复活唤醒(退出记录在案,重新注册走摘要分支)', async () => {
    const session = createToolSession(workspace());
    await bashTool.execute({ command: 'sleep 0.2', run_in_background: true }, ctx(session));
    await until(() => session.bgExits.has('bg-1'), 'bg-1 exit observed');
    await monitorTool.execute({ task_id: 'bg-1', cancel: true }, ctx(session));
    // 已退出:重新注册只回摘要(turn 内拿到结果),不挂新监控、不 re-arm
    const again = await monitorTool.execute({ task_id: 'bg-1', interval_seconds: 5 }, ctx(session));
    expect(String(again)).toContain('exited bg-1');
    expect(session.bgMonitors.has('bg-1')).toBe(false);
  });
});

describe('createReplBgExitHandler', () => {
  test('only current registered tasks get display notices; stale sessions still ring', () => {
    const session = createToolSession('/tmp');
    const t = (id: string): BackgroundTask =>
      ({ id, pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    session.bgTasks.set('bg-1', t('bg-1'));
    session.bgTasks.set('bg-2', t('bg-2'));
    session.bgMonitors.set('bg-2', { intervalMs: 30_000 });
    const events: SessionEvent[] = [];
    const bells: string[] = [];
    const notices: string[] = [];
    let current: ToolSession = session;
    const handler = createReplBgExitHandler({
      session,
      currentSession: () => current,
      pushEvent: (e) => events.push(e),
      bell: (m) => bells.push(m),
      busy: () => false,
      notice: (display) => notices.push(display),
    });

    handler('bg-1', 0);   // 未注册监控:事件+铃,不注入
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('bgTask');
    expect(bells).toEqual(['后台任务 bg-1 完成 · exit 0']);
    expect(notices).toEqual([]);

    handler('bg-2', 1);
    expect(notices).toEqual(['🔔 bg-2 已退出 (exit 1)']);
    expect(bells[1]).toBe('后台任务 bg-2 出错 · exit 1');

    session.bgTasks.set('bg-3', t('bg-3'));
    session.bgMonitors.set('bg-3', { intervalMs: 30_000 });
    current = createToolSession('/other');
    handler('bg-3', 0);
    expect(events).toHaveLength(2);           // 陈旧事件不进新会话的统计
    expect(bells).toHaveLength(3);            // 兜底铃是终端级通道,陈旧退出也报
    expect(bells[2]).toBe('后台任务 bg-3 完成 · exit 0');
    expect(notices).toHaveLength(1);

    handler('bg-404', 0);  // 查无任务:静默
    expect(events).toHaveLength(2);
    expect(bells).toHaveLength(3);
  });
});
