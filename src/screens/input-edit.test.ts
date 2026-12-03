import { describe, expect, test } from 'bun:test';
import {
  backspaceAtCursor,
  deleteForwardAtCursor,
  insertAtCursor,
  insertTextAtCursor,
  killToEnd,
  killToStart,
  killWordBack,
  queuePreview,
  shiftCursor,
} from './input-edit.js';

describe('shiftCursor', () => {
  test('moves within the text and clamps at both ends', () => {
    expect(shiftCursor('abc', 1, -1)).toBe(0);
    expect(shiftCursor('abc', 1, 1)).toBe(2);
    expect(shiftCursor('abc', 1, -5)).toBe(0);
    expect(shiftCursor('abc', 2, 5)).toBe(3);
    expect(shiftCursor('', 0, -1)).toBe(0);
  });
});

describe('insertAtCursor', () => {
  test('inserts in the middle and moves the cursor past the new char', () => {
    expect(insertAtCursor('abc', 1, 'X')).toEqual({ text: 'aXbc', cursor: 2 });
  });

  test('inserts at both ends', () => {
    expect(insertAtCursor('abc', 0, 'X')).toEqual({ text: 'Xabc', cursor: 1 });
    expect(insertAtCursor('abc', 3, 'X')).toEqual({ text: 'abcX', cursor: 4 });
  });
});

describe('insertTextAtCursor (粘贴整体插入)', () => {
  test('插入多行文本,光标落在插入文本之后(内部换行保留)', () => {
    expect(insertTextAtCursor('ab', 1, 'x\ny')).toEqual({ text: 'ax\nyb', cursor: 4 });
  });

  test('插入位置在两端', () => {
    expect(insertTextAtCursor('ab', 0, 'X')).toEqual({ text: 'Xab', cursor: 1 });
    expect(insertTextAtCursor('ab', 2, 'X')).toEqual({ text: 'abX', cursor: 3 });
  });

  test('光标按 UTF-16 码元推进,与逐字符插入的约定一致', () => {
    // 👋 是一个码点两个码元:cursor 1 -> 3
    expect(insertTextAtCursor('ab', 1, '👋')).toEqual({ text: 'a👋b', cursor: 3 });
  });

  test('空串是无操作', () => {
    expect(insertTextAtCursor('abc', 2, '')).toEqual({ text: 'abc', cursor: 2 });
  });
});

describe('backspaceAtCursor', () => {
  test('removes the character before the cursor', () => {
    expect(backspaceAtCursor('abc', 2)).toEqual({ text: 'ac', cursor: 1 });
  });

  test('at column 0 nothing is deleted (not the tail!)', () => {
    expect(backspaceAtCursor('abc', 0)).toEqual({ text: 'abc', cursor: 0 });
  });
});

describe('deleteForwardAtCursor', () => {
  test('removes the character under the cursor, cursor stays', () => {
    expect(deleteForwardAtCursor('abc', 1)).toEqual({ text: 'ac', cursor: 1 });
  });

  test('at the end nothing is deleted', () => {
    expect(deleteForwardAtCursor('abc', 3)).toEqual({ text: 'abc', cursor: 3 });
  });
});

describe('killToStart (ctrl+u)', () => {
  test('removes everything before the cursor', () => {
    expect(killToStart('hello', 3)).toEqual({ text: 'lo', cursor: 0 });
  });

  test('with the cursor at the end the whole line goes', () => {
    expect(killToStart('hello', 5)).toEqual({ text: '', cursor: 0 });
  });

  test('at column 0 nothing changes', () => {
    expect(killToStart('hello', 0)).toEqual({ text: 'hello', cursor: 0 });
  });
});

describe('killToEnd (ctrl+k)', () => {
  test('removes the cursor and everything after it', () => {
    expect(killToEnd('hello', 2)).toEqual({ text: 'he', cursor: 2 });
  });

  test('at the end nothing changes', () => {
    expect(killToEnd('hello', 5)).toEqual({ text: 'hello', cursor: 5 });
  });
});

describe('killWordBack (ctrl+w)', () => {
  test('removes the word before the cursor and its trailing spaces', () => {
    // bash unix-word-rubout semantics: the word AND the whitespace after
    // the previous word's end are killed together, one separator survives.
    expect(killWordBack('hello world foo', 15)).toEqual({ text: 'hello world ', cursor: 12 });
    expect(killWordBack('hello world  ', 13)).toEqual({ text: 'hello ', cursor: 6 });
  });

  test('removes a lone word to the beginning', () => {
    expect(killWordBack('abc', 3)).toEqual({ text: '', cursor: 0 });
  });

  test('inside a word removes back to its start', () => {
    expect(killWordBack('hello', 3)).toEqual({ text: 'lo', cursor: 0 });
  });
});

describe('queuePreview', () => {
  test('short text passes through with whitespace runs collapsed', () => {
    expect(queuePreview('hello world')).toBe('hello world');
    expect(queuePreview('  ch     都清零  ')).toBe('ch 都清零');
  });

  test('long text is cut to the display-width budget plus an ellipsis', () => {
    const preview = queuePreview('a'.repeat(200));
    expect(preview.endsWith('…')).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(48);
    expect(preview.startsWith('aaaa')).toBe(true);
  });

  test('CJK characters count double width', () => {
    const preview = queuePreview('你'.repeat(100));
    expect(preview.endsWith('…')).toBe(true);
    expect([...preview].length).toBeLessThanOrEqual(24 + 1);
  });

  test('empty input renders as an empty preview', () => {
    expect(queuePreview('')).toBe('');
  });
});
