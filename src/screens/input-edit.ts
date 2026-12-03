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
