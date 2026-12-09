import { describe, expect, test } from 'bun:test';
import { resizeNeedsRepaint } from './resize-repaint.js';

describe('resizeNeedsRepaint', () => {
  test('宽度变化必须全量重画(同高度)', () => {
    expect(resizeNeedsRepaint({ columns: 152, rows: 40 }, { columns: 39, rows: 40 })).toBe(true);
    expect(resizeNeedsRepaint({ columns: 39, rows: 40 }, { columns: 152, rows: 40 })).toBe(true);
    // 宽度来回(39 → 152)同样要重画:中间帧的行数已不可信。
    expect(resizeNeedsRepaint({ columns: 152, rows: 40 }, { columns: 152, rows: 40 })).toBe(false);
  });

  test('高度变小必须全量重画(顶部行进 scrollback 后擦不到了)', () => {
    expect(resizeNeedsRepaint({ columns: 100, rows: 40 }, { columns: 100, rows: 24 })).toBe(true);
  });

  test('高度变大、宽度不变不需要重画(行位置未动,计数仍精确)', () => {
    expect(resizeNeedsRepaint({ columns: 100, rows: 24 }, { columns: 100, rows: 40 })).toBe(false);
  });

  test('尺寸不变不需要重画', () => {
    expect(resizeNeedsRepaint({ columns: 100, rows: 40 }, { columns: 100, rows: 40 })).toBe(false);
  });
});
