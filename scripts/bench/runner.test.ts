// scripts/bench/runner.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCell } from './runner.js';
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
