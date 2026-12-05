import { describe, expect, test } from 'bun:test';
import { reduceQueue, type QueueItem } from './input-queue.js';

/** A keydown-enqueued item: not yet recorded (the replay is its only record). */
const item = (text: string): QueueItem => ({ text, slashCounted: false });

describe('reduceQueue', () => {
  test('enqueue:入队尾部;空白(trim 后空)拒收', () => {
    expect(reduceQueue([item('a')], { type: 'enqueue', text: 'b' })).toEqual({
      queue: [item('a'), item('b')],
    });
    expect(reduceQueue([item('a')], { type: 'enqueue', text: '   ' })).toEqual({
      queue: [item('a')],
    });
    expect(reduceQueue([], { type: 'enqueue', text: '' })).toEqual({ queue: [] });
  });

  test('turnEnded:shift 首条返回 submit 与剩余;空队列无 submit', () => {
    expect(reduceQueue([item('a'), item('b')], { type: 'turnEnded' })).toEqual({
      queue: [item('b')],
      submit: item('a'),
    });
    expect(reduceQueue([], { type: 'turnEnded' })).toEqual({ queue: [] });
  });

  test('submitNext 与 turnEnded 同型', () => {
    expect(reduceQueue([item('x')], { type: 'submitNext' })).toEqual({
      queue: [],
      submit: item('x'),
    });
    expect(reduceQueue([], { type: 'submitNext' })).toEqual({ queue: [] });
  });

  test('frozen 原样返回;clear 清空', () => {
    expect(reduceQueue([item('a'), item('b')], { type: 'frozen' })).toEqual({
      queue: [item('a'), item('b')],
    });
    expect(reduceQueue([item('a')], { type: 'clear' })).toEqual({ queue: [] });
  });
});

describe('reduceQueue slashCounted 契约(#61)', () => {
  test('enqueue 默认未记账;slashCounted 随条目入队并在移出时保留', () => {
    expect(reduceQueue([], { type: 'enqueue', text: '/undo' })).toEqual({
      queue: [{ text: '/undo', slashCounted: false }],
    });
    expect(
      reduceQueue([], { type: 'enqueue', text: '/undo', slashCounted: true }),
    ).toEqual({ queue: [{ text: '/undo', slashCounted: true }] });
    // The flag must survive the shift: the replay decides whether to record
    // the slash event based on it (already recorded at the original submit).
    const next = reduceQueue([{ text: '/undo', slashCounted: true }], {
      type: 'turnEnded',
    });
    expect(next.submit).toEqual({ text: '/undo', slashCounted: true });
    expect(next.queue).toEqual([]);
  });

  test('空白拒收与 trim 契约在带标记时同样成立', () => {
    expect(
      reduceQueue([], { type: 'enqueue', text: '  ', slashCounted: true }),
    ).toEqual({ queue: [] });
    expect(
      reduceQueue([], { type: 'enqueue', text: ' /x ', slashCounted: true }),
    ).toEqual({ queue: [{ text: '/x', slashCounted: true }] });
  });
});

describe('shouldResumeQueue', () => {
  test('仅 idle + 空输入 + 队列非空才续发;apikey 等 phase 的空回车不归队列', async () => {
    const { shouldResumeQueue } = await import('./input-queue.js');
    expect(shouldResumeQueue('idle', '', 2)).toBe(true);
    expect(shouldResumeQueue('model_apikey', '', 2)).toBe(false);
    expect(shouldResumeQueue('search_apikey', '', 2)).toBe(false);
    expect(shouldResumeQueue('idle', '  ', 1)).toBe(true);
    expect(shouldResumeQueue('idle', 'text', 1)).toBe(false);
    expect(shouldResumeQueue('idle', '', 0)).toBe(false);
  });
});

describe('slashCountedForRequeue(#64 守卫标记决策)', () => {
  test('runChat 忙时守卫重排队的表单:slash 形已记账,非 slash 形未记', async () => {
    const { slashCountedForRequeue } = await import('./input-queue.js');
    // 与 handleSubmit 入口的记账条件(trimmed.startsWith('/'))严格同构:
    // 每个 runChat 调用点都坐在记账门之后,display 即原样 trimmed。
    expect(slashCountedForRequeue('/undo')).toBe(true);
    expect(slashCountedForRequeue('/skillz args here')).toBe(true);
    expect(slashCountedForRequeue('plain chat text')).toBe(false);
    expect(slashCountedForRequeue('')).toBe(false);
    // 与 keydown 忙时入队(false)相区分:那条路径的移出是唯一记账。
  });
});
