/**
 * Pure helpers for the /mode argument-completion popup. Rendering/keys live
 * in REPL.tsx (mirroring the /cd, @-mention and slash-command popups); these
 * are the testable parts. Candidates are the four permission modes in
 * shift+tab order — a constant, so unlike /cd there is nothing to load:
 * the fragment filters live and the popup derives synchronously. The popup
 * is the touch-keyboard path to mode switching: Termux's default extra-keys
 * row has TAB and arrows but no SHIFT, so shift+tab cycling is unreachable
 * there — `/mode` + this popup + Enter needs no modifier key at all.
 */
import { PERMISSION_MODES, type PermissionMode } from '../agent/permission.js';

/** What `/mode <token>` is asking to complete: the fragment being typed. */
export interface ModeArgQuery {
  /** The mode-name fragment after `/mode ` ('' right after the space). */
  frag: string;
}

/** One candidate row: the mode name, its one-line hint, current marker. */
export interface ModeCandidate {
  name: PermissionMode;
  hint: string;
  current: boolean;
}

/** One-line hints, aligned with the ACP.md permission-mode table's wording. */
const MODE_HINTS: Record<PermissionMode, string> = {
  auto: '全部自动允许(开机默认)',
  readonly: '只读;变更被拒',
  ask: '变更前逐次确认',
  plan: '只读;产出编号方案(PLAN READY)',
};

/**
 * Extracts the completion query from the input line. Only `/mode <token>`
 * qualifies (a space after the command is required, matching how a bare
 * `/mode` is exact-match command input — it shows usage, no popup); a token
 * with a space in it (more than one argument) returns null. Everything
 * else — other commands, free text, `/mode` alone — returns null.
 */
export function modeArgQuery(input: string): ModeArgQuery | null {
  const match = /^\/mode\s+(\S*)$/.exec(input);
  return match ? { frag: match[1] ?? '' } : null;
}

/**
 * Candidate rows for the current fragment, in shift+tab order; `current`
 * marks the active mode so the popup doubles as a "where am I" readout.
 * A lone exact match suppresses the popup so Enter submits the typed mode
 * instead of "completing" it — same rule as the slash-command and /cd
 * popups for a fully typed name.
 */
export function filterModeNames(current: PermissionMode, frag: string): ModeCandidate[] {
  const matches = PERMISSION_MODES.filter(name => name.startsWith(frag)).map(name => ({
    name,
    hint: MODE_HINTS[name],
    current: name === current,
  }));
  if (matches.length === 1 && frag !== '' && matches[0].name === frag) return [];
  return matches;
}

/** Replaces the trailing fragment with the picked candidate. */
export function applyModeCompletion(input: string, frag: string, candidate: string): string {
  if (!/^\/mode\s+\S*$/.test(input)) return input;
  const kept = frag === '' ? input : input.slice(0, input.length - frag.length);
  return `${kept}${candidate}`;
}
