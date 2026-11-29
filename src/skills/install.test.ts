import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installSkill } from './install.js';
import { discoverSkills } from './skills.js';

let sandbox: string;
let agentsHome: string;

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'tc-install-'));
  agentsHome = path.join(sandbox, 'agents-home');
  process.env.TRANSCODE_AGENTS_HOME = path.join(agentsHome, '.agents', 'skills');
  mkdirSync(process.env.TRANSCODE_AGENTS_HOME, { recursive: true });
});

afterEach(() => {
  delete process.env.TRANSCODE_AGENTS_HOME;
  rmSync(sandbox, { recursive: true, force: true });
});

function putSkill(root: string, name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: ${name} skill\n---\nbody of ${name}`);
  return dir;
}

describe('installSkill 识别与落位', () => {
  test('根含 SKILL.md 的目录安装到 ~/.agents/skills', async () => {
    const src = putSkill(sandbox, 'repo-skill');
    const outcomes = await installSkill(src, { cwd: sandbox });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[0]!.to).toBe(path.join(process.env.TRANSCODE_AGENTS_HOME!, 'repo-skill'));
    expect(existsSync(path.join(outcomes[0]!.to, 'SKILL.md'))).toBe(true);
  });

  test('SKILL.md 文件路径取父目录', async () => {
    const src = putSkill(sandbox, 'file-skill');
    const outcomes = await installSkill(path.join(src, 'SKILL.md'), { cwd: sandbox });
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[0]!.to).toBe(path.join(process.env.TRANSCODE_AGENTS_HOME!, 'file-skill'));
  });

  test('Claude 布局多技能逐项报告', async () => {
    const repo = path.join(sandbox, 'mixed-repo');
    putSkill(repo, 'root-skill');
    putSkill(path.join(repo, '.claude', 'skills'), 'claude-skill');
    putSkill(path.join(repo, 'skills'), 'plain-skill');
    const outcomes = await installSkill(repo, { cwd: sandbox });
    expect(outcomes.map((o) => o.name).sort()).toEqual(['claude-skill', 'plain-skill', 'root-skill']);
    expect(outcomes.every((o) => o.ok)).toBe(true);
  });

  test('同名冲突拒绝且提示路径,其余继续', async () => {
    putSkill(process.env.TRANSCODE_AGENTS_HOME!, 'existing');
    const repo = path.join(sandbox, 'conflict-repo');
    putSkill(repo, 'existing');
    putSkill(repo, 'fresh');
    const outcomes = await installSkill(repo, { cwd: sandbox });
    const existing = outcomes.find((o) => o.name === 'existing')!;
    const fresh = outcomes.find((o) => o.name === 'fresh')!;
    expect(existing.ok).toBe(false);
    expect(existing.message).toContain('rm -rf');
    expect(existing.message).toContain(path.join(process.env.TRANSCODE_AGENTS_HOME!, 'existing'));
    expect(fresh.ok).toBe(true);
  });

  test('git file:// clone 安装且临时目录清理', async () => {
    const repo = putSkill(sandbox, 'git-skill');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init', '--no-gpg-sign']);
    const outcomes = await installSkill(`file://${repo}`, { cwd: sandbox });
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[0]!.name).toBe('git-skill');
    const leftovers = execFileSync('ls', [path.join(tmpdir())], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name.startsWith('tc-skill-clone-'));
    expect(leftovers).toEqual([]);
  });

  test('--project 落 cwd/.agents/skills 且检索立即可见', async () => {
    const project = path.join(sandbox, 'proj');
    mkdirSync(project, { recursive: true });
    const src = putSkill(sandbox, 'proj-skill');
    const outcomes = await installSkill(src, { project: true, cwd: project });
    expect(outcomes[0]!.to).toBe(path.join(project, '.agents', 'skills', 'proj-skill'));
    const found = await discoverSkills(project, null);
    expect(found.some((entry) => entry.name === 'proj-skill')).toBe(true);
  });

  test('零技能来源报错', async () => {
    const empty = path.join(sandbox, 'empty-repo');
    mkdirSync(empty, { recursive: true });
    const outcomes = await installSkill(empty, { cwd: sandbox });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.ok).toBe(false);
    expect(outcomes[0]!.message).toContain('未找到');
  });
});
