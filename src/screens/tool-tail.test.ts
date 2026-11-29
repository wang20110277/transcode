import { describe, expect, test } from 'bun:test';
import { renderToolTail, textTailBudget } from './tool-tail.js';

describe('renderToolTail', () => {
  test('短 tail 原样,无 header,frameRows=行数', () => {
    const view = renderToolTail('l1\nl2\nl3', 80);
    expect(view.visible).toBe('l1\nl2\nl3');
    expect(view.header).toBeUndefined();
    expect(view.hidden).toBe(0);
    expect(view.frameRows).toBe(3);
  });

  test('长 tail 末 5 行 + 折叠头行,frameRows=6', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line-${i}`);
    const view = renderToolTail(lines.join('\n'), 80);
    expect(view.visible.split('\n')).toEqual(['line-7', 'line-8', 'line-9', 'line-10', 'line-11']);
    expect(view.header).toBe('(… 前 7 行已折叠)');
    expect(view.frameRows).toBe(6);
    expect(view.hidden).toBe(7);
  });

  test('单行超宽按屏行折算', () => {
    const wide = 'x'.repeat(200); // 80 列 → 3 屏行
    const view = renderToolTail(wide, 80);
    expect(view.visible).toBe(wide);
    expect(view.frameRows).toBe(3);
  });

  test('超宽单行被帽住:visible 尾部截断,frameRows ≤ 6', () => {
    const wide = 'x'.repeat(2000); // 76 列 → ~27 屏行
    const view = renderToolTail(wide, 80);
    expect(view.frameRows).toBeLessThanOrEqual(6);
    expect(view.visible.length).toBeLessThanOrEqual(6 * 76);
    // 终端语义:超宽行显示其尾部
    expect(view.visible.endsWith('x')).toBe(true);
    expect(view.visible.startsWith('xxxxx')).toBe(true);
  });

  test('CJK 超宽单行同样受帽', () => {
    const wide = '汉'.repeat(400); // 800 显示列 → ~11 屏行
    const view = renderToolTail(wide, 80);
    expect(view.frameRows).toBeLessThanOrEqual(6);
  });

  test('多行且首行超宽:整体仍 ≤ 6', () => {
    const tail = `${'y'.repeat(600)}\nl2\nl3`;
    const view = renderToolTail(tail, 80);
    expect(view.frameRows).toBeLessThanOrEqual(6);
  });

  test('空 tail 空 view', () => {
    expect(renderToolTail('', 80)).toEqual({ header: undefined, visible: '', hidden: 0, frameRows: 0 });
  });
});

describe('textTailBudget', () => {
  test('占用减 6,极小终端钳底', () => {
    expect(textTailBudget(24, true)).toBe(3);
    expect(textTailBudget(21, true)).toBe(1);
    expect(textTailBudget(24, false)).toBe(9);
  });
});
