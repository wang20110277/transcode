import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { projectSlugDir } from '../sessions/store.js';

/**
 * Persistent memory in two scopes: user-level (global instructions
 * ~/.transcode/TRANS.md plus ~/.transcode/memory/) and project-level
 * (~/.transcode/projects/<slug>/memory/, keyed by the session store's
 * canonical project slug). Directory files are the source of truth;
 * MEMORY.md is a write-through index regenerated on every save/delete,
 * never read back.
 */

export type MemoryScope = 'user' | 'project';

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

export interface MemoryEntry {
  name: string;
  type: MemoryType;
  description: string;
  content: string;
  /** Last write, ISO (stamped by saveMemory; files without the key fall back to file mtime on load). */
  modified?: string;
}

export interface UserMemory {
  globalInstructions: string | null;
  entries: MemoryEntry[];
  omitted: string[];
}

/** One memory scope's load: entries that fit the budget, plus what was dropped. */
export interface ScopedMemory {
  entries: MemoryEntry[];
  omitted: string[];
}

export const USER_MEMORY_BUDGET_CHARS = 12_000;

/** Over-budget drop priority: user facts survive longest, pointers go first. */
const PRIORITY: Record<MemoryType, number> = { user: 3, feedback: 2, project: 1, reference: 0 };
const MEMORY_TYPES = Object.keys(PRIORITY) as MemoryType[];
const TRUNCATION_NOTE = '... (global instructions truncated)';
const DESCRIPTION_MAX_CHARS = 60;

// Test isolation mirrors TRANSCODE_SESSIONS_DIR.
export function userMemoryRoot(): string {
  return process.env.TRANSCODE_USER_DIR ?? path.join(homedir(), '.transcode');
}

export function globalInstructionsPath(): string {
  return path.join(userMemoryRoot(), 'TRANS.md');
}

export function memoryDir(): string {
  return path.join(userMemoryRoot(), 'memory');
}

/** Root of per-project state; TRANSCODE_PROJECTS_DIR mirrors TRANSCODE_SESSIONS_DIR. */
export function projectMemoryRoot(): string {
  return process.env.TRANSCODE_PROJECTS_DIR ?? path.join(userMemoryRoot(), 'projects');
}

/** Memory directory of the project at cwd (canonical realpath'd slug). */
export function projectMemoryDir(cwd: string): string {
  return path.join(projectMemoryRoot(), projectSlugDir(cwd), 'memory');
}

/** Directory backing one scope; project scope resolves from cwd (default: process.cwd()). */
function dirFor(scope: MemoryScope, cwd?: string): string {
  return scope === 'user' ? memoryDir() : projectMemoryDir(cwd ?? process.cwd());
}

/** What saveMemory reports back: where the fact landed, and what a same-name save replaced. */
export interface SaveMemoryResult {
  entry: MemoryEntry;
  scope: MemoryScope;
  /** false = same-name save replaced an existing memory (delete + rewrite, no history kept). */
  created: boolean;
  /** First non-empty line of the replaced memory's content; undefined for a fresh save. */
  previousFirstLine?: string;
  /**
   * A fresh save whose name already exists in the OTHER scope (typical:
   * legacy global project-type entries) — surfaced so callers can warn
   * about the fork instead of silently shadowing the stale copy.
   */
  crossScopeName?: MemoryScope;
}

/**
 * Where the REPL records its final workspace directory on exit after a /cd:
 * a child process cannot move the parent shell's cwd, so an optional shell
 * wrapper (README) reads this file to follow the session.
 */
export function lastCwdPath(): string {
  return path.join(userMemoryRoot(), 'last-cwd');
}

/**
 * Trimmed, separator-free single-token file stem; null when the name
 * cannot be a memory file. Internal whitespace is rejected (frontmatter
 * round-trips stay line-stable and /forget's single-token args reach the
 * file), and the reserved index stem MEMORY is never a memory.
 */
export function sanitizeMemoryName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) return null;
  if (/\s/.test(trimmed)) return null;
  if (trimmed.toLowerCase() === 'memory') return null;
  return trimmed;
}

