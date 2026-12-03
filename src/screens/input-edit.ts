/**
 * Pure single-line input editing with a cursor column. The REPL's input box
 * keeps the text in a ref (handlers must never read the state mirror — React
 * batches renders) and the cursor right next to it; these functions are the
 * only way both move, so the pair can't drift apart.
 *
 * All indices are UTF-16 code units, matching the previous slice-based
 * editing (emoji surrogate halves are not yet handled grapheme-wise).
 */

/** Cursor column after moving `delta` characters, clamped into the text. */
export function shiftCursor(text: string, cursor: number, delta: number): number {
  return Math.min(text.length, Math.max(0, cursor + delta));
}

/** Inserts `ch` at the cursor; the cursor lands after the inserted character. */
export function insertAtCursor(text: string, cursor: number, ch: string): { text: string; cursor: number } {
  return { text: text.slice(0, cursor) + ch + text.slice(cursor), cursor: cursor + 1 };
}

/**
 * Inserts a whole text blob at the cursor (bracketed paste): newlines in
 * the blob are data — the buffer keeps them and ONE Enter later submits
 * everything as one message. The cursor advances by the blob's UTF-16
 * length, matching the per-character convention above.
 */
export function insertTextAtCursor(text: string, cursor: number, blob: string): { text: string; cursor: number } {
  if (!blob) return { text, cursor };
  return { text: text.slice(0, cursor) + blob + text.slice(cursor), cursor: cursor + blob.length };
}

/**
 * Backspace: removes the character BEFORE the cursor. At column 0 the line
 * is untouched — never the tail, which was the pre-cursor behavior.
 */
export function backspaceAtCursor(text: string, cursor: number): { text: string; cursor: number } {
  if (cursor === 0) return { text, cursor };
  return { text: text.slice(0, cursor - 1) + text.slice(cursor), cursor: cursor - 1 };
}

/** Forward delete: removes the character UNDER the cursor; the column stays. */
export function deleteForwardAtCursor(text: string, cursor: number): { text: string; cursor: number } {
  if (cursor >= text.length) return { text, cursor };
  return { text: text.slice(0, cursor) + text.slice(cursor + 1), cursor };
}

/** Ctrl+U: removes everything before the cursor (the whole line from EOL). */
export function killToStart(text: string, cursor: number): { text: string; cursor: number } {
  return { text: text.slice(cursor), cursor: 0 };
}

/** Ctrl+K: removes the cursor and everything after it. */
export function killToEnd(text: string, cursor: number): { text: string; cursor: number } {
  return { text: text.slice(0, cursor), cursor };
}

/**
 * Ctrl+W (bash unix-word-rubout): removes the word before the cursor plus
 * the whitespace behind that word; the single separator space before it
 * survives ('hello world  ' at EOL → 'hello '). Inside a word it cuts back
 * to that word's start.
 */
export function killWordBack(text: string, cursor: number): { text: string; cursor: number } {
  let start = cursor;
  while (start > 0 && /\s/.test(text[start - 1]!)) start--;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  return { text: text.slice(0, start) + text.slice(cursor), cursor: start };
}

/** One restorable input state (ctrl+z pops these). */
export type InputSnapshot = { text: string; cursor: number };

/**
 * One-line preview of a queued prompt for the live region: whitespace runs
 * collapse to single spaces and the text is cut to `budget` display
 * columns (CJK counts double) with a trailing ellipsis. The queue itself
 * keeps and submits the original text untouched — a wall of wrapped
 * duplicates otherwise floods the frame when multi-line text is pasted.
 */
export function queuePreview(text: string, budget = 48): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  let out = '';
  let width = 0;
  for (const ch of flat) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (width + w > budget - 1) return out + '…';
    out += ch;
    width += w;
  }
  return out;
}
