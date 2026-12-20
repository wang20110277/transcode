import { describe, expect, test } from 'bun:test';
import { noticesAdvertised } from './server.js';
import { AcpSession, type AcpSessionHost } from './session.js';
import type { ToolSession } from '../agent/tools/session.js';
import type { SessionEvent } from '../sessions/stats.js';

describe('noticesAdvertised', () => {
  test('仅显式声明才 true:缺键/null/未声明都 false', () => {
    expect(noticesAdvertised({ clientCapabilities: { session: { notices: {} } } })).toBe(true);
    expect(noticesAdvertised({})).toBe(false);
    expect(noticesAdvertised({ clientCapabilities: null })).toBe(false);
    expect(noticesAdvertised({ clientCapabilities: { session: null } })).toBe(false);
    expect(noticesAdvertised({ clientCapabilities: { session: { notices: null } } })).toBe(false);
    expect(noticesAdvertised({ clientCapabilities: { session: {} } })).toBe(false);
  });
});

function fakeHost(notices: boolean) {
  const updates: unknown[] = [];
  return {
    updates,
    host: {
      sendUpdate: (_sid: string, u: unknown) => void updates.push(u),
      requestPermission: () => {
        throw new Error('unused');
      },
      noticesSupported: () => notices,
    } satisfies AcpSessionHost,
  };
}

/** AcpSession 的 events/toolSession/busy 都是 private（tsc --noEmit 也检查测试
 * 文件）,经 cast 触达。 */
const priv = (s: AcpSession) =>
  s as unknown as { toolSession: ToolSession; events: SessionEvent[]; busy: boolean };

describe('AcpSession bg-exit dispatch', () => {
  test('退出推 bgTask 事件;空闲且已协商发 notice;忙时只推事件不发 notice', () => {
    const { host, updates } = fakeHost(true);
    const session = new AcpSession(host, '/tmp');
    const p = priv(session);
    p.toolSession.bgTasks.set('bg-1', { id: 'bg-1', pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    p.toolSession.onBgExit?.('bg-1', 0);
    expect(p.events.at(-1)?.type).toBe('bgTask');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ sessionUpdate: 'notice', severity: 'info', title: '后台任务 bg-1 已退出' });
    // 非零退出码 → severity error;忙时只推事件不发 notice
    p.busy = true;
    p.toolSession.bgTasks.set('bg-2', { id: 'bg-2', pid: 2, logPath: '/y', command: 'make', startedAt: 1 });
    p.toolSession.onBgExit?.('bg-2', 1);
    expect(updates).toHaveLength(1);
    expect(p.events.at(-1)?.type).toBe('bgTask');
  });

  test('未协商 notice:事件照推,notice 不发', () => {
    const { host, updates } = fakeHost(false);
    const session = new AcpSession(host, '/tmp');
    const p = priv(session);
    p.toolSession.bgTasks.set('bg-1', { id: 'bg-1', pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    p.toolSession.onBgExit?.('bg-1', 1);
    expect(p.events.at(-1)?.type).toBe('bgTask');
    expect(updates).toHaveLength(0);
  });

  test('close 后静默:晚到的退出不再推事件也不发 notice', () => {
    const { host, updates } = fakeHost(true);
    const session = new AcpSession(host, '/tmp');
    const p = priv(session);
    session.close();
    p.toolSession.bgTasks.set('bg-1', { id: 'bg-1', pid: 1, logPath: '/x', command: 'npm test', startedAt: 1 });
    const before = p.events.length;
    p.toolSession.onBgExit?.('bg-1', 0);
    expect(p.events.length).toBe(before);
    expect(updates).toHaveLength(0);
  });

  test('close 清掉监控 timer:会话关了监控不能漏进程', () => {
    const { host } = fakeHost(true);
    const session = new AcpSession(host, '/tmp');
    const p = priv(session);
    const timer = setInterval(() => {}, 60_000);
    p.toolSession.bgMonitors.set('bg-1', { intervalMs: 60_000, timer });
    session.close();
    expect(p.toolSession.bgMonitors.size).toBe(0);
    // 进程不因监控 timer 多活一条引用(unref 之外,close 显式清)
    expect(timer.hasRef?.()).toBe(false);
  });
});