/** Line-level frontmatter parse (name/type/description only); null when malformed. */
export function parseMemoryFile(raw: string): MemoryEntry | null {
  const lines = raw.split('\n');
  let start = 0;
  while (start < lines.length && lines[start].trim() === '') start++;
  if (start >= lines.length || lines[start].trim() !== '---') return null;
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return null;

  let name: string | null = null;
  let type: MemoryType | null = null;
  let description = '';
  let modified: string | undefined;
  for (let i = start + 1; i < end; i++) {
    const colon = lines[i].indexOf(':');
    if (colon === -1) continue;
    const key = lines[i].slice(0, colon).trim();
    const value = lines[i].slice(colon + 1).trim();
    if (key === 'name') name = value;
    else if (key === 'description') description = value;
    else if (key === 'modified') modified = value;
    else if (key === 'type' && (MEMORY_TYPES as string[]).includes(value)) {
      type = value as MemoryType;
    }
  }
  if (!name || !type) return null;
  return { name, type, description, content: lines.slice(end + 1).join('\n').trim(), ...(modified === undefined ? {} : { modified }) };
}

export function renderMemoryFile(entry: MemoryEntry): string {
  const modifiedLine = entry.modified === undefined ? '' : `modified: ${entry.modified}\n`;
  return (
    `---\nname: ${entry.name}\ntype: ${entry.type}\n${modifiedLine}description: ${entry.description}\n---\n` +
    `${entry.content}\n`
  );
}

export function renderMemoryIndex(entries: MemoryEntry[]): string {
  if (entries.length === 0) return '';
  return entries.map((e) => `- [${e.name}](${e.name}.md) — ${e.description}`).join('\n') + '\n';
}

/** Memory files in display (alphabetical) order; malformed files are skipped. */
function scanEntries(dir: string): MemoryEntry[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: MemoryEntry[] = [];
  for (const file of files.filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').sort()) {
    try {
      const filePath = path.join(dir, file);
      const parsed = parseMemoryFile(fs.readFileSync(filePath, 'utf8'));
      if (parsed) {
        // Pre-modified-era files keep a staleness signal: the file's own mtime.
        if (parsed.modified === undefined) {
          parsed.modified = fs.statSync(filePath).mtime.toISOString();
        }
        entries.push(parsed);
      }
    } catch {
      // Unreadable item (permissions, a directory, …): skip, like malformed files.
    }
  }
  return entries;
}

/** Atomic replace: a crash mid-write can never truncate a memory file. */
function writeAtomic(target: string, data: string): void {
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup; the original error matters more.
    }
    throw error;
  }
}

function rewriteIndex(dir: string): void {
  writeAtomic(path.join(dir, 'MEMORY.md'), renderMemoryIndex(scanEntries(dir)));
}

function deriveDescription(content: string): string {
  const first = content.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return first.length > DESCRIPTION_MAX_CHARS ? first.slice(0, DESCRIPTION_MAX_CHARS) : first;
}

/**
 * One scope's entries under a char budget: drop whole entries (never clip
 * mid-fact), lowest priority first, ties resolved to the last in
 * alphabetical display order.
 */
function loadScope(dir: string, remaining: number): ScopedMemory {
  const kept = scanEntries(dir);
  const omitted: string[] = [];
  const totalCost = () => kept.reduce((sum, e) => sum + renderMemoryFile(e).length, 0);
  while (totalCost() > remaining && kept.length > 0) {
    let victim = 0;
    for (let i = 1; i < kept.length; i++) {
      if (PRIORITY[kept[i].type] <= PRIORITY[kept[victim].type]) victim = i;
    }
    omitted.push(kept[victim].name);
    kept.splice(victim, 1);
  }
  return { entries: kept, omitted };
}

export async function loadUserMemory(): Promise<UserMemory> {
  let globalInstructions: string | null = null;
  let remaining = USER_MEMORY_BUDGET_CHARS;
  try {
    const raw = fs.readFileSync(globalInstructionsPath(), 'utf8').trim();
    if (raw) {
      globalInstructions =
        raw.length > remaining
          ? `${raw.slice(0, Math.max(0, remaining - TRUNCATION_NOTE.length - 1))}\n${TRUNCATION_NOTE}`
          : raw;
      remaining -= globalInstructions.length;
    }
  } catch {
    // No global instructions file yet.
  }

  const { entries, omitted } = loadScope(memoryDir(), remaining);
  return { globalInstructions, entries, omitted };
}

