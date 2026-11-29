import { describe, expect, test } from 'bun:test';
import { createProgressEmitter, normalizeTail } from './bash-progress.js';

describe('normalizeTail', () => {
  test('完整行取最后 \\r 之后的段', () => {
    expect(normalizeTail('abc\rdef')).toBe('def');
  });

  test('未闭合尾行以 \\r 结尾先剥尾随 \\r 再取段', () => {
    expect(normalizeTail('## 45%\r')).toBe('## 45%');
    expect(normalizeTail('A\rB\r')).toBe('B');
  });

  test('无 \\r 原样', () => {
    expect(normalizeTail('l1\nl2')).toBe('l1\nl2');
  });

  test('多行各行独立归一', () => {
    expect(normalizeTail('l1\nX\rY')).toBe('l1\nY');
  });
});

describe('createProgressEmitter', () => {
  test('密集 push 合并:间隔内只发首末', async () => {
    const received: string[] = [];
    const emitter = createProgressEmitter((tail) => received.push(tail), 50);
    emitter.push('A');
    await sleep(10);
    emitter.push('B');
    await sleep(10);
    emitter.push('C');
    await sleep(80); // trailing(50ms)已发
    expect(received).toEqual(['A', 'C']);
  });

  test('cancel 后不再发射', async () => {
    const received: string[] = [];
    const emitter = createProgressEmitter((tail) => received.push(tail), 50);
    emitter.push('A'); // leading 立即发
    emitter.push('B'); // 排 trailing
    emitter.cancel();
    emitter.push('C'); // 已死
    await sleep(80);
    expect(received).toEqual(['A']);
  });

  test('发射后静默无重复', async () => {
    const received: string[] = [];
    const emitter = createProgressEmitter((tail) => received.push(tail), 50);
    emitter.push('A');
    await sleep(120);
    expect(received).toEqual(['A']);
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
