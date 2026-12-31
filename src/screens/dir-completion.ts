/**
 * Pure helpers for the /cd directory-completion popup. Rendering/keys live
 * in REPL.tsx (mirroring the @-mention and slash-command popups); these are
 * the testable parts. Candidates are DIRECTORIES only — cd targets — one
 * readdir level below the typed path's parent, re-queried per keystroke
 * (unlike the @-mention's whole-workspace walk, one level is cheap).
 */
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { SshConnection } from '../remote/ssh.js';

/** What `/cd <token>` is asking to complete: the parent prefix + fragment. */
export interface CdArgQuery {
  /** Everything the user typed before the final segment, verbatim ('', '~/', '../', 'a/b/'). */
  dirPrefix: string;
  /** The final path segment being typed ('' right after a separator). */
  frag: string;
}

/**
 * Extracts the completion query from the input line. Only `/cd <token>`
 * qualifies (a space after the command is required, matching how a bare
 * `/cd` is exact-match command input, not path input); everything else —
 * other commands, free text, `/cd` alone — returns null.
 */
export function cdArgQuery(input: string, remote = false): CdArgQuery | null {
  const match = /^\/cd\s+(.*)$/.exec(input);
  if (!match) return null;
  const token = match[1]!;
  const cut = Math.max(token.lastIndexOf('/'), remote ? -1 : token.lastIndexOf('\\')) + 1;
  return { dirPrefix: token.slice(0, cut), frag: token.slice(cut) };
}

/**
 * Subdirectory names (with a trailing separator, sorted) directly below
 * `dirPrefix`, resolved against `cwd` after `~` expansion. Hidden entries
 * are included here; filterDirNames decides their visibility. Unreadable
 * or missing directories yield an empty list — completion never errors.
 */
export async function loadSubdirs(
  dirPrefix: string,
  cwd: string,
  home: string = homedir(),
): Promise<string[]> {
  const expanded = dirPrefix === '~' || dirPrefix.startsWith('~/') || dirPrefix.startsWith('~\\')
    ? path.join(home, dirPrefix.slice(1))
    : dirPrefix;
  const base = path.resolve(cwd, expanded === '' ? '.' : expanded);
  try {
    const entries = await fs.readdir(base, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${entry.name}/`)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** SFTP only: a failed remote lookup must never suggest local directories. */
export async function loadRemoteSubdirs(
  dirPrefix: string,
  connection: Pick<SshConnection, 'resolvePath' | 'readdir'>,
): Promise<string[]> {
  try {
    const entries = await connection.readdir(await connection.resolvePath(dirPrefix || '.'));
    return entries
      .filter(({ name, isDirectory }) => isDirectory && name !== '.' && name !== '..' && !/[/\x00-\x1f\x7f]/.test(name))
      .map(({ name }) => `${name}/`)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Candidate visibility for the current fragment: prefix match, and hidden
 * directories only while the fragment itself starts with a dot (terminal
 * cd completion semantics). A lone exact match suppresses the popup so
 * Enter submits the typed path instead of "completing" it — same rule as
 * the slash-command popup for a fully typed command name.
 */
export function filterDirNames(names: readonly string[], frag: string): string[] {
  const matches = names.filter((name) => {
    if (name.startsWith('.') && !frag.startsWith('.')) return false;
    return name.startsWith(frag);
  });
  if (matches.length === 1 && frag !== '' && matches[0] === `${frag}/`) return [];
  return matches;
}

/** Replaces the trailing fragment with the picked candidate; the verbatim prefix (~, ../) survives. */
export function applyDirCompletion(input: string, frag: string, candidate: string): string {
  if (!/^\/cd\s+/.test(input)) return input;
  const kept = frag === '' ? input : input.slice(0, input.length - frag.length);
  return `${kept}${candidate}`;
}
