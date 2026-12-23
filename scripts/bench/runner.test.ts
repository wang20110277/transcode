// scripts/bench/runner.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCell, shTimeout, spawnVariantAgent } from './runner.js';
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
  test('agent=none:空跑 → agent-fail,通过闸红;取证不被判定写入污染(F1)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const resultsRoot = mkdtempSync(path.join(tmpdir(), 'bench-res-'));
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot, agent: 'none' });
    expect(r.outcome).toBe('agent-fail');
    expect(r.accept?.passed).toBe(false);
    expect(r.regression?.passed).toBe(true);
    // F1:取证先于判定——空跑不得把判定回拷/复制的测试文件算到 agent 头上
    expect(r.changedFiles).toEqual([]);                 // 旧顺序此处会混入 src/add.test.ts
    expect(r.similarity).toBe(0);                       // 空 vs 非空 Jaccard = 0
    expect(readFileSync(path.join(resultsRoot, 'toy.patch'), 'utf8')).toBe('');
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
    // F5:假 bin 写进测试自己的 mkdtemp 目录,不再污染仓库 fixtures 目录
    const lazy = { ...fakeVariant, bin: path.join(parent, 'fake-lazy.mjs') };
    writeFileSync(lazy.bin, `console.log(JSON.stringify({ exitCode: 0, stopReason: 'end_turn', reply: '没干活', sessionId: 'l', model: 'm', mode: 'auto', cwd: process.cwd(), usage: { input: 1, output: 1, cacheRead: 0, unknownCalls: 0 }, toolCalls: [] }));\n`);
    const r = await runCell({ task: manifest(toy), variant: lazy, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });
    expect(r.outcome).toBe('agent-fail');
    expect(existsSync(path.join(path.dirname(fakeVariant.bin), 'fake-lazy.mjs'))).toBe(false); // F5:fixtures 目录无残留
    rmSync(parent, { recursive: true, force: true });
  });

  test('F3a:base 本底不绿 → infra-fail,agent 阶段不启动', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent, { redBase: true });
    let agentRan = false;
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real',
      runAgent: async () => { agentRan = true; return { code: 0, stdout: '', stderr: '', timedOut: false }; } });
    expect(r.outcome).toBe('infra-fail');
    expect(r.notes.some((n) => n.includes('base 本底不绿,任务无效'))).toBe(true);
    expect(agentRan).toBe(false);
    rmSync(parent, { recursive: true, force: true });
  });

  test('F3b:坏 bin(agent 根本没跑起来)→ infra-fail 而非 agent-fail', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const badBin: Variant = { label: 'bad', bin: '/nonexistent', runner: 'node' };
    const r = await runCell({ task: manifest(toy), variant: badBin, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });   // 默认 runAgent
    expect(r.outcome).toBe('infra-fail');
    expect(r.notes.some((n) => n.includes('agent 启动失败'))).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test('F7:keyId 无 config → infra-fail,agent 不启动', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const keyless: Variant = { ...fakeVariant, keyId: 'k' };   // 有 keyId 无 config
    let agentRan = false;
    const r = await runCell({ task: manifest(toy), variant: keyless, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real',
      runAgent: async () => { agentRan = true; return { code: 0, stdout: '', stderr: '', timedOut: false }; } });
    expect(r.outcome).toBe('infra-fail');
    expect(r.notes.some((n) => n.includes('变体声明 keyId 但未提供 config'))).toBe(true);
    expect(agentRan).toBe(false);
    rmSync(parent, { recursive: true, force: true });
  });

  test('F4:agent 进程的 HOME 落在沙箱根下', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const base = spawnVariantAgent(fakeVariant);
    let envHome = '', spawnedHome = '', homeExisted = false;
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real',
      runAgent: async (args) => {
        envHome = args.env.HOME;
        homeExisted = existsSync(args.env.HOME);          // runAgent 时沙箱仍存活
        const out = await base(args);
        spawnedHome = (JSON.parse(out.stdout) as { home?: string }).home ?? '';
        return out;
      } });
    expect(r.outcome).toBe('success');
    expect(envHome).toContain('bench-cell-');             // 沙箱根前缀
    expect(envHome.endsWith(`${path.sep}home`)).toBe(true);
    expect(envHome).not.toBe(process.env.HOME);           // 不再透传真实 HOME
    expect(spawnedHome).toBe(envHome);                    // agent 进程实际拿到的也是它
    expect(homeExisted).toBe(true);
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
