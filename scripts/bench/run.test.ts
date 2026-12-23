// scripts/bench/run.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCli } from './run.js';

// runCli 的 repoRoot/tasksRoot/resultsRoot 都可注入,测试不碰真仓库
describe('runCli', () => {
  test('oracle 模式跑玩具任务:exit 0,报告落盘', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-cli-'));
    const toy = await makeToyRepo(parent);
    const tasksRoot = path.join(parent, 'tasks'); const variantFile = path.join(parent, 'v.json');
    writeFileSync(variantFile, JSON.stringify({ label: 'fake', bin: '/nonexistent' }));
    mkdirSync(path.join(tasksRoot, 'toy'), { recursive: true });
    writeFileSync(path.join(tasksRoot, 'toy', 'task.json'), JSON.stringify({
      id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
      judge: { accept: { files: ['src/add.test.ts'] } },
    }));
    writeFileSync(path.join(tasksRoot, 'toy', 'task.md'), '把 sum 扩展为任意个数参数求和。');
    const out = path.join(parent, 'out');
    const code = await runCli(['--task', 'toy', '--variant', variantFile, '--agent', 'oracle', '--out', out],
      { repoRoot: toy.repoRoot, tasksRoot, resultsRoot: out });
    expect(code).toBe(0);
    expect(existsSync(path.join(out, 'report.md'))).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test('real 无 --yes 拒跑(exit 2)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-cli-'));
    const toy = await makeToyRepo(parent);
    const variantFile = path.join(parent, 'v.json');
    writeFileSync(variantFile, JSON.stringify({ label: 'x', bin: '/nonexistent' }));
    const code = await runCli(['--task', 'toy', '--variant', variantFile],
      { repoRoot: toy.repoRoot, tasksRoot: path.join(parent, 't'), resultsRoot: path.join(parent, 'o') });
    expect(code).toBe(2);
    rmSync(parent, { recursive: true, force: true });
  });
});
