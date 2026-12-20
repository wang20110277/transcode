import { describe, expect, test } from 'bun:test';
import { emitBell, notifyBgExit, notifyPermissionWait, notifyTurnEnd, runStopKind } from './notify.js';
import type { NormalizedNotifications } from './config.js';

const ON = (minSeconds: number): NormalizedNotifications => ({ enabled: true, minSeconds, voice: { enabled: false } });
const OFF: NormalizedNotifications = { enabled: false, minSeconds: 10, voice: { enabled: false } };
const cap = (): { cap: string[]; w: (s: string) => void } => {
  const out: string[] = [];
  return { cap: out, w: (s: string) => { out.push(s); } };
};

describe('emitBell 字节形状', () => {
  test('OSC 9(带消息,BEL 终结)+ 裸 BEL,两条独立 write', () => {
    const { cap: c, w } = cap();
    emitBell('完成 · 耗时 3m 4s', w);
    expect(c).toEqual(['\x1b]9;完成 · 耗时 3m 4s\x07', '\x07']);
  });
});

describe('notifyTurnEnd', () => {
  test('关闭态零写、返回 false', () => {
    const { cap: c, w } = cap();
    expect(notifyTurnEnd('done', 184, OFF, '', w)).toBe(false);
    expect(c).toEqual([]);
  });
  test('elapsed < minSeconds 零写', () => {
    const { cap: c, w } = cap();
    expect(notifyTurnEnd('done', 9, ON(10), '', w)).toBe(false);
    expect(c).toEqual([]);
  });
  test('elapsed === minSeconds 响(≥ 语义,边界)', () => {
    const { cap: c, w } = cap();
    expect(notifyTurnEnd('done', 10, ON(10), '', w)).toBe(true);
    expect(c[0]).toBe('\x1b]9;完成 · 耗时 10s\x07');
    expect(c[1]).toBe('\x07');
  });
  test('minSeconds 0 + elapsed 0 响', () => {
    const { cap: c, w } = cap();
    expect(notifyTurnEnd('done', 0, ON(0), '', w)).toBe(true);
    expect(c).toHaveLength(2);
  });
  test('REPL done 消息 copy:完成 · 耗时 3m 4s', () => {
    const { cap: c, w } = cap();
    notifyTurnEnd('done', 184, ON(10), '', w);
    expect(c[0]).toBe('\x1b]9;完成 · 耗时 3m 4s\x07');
  });
  test('REPL error 消息 copy:出错 · 耗时 5s', () => {
    const { cap: c, w } = cap();
    notifyTurnEnd('error', 5, ON(0), '', w);
    expect(c[0]).toBe('\x1b]9;出错 · 耗时 5s\x07');
  });
  test('run done 消息 copy:run 完成 · 耗时 12s', () => {
    const { cap: c, w } = cap();
    notifyTurnEnd('done', 12, ON(10), 'run', w);
    expect(c[0]).toBe('\x1b]9;run 完成 · 耗时 12s\x07');
  });
  test('run error 消息 copy:run 失败 · 耗时 1m 30s', () => {
    const { cap: c, w } = cap();
    notifyTurnEnd('error', 90, ON(10), 'run', w);
    expect(c[0]).toBe('\x1b]9;run 失败 · 耗时 1m 30s\x07');
  });
});

describe('notifyPermissionWait', () => {
  test('关闭态零写(轮末关,权限等待也必须静默)', () => {
    const { cap: c, w } = cap();
    expect(notifyPermissionWait('write: /tmp/x', OFF, w)).toBe(false);
    expect(c).toEqual([]);
  });
  test('开启态免阈值即响,消息 copy 带工具标题', () => {
    const { cap: c, w } = cap();
    expect(notifyPermissionWait('write: /tmp/x', ON(600), w)).toBe(true);
    expect(c[0]).toBe('\x1b]9;等待权限确认 · write: /tmp/x\x07');
    expect(c[1]).toBe('\x07');
  });
});

describe('runStopKind', () => {
  test.each([
    ['end_turn', 'done'],
    ['stalled', 'error'],
    ['max_turn_requests', 'error'],
    ['stream_error', 'error'],
    ['cancelled', 'skip'],
    ['refusal', 'skip'],
    ['anything-else', 'done'],
  ] as const)('%s → %s', (stopReason, expected) => {
    expect(runStopKind(stopReason)).toBe(expected);
  });
});

describe('notifyBgExit', () => {
  test('仅 enabled 门控,不经 minSeconds——秒级退出的任务也该响', () => {
    const { cap: c, w } = cap();
    expect(notifyBgExit('后台任务 bg-1 完成 · exit 0', ON(999), w)).toBe(true);
    expect(c[0]).toBe('\x1b]9;后台任务 bg-1 完成 · exit 0\x07');
    expect(c).toHaveLength(2);          // 两条 write(OSC9 + 裸 BEL),无第二次响
    expect(notifyBgExit('x', OFF, w)).toBe(false);
    expect(c).toHaveLength(2);
  });
});
