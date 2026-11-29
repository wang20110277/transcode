/**
 * Skill installation (spec: docs/superpowers/specs/2026-11-29-skill-install-design.md).
 *
 * One core, two surfaces (/skills install and the skill_install tool):
 * recognize every skill inside a source — a SKILL.md file path, a
 * directory (root, one level down, skills/*, .claude/skills/*,
 * .agents/skills/*), or a git URL (shallow-cloned to a temp dir) — and
 * copy each skill directory into the SHARED ~/.agents/skills (or the
 * project's .agents/skills with --project), so anything installed for
 * another agent is reusable and vice versa. Existing targets are never
 * overwritten; the refusal names the rm command.
 */
import { execFile } from 'node:child_process';
import { promises as fs, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isValidSkillName } from './skills.js';

export interface InstallOutcome {
  name: string;
  from: string;
  to: string;
  ok: boolean;
  message: string;
}

export async function cloneToTemp(
  url: string,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'tc-skill-clone-'));
  const cleanup = async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await new Promise<void>((resolve, reject) => {
      execFile('git', ['clone', '--depth', '1', '--quiet', url, dir], { timeout: 60_000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  } catch (error) {
    await cleanup(); // failure must not litter $TMPDIR (#2)
    throw error;
  }
  return { dir, cleanup };
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isSkillDir(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, 'SKILL.md'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Symlink policy (#3): an installed skill must be a self-contained
 * snapshot. Symlinked entries would keep pointing at arbitrary outside
 * paths (mutating targets, read_file escapes) — refuse instead of copy.
 */
async function containsSymlink(dir: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isLink = entry.isSymbolicLink();
    if (!isLink) {
      try {
        isLink = (await fs.lstat(full)).isSymbolicLink();
      } catch {
        continue;
      }
    }
    if (isLink) return true;
    if (entry.isDirectory() && (await containsSymlink(full))) return true;
  }
  return false;
}

/**
 * All skill directories inside a source: the root itself, then the valid-
 * named children of the root and of the skills//.claude/skills//
 * .agents/skills/ containers (children of each container, not the
 * container names themselves).
 */
async function findSkillDirs(source: string): Promise<string[]> {
  const found: string[] = [];
  // #8: the root being a skill no longer hides nested layouts — but the
  // root itself still installs.
  if (await isSkillDir(source)) found.push(source);
  const containers = [
    source,
    path.join(source, 'skills'),
    path.join(source, '.claude', 'skills'),
    path.join(source, '.agents', 'skills'),
  ];
  for (const container of containers) {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(container);
    } catch {
      continue;
    }
    for (const name of entries.sort()) {
      if (!isValidSkillName(name)) continue;
      const candidate = path.join(container, name);
      if (await isSkillDir(candidate)) found.push(candidate);
    }
  }
  return found;
}

function agentsRoot(project: boolean, cwd: string): string {
  if (project) return path.join(cwd, '.agents', 'skills');
  return (
    process.env.TRANSCODE_AGENTS_HOME ??
    path.join(process.env.HOME ?? '~', '.agents', 'skills')
  );
}

/**
 * Install every recognized skill from `source` into the shared skills
 * root. One outcome per skill; a conflict refuses that skill (naming the
 * rm command) and the rest continue. A source with no skills yields a
 * single failed outcome explaining that.
 */
export async function installSkill(
  source: string,
  opts?: { project?: boolean; cwd?: string },
): Promise<InstallOutcome[]> {
  const cwd = opts?.cwd ?? process.cwd();
  const root = agentsRoot(opts?.project === true, cwd);
  await fs.mkdir(root, { recursive: true });

  let scanRoot = source.trim();
  let cleanup: (() => Promise<void>) | undefined;
  const isUrl = /^(https:\/\/|git@|file:\/\/)/.test(scanRoot);
  const unsupportedGit = /^(ssh:\/\/|git:\/\/|http:\/\/)/.test(scanRoot);
  if (isUrl) {
    try {
      const cloned = await cloneToTemp(scanRoot);
      scanRoot = cloned.dir;
      cleanup = cloned.cleanup;
    } catch (error) {
      return [
        {
          name: source,
          from: source,
          to: root,
          ok: false,
          message: `git clone 失败:${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
  }

  try {
    if (unsupportedGit) {
      return [
        {
          name: source,
          from: source,
          to: root,
          ok: false,
          message: '不支持的 git URL 形式(支持 https://、git@、file://)',
        },
      ];
    }
    // A SKILL.md file path installs its parent directory.
    if (scanRoot.endsWith('SKILL.md')) {
      const parent = path.dirname(scanRoot);
      if (await isSkillDir(parent)) scanRoot = parent;
    }

    const dirs = await findSkillDirs(scanRoot);
    // A URL clone's root skill must keep the REPO's name, not the temp
    // directory's.
    const urlNameHint = isUrl
      ? path.basename(source.trim().replace(/\/+$/, '').replace(/\.git$/, ''))
      : undefined;
    if (dirs.length === 0) {
      return [
        {
          name: source,
          from: source,
          to: root,
          ok: false,
          message: `未找到技能(需含 <name>/SKILL.md 或本身即技能目录):${source}`,
        },
      ];
    }

    const outcomes: InstallOutcome[] = [];
    const seenNames = new Set<string>();
    for (const dir of dirs) {
      // #1: the URL-derived hint must survive the same validation as any
      // other name — a /.. or /. suffix must never point outside the root.
      const hinted = dir === scanRoot && urlNameHint ? urlNameHint : undefined;
      const name =
        hinted && isValidSkillName(hinted) ? hinted : path.basename(dir);
      if (!isValidSkillName(name)) {
        outcomes.push({ name, from: dir, to: path.join(root, name), ok: false, message: `非法技能名:${name}` });
        continue;
      }
      if (seenNames.has(name)) {
        outcomes.push({ name, from: dir, to: path.join(root, name), ok: false, message: '来源内重复,已跳过' });
        continue;
      }
      seenNames.add(name);
      const to = path.join(root, name);
      if (await isDirectory(to)) {
        outcomes.push({
          name,
          from: dir,
          to,
          ok: false,
          message: `已存在同名技能,拒绝覆盖 — 如需重装:rm -rf "${to}"`,
        });
        continue;
      }
      if (await containsSymlink(dir)) {
        outcomes.push({
          name,
          from: dir,
          to,
          ok: false,
          message: '拒绝安装:含符号链接条目(安装须为自包含快照)',
        });
        continue;
      }
      try {
        await fs.cp(dir, to, { recursive: true });
        outcomes.push({ name, from: dir, to, ok: true, message: 'installed' });
      } catch (error) {
        outcomes.push({
          name,
          from: dir,
          to,
          ok: false,
          message: `拷贝失败:${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    return outcomes;
  } finally {
    await cleanup?.();
  }
}
