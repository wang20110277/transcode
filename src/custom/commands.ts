/**
 * Custom command discovery and expansion (spec: docs/superpowers/specs/2026-11-29-custom-commands-agents-design.md).
 *
 * Flat `.md` files: the file stem is the invocation name. Tier order is
 * family-split — native (user → project) outranks compat (.claude) — with
 * nearest-first walking inside each family (matching skills after the
 * direction fix). Bare-body files (no frontmatter) load with empty fields;
 * namespaced subdirectories are skipped with one stderr line.
 */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { contextAncestors, gitRootOf } from '../agent/context-files.js';
import { isValidSkillName } from '../skills/skills.js';
import { parseSkillFile } from '../skills/frontmatter.js';
import { expandTemplate } from './template.js';

export type CommandSource = 'user' | 'project' | 'compat-user' | 'compat-project';

export interface CustomCommandEntry {
  /** Invocation name = file stem. */
  name: string;
  description: string;
  argumentHint?: string;
  /** Absolute path of the .md file. */
  filePath: string;
  source: CommandSource;
  /** Name of the entry that won this name (shadowed duplicates only). */
  /** Source of the winning same-name entry (#37; was the name itself — always equal to the loser's own, no information). */
  shadowedBy?: string;
}

const DESCRIPTION_FALLBACK_CHARS = 100;

/** User-level native root (env-overridable for tests). */
export function commandsHome(): string {
  return (
    process.env.TRANSCODE_COMMANDS_HOME ??
    path.join(process.env.HOME ?? '~', '.transcode', 'commands')
  );
}

/** User-level compat root: ~/.claude/commands (env-overridable for tests). */
export function claudeCommandsHome(): string {
  return (
    process.env.TRANSCODE_CLAUDE_COMMANDS_HOME ??
    path.join(process.env.HOME ?? '~', '.claude', 'commands')
  );
}

async function loadCommandDir(
  dir: string,
  source: CommandSource,
): Promise<CustomCommandEntry[]> {
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: CustomCommandEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      // Namespaced subdirectories cannot become invocation names (the name
      // rules reject '/'): skip the subtree, say so once.
      process.stderr.write(`[transcode] skipping namespaced command directory: ${path.join(dir, dirent.name)}\n`);
      continue;
    }
    if (!dirent.name.endsWith('.md')) continue;
    // stat (not Dirent/lstat) so symlinked .md files register too.
    try {
      if (!(await fs.stat(path.join(dir, dirent.name))).isFile()) continue;
    } catch {
      continue;
    }
    const name = path.basename(dirent.name, '.md');
    if (!isValidSkillName(name)) {
      process.stderr.write(`[transcode] skipping invalid command file name: ${dirent.name}\n`);
      continue;
    }
    const filePath = path.join(dir, dirent.name);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    // No frontmatter is fine (much of the compat ecosystem is bare-body):
    // empty fields, body is the whole file.
    const parsed = parseSkillFile(raw);
    const fields = parsed?.fields ?? {};
    const body = parsed?.body ?? raw;
    const fallback = (body
      .split('\n')
      .map((line) => line.replace(/^#\s*/, '').trim())
      .find(Boolean) ?? '').slice(0, DESCRIPTION_FALLBACK_CHARS);
    entries.push({
      name,
      description: fields.description?.trim() || fallback,
      ...(fields['argument-hint']?.trim()
        ? { argumentHint: fields['argument-hint'].trim() }
        : {}),
      filePath,
      source,
    });
  }
  return entries;
}

/**
 * All custom commands visible at `cwd`, winner-first per name. Family
 * order: native user → native project (nearest ancestor first) →
 * compat user → compat project (nearest first). Later duplicates of a
 * winning name carry `shadowedBy`.
 */
export async function discoverCustomCommands(cwd: string): Promise<CustomCommandEntry[]> {
  const gitRoot = await gitRootOf(cwd);
  const ancestors = await contextAncestors(cwd, gitRoot); // nearest → root

  const scanDirs: Array<{ dir: string; source: CommandSource }> = [
    { dir: commandsHome(), source: 'user' },
  ];
  for (const dir of ancestors) {
    scanDirs.push({ dir: path.join(dir, '.transcode', 'commands'), source: 'project' });
  }
  scanDirs.push({ dir: claudeCommandsHome(), source: 'compat-user' });
  for (const dir of ancestors) {
    scanDirs.push({ dir: path.join(dir, '.claude', 'commands'), source: 'compat-project' });
  }

  const winners = new Map<string, CustomCommandEntry>();
  const all: CustomCommandEntry[] = [];
  for (const { dir, source } of scanDirs) {
    for (const entry of await loadCommandDir(dir, source)) {
      if (winners.has(entry.name)) {
        all.push({ ...entry, shadowedBy: winners.get(entry.name)!.source }); // #37: 胜者 source(旧值恒等于自身名,无信息量)
      } else {
        winners.set(entry.name, entry);
        all.push(entry);
      }
    }
  }
  return all;
}

/** The expanded prompt: file body read fresh, template rules applied. */
export function expandCustomCommand(entry: CustomCommandEntry, args?: string): string {
  let raw: string;
  try {
    raw = require('node:fs').readFileSync(entry.filePath, 'utf8');
  } catch {
    // #42: discovered-then-deleted — the old silent empty body ran a chat
    // turn on a blank prompt with no trace. Name the vanished file; the
    // REPL call site lands this as a visible ⚠ history entry.
    throw new Error(`命令文件已消失:${entry.filePath}(发现后被删?请重建或清理该条目)`);
  }
  const content = parseSkillFile(raw)?.body ?? raw;
  return expandTemplate(content, args);
}

/** Resolve a user-invocable command by name (winner only). */
export async function resolveCustomCommand(
  cwd: string,
  name: string,
): Promise<CustomCommandEntry | undefined> {
  const entries = await discoverCustomCommands(cwd);
  return entries.find((entry) => entry.name === name && !entry.shadowedBy);
}
