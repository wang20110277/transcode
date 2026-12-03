/**
 * Paste tokenization for the REPL: a paste over the threshold never lands in
 * the input box as a wall — the box gets a compact token like
 * `[Pasted text #7 +3 lines]` and the full text goes to a process-lifetime
 * content map. On submit `expandPasteTokens` splices the full text back in,
 * so the model receives the original paste. The token form lives on only
 * where compactness matters while composing: the input box, the busy echo,
 * the queue preview, and up-arrow recall; the landed echo and the title
 * read the expanded text (0.23.1).
 *
 * Thresholds live here and only here. A token is PLAIN TEXT: backspacing
 * part of it breaks it, and a broken or unknown-id token is sent through
 * verbatim — never a crash, never a silent swallow.
 */

import { insertTextAtCursor } from './input-edit.js';

export const PASTE_CHAR_THRESHOLD = 800;
export const PASTE_LINE_THRESHOLD = 2;

/**
 * Landed-echo display cap: anything longer than this renders as head +
 * `… +N lines …` + tail instead of the full text. Display-only — the model
 * message and the session file keep the full text.
 */
export const ECHO_MAX_DISPLAY_CHARS = 10_000;
export const ECHO_HEAD_CHARS = 2_500;
export const ECHO_TAIL_CHARS = 2_500;

/** Cap a landed input echo at the display budget. */
export function truncateEchoDisplay(text: string): string {
  if (text.length <= ECHO_MAX_DISPLAY_CHARS) return text;
  const head = text.slice(0, ECHO_HEAD_CHARS);
  const tail = text.slice(-ECHO_TAIL_CHARS);
  const hidden = text.slice(ECHO_HEAD_CHARS, -ECHO_TAIL_CHARS);
  const hiddenNewlines = (hidden.match(/\n/g) ?? []).length;
  return `${head}\n… +${hiddenNewlines} lines …\n${tail}`;
}

/** Tokenize decision: null = below threshold, insert the blob as-is. */
export function tokenizePaste(blob: string, id: number): { token: string; content: string } | null {
  const newlines = (blob.match(/\n/g) ?? []).length;
  if (blob.length <= PASTE_CHAR_THRESHOLD && newlines <= PASTE_LINE_THRESHOLD) return null;
  const suffix = newlines > 0 ? ` +${newlines} lines` : '';
  return { token: `[Pasted text #${id}${suffix}]`, content: blob };
}

const TOKEN_RE = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g;

/** All token occurrences in `text`, with their match intervals. */
export function parsePasteTokens(text: string): Array<{ id: number; start: number; end: number }> {
  const matches: Array<{ id: number; start: number; end: number }> = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    matches.push({ id: Number(m[1]), start: m.index, end: m.index + m[0].length });
  }
  return matches;
}

/**
 * Expand tokens whose id exists in `contents` to their full text. One pass
 * over the ORIGINAL text (spliced content is never re-parsed, so pasted-in
 * token lookalikes stay literal), reverse order so earlier offsets survive
 * later replacements. `consumed` lists expanded ids in occurrence order.
 * No caller prunes (0.23.1: the map lives for the whole process so a
 * recalled token can be resubmitted and expand again).
 */
export function expandPasteTokens(text: string, contents: Map<number, string>): { text: string; consumed: number[] } {
  const matches = parsePasteTokens(text);
  const consumed: number[] = [];
  let expanded = text;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    const content = contents.get(m.id);
    if (content === undefined) continue;
    expanded = expanded.slice(0, m.start) + content + expanded.slice(m.end);
    consumed.unshift(m.id);
  }
  return { text: expanded, consumed };
}

/**
 * The paste entry decision: what the input box and cursor become, and what
 * (if anything) must be stored for submit-time expansion. Composes
 * `tokenizePaste` with the plain insert so the REPL branch stays three lines.
 */
export function applyPaste(
  blob: string,
  text: string,
  cursor: number,
  nextId: number,
): { text: string; cursor: number; stored: { id: number; content: string } | null } {
  const tokenized = tokenizePaste(blob, nextId);
  const edit = insertTextAtCursor(text, cursor, tokenized ? tokenized.token : blob);
  return {
    text: edit.text,
    cursor: edit.cursor,
    stored: tokenized ? { id: nextId, content: tokenized.content } : null,
  };
}
