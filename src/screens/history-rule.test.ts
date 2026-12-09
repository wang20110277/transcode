import { describe, expect, test } from 'bun:test';
import { historyRule } from './history-rule.js';

describe('historyRule', () => {
  test('fills the terminal width minus a small margin', () => {
    expect(historyRule(80)).toHaveLength(78);
    expect(historyRule(120)).toHaveLength(118);
  });

  test('is pure ASCII: ambiguous-width terminals cannot wrap it', () => {
    // ─ (U+2500) is East-Asian Ambiguous: CJK-locale terminals render it
    // two cells wide while Ink counts one. A full-width rule then wraps to
    // two physical rows, Ink's eraseLines under-counts, and the busy-echo
    // block leaves residue — the "input echo printed twice" bug (2026-12-09).
    // ASCII is one cell everywhere, so the rule can never wrap (Windows/CJK
    // compatibility rule: width-aligned output must be ASCII).
    const rule = historyRule(80);
    for (const ch of rule) {
      expect(ch.charCodeAt(0)).toBeLessThanOrEqual(0x7f);
    }
    expect(rule.startsWith('-')).toBe(true);
  });

  test('never collapses on narrow terminals', () => {
    expect(historyRule(20)).toHaveLength(18);
    expect(historyRule(4).length).toBeGreaterThanOrEqual(10); // clamped floor
    expect(historyRule(0).length).toBeGreaterThanOrEqual(10);
  });
});
