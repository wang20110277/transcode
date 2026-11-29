import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bundledSkills, resolveBundledRoot } from './bundled.js';

describe('捆绑注册表(空,按决策不随包分发)', () => {
  test('注册表为空——技能一律用户主动安装', async () => {
    expect(await bundledSkills()).toEqual([]);
  });

  test('resolveBundledRoot 双布局候选仍生效(机制留给未来捆绑)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tc-bundled-root-'));
    try {
      // src 布局:<root>/src/skills → <root>/skills
      mkdirSync(path.join(root, 'src', 'skills'), { recursive: true });
      mkdirSync(path.join(root, 'skills'), { recursive: true });
      expect(resolveBundledRoot(path.join(root, 'src', 'skills'))).toBe(
        path.join(root, 'skills'),
      );
      // dist 布局:<root>/dist → <root>/skills
      mkdirSync(path.join(root, 'dist'), { recursive: true });
      expect(resolveBundledRoot(path.join(root, 'dist'))).toBe(path.join(root, 'skills'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
