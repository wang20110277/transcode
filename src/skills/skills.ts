/**
 * Skill discovery and expansion (spec: docs/superpowers/specs/2026-11-29-skills-design.md).
 *
 * Directory-form skills (<name>/SKILL.md) are scanned bundled → user →
 * project → compat (.claude/.agents), first match wins by name and later
 * duplicates are reported as shadowed. Expansion prepends the base-dir
 * header and substitutes ${SKILL_DIR}/$ARGUMENTS/$1..$N — the body rides
 * the tool-result channel, never the system prompt.
 */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { contextAncestors, gitRootOf } from '../agent/context-files.js';
import { parseSkillFile } from './frontmatter.js';
import { bundledSkills } from './bundled.js';

export type SkillSource = 'bundled' | 'user' | 'project' | 'compat';

export interface SkillEntry {
  /** Invocation name = directory name. */
  name: string;
  displayName: string;
  description: string;
  whenToUse?: string;
  argumentHint?: string;
  userInvocable: boolean;
  modelInvocable: boolean;
  baseDir: string;
  source: SkillSource;
  /** Name of the entry that won this name (shadowed duplicates only). */
  shadowedBy?: string;
}

const BODY_MAX_CHARS = 16_000;
const DESCRIPTION_FALLBACK_CHARS = 100;

/** Invocation-name rules: non-empty, single token, no separators, not reserved. */
export function isValidSkillName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed === 'skills') return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  if (/\s/.test(trimmed)) return false;
  return true;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const lowered = value.trim().toLowerCase();
  if (lowered === 'true' || lowered === 'yes' || lowered === '1') return true;
  if (lowered === 'false' || lowered === 'no' || lowered === '0') return false;
  return fallback;
}

