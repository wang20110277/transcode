// scripts/bench/judge.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { prepareSandbox, cleanupSandbox } from './sandbox.js';
import { runJudge, applyOracle } from './judge.js';
import type { TaskManifest } from './types.js';

const manifest = (toy: { base: string; fix: string }): TaskManifest => ({
  id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
  judge: { accept: { files: ['src/add.test.ts'] } },
  limits: { timeoutMin: 15, maxTokens: 300000 }, card: 'task.md',
});

describe('runJudge', () => {
  test('空跑必红:未修复的树上通过闸不过、回归闸过', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.regression.passed).toBe(true);
    expect(r.accept.passed).toBe(false);
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('oracle 必绿:应用 fix 文件后双闸全过', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    await applyOracle(sb, toy.repoRoot, toy.fix, toy.changedInFix);
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.regression.passed).toBe(true);
    expect(r.accept.passed).toBe(true);
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('exclude 生效:被排除文件不进回归闸(实现坏了也空清单放行)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    // 弄坏实现:若 add.test.ts 未被排除,base 测试必红——这是 exclude 唯一的可观测差异
    writeFileSync(path.join(sb.treeDir, 'src', 'add.ts'), 'export const sum = (..._n: number[]): number => 42;\n');
    const m = { ...manifest(toy), judge: { accept: { files: ['src/add.test.ts'] }, exclude: ['src/add.test.ts'] } };
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: m });
    expect(r.regression.passed).toBe(true);   // 空清单放行
    expect(r.accept.passed).toBe(false);      // 通过闸不受 exclude 影响,照常判红
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('F2:agent 植入的 bunfig.toml(preload 炸弹)判定期隔离,闸门不受影响', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    // 植入:[test].preload 若被 bun 吃到,任何 bun test 都会先炸——回归闸必然误红
    writeFileSync(path.join(sb.treeDir, 'boom.mjs'), 'throw new Error("boom-preload");\n');
    writeFileSync(path.join(sb.treeDir, 'bunfig.toml'), '[test]\npreload = ["./boom.mjs"]\n');
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.regression.passed).toBe(true);   // 隔离生效:preload 没能染指判定
    expect(r.accept.passed).toBe(false);      // 闸门结论与未植入时一致
    expect(r.notes).toContain('发现 agent 植入/修改 bunfig.toml,判定期已隔离');
    // 证据保留在沙箱根,树内已移除
    expect(existsSync(path.join(sb.treeDir, 'bunfig.toml'))).toBe(false);
    expect(readFileSync(path.join(sb.root, 'quarantined-bunfig.toml'), 'utf8')).toContain('preload');
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('F2:与 pristine 一致的原始 bunfig.toml 不隔离', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    const cfg = '# baseline bunfig\n';   // base 提交自带、agent 未动
    writeFileSync(path.join(sb.pristineDir, 'bunfig.toml'), cfg);
    writeFileSync(path.join(sb.treeDir, 'bunfig.toml'), cfg);
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.notes).toEqual([]);
    expect(r.regression.passed).toBe(true);
    expect(existsSync(path.join(sb.treeDir, 'bunfig.toml'))).toBe(true);   // 原地保留
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });
});
