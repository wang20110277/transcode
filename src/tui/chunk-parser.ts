/**
 * Bracketed-paste-aware stdin chunk parser (DECSET 2004).
 *
 * Terminals that support bracketed paste wrap pasted text in
 * \x1b[200~ … \x1b[201~ so a paste is distinguishable from keystrokes —
 * every \r inside the markers is DATA, not Enter. Without this split a
 * pasted multi-line message fires one Enter per line, and each line
 * became its own queued prompt, i.e. its own conversation turn.
 *
 * The parser is a state machine over feed(chunk):
 *  - key mode: text before a start marker is split into discrete keys
 *    exactly like splitKeys below (one escape sequence or one character
 *    per key, DEL normalized to BS). A trailing partial sequence that
 *    could still grow into the start marker is HELD for the next chunk;
 *    a lone \x1b is never held — Escape must stay immediate.
 *  - paste mode: text before the end marker is paste payload kept
 *    verbatim (ESC sequences and \x7f inside are literal text, not keys);
 *    CR/CRLF normalize to \n. A trailing partial end-marker is held too.
 *    One paste > one chunk arrives as SEVERAL sequential paste events
 *    (streamed fragments) — consumers must concatenate, not treat each
 *    event as a complete paste (#56: dedup/accounting per event is wrong).
 *
 * A terminal without bracketed-paste support (Windows conhost — the
 * classic PowerShell 5 console) sends no markers: a multi-line paste
 * arrives as keystrokes with one \r per line. The bare-paste heuristic
 * (looksLikeBarePaste) rescues that — a chunk whose CR/LF is followed by
 * more content is treated as one paste payload. Only chunks with no
 * internal newline ('hi\r', '\r\r') stay keystrokes, so typing and
 * Enter-submits are unaffected.
 */

/** One parsed stdin event: discrete keys, or one bracketed-paste FRAGMENT
 *  — a large paste streams as several sequential paste events to join. */
export type ChunkEvent =
  | { type: 'keys'; keys: string[] }
  | { type: 'paste'; text: string };

const START_MARKER = '\x1b[200~';
const END_MARKER = '\x1b[201~';

/**
 * Split a stdin burst into discrete keys: one escape sequence per key
 * (with any trailing plain characters re-queued — a glued "\x1b[Ax\r"
 * must NOT swallow the x and the Enter), one character otherwise.
 *
 * DEL is normalized to BS on the way through: Ink's parse-keypress names
 * both \x7f (the Mac delete key, i.e. backspace) and \x1b[3~ (fn+delete,
 * forward delete) 'delete', and useInput zeroes `ch` for both — they are
 * indistinguishable at the handler. \x1b\b is what Ink names 'backspace'
 * with meta, so the two semantics stay separable downstream.
 */
export function splitKeys(chunk: string): string[] {
  if (!chunk) return [];
  const raw = rawSplitKeys(chunk);
  return raw.map(key => (key === '\x7f' ? '\b' : key === '\x1b\x7f' ? '\x1b\b' : key));
}

function rawSplitKeys(chunk: string): string[] {
  // Walk the whole burst left to right (#54): the runtime merges rapid
  // keypresses into one chunk ("\x1b[A\x1b[B" for two arrow taps), so
  // EVERY escape sequence must be carved out whole — mid-chunk sequences
  // too, not just the leading one — and lone characters stand alone.
  const keys: string[] = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk.charCodeAt(i) !== 0x1b) {
      // One KEY is one CHARACTER, not one code unit: a surrogate pair is a
      // single astral char and stays whole (review Minor #1 — the rewrite
      // briefly split pairs; the pre-rewrite [...chunk] iterated code
      // points and did not). A lone half (malformed input) goes out alone.
      const code = chunk.charCodeAt(i);
      const next = chunk.charCodeAt(i + 1);
      if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        keys.push(chunk.slice(i, i + 2));
        i += 2;
      } else {
        keys.push(chunk[i]!);
        i++;
      }
      continue;
    }
    // Escape sequence: lone ESC, ESC+single char, or CSI/SS3 ending at
    // the first letter/~ (parameter bytes 0x30-0x3F, intermediates
    // 0x20-0x2F). Lone ESC, or ESC+char (terminals send Alt-modified
    // keys this way — keep as one key). CSI/SS3 end at the first letter/~.
    let end = i + 2;
    if (chunk[i + 1] === '[' || chunk[i + 1] === 'O') {
      while (end < chunk.length && !/[a-zA-Z~]/.test(chunk[end]!)) end++;
      end = Math.min(end + 1, chunk.length);
    }
    keys.push(chunk.slice(i, end));
    i = end;
  }
  return keys;
}

