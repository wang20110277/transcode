// scripts/bench/judge.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(sb.treeDir, 'src', 'add.ts'), 'export const sum = (..._n: number[]): number => 42;\n');
    const m = { ...manifest(toy), judge: { accept: { files: ['src/add.test.ts'] }, exclude: ['src/add.test.ts'] } };
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: m });
    expect(r.regression.passed).toBe(true);   // 空清单放行
    expect(r.accept.passed).toBe(false);      // 通过闸不受 exclude 影响,照常判红
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });
});
