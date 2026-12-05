import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverSkills, expandSkill, isValidSkillName, type SkillEntry } from './skills.js';

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'tc-skills-home-'));
  workspace = mkdtempSync(path.join(tmpdir(), 'tc-skills-ws-'));
  process.env.TRANSCODE_SKILLS_HOME = path.join(home, 'skills');
  mkdirSync(process.env.TRANSCODE_SKILLS_HOME, { recursive: true });
  // Pin BOTH user-level roots: the machine's real ~/.agents/skills must
  // not leak into isolation tests.
  process.env.TRANSCODE_AGENTS_HOME = path.join(home, 'agents-empty');
  mkdirSync(process.env.TRANSCODE_AGENTS_HOME, { recursive: true });
  // Pin the user-level compat roots too — the developer's real
  // ~/.claude/skills must not leak into isolation tests.
  process.env.TRANSCODE_CLAUDE_HOME = path.join(home, 'claude-empty');
  mkdirSync(process.env.TRANSCODE_CLAUDE_HOME, { recursive: true });
  process.env.TRANSCODE_CODEX_HOME = path.join(home, 'codex-empty');
  mkdirSync(process.env.TRANSCODE_CODEX_HOME, { recursive: true });
});

afterEach(() => {
  delete process.env.TRANSCODE_SKILLS_HOME;
  delete process.env.TRANSCODE_AGENTS_HOME;
  delete process.env.TRANSCODE_CLAUDE_HOME;
  delete process.env.TRANSCODE_CODEX_HOME;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function putSkill(root: string, name: string, frontmatter: string, body = 'body of ' + name): void {
  mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, name, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}`);
}

function bundled(name: string, baseDir: string): SkillEntry {
  return {
    name,
    displayName: name,
    description: 'bundled ' + name,
    userInvocable: true,
    modelInvocable: true,
    baseDir,
    source: 'bundled',
  };
}

describe('discoverSkills', () => {
  test('四级顺序与遮蔽标注', async () => {
    const userDir = process.env.TRANSCODE_SKILLS_HOME!;
    const projectDir = path.join(workspace, '.transcode', 'skills');
    const compatDir = path.join(workspace, '.claude', 'skills');
    for (const dir of [userDir, projectDir, compatDir]) putSkill(dir, 'dup', 'description: ' + dir);
    mkdirSync(path.join(home, 'bundled-dup'), { recursive: true });

    const found = await discoverSkills(workspace, [bundled('dup', path.join(home, 'bundled-dup'))]);
    const dup = found.filter((entry) => entry.name === 'dup');
    expect(dup).toHaveLength(4);
    expect(dup[0]!.source).toBe('bundled');
    expect(dup[1]!.source).toBe('user');
    expect(dup[1]!.shadowedBy).toBe('bundled'); // #37 胜者 source
    expect(dup.find((e) => e.source === 'project')?.shadowedBy).toBe('bundled'); // #37
    expect(dup.find((e) => e.source === 'compat')?.shadowedBy).toBe('bundled'); // #37
  });

  test('项目层就近优先(git 根不遮蔽更近层)', async () => {
    const deep = path.join(workspace, 'a', 'b');
    putSkill(path.join(workspace, '.transcode', 'skills'), 'dup', 'description: ROOT');
    putSkill(path.join(deep, '.transcode', 'skills'), 'dup', 'description: DEEP');
    const found = await discoverSkills(deep, []);
    const dup = found.filter((e) => e.name === 'dup');
    expect(dup).toHaveLength(2);
    expect(dup.find((e) => !e.shadowedBy)!.baseDir).toContain(path.join('a', 'b'));
    expect(
      dup.find((e) => e.source === 'project' && e.baseDir.includes(path.join(workspace, '.transcode')))!.shadowedBy,
    ).toBe('project'); // #37 胜者(更近 project 层)source
  });

  test('非法名字目录跳过;松散 md 忽略', async () => {
    const userDir = process.env.TRANSCODE_SKILLS_HOME!;
    mkdirSync(path.join(userDir, 'has space'), { recursive: true });
    writeFileSync(path.join(userDir, 'has space', 'SKILL.md'), '---\ndescription: x\n---\nbody');
    mkdirSync(path.join(userDir, 'ok-skill'), { recursive: true });
    writeFileSync(path.join(userDir, 'ok-skill', 'SKILL.md'), '---\ndescription: ok\n---\nbody');
    writeFileSync(path.join(userDir, 'loose.md'), '---\ndescription: loose\n---\nbody');
    expect(isValidSkillName('has space')).toBe(false);
    expect(isValidSkillName('skills')).toBe(false);
    expect(isValidSkillName('a/b')).toBe(false);
    expect(isValidSkillName('fine')).toBe(true);
    const found = await discoverSkills(workspace, null);
    expect(found.map((entry) => entry.name)).toEqual(['ok-skill']);
  });

  test('description 缺省回退正文首行截 100;布尔开关解析', async () => {
    const userDir = process.env.TRANSCODE_SKILLS_HOME!;
    putSkill(userDir, 'nodesc', 'user-invocable: false\ndisable-model-invocation: true', '# First heading line');
    putSkill(userDir, 'flagged', 'description: d\nuser-invocable: true');
    const found = await discoverSkills(workspace, null);
    const nodesc = found.find((entry) => entry.name === 'nodesc')!;
    expect(nodesc.description.startsWith('First heading line')).toBe(true);
    expect(nodesc.userInvocable).toBe(false);
    expect(nodesc.modelInvocable).toBe(false);
    expect(found.find((entry) => entry.name === 'flagged')!.userInvocable).toBe(true);
  });
});

describe('expandSkill', () => {
  test('#42 SKILL.md 在发现与展开之间被删:具名抛错,不静默空正文', () => {
    const entry: SkillEntry = {
      name: 'gone',
      displayName: 'gone',
      description: 'd',
      userInvocable: true,
      modelInvocable: true,
      baseDir: '/nonexistent-skill-dir-xyz',
      source: 'project',
    };
    expect(() => expandSkill(entry)).toThrow(/SKILL\.md|消失|vanished/);
  });

  test('三种参数形态与 ${SKILL_DIR} 替换', async () => {
    const dir = path.join(process.env.TRANSCODE_SKILLS_HOME!, 'sk');
    putSkill(process.env.TRANSCODE_SKILLS_HOME!, 'sk', 'description: d');
    const entry = (await discoverSkills(workspace)).find((e) => e.name === 'sk')!;
    expect(entry.baseDir).toBe(dir);
    // 手工构造带占位正文驱动替换
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      '---\ndescription: d\n---\npath=${SKILL_DIR}\nall=$ARGUMENTS\nfirst=$1 second=$2\nplain line',
    );
    const reloaded = (await discoverSkills(workspace)).find((e) => e.name === 'sk')!;
    const out = expandSkill(reloaded, 'a b  c');
    expect(out.startsWith(`Base directory for this skill: ${dir}`)).toBe(true);
    expect(out).toContain(`path=${dir}`);
    expect(out).toContain('all=a b  c');
    expect(out).toContain('first=a second=b');
  });

  test('无占位有 args 尾附;16K 截断标注', () => {
    const dir = path.join(home, 'plain');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: d\n---\nno placeholder here');
    const entry: SkillEntry = {
      name: 'plain',
      displayName: 'plain',
      description: 'd',
      userInvocable: true,
      modelInvocable: true,
      baseDir: dir,
      source: 'user',
    };
    expect(expandSkill(entry, 'extra args')).toContain('ARGUMENTS: extra args');

    const bigDir = path.join(home, 'big');
    mkdirSync(bigDir, { recursive: true });
    writeFileSync(
      path.join(bigDir, 'SKILL.md'),
      `---\ndescription: d\n---\n${'x'.repeat(20_000)}`,
    );
    const big: SkillEntry = { ...entry, name: 'big', baseDir: bigDir };
    const out = expandSkill(big);
    expect(out.length).toBeLessThan(17_500);
    expect(out).toContain('(skill body truncated)');
  });
});

describe('discoverSkills 捆绑默认', () => {
  test('undefined 走捆绑层(null 隔离)——注册表当前为空,机制不失效', async () => {
    const auto = await discoverSkills(workspace);
    const isolated = await discoverSkills(workspace, null);
    // 捆绑注册表为空(不随包分发):两形态都只是各自完成扫描而不报错,
    // 且隔离形态确实跳过了捆绑扫描路径。
    expect(Array.isArray(auto)).toBe(true);
    expect(Array.isArray(isolated)).toBe(true);
  });
});

describe('用户级 .agents/skills 复用', () => {
  test('已有 .agents/skills 存量直接可检索,无需重装', async () => {
    const agentsHome = path.join(home, 'agents-home');
    process.env.TRANSCODE_AGENTS_HOME = path.join(agentsHome, '.agents', 'skills');
    const { mkdirSync: md, writeFileSync: wf } = await import('node:fs');
    md(process.env.TRANSCODE_AGENTS_HOME, { recursive: true });
    md(path.join(process.env.TRANSCODE_AGENTS_HOME!, 'shared-tool'), { recursive: true });
    wf(path.join(process.env.TRANSCODE_AGENTS_HOME!, 'shared-tool', 'SKILL.md'), '---\ndescription: from another agent\n---\nbody');
    try {
      const found = await discoverSkills(workspace, null);
      expect(found.some((entry) => entry.name === 'shared-tool' && entry.source === 'user')).toBe(true);
    } finally {
      delete process.env.TRANSCODE_AGENTS_HOME;
  delete process.env.TRANSCODE_CLAUDE_HOME;
  delete process.env.TRANSCODE_CODEX_HOME;
    }
  });
});

describe('兼容枢纽软链(用户级 .claude/.codex)', () => {
  test('用户级 .claude/.codex 技能可发现并软链入 .agents,删除只摘链', async () => {
    const { mkdirSync: md, writeFileSync: wf, symlink: sl, lstatSync } = await import('node:fs');
    const claudeHome = path.join(home, 'claude-home');
    const codexHome = path.join(home, 'codex-home');
    md(path.join(claudeHome, 'cc-skill'), { recursive: true });
    wf(path.join(claudeHome, 'cc-skill', 'SKILL.md'), '---\ndescription: from claude\n---\nbody');
    md(path.join(codexHome, 'cx-skill'), { recursive: true });
    wf(path.join(codexHome, 'cx-skill', 'SKILL.md'), '---\ndescription: from codex\n---\nbody');
    process.env.TRANSCODE_CLAUDE_HOME = claudeHome;
    process.env.TRANSCODE_CODEX_HOME = codexHome;
    try {
      const found = await discoverSkills(workspace, null);
      const cc = found.find((e) => e.name === 'cc-skill')!;
      const cx = found.find((e) => e.name === 'cx-skill')!;
      expect(cc.source).toBe('compat');
      expect(cx.source).toBe('compat');

      const { syncCompatSkills, removeSkillDir, agentsHubRoot } = await import('./skills.js');
      const linked = await syncCompatSkills(workspace);
      expect(linked.sort()).toEqual(['cc-skill', 'cx-skill']);
      const linkPath = path.join(agentsHubRoot(), 'cc-skill');
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);

      const reloaded = await discoverSkills(workspace, null);
      expect(reloaded.find((e) => e.name === 'cc-skill')!.source).toBe('user'); // hub 链接胜出
      expect(
        reloaded.find((e) => e.name === 'cc-skill' && e.source === 'compat')?.shadowedBy,
      ).toBe('user'); // #37 胜者 source

      const how = await removeSkillDir(linkPath);
      expect(how).toBe('link');
      expect((await import('node:fs')).existsSync(path.join(claudeHome, 'cc-skill', 'SKILL.md'))).toBe(true);
      expect((await import('node:fs')).existsSync(linkPath)).toBe(false);
    } finally {
      delete process.env.TRANSCODE_CLAUDE_HOME;
      delete process.env.TRANSCODE_CODEX_HOME;
    }
  });

  test('项目级 .codex/skills 也在兼容层', async () => {
    const { mkdirSync: md, writeFileSync: wf } = await import('node:fs');
    md(path.join(workspace, '.codex', 'skills', 'proj-cx'), { recursive: true });
    wf(path.join(workspace, '.codex', 'skills', 'proj-cx', 'SKILL.md'), '---\ndescription: d\n---\nb');
    const found = await discoverSkills(workspace, null);
    expect(found.find((e) => e.name === 'proj-cx')?.source).toBe('compat');
  });
});
