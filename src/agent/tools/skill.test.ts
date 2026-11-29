import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createToolSession } from './session.js';
import { skillTool } from './skill.js';

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'tc-skilltool-home-'));
  workspace = mkdtempSync(path.join(tmpdir(), 'tc-skilltool-ws-'));
  const userDir = path.join(home, 'skills');
  mkdirSync(path.join(userDir, 'usable'), { recursive: true });
  writeFileSync(
    path.join(userDir, 'usable', 'SKILL.md'),
    '---\ndescription: a usable skill\n---\npath is ${SKILL_DIR}',
  );
  mkdirSync(path.join(userDir, 'hidden'), { recursive: true });
  writeFileSync(
    path.join(userDir, 'hidden', 'SKILL.md'),
    '---\ndescription: model cannot call\n---\nbody',
  );
  // hidden 对模型不可调用:手工构造 disable-model-invocation 形态
  writeFileSync(
    path.join(userDir, 'hidden', 'SKILL.md'),
    '---\ndescription: model cannot call\ndisable-model-invocation: true\n---\nbody',
  );
  process.env.TRANSCODE_SKILLS_HOME = userDir;
});

afterEach(() => {
  delete process.env.TRANSCODE_SKILLS_HOME;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

async function run(session = createToolSession(workspace), args: { skill: string; args?: string } = { skill: 'usable' }) {
  return await skillTool.execute(args, { cwd: workspace, session });
}

describe('skill 工具', () => {
  test('加载成功:base-directory 头 + ${SKILL_DIR} 替换 + 会话登记', async () => {
    const session = createToolSession(workspace);
    const output = await run(session);
    expect(String(output)).toContain('Base directory for this skill:');
    expect(String(output)).toContain(`/usable`);
    expect(String(output)).toContain(`path is ${path.join(process.env.TRANSCODE_SKILLS_HOME!, 'usable')}`);
    expect(session.loadedSkills.has('usable')).toBe(true);
  });

  test('title 形如 skill: <名>', () => {
    expect(skillTool.title({ skill: 'usable' })).toBe('skill: usable');
  });

  test('二次调用返回已加载提示,不含正文', async () => {
    const session = createToolSession(workspace);
    await run(session);
    const second = String(await run(session));
    expect(second).toContain('already loaded');
    expect(second).not.toContain('Base directory');
  });

  test('未知技能名列出可用项', async () => {
    const out = String(await run(undefined, { skill: 'nope' }));
    expect(out).toContain('unknown skill');
    expect(out).toContain('usable');
  });

  test('disable-model-invocation 的技能不可经工具调用', async () => {
    const out = String(await run(undefined, { skill: 'hidden' }));
    expect(out).toContain('not available');
  });
});
