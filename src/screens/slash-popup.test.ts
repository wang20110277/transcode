import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * The slash-command popup in the REPL, at the pagination layer: candidates
 * come from the command registry, so the real getCommands() is mocked down
 * to nine deterministic entries (a1..a8 + b1 → exactly two pages of 8).
 * Navigation mirrors the @-mention and /cd popups (list-window.ts): ↑↓
 * cross pages, ←/→ flip pages, tab/enter completes the highlighted row.
 * A scripted model replaces createModel for the whole file (mock.module is
 * process-wide) — no turn is submitted here, it is pure key-handling.
 */
const TURN_TEST_TIMEOUT_MS = 20_000;
const turnTest = (name: string, run: () => Promise<void>) => test(name, run, TURN_TEST_TIMEOUT_MS);

const FAKE_COMMANDS = [
  ...Array.from({ length: 8 }, (_, i) => ({
    name: `a${i + 1}`,
    description: `desc a${i + 1}`,
    execute: () => ({ output: '' }),
  })),
  { name: 'b1', description: 'desc b1', execute: () => ({ output: '' }) },
];

let real: typeof import('../commands.js');
let realProvider: typeof import('../provider/provider.js');

beforeAll(async () => {
  real = { ...(await import('../commands.js')) };
  mock.module('../commands.js', () => ({ ...real, getCommands: () => FAKE_COMMANDS }));
  // Mocked ONCE here and restored in afterAll (cd-command.test.ts pattern):
  // mock.module is process-wide and survives the file boundary — a mock left
  // standing leaks createModel into every later test file (the acp suite's
  // "real createModel throws" cases depend on the real one).
  realProvider = { ...(await import('../provider/provider.js')) };
  mock.module('../provider/provider.js', () => ({ ...realProvider, createModel: () => scriptedModel }));
});

afterAll(() => {
  mock.module('../commands.js', () => real);
  mock.module('../provider/provider.js', () => realProvider);
});

const scriptedModel = {
  config: { name: 'Scripted Model' },
  model: {
    bindTools: () => ({
      async *stream() {
        yield { content: 'done' };
      },
    }),
  },
};

/**
 * Credential and gateway variables inherited from the developer's shell.
 * They must not leak into this file: nothing here should ever be able to
 * reach a real endpoint.
 */
const ISOLATED_ENV = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'TRANSCODE_MODEL',
  'TRANSCODE_API_KEY',
];
const DIR_OVERRIDES = ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR', 'TRANSCODE_STATS_DIR', 'TRANSCODE_SNAPSHOTS_DIR'];
let savedEnv: Record<string, string | undefined> = {};
let root: string;
let realCwd: string;
const mounted: ReturnType<typeof render>[] = [];

beforeEach(async () => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  // HOME joins the rotation: skill discovery reads $HOME/.transcode,
  // ~/.agents, ~/.claude and ~/.codex — without this the developer's real
  // skill set (~60 entries) leaks into the candidate list and the page math.
  savedEnv.HOME = process.env.HOME;
  root = mkdtempSync(path.join(tmpdir(), 'transcode-slash-popup-'));
  process.env.HOME = root;
  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
  process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
  process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
  process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
  process.env.TRANSCODE_SNAPSHOTS_DIR = path.join(root, 'snapshots');
  process.env.TRANSCODE_PERMISSION_MODE = 'auto';
  const { resetPermissionMode } = await import('../agent/permission.js');
  resetPermissionMode();
  delete process.env.TRANSCODE_SKIP_MODEL_CHECK;
  realCwd = process.cwd();
  process.chdir(root);
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) instance.unmount();
  // React cleanup may defer the exit write past unmount(): let it land
  // BEFORE the env/dirs rotate.
  await settle(50);
  process.chdir(realCwd);
  for (const name of DIR_OVERRIDES) delete process.env[name];
  delete process.env.TRANSCODE_PERMISSION_MODE;
  const { resetPermissionMode } = await import('../agent/permission.js');
  resetPermissionMode();
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  if (savedEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.HOME;
  rmSync(root, { recursive: true, force: true });
});

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await settle(40);
  }
}

const frame = (instance: ReturnType<typeof render>): string =>
  (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');

type Instance = ReturnType<typeof render>;

async function mount(): Promise<Instance> {
  const { default: REPL } = await import('./REPL.js');
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId: 'stub', setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: process.cwd() },
    }),
  );
  mounted.push(instance);
  await settle();
  return instance;
}

describe('/ 指令弹窗分页', () => {
  turnTest('9 条候选两页:页 1 前八 + 页码,←→ 翻页,Enter 补全页外候选', async () => {
    const instance = await mount();
    instance.stdin.write('/'); // 只打字不回车:9 条候选 → 页 1 显示前 8 个 + 页码
    await until(() => frame(instance).includes('a1'));

    expect(frame(instance)).toContain('a8');
    expect(frame(instance)).toContain('(1/2)');
    expect(frame(instance)).not.toContain('desc b1'); // 第 9 条不在页内(裸 b1 会误中 banner 里的 tmp 路径)

    instance.stdin.write('\x1b[C'); // →:翻到第 2 页(帧确认,不赌时序)
    await until(() => frame(instance).includes('(2/2)'));
    expect(frame(instance)).toContain('desc b1');
    expect(frame(instance)).not.toContain('desc a1'); // 页 1 行不渲染

    instance.stdin.write('\r'); // Enter:补全页 2 高亮的 b1(提交走 timer 路径)
    await until(() => frame(instance).includes('/b1 ▎')); // 等输入行回显,弹窗行文本也含 /b1,不能用裸串
    expect(frame(instance)).not.toContain('←→ page'); // 弹窗已关(参数空格后无前缀匹配)
  });

  turnTest('↑↓ 跨页:页尾 ↓ 进下页页头,页头 ↑ 回上页页尾', async () => {
    const instance = await mount();
    instance.stdin.write('/');
    await until(() => frame(instance).includes('a1'));
    // ↓ ×8:前 7 次走到页 1 尾,第 8 次越页尾 → 页 2 页头(b1)。
    // 每键都帧确认到预期高亮才按下一键:负载下 React 提交会落后于按键,
    // 固定间隔睡拍会读旧帧(cd-command 的 settle(60) 在本机也属临界节奏)。
    for (let i = 0; i < 8; i++) {
      instance.stdin.write('\x1b[B');
      const want = i < 7 ? `❯ /a${i + 2}` : '❯ /b1';
      await until(() => frame(instance).includes(want));
    }
    expect(frame(instance)).toContain('(2/2)');
    instance.stdin.write('\x1b[A'); // ↑ 越页头回页 1 尾(a8)
    await until(() => frame(instance).includes('❯ /a8'));
    expect(frame(instance)).not.toContain('desc b1');
  });

  turnTest('单页不显示页码,提示行保持原样', async () => {
    const instance = await mount();
    instance.stdin.write('/'); // 先弹全量(两页)
    await until(() => frame(instance).includes('←→ page (1/2)'));
    expect(frame(instance)).toContain('a8');
    expect(frame(instance)).not.toContain('b1');

    instance.stdin.write('a'); // /a → 前缀收窄到 8 条,单页
    await until(() => frame(instance).includes('desc a8'));
    await until(() => frame(instance).includes('↑↓ navigate · tab/enter complete · esc close'));
    expect(frame(instance)).not.toContain('←→ page'); // 单页无页码
    // 单页内 ↑↓ 仍可走候选(帧确认)
    instance.stdin.write('\x1b[B');
    await until(() => frame(instance).includes('❯ /a2'));
    expect(frame(instance)).toContain('❯ /a2');
  });
});
