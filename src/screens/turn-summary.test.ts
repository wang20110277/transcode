import { describe, expect, test } from 'bun:test';
import {
  createTurnStats,
  formatClock,
  formatTokens,
  recordCall,
  shouldCollapse,
  summaryLine,
  tokenLine,
} from './turn-summary.js';

describe('turn summary', () => {
  test('records calls per tool name with ok/fail counts', () => {
    const stats = createTurnStats();
    recordCall(stats, 'bash', true);
    recordCall(stats, 'bash', true);
    recordCall(stats, 'read_file', true);
    recordCall(stats, 'edit_file', false);

    expect(stats.calls).toBe(4);
    expect(stats.ok).toBe(3);
    expect(stats.fail).toBe(1);
  });

  test('summary line lists counts by tool with markers', () => {
    const stats = createTurnStats();
    recordCall(stats, 'bash', true);
    recordCall(stats, 'bash', true);
    recordCall(stats, 'read_file', true);
    recordCall(stats, 'edit_file', false);

    const line = summaryLine(stats);
    expect(line).toContain('4 tool calls');
    expect(line).toContain('bash×2');
    expect(line).toContain('read_file×1');
    expect(line).toContain('3✓');
    expect(line).toContain('1✗');
  });

  test('short turns stay expanded, long turns collapse', () => {
    const short = createTurnStats();
    for (let i = 0; i < 3; i++) recordCall(short, 'bash', true);
    expect(shouldCollapse(short)).toBe(false);

    const long = createTurnStats();
    for (let i = 0; i < 4; i++) recordCall(long, 'bash', true);
    expect(shouldCollapse(long)).toBe(true);
  });
});


describe('token usage line', () => {
  test('formatTokens: below 1000 verbatim, from 1000 one decimal in k', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(12345)).toBe('12.3k');
    expect(formatTokens(1000)).toBe('1.0k');
  });

  test('tokenLine: empty with no usage events, honest-missing Σ ?', () => {
    expect(tokenLine(0, 0, 0, 0)).toBe('');
    expect(tokenLine(0, 0, 2, 2)).toBe('Σ ? tokens');
  });

  test('tokenLine: sums the round, partial-missing still prints numbers', () => {
    expect(tokenLine(12000, 456, 0, 3)).toBe('Σ in 12.0k · out 456 tokens');
    expect(tokenLine(500, 0, 1, 2)).toBe('Σ in 500 · out 0 tokens');
  });

  test('tokenLine: 耗时 rides along and carries (same format as the heartbeat)', () => {
    expect(tokenLine(12000, 456, 0, 3, 45)).toBe('Σ in 12.0k · out 456 tokens · 耗时 45s');
    expect(tokenLine(12000, 456, 0, 3, 184)).toBe('Σ in 12.0k · out 456 tokens · 耗时 3m 4s');
    expect(tokenLine(0, 0, 2, 2, 3972)).toBe('Σ ? tokens · 耗时 1h 6m');
    // 未传(旧调用方)不加尾巴
    expect(tokenLine(500, 0, 1, 2)).toBe('Σ in 500 · out 0 tokens');
  });

  test('formatClock: 本地时间 YYYY-MM-DD HH:mm:ss,补零到位', () => {
    // 构造器按本地时间解释 → 断言与测试机时区无关
    expect(formatClock(new Date(2026, 11, 8, 14, 32, 5).getTime())).toBe('2026-12-08 14:32:05');
    expect(formatClock(new Date(2026, 0, 2, 3, 4, 9).getTime())).toBe('2026-01-02 03:04:09');
  });

  test('tokenLine: 完成时刻随行,耗时之后', () => {
    const at = new Date(2026, 11, 8, 14, 32, 5).getTime();
    expect(tokenLine(123700, 7400, 0, 5, 184, at)).toBe(
      'Σ in 123.7k · out 7.4k tokens · 耗时 3m 4s · 完成 2026-12-08 14:32:05',
    );
    expect(tokenLine(0, 0, 2, 2, undefined, at)).toBe('Σ ? tokens · 完成 2026-12-08 14:32:05');
  });
});


describe('static render helpers', () => {
  test('renderCollapsed:summary + "(ctrl+o 展开明细)" 提示;hiddenLines 空则原样', async () => {
    const { renderCollapsed } = await import('./turn-summary.js');
    const hidden = ['\n⚙ read_file a ✓', '\n⚙ bash t ✓', 'extra\nline'];
    const out = renderCollapsed('⚙ 3 tool calls · …', hidden);
    expect(out).toContain('⚙ 3 tool calls · …');
    expect(out).toContain('… +4 lines (ctrl+o 展开明细)');
    expect(renderCollapsed('S', [])).toBe('S');
  });
});
