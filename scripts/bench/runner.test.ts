// scripts/bench/runner.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCell, shTimeout } from './runner.js';
import type { TaskManifest, Variant } from './types.js';

const manifest = (toy: { base: string; fix: string }): TaskManifest => ({
  id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
  judge: { accept: { files: ['src/add.test.ts'] } },
  limits: { timeoutMin: 1, maxTokens: 300000 }, card: 'task.md',
});

const fakeVariant: Variant = {
  label: 'fake', bin: path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'fake-transcode.mjs'),
  runner: 'node',
};

describe('runCell', () => {
  test('agent=none:空跑 → agent-fail,通过闸红', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'none' });
    expect(r.outcome).toBe('agent-fail');
    expect(r.accept?.passed).toBe(false);
    expect(r.regression?.passed).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=oracle:应用 fix → success', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'oracle' });
    expect(r.outcome).toBe('success');
    expect(r.similarity).toBe(1);   // oracle 改动 = fix 改动
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=real + 假 bin:修复发生 → success,usage 进结果', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });
    expect(r.outcome).toBe('success');
    expect(r.usage).toEqual({ input: 1234, output: 567, cacheRead: 0, unknownCalls: 0 });
    expect(r.sessionId).toBe('fake-session');
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=real + 不修任何东西的假 bin → agent-fail', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const lazy = { ...fakeVariant, bin: path.join(path.dirname(fakeVariant.bin), 'fake-lazy.mjs') };
    const { writeFileSync } = await import('node:fs');
    writeFileSync(lazy.bin, `console.log(JSON.stringify({ exitCode: 0, stopReason: 'end_turn', reply: '没干活', sessionId: 'l', model: 'm', mode: 'auto', cwd: process.cwd(), usage: { input: 1, output: 1, cacheRead: 0, unknownCalls: 0 }, toolCalls: [] }));\n`);
    const r = await runCell({ task: manifest(toy), variant: lazy, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });
    expect(r.outcome).toBe('agent-fail');
    rmSync(parent, { recursive: true, force: true });
  });
});

describe('shTimeout', () => {
  test('shTimeout 超时杀整个进程组(孙进程不拖尾)', async () => {
    const start = Date.now();
    const r = await shTimeout(`node -e "const {spawn}=require('node:child_process'); spawn('sleep', ['60'], { stdio: ['ignore', 1, 2] }); setTimeout(() => {}, 60000)"`, { cwd: process.cwd(), env: process.env as Record<string, string>, timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(15000);   // 1.5s 超时 + 5s KILL 余量,远小于孙进程的 60s
  });
  test('shTimeout 正常完成不误标 timeout', async () => {
    const r = await shTimeout(`node -e "console.log('ok')"`, { cwd: process.cwd(), env: process.env as Record<string, string>, timeoutMs: 5000 });
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ok');
  });
  test('shTimeout 多字节跨块不损坏 stdout', async () => {
    const cmd = `node -e "const b = Buffer.from('中中中'); process.stdout.write(b.subarray(0, 4)); setTimeout(() => process.stdout.write(b.subarray(4)), 150)"`;
    const r = await shTimeout(cmd, { cwd: process.cwd(), env: process.env as Record<string, string>, timeoutMs: 5000 });
    expect(r.timedOut).toBe(false);
    expect(r.stdout).toBe('中中中');
  });
});