/** Scan one skills directory (shared with the bundled registry). */
export async function loadSkillDir(dir: string, source: SkillSource): Promise<SkillEntry[]> {
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  // stat (not Dirent) so symlinked skill directories register too (M2) —
  // the dotfiles-repo layout symlinks ~/.transcode/skills into place.
  const names: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) {
      try {
        if (!(await fs.stat(path.join(dir, dirent.name))).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    names.push(dirent.name);
  }
  const entries: SkillEntry[] = [];
  for (const name of names.sort()) {
    if (!isValidSkillName(name)) {
      process.stderr.write(`[transcode] skipping invalid skill directory name: ${name}\n`);
      continue;
    }
    const baseDir = path.join(dir, name);
    let raw: string;
    try {
      raw = await fs.readFile(path.join(baseDir, 'SKILL.md'), 'utf8');
    } catch {
      continue; // no SKILL.md — not a skill
    }
    const parsed = parseSkillFile(raw);
    if (!parsed) continue;
    const fields = parsed.fields;
    const fallback = (parsed.body
      .split('\n')
      .map((line) => line.replace(/^#\s*/, '').trim())
      .find(Boolean) ?? '').slice(0, DESCRIPTION_FALLBACK_CHARS);
    // Frontmatter descriptions pass through in full — the listing applies
    // its own per-entry cap, and bundled entries are exempt even there.
    const description = fields.description?.trim() || fallback;
    entries.push({
      name,
      displayName: fields.name?.trim() || name,
      description,
      ...(fields.when_to_use?.trim() ? { whenToUse: fields.when_to_use.trim() } : {}),
      ...(fields['argument-hint']?.trim()
        ? { argumentHint: fields['argument-hint'].trim() }
        : {}),
      userInvocable: parseBoolean(fields['user-invocable'], true),
      modelInvocable: !parseBoolean(fields['disable-model-invocation'], false),
      baseDir,
      source,
    });
  }
  return entries;
}

function userSkillsRoot(): string {
  return process.env.TRANSCODE_SKILLS_HOME ?? path.join(process.env.HOME ?? '~', '.transcode', 'skills');
}

/** The shared cross-tool hub ~/.agents/skills (env-overridable for tests). */
export function agentsHubRoot(): string {
  return (
    process.env.TRANSCODE_AGENTS_HOME ??
    path.join(process.env.HOME ?? '~', '.agents', 'skills')
  );
}

/** User-level compat roots: ~/.claude/skills, ~/.codex/skills (env-overridable). */
export function compatHomeDir(tool: 'claude' | 'codex'): string {
  const env = tool === 'claude' ? 'TRANSCODE_CLAUDE_HOME' : 'TRANSCODE_CODEX_HOME';
  return process.env[env] ?? path.join(process.env.HOME ?? '~', '.' + tool, 'skills');
}

/**
 * Materialize compat-tier skills into the shared hub as SYMLINKS — the
 * other-tool originals stay where they are (no copies), every .agents
 * reader sees them, and deleting from transcode removes only the link.
 * Idempotent: names already present in the hub are left alone.
 */
export async function syncCompatSkills(cwd: string): Promise<string[]> {
  const hub = agentsHubRoot();
  const entries = await discoverSkills(cwd, null);
  const linked: string[] = [];
  for (const entry of entries) {
    if (entry.source !== 'compat' || entry.shadowedBy) continue;
    const linkPath = path.join(hub, entry.name);
    try {
      await fs.access(linkPath);
      continue; // already in the hub (real dir or link)
    } catch {
      // absent — link it
    }
    try {
      await fs.mkdir(hub, { recursive: true });
      await fs.symlink(entry.baseDir, linkPath, 'dir');
      linked.push(entry.name);
    } catch {
      // best-effort: hub may be read-only or symlinks unsupported
    }
  }
  return linked;
}

/**
 * Remove a skill directory for the picker: a symlink unlinks ONLY the
 * link (the other-tool original survives); a real directory removes the
 * tree. Returns what happened for the history note.
 */
export async function removeSkillDir(target: string): Promise<'link' | 'tree'> {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) {
    await fs.unlink(target);
    return 'link';
  }
  await fs.rm(target, { recursive: true, force: true });
  return 'tree';
}

/**
 * All skills visible at `cwd`, winner-first per name; duplicates of a
 * winning name carry `shadowedBy`. Order: bundled → user → project
 * (.transcode/skills, deepest ancestor first) → compat (.claude/skills,
 * .agents/skills on the same walk).
 */
export async function discoverSkills(
  cwd: string,
  bundled?: SkillEntry[] | null,
): Promise<SkillEntry[]> {
  // undefined → auto-load the bundled registry (every caller wants it);
  // null → caller-managed isolation (tests).
  const gitRoot = await gitRootOf(cwd);
  const ancestors = await contextAncestors(cwd, gitRoot); // nearest → root

  const scanDirs: Array<{ dir: string; source: SkillSource }> = [
    { dir: userSkillsRoot(), source: 'user' },
    // The cross-tool standard's USER level reuses installs made for other
    // agents — no double installation (same tier, later shadow candidate).
    { dir: agentsHubRoot(), source: 'user' },
    // USER-level compat: ~/.claude/skills and ~/.codex/skills hold skills
    // installed for those tools — discovered, and (via syncCompatSkills)
    // linked into the shared hub rather than copied.
    { dir: compatHomeDir('claude'), source: 'compat' },
    { dir: compatHomeDir('codex'), source: 'compat' },
  ];
  // Natural (nearest-first) order: the tier closest to cwd wins a name,
  // matching the design docs' deepest-first rule (context files do the same).
  for (const dir of ancestors) {
    scanDirs.push({ dir: path.join(dir, '.transcode', 'skills'), source: 'project' });
  }
  for (const dir of ancestors) {
    scanDirs.push({ dir: path.join(dir, '.claude', 'skills'), source: 'compat' });
    scanDirs.push({ dir: path.join(dir, '.codex', 'skills'), source: 'compat' });
    scanDirs.push({ dir: path.join(dir, '.agents', 'skills'), source: 'compat' });
  }

  const bundledTier =
    bundled === undefined ? await bundledSkills() : (bundled ?? []);
  const tiers: SkillEntry[][] = [bundledTier];
  for (const { dir, source } of scanDirs) {
    tiers.push(await loadSkillDir(dir, source));
  }

  const winners = new Map<string, SkillEntry>();
  const all: SkillEntry[] = [];
  for (const tier of tiers) {
    for (const entry of tier) {
      if (winners.has(entry.name)) {
        all.push({ ...entry, shadowedBy: winners.get(entry.name)!.name });
      } else {
        winners.set(entry.name, entry);
        all.push(entry);
      }
    }
  }
  return all;
}

/**
 * The on-demand body: base-dir header + substituted content. The
 * ${SKILL_DIR} placeholder gives bash/read_file an absolute anchor;
 * $ARGUMENTS/$1..$N carry invocation args; args without a placeholder
 * append as a trailing ARGUMENTS line.
 */
export function expandSkill(entry: SkillEntry, args?: string): string {
  let body = '';
  try {
    // Bundled entries may carry a preloaded body; disk is the source of truth.
    body = require('node:fs').readFileSync(path.join(entry.baseDir, 'SKILL.md'), 'utf8');
  } catch {
    body = '';
  }
  const parsed = parseSkillFile(body);
  let content = parsed?.body ?? body;

  const positional = (args ?? '').split(/\s+/).filter(Boolean);
  // Placeholder detection is BODY-only (I2): a frontmatter mention must
  // not mark the skill templated.
  const hasPlaceholder = /\$ARGUMENTS|\$[1-9](?!\d)/.test(content);
  content = content.replaceAll('${SKILL_DIR}', entry.baseDir);
  // Single pass (I1): $10 stays literal ($1 not followed by a digit) and
  // inserted args are never re-scanned for $N.
  content = content.replace(/\$ARGUMENTS|\$([1-9])(?!\d)/g, (match, digit: string) => {
    if (match === '$ARGUMENTS') return args ?? '';
    return positional[Number(digit) - 1] ?? '';
  });
  if (!hasPlaceholder && args && args.trim()) {
    content += `\n\nARGUMENTS: ${args}`;
  }
  if (content.length > BODY_MAX_CHARS) {
    content = `${content.slice(0, BODY_MAX_CHARS)}\n... (skill body truncated)`;
  }
  return `Base directory for this skill: ${entry.baseDir}\n\n${content}`;
}
