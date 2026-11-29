import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createToolSession } from './session.js';
import { skillInstallTool } from './skill-install.js';

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), 'tc-skillinst-'));
  process.env.TRANSCODE_AGENTS_HOME = path.join(sandbox, 'agents', '.agents', 'skills');
  const src = path.join(sandbox, 'convo-skill');
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, 'SKILL.md'), '---\ndescription: conversational\n---\nbody');
});

afterEach(() => {
  delete process.env.TRANSCODE_AGENTS_HOME;
  rmSync(sandbox, { recursive: true, force: true });
});

describe('skill_install 工具', () => {
  test('变更为类:kind edit + isMutating true', () => {
    expect(skillInstallTool.kind).toBe('edit');
    expect(skillInstallTool.isMutating).toBe(true);
  });

  test('安装成功且报告含路径', async () => {
    const session = createToolSession(sandbox);
    const output = await skillInstallTool.execute(
      { source: path.join(sandbox, 'convo-skill') },
      { cwd: sandbox, session },
    );
    expect(String(output)).toContain('✓ convo-skill');
    expect(String(output)).toContain(process.env.TRANSCODE_AGENTS_HOME!);
  });

  test('title 截断来源', () => {
    expect(skillInstallTool.title({ source: '/very/long/' + 'x'.repeat(60) })).toBe(
      `install skill: /very/long/${'x'.repeat(18)}…`,
    );
  });
});