/** Project-scope memory for the workspace at cwd; its own independent budget. */
export async function loadProjectMemory(cwd: string): Promise<ScopedMemory> {
  return loadScope(projectMemoryDir(cwd), USER_MEMORY_BUDGET_CHARS);
}

export async function saveMemory(input: {
  name: string;
  type: MemoryType;
  content: string;
  description?: string;
  /** Where the memory lives; default: type=project → project, others → user. */
  scope?: MemoryScope;
  /** Workspace of a project-scope memory; default: process.cwd(). */
  cwd?: string;
}): Promise<SaveMemoryResult> {
  const name = sanitizeMemoryName(input.name);
  if (!name) throw new Error(`invalid memory name: ${JSON.stringify(input.name)}`);
  const scope: MemoryScope = input.scope ?? (input.type === 'project' ? 'project' : 'user');
  const dir = dirFor(scope, input.cwd);
  const entry: MemoryEntry = {
    name,
    type: input.type,
    description: input.description?.trim() || deriveDescription(input.content),
    content: input.content.trim(),
    modified: new Date().toISOString(),
  };
  // Same-name save = explicit update (delete + rewrite, no history): read the
  // replaced memory first so the caller learns what it overwrote.
  let created = true;
  let previousFirstLine: string | undefined;
  try {
    const previous = parseMemoryFile(fs.readFileSync(path.join(dir, `${name}.md`), 'utf8'));
    if (previous) {
      created = false;
      previousFirstLine = previous.content.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
    }
  } catch {
    // No existing memory under this name: a fresh save.
  }
  // A fresh save that forks a same-name memory in the other scope (typical:
  // legacy global project-type entries) reports the fork instead of
  // silently shadowing the stale copy.
  let crossScopeName: MemoryScope | undefined;
  if (created) {
    const otherScope: MemoryScope = scope === 'user' ? 'project' : 'user';
    try {
      const other = parseMemoryFile(
        fs.readFileSync(path.join(dirFor(otherScope, input.cwd), `${name}.md`), 'utf8'),
      );
      if (other) crossScopeName = otherScope;
    } catch {
      // No same-name memory in the other scope.
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, `${name}.md`), renderMemoryFile(entry));
  rewriteIndex(dir);
  return {
    entry,
    scope,
    created,
    ...(previousFirstLine === undefined ? {} : { previousFirstLine }),
    ...(crossScopeName === undefined ? {} : { crossScopeName }),
  };
}

/**
 * Single-scope delete. Loose legacy names (lenient-sanitize era, #10) only
 * ever existed in the user directory, so the loose lookup path stays
 * user-side only; path separators stay forbidden everywhere.
 */
function deleteFrom(dir: string, name: string, allowLoose: boolean): boolean {
  let safe = sanitizeMemoryName(name);
  if (!safe) {
    if (!allowLoose) return false;
    const loose = name.trim();
    if (!loose || loose === '.' || loose === '..' || loose.includes('/') || loose.includes('\\')) {
      return false;
    }
    safe = loose;
  }
  const target = path.join(dir, `${safe}.md`);
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target);
  rewriteIndex(dir);
  return true;
}

/**
 * Delete a memory by name. No scope: user first, then project; the return
 * says which side actually held it (null = not found). An explicit scope
 * looks only on that side. cwd is the caller's workspace (default
 * process.cwd()) — tools pass the session workspace so project-scope
 * deletes land where the saves did.
 */
export async function deleteMemory(
  name: string,
  scope?: MemoryScope,
  cwd?: string,
): Promise<MemoryScope | null> {
  if (scope === undefined) {
    if (deleteFrom(memoryDir(), name, true)) return 'user';
    if (deleteFrom(dirFor('project', cwd), name, false)) return 'project';
    return null;
  }
  return deleteFrom(dirFor(scope, cwd), name, scope === 'user') ? scope : null;
}
