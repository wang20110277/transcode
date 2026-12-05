import { describe, expect, test } from 'bun:test';
import {
  PASTE_CHAR_THRESHOLD, PASTE_LINE_THRESHOLD,
  tokenizePaste, parsePasteTokens, expandPasteTokens, applyPaste,
  truncateEchoDisplay, ECHO_MAX_DISPLAY_CHARS,
} from './paste-token.js';

describe('tokenizePaste', () => {
  test('阈值以下返回 null(≤3 行小段原样进框)', () => {
    expect(PASTE_CHAR_THRESHOLD).toBe(800);
    expect(PASTE_LINE_THRESHOLD).toBe(2);
    expect(tokenizePaste('a\nb\nc', 1)).toBeNull(); // 2 换行
    expect(tokenizePaste('短文本', 1)).toBeNull();
  });
  test('换行 >2 触发;+N 记换行数;content 为原文', () => {
    const r = tokenizePaste('a\nb\nc\nd', 7); // 3 换行
    expect(r?.token).toBe('[Pasted text #7 +3 lines]');
    expect(r?.content).toBe('a\nb\nc\nd');
  });
  test('单行超 800 字符触发,无行数后缀', () => {
    expect(tokenizePaste('x'.repeat(800), 1)).toBeNull();
    expect(tokenizePaste('x'.repeat(801), 3)?.token).toBe('[Pasted text #3]');
  });
});

describe('parsePasteTokens', () => {
  test('匹配两种形态并报偏移', () => {
    const ms = parsePasteTokens('a [Pasted text #3] b [Pasted text #12 +5 lines] c');
    expect(ms.map(m => m.id)).toEqual([3, 12]);
    expect(ms[0]!.start).toBe(2);
    expect(ms[0]!.end).toBe(18);
  });
});

describe('expandPasteTokens', () => {
  test('单 token 展开 + consumed', () => {
    const contents = new Map([[1, 'FULL\nCONTENT']]);
    const r = expandPasteTokens('看这个 [Pasted text #1 +1 lines] 谢谢', contents);
    expect(r.text).toBe('看这个 FULL\nCONTENT 谢谢');
    expect(r.consumed).toEqual([1]);
  });
  test('多 token 倒序拼接,文本夹中间', () => {
    const contents = new Map([[1, 'A'], [2, 'B']]);
    const r = expandPasteTokens('x [Pasted text #1] y [Pasted text #2 +9 lines] z', contents);
    expect(r.text).toBe('x A y B z');
    expect(r.consumed).toEqual([1, 2]);
  });
  test('未知 id 原样保留,不进 consumed', () => {
    const r = expandPasteTokens('[Pasted text #9 +2 lines]', new Map());
    expect(r.text).toBe('[Pasted text #9 +2 lines]');
    expect(r.consumed).toEqual([]);
  });
  test('不递归:内容含形似 token 的字串只当文本', () => {
    const contents = new Map([[1, 'pre [Pasted text #2 +0 lines] post']]);
    const r = expandPasteTokens('[Pasted text #1]', contents);
    expect(r.text).toBe('pre [Pasted text #2 +0 lines] post');
  });
  test('残缺 token(退格改坏)原样保留', () => {
    const contents = new Map([[1, 'FULL']]);
    const r = expandPasteTokens('[Pasted text #1 +2 line', contents);
    expect(r.text).toBe('[Pasted text #1 +2 line');
    expect(r.consumed).toEqual([]);
  });
  test('无 token 时原样返回,consumed 为空', () => {
    const r = expandPasteTokens('普通消息', new Map());
    expect(r.text).toBe('普通消息');
    expect(r.consumed).toEqual([]);
  });
});

describe('applyPaste', () => {
  test('大段粘贴:框内得 token,全文进 stored,光标在插入尾部', () => {
    const blob = 'l1\nl2\nl3\nl4';
    const r = applyPaste(blob, '前缀 ', 3, 1);
    expect(r.text).toBe('前缀 [Pasted text #1 +3 lines]');
    expect(r.cursor).toBe(r.text.length);
    expect(r.stored).toEqual({ id: 1, content: blob });
  });
  test('小段粘贴:原样插入,stored 为 null,id 不消耗', () => {
    const r = applyPaste('a\nb', 'x', 1, 5);
    expect(r.text).toBe('xa\nb');
    expect(r.stored).toBeNull();
  });
  test('空 blob:不变更', () => {
    const r = applyPaste('', 'x', 1, 1);
    expect(r.text).toBe('x');
    expect(r.stored).toBeNull();
  });
});

describe('truncateEchoDisplay', () => {
  test('阈值以内原样返回(含恰 10k 边界)', () => {
    expect(ECHO_MAX_DISPLAY_CHARS).toBe(10_000);
    expect(truncateEchoDisplay('短输入')).toBe('短输入');
    expect(truncateEchoDisplay('x'.repeat(10_000))).toBe('x'.repeat(10_000));
  });
  test('超 10k 截头尾 2500,中段折叠为 … +N lines …(N 记被折叠段的换行数)', () => {
    const head = 'h'.repeat(2500);
    const tail = 't'.repeat(2500);
    const middle = 'm\n'.repeat(3000); // 3000 换行
    const r = truncateEchoDisplay(head + middle + tail);
    expect(r.startsWith(head)).toBe(true);
    expect(r.endsWith(tail)).toBe(true);
    expect(r).toContain('… +3000 lines …');
    expect(r.length).toBeLessThan(10_000);
  });
  test('被折叠段无换行时记 +0 lines', () => {
    const r = truncateEchoDisplay('a'.repeat(10_501));
    expect(r).toContain('… +0 lines …');
  });
  test('#62 切界不劈代理对:头尾边界处的 astral 字符保持完整(不产生孤立代理项)', () => {
    const pair = '𝐀'; // U+1D400 — one astral char, two UTF-16 units
    // Head cut lands at unit 2500; a pair at units 2499/2500 straddles it.
    const prefix = 'x'.repeat(2499) + pair;
    // Total 15002 units; the tail cut (15002-2500=12502) straddles a pair
    // placed at units 12501/12502.
    const text = prefix + 'y'.repeat(10_000) + pair + 'z'.repeat(2499);
    expect(text.length).toBe(15_002);
    const r = truncateEchoDisplay(text);
    const headPart = r.slice(0, r.indexOf('\n… +'));
    const tailPart = r.slice(r.lastIndexOf('…\n') + 2);
    // A lone high surrogate at the head seam / lone low at the tail seam
    // renders U+FFFD at the join — the cut must step off the pair.
    expect(/[\uD800-\uDBFF]$/.test(headPart)).toBe(false);
    expect(/^[\uDC00-\uDFFF]/.test(tailPart)).toBe(false);
    // The straddling chars moved into the folded middle, whole.
    expect(headPart).toBe('x'.repeat(2499));
    expect(tailPart).toBe('z'.repeat(2499));
    expect(r).toContain('… +0 lines …');
  });
});
