/**
 * Quote-aware splitting for submitted slash-command lines (#36): plain
 * whitespace splits exactly like the old `split(/\s+/)`; a '…'/"…" run
 * groups into ONE argument so paths with spaces reach commands like
 * `/skills install` intact. Quotes are stripped. Lenient by design: an
 * unterminated quote takes the rest of the line as one argument (a stray
 * quote must not swallow the command), and quotes mid-word (don"t) are
 * kept literally — only a quote that OPENS a token groups.
 */

/** Split a command line into [name, ...args] with quote grouping. */
export function splitCommandArgs(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;

  const push = () => {
    if (tokenStarted) {
      parts.push(current);
      current = '';
      tokenStarted = false;
    }
  };

  for (const ch of line) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Only a quote at a token BOUNDARY opens a group; mid-word quotes
      // stay literal (apostrophes in prose args: don't panic).
      if (!tokenStarted) {
        quote = ch;
        tokenStarted = true; // "" alone is a real (empty) argument
        continue;
      }
      current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  // Unterminated quote: the rest of the line is one argument (lenient).
  push();
  return parts;
}
