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
import { promises as fs } from 'node:fs';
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
  await new Promise<void>((resolve, reject) => {
    execFile('git', ['clone', '--depth', '1', '--quiet', url, dir], { timeout: 60_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return {
    dir,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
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
 * All skill directories inside a source: the root itself, then the valid-
 * named children of the root and of the skills//.claude/skills//
 * .agents/skills/ containers (children of each container, not the
 * container names themselves).
 */
async function findSkillDirs(source: string): Promise<string[]> {
  const found: string[] = [];
  if (await isSkillDir(source)) return [source];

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
  const isUrl = /^(https?:\/\/|git@|file:\/\/)/.test(scanRoot);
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
    for (const dir of dirs) {
      const name = dir === scanRoot && urlNameHint ? urlNameHint : path.basename(dir);
      const to = path.join(root, name);
      if (await isDirectory(to)) {
        outcomes.push({
          name,
          from: dir,
          to,
          ok: false,
          message: `已存在同名技能,拒绝覆盖 — 如需重装:rm -rf ${to}`,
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
