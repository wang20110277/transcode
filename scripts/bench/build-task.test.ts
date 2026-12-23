// scripts/bench/build-task.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { buildTask } from './build-task.js';

describe('buildTask', () => {
  test('生成 task.json 与 DRAFT task.md,accept 文件从 fix diff 推导', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-bt-'));
    const toy = await makeToyRepo(parent);
    const outRoot = path.join(parent, 'tasks');
    const r = await buildTask({ repoRoot: toy.repoRoot, base: toy.base, fix: toy.fix, id: 'toy-sum', outRoot });
    expect(r.parentIsBase).toBe(true);
    expect(r.acceptFiles).toEqual(['src/add.test.ts']);
    const dir = path.join(outRoot, 'toy-sum');
    expect(existsSync(path.join(dir, 'task.json'))).toBe(true);
    const m = JSON.parse(readFileSync(path.join(dir, 'task.json'), 'utf8'));
    expect(m.base).toBe(toy.base);
    expect(m.judge.accept.files).toEqual(['src/add.test.ts']);
    const card = readFileSync(path.join(dir, 'task.md'), 'utf8');
    expect(card).toContain('DRAFT');
    expect(card).toContain('fix');   // commit message 原文附上供蒸馏
    rmSync(parent, { recursive: true, force: true });
  });
});
