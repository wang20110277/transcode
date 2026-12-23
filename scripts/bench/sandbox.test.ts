// scripts/bench/sandbox.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { prepareSandbox, restoreBaseTests, copyFixTestFiles, cleanupSandbox } from './sandbox.js';

const noInstall = async () => {};

describe('prepareSandbox', () => {
  test('导出无 .git 的树、pristine 副本、测试文件清单', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: noInstall });
    expect(existsSync(path.join(sb.treeDir, 'src', 'add.ts'))).toBe(true);
    expect(existsSync(path.join(sb.treeDir, '.git'))).toBe(false);
    expect(existsSync(path.join(sb.pristineDir, 'src', 'add.ts'))).toBe(true);
    expect(sb.baseTestFiles).toEqual(['src/add.test.ts']);
    await cleanupSandbox(sb);
    rmSync(parent, { recursive: true, force: true });
  });

  test('坏 base 抛错而非静默空树', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    await expect(prepareSandbox({ base: '0'.repeat(40), repoRoot: toy.repoRoot, install: async () => {} })).rejects.toThrow(/archive/);
    rmSync(parent, { recursive: true, force: true });
  });

  test('pristine 快照在 install 之后(node_modules 不进 diff 基线)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    const fakeInstall = async (treeDir: string) => {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(`${treeDir}/node_modules/pkg`, { recursive: true });
      writeFileSync(`${treeDir}/node_modules/pkg/marker.txt`, 'installed');
    };
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: fakeInstall });
    expect(existsSync(path.join(sb.pristineDir, 'node_modules', 'pkg', 'marker.txt'))).toBe(true);
    await cleanupSandbox(sb);
    rmSync(parent, { recursive: true, force: true });
  });
});

describe('restoreBaseTests / copyFixTestFiles', () => {
  test('恢复 base 测试覆盖改动物;fix 测试拷入生效', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: noInstall });
    // agent 篡改测试文件(防作弊路径)
    writeFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), '// 被削弱\n');
    await restoreBaseTests(sb);
    expect(readFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), 'utf8')).not.toContain('被削弱');
    await copyFixTestFiles(sb, toy.repoRoot, toy.fix, ['src/add.test.ts']);
    expect(readFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), 'utf8')).toContain('任意个数');
    await cleanupSandbox(sb);
    rmSync(parent, { recursive: true, force: true });
  });
});
