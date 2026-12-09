/** Minimum rule length so narrow terminals still show a visible divider. */
const MIN_RULE = 10;
/** Right margin so the rule never wraps onto the next line. */
const MARGIN = 2;
/** The rule character: plain ASCII hyphen, one cell in every terminal. */
const RULE_CHAR = '-';

/**
 * The horizontal rule drawn around a user question in the chat history.
 *
 * MUST stay pure ASCII (never ─/box-drawing): the rule fills the width, and
 * U+2500 is East-Asian Ambiguous — CJK-locale terminals render it two cells
 * wide while Ink counts one. The rule then wraps to two physical rows,
 * Ink's eraseLines under-counts, and the busy-echo block leaves residue:
 * the input echo appears twice (2026-12-09). A hyphen is one cell everywhere,
 * so the rule can never wrap and the erase accounting stays exact.
 */
export function historyRule(columns: number): string {
  return RULE_CHAR.repeat(Math.max(MIN_RULE, columns - MARGIN));
}