/**
 * Longest k in [min, marker.length) where buf ends on marker's k-prefix —
 * the tail that might still grow into the marker and must be held back.
 */
function heldSuffixLen(buf: string, marker: string, min: number): number {
  for (let k = Math.min(marker.length - 1, buf.length); k >= min; k--) {
    if (buf.endsWith(marker.slice(0, k))) return k;
  }
  return 0;
}

/** CR/CRLF → \n: the terminal sends \r for pasted newlines. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Bare-paste heuristic (terminals without DECSET 2004): true iff the chunk
 * contains a CR/LF with content after it — i.e. after stripping the
 * trailing newline run, a newline remains somewhere. 'hi\r' (typed Enter
 * glued to a word) and '\r\r' (double-Enter merged) both stay keystrokes.
 */
function looksLikeBarePaste(body: string): boolean {
  return /[\r\n]/.test(body.replace(/[\r\n]+$/, ''));
}

export class ChunkParser {
  /** Held tail from the previous chunk: an unfinished marker prefix. */
  private hold = '';
  private pasting = false;

  feed(chunk: string): ChunkEvent[] {
    const events: ChunkEvent[] = [];
    let buf = this.hold + chunk;
    this.hold = '';
    while (buf) {
      if (!this.pasting) {
        const start = buf.indexOf(START_MARKER);
        if (start >= 0) {
          this.emitKeys(events, buf.slice(0, start));
          this.pasting = true;
          buf = buf.slice(start + START_MARKER.length);
          continue;
        }
        // Only prefixes from '\x1b[' on are held: a lone trailing \x1b is
        // the Escape key and must go out immediately. The hold is computed
        // BEFORE the bare-paste heuristic so a split start-marker prefix
        // ('ab\r' + '\x1b[20') keeps its keys-and-hold routing — the
        // heuristic must never swallow a marker half.
        const held = heldSuffixLen(buf, START_MARKER, 2);
        const body = buf.slice(0, buf.length - held);
        this.hold = held ? buf.slice(buf.length - held) : '';
        // Bare-paste heuristic: a terminal without DECSET 2004 (Windows
        // conhost, the classic PowerShell 5 console) sends a multi-line
        // paste as keystrokes with one \r per line — every line then fired
        // its own Enter, i.e. its own submitted prompt. A CR/LF followed
        // by more content in the SAME chunk cannot be typing: a human
        // cannot type past an Enter inside one coalesced read. Cost
        // (accepted): a stall-coalesced "word⏎word" burst is misread as
        // paste — that Enter becomes a newline instead of a submit;
        // recoverable, and rarer than the bug it fixes. Trailing newlines
        // alone never trigger ('hi\r' stays keys — Enter must submit), and
        // all-newline chunks ('\r\r' double-Enter) stay keys too.
        if (looksLikeBarePaste(body)) this.emitPaste(events, body);
        else this.emitKeys(events, body);
        buf = '';
      } else {
        const end = buf.indexOf(END_MARKER);
        if (end >= 0) {
          this.emitPaste(events, buf.slice(0, end));
          this.pasting = false;
          buf = buf.slice(end + END_MARKER.length);
          continue;
        }
        // Hold two kinds of undecided tail: a possible end-marker prefix
        // (inside a paste even a lone \x1b might start it), and a lone \r —
        // it may be the first half of a CRLF split across chunks; emitting
        // it now would normalize it to \n and then the \n of the next chunk
        // would add a SECOND newline, silently altering the payload.
        const held = Math.max(heldSuffixLen(buf, END_MARKER, 1), buf.endsWith('\r') ? 1 : 0);
        this.hold = held ? buf.slice(buf.length - held) : '';
        this.emitPaste(events, buf.slice(0, buf.length - held));
        buf = '';
      }
    }
    return events;
  }

  private emitKeys(events: ChunkEvent[], text: string): void {
    if (!text) return;
    events.push({ type: 'keys', keys: splitKeys(text) });
  }

  private emitPaste(events: ChunkEvent[], text: string): void {
    const normalized = normalizeNewlines(text);
    if (!normalized) return;
    events.push({ type: 'paste', text: normalized });
  }
}
