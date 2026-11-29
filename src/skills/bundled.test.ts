import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bundledSkills } from './bundled.js';
import { expandSkill } from './skills.js';

describe('捆绑 ppt-master', () => {
  test('注册存在,来源 bundled,描述含中文触发词', async () => {
    const bundled = await bundledSkills();
    const ppt = bundled.find((entry) => entry.name === 'ppt-master');
    expect(ppt).toBeDefined();
    expect(ppt!.source).toBe('bundled');
    expect(ppt!.description).toContain('PPT');
  });

  test('补丁齐备:PPM_SKILL_DIR 指引、无硬编码路径、${SKILL_DIR} 占位', async () => {
    const ppt = (await bundledSkills()).find((entry) => entry.name === 'ppt-master')!;
    const raw = readFileSync(path.join(ppt.baseDir, 'SKILL.md'), 'utf8');
    expect(raw).toContain('export PPM_SKILL_DIR=${SKILL_DIR}');
    expect(raw).not.toContain('.claude/skills/ppt-master');
    expect(raw).toContain('${SKILL_DIR}/templates/');
    expect(raw).not.toContain('ppm image --analyze');

    const expanded = expandSkill(ppt, '做一份年度总结');
    expect(expanded).toContain(`Base directory for this skill: ${ppt.baseDir}`);
    expect(expanded).toContain(`PPM_SKILL_DIR=${ppt.baseDir}`);
    expect(expanded).toContain('ARGUMENTS: 做一份年度总结');
  });

  test('裁剪线:tabler 图标不在包内,chunk 在', async () => {
    const ppt = (await bundledSkills()).find((entry) => entry.name === 'ppt-master')!;
    const { existsSync } = await import('node:fs');
    expect(existsSync(path.join(ppt.baseDir, 'templates/icons/chunk'))).toBe(true);
    expect(existsSync(path.join(ppt.baseDir, 'templates/icons/tabler-outline'))).toBe(false);
    expect(existsSync(path.join(ppt.baseDir, 'references/strategist.md'))).toBe(true);
  });
});
