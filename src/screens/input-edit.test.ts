import { describe, expect, test } from 'bun:test';
import {
  backspaceAtCursor,
  deleteForwardAtCursor,
  insertAtCursor,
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
