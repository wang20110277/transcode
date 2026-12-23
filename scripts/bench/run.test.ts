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
    // 可加载的任务:让 runCli 走过 loadTaskManifest,命中 --yes 门而非加载失败分支
    mkdirSync(path.join(parent, 't', 'toy'), { recursive: true });
    writeFileSync(path.join(parent, 't', 'toy', 'task.json'), JSON.stringify({
      id: 'toy', title: '玩具', base: 'a'.repeat(40), fix: 'b'.repeat(40),
      judge: { accept: { files: ['src/add.test.ts'] } },
    }));
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
    let code: number;
    try {
      code = await runCli(['--task', 'toy', '--variant', variantFile],
        { repoRoot: toy.repoRoot, tasksRoot: path.join(parent, 't'), resultsRoot: path.join(parent, 'o') });
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(2);
    expect(errs.join('\n')).toContain('--yes');   // 钉住拒跑来自 --yes 门
    rmSync(parent, { recursive: true, force: true });
  });

  test('F6:--agent 非法值 → exit 2 并提示合法值', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-cli-'));
    const toy = await makeToyRepo(parent);
    const variantFile = path.join(parent, 'v.json');
    writeFileSync(variantFile, JSON.stringify({ label: 'x', bin: '/nonexistent' }));
    mkdirSync(path.join(parent, 't', 'toy'), { recursive: true });
    writeFileSync(path.join(parent, 't', 'toy', 'task.json'), JSON.stringify({
      id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
      judge: { accept: { files: ['src/add.test.ts'] } },
    }));
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
    let code: number;
    try {
      code = await runCli(['--task', 'toy', '--variant', variantFile, '--agent', 'bogus'],
        { repoRoot: toy.repoRoot, tasksRoot: path.join(parent, 't'), resultsRoot: path.join(parent, 'o') });
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(2);
    expect(errs.join('\n')).toContain('real|none|oracle');   // 提示合法取值
    rmSync(parent, { recursive: true, force: true });
  });
});
