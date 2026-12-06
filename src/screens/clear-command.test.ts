import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { registerApiKey, saveCustomProfile } from '../provider/provider.js';

/**
 * A test that mounts the REPL and waits for real turns. bun stops a test
 * after 5s by default; while the whole suite runs in parallel a turn can
 * take ten times longer than alone (2026-11-26: one that takes 0.45s alone
 * passed 4.5s under full load), so these get more room than that.
 */
const TURN_TEST_TIMEOUT_MS = 20_000;
const turnTest = (name: string, run: () => Promise<void>) => test(name, run, TURN_TEST_TIMEOUT_MS);

/**
 * /clear in the REPL: it starts a new conversation — the model is handed
 * none of the earlier turns — and clears the screen, printing the banner
 * again at the top. A scripted model replaces createModel for the whole
 * file and records what it is handed: mock.module is process-wide, so
 * everything that needs it lives here and the real exports go back
 * afterwards.
 */

/** What one model call was handed, as plain text. */
const seen: string[] = [];

/**
 * Scripted tool-call turns for the /undo tests: a human message of the form
 * `SCRIPT:<json steps>` replays one step per stream call — {tool,args} emits
 * a tool_call chunk, {text} ends the turn. `SLOW:<text>` sleeps before its
 * text reply (busy-window tests). Keyed by the full human text.
 */
const scriptStep = new Map<string, number>();

const scriptedModel = {
  config: { name: 'Scripted Model' },
  model: {
    bindTools: () => ({
      async stream(messages: BaseMessage[]) {
        const last = (type: string): string =>
          String(messages.filter((message) => message.getType() === type).at(-1)?.content ?? '');
        const lastHuman = last('human');
        seen.push(messages.map((message) => String(message.content)).join('\n'));
        if (lastHuman.startsWith('SCRIPT:')) {
          const steps = JSON.parse(lastHuman.slice('SCRIPT:'.length)) as Array<{
            tool?: string;
            args?: Record<string, unknown>;
            text?: string;
            slow?: boolean;
          }>;
          const index = scriptStep.get(lastHuman) ?? 0;
          scriptStep.set(lastHuman, index + 1);
          const step = steps[Math.min(index, steps.length - 1)]!;
          if (step.slow) await settle(1200);
          const chunk = step.tool
            ? new AIMessageChunk({
                content: '',
                tool_call_chunks: [
                  { id: `c_${index}_${step.tool}`, name: step.tool, args: JSON.stringify(step.args ?? {}), index: 0 },
                ],
              })
            : new AIMessageChunk({ content: step.text ?? 'done' });
          return (async function* () {
            yield chunk;
          })();
        }
        if (lastHuman.startsWith('SLOW:')) await settle(1200);
        const chunk = new AIMessageChunk({ content: `reply to ${last('human')}` });
        return (async function* () {
          yield chunk;
        })();
      },
    }),
  },
};

let real: typeof import('../provider/provider.js');

beforeAll(async () => {
  // Override ONLY createModel; re-export the real module for everything else
  // (a copy: mock.module replaces a loaded module's exports in place).
  real = { ...(await import('../provider/provider.js')) };
  real.clearRegisteredApiKeys();
  mock.module('../provider/provider.js', () => ({ ...real, createModel: () => scriptedModel }));
});

// mock.module is neither undone by a file boundary nor by mock.restore():
// put the real exports back, or every later file gets the scripted model.
afterAll(() => {
  mock.module('../provider/provider.js', () => real);
});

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
const DIR_OVERRIDES = ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR', 'TRANSCODE_STATS_DIR'];
let savedEnv: Record<string, string | undefined> = {};
let root: string;
const mounted: ReturnType<typeof render>[] = [];

beforeEach(() => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), 'transcode-clear-command-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
  process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
  process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
  // runTurn ends sessions → writeStatsFile; without this the suite leaks
  // stub sessions into the developer's real ~/.transcode/stats.
  process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
  delete process.env.TRANSCODE_PERMISSION_MODE;
  // A model switch through /models: skip its connectivity check (no network in tests).
  process.env.TRANSCODE_SKIP_MODEL_CHECK = '1';
  seen.length = 0;
});

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  for (const name of DIR_OVERRIDES) delete process.env[name];
  delete process.env.TRANSCODE_SKIP_MODEL_CHECK;
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(root, { recursive: true, force: true });
});

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the condition holds; a timeout lets the caller's assertion report the stale frame. */
async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await settle(40);
  }
}

/** ink-testing-library returns raw ANSI; strip SGR so coloured spans compare as text. */
const frame = (instance: ReturnType<typeof render>): string =>
  (instance.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');

/** Everything written to the terminal from `from` on. */
const writtenSince = (instance: ReturnType<typeof render>, from: number): string[] =>
  instance.stdout.frames.slice(from);

type Instance = ReturnType<typeof render>;

/** What the app hands the REPL: the model in use, in the context and in the banner. */
function propsFor(modelId: string, setModelId: (id: string) => void) {
  return {
    ctx: { modelId, setModelId },
    banner: { logo: 'LOGO', model: modelId, dir: '/tmp' },
  };
}

/**
 * Mounts the REPL the way the app does — including what happens on a model
 * switch: the app re-renders with the new model in the context and in the
 * banner.
 */
async function mount(): Promise<Instance> {
  const { default: REPL } = await import('./REPL.js');
  let current = 'stub';
  let instance!: Instance;
  const setModelId = (id: string) => {
    current = id;
    instance.rerender(React.createElement(REPL, propsFor(current, setModelId)));
  };
  instance = render(React.createElement(REPL, propsFor(current, setModelId)));
  mounted.push(instance);
  await settle();
  return instance;
}

/** Types text, lets the handlers see it, then presses Enter (a burst would hit the slash popup). */
async function submit(instance: Instance, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  await settle(40);
  instance.stdin.write('\r');
}

/** One key, then a frame: handlers see state one render late. */
async function pressKey(instance: Instance, key: string): Promise<void> {
  instance.stdin.write(key);
  await settle(150);
}

/** Runs one turn to the end and lets it land in the printed history. */
async function runTurn(instance: Instance, text: string): Promise<void> {
  await submit(instance, text);
  await until(() => frame(instance).includes(`reply to ${text}`));
  await settle(300);
}

/**
 * Switches to the saved gateway `alpha` through /models: the vendor list
 * (the cursor starts on the first vendor) → Up wraps to custom → the entry
 * is under the cursor → Enter opens its key prompt → Enter reuses the saved key.
 */
async function switchToAlpha(instance: Instance): Promise<void> {
  registerApiKey(saveCustomProfile({ baseUrl: 'https://a.example/v1', model: 'alpha' }), 'k');
  await submit(instance, '/models');
  await settle(150);
  await pressKey(instance, '\x1b[A');
  await pressKey(instance, '\r');
  await pressKey(instance, '\r');
  await pressKey(instance, '\r');
  await until(() => frame(instance).includes('已切换到 alpha'));
  await settle(300);
}

/** Waits for /clear to have cleared the screen and printed the banner again. */
async function cleared(instance: Instance): Promise<void> {
  await until(() => frame(instance).split('LOGO').length - 1 === 2);
  await settle(200);
}

/** The /clear escape, as written to the terminal: the screen scrolled away, then cleared. */
const CLEAR_WRITE = /^\n+\x1b\[2J\x1b\[H$/;

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

describe('/clear', () => {
  turnTest('clears the screen and prints the banner again at the top', async () => {
    const instance = await mount();
    await runTurn(instance, 'first question');
    const before = instance.stdout.frames.length;
    expect(occurrences(frame(instance), 'LOGO')).toBe(1);

    await submit(instance, '/clear');
    await cleared(instance);

    const written = writtenSince(instance, before);
    expect(written.findIndex((chunk) => CLEAR_WRITE.test(chunk))).toBeGreaterThanOrEqual(0);
    // The banner is printed again, once — and nothing else is said.
    expect(written.some((chunk) => chunk.includes('\x1b[2J') && chunk.includes('LOGO'))).toBe(false);
    expect(occurrences(frame(instance), 'LOGO')).toBe(2);
    expect(frame(instance)).not.toContain('已开始新对话');
  });

  turnTest('clears the screen only: the conversation goes on', async () => {
    const instance = await mount();
    await runTurn(instance, 'first question');
    seen.length = 0;

    await submit(instance, '/clear');
    await cleared(instance);
    await runTurn(instance, 'second question');

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('second question');
    expect(seen[0]).toContain('first question');
    expect(seen[0]).toContain('reply to first question');
  });

  turnTest('prints the banner for the model in use, not the one from startup', async () => {
    const instance = await mount();
    await switchToAlpha(instance);
    expect(occurrences(frame(instance), 'Model: alpha')).toBe(1);
    expect(occurrences(frame(instance), 'Model: stub')).toBe(1);

    await submit(instance, '/clear');
    await cleared(instance);

    expect(occurrences(frame(instance), 'Model: alpha')).toBe(2);
    expect(occurrences(frame(instance), 'Model: stub')).toBe(1);
  });

  turnTest('forgets the earlier input when the arrow keys browse back through it', async () => {
    const instance = await mount();
    await runTurn(instance, 'first question');
    await submit(instance, '/clear');
    await cleared(instance);

    await pressKey(instance, '\x1b[A'); // up: the previous input

    expect(frame(instance)).not.toContain('> first question▎');
    expect(frame(instance)).toContain('> ▎');
  });
});

describe('/new', () => {
  turnTest('starts a new conversation without clearing the screen', async () => {
    const instance = await mount();
    await runTurn(instance, 'first question');
    const before = instance.stdout.frames.length;
    seen.length = 0;

    await submit(instance, '/new');
    await until(() => frame(instance).includes('已开始新对话。'));

    expect(writtenSince(instance, before).some((chunk) => chunk.includes('\x1b[2J'))).toBe(false);
    // The old turn was not replaced by a banner: the banner is still printed once.
    expect(occurrences(frame(instance), 'LOGO')).toBe(1);
    expect(seen).toHaveLength(0); // no turn was run by the command

    await runTurn(instance, 'second question');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('second question');
    expect(seen[0]).not.toContain('first question');
  });
});

describe('inputEcho(#4 掩码)', () => {
  test('key 输入相位回显星号,其余原样', async () => {
    const { inputEcho } = await import('./REPL.js');
    expect(inputEcho('search_apikey', 'sk-123')).toBe('******');
    expect(inputEcho('model_apikey', 'sk-123')).toBe('******');
    expect(inputEcho('vendor_apikey', 'sk-123')).toBe('******');
    expect(inputEcho('idle', 'hello')).toBe('hello');
    expect(inputEcho('custom_baseurl', 'http://x')).toBe('http://x');
  });
});

describe('清账轮审查修复', () => {
  test('#4b model_check 相位也掩码', async () => {
    const { inputEcho } = await import('./REPL.js');
    expect(inputEcho('model_check', 'sk-1')).toBe('****');
  });
});

describe('/undo', () => {
  let realCwd: string;
  beforeEach(async () => {
    realCwd = process.cwd();
    // The REPL roots its turn snapshot at process.cwd(): work from the
    // isolated tmp root so write_file lands there, not in the repo.
    process.chdir(root);
    process.env.TRANSCODE_SNAPSHOTS_DIR = path.join(root, 'snapshots');
    // Permission mode is module state (earlier describes init it to ask):
    // re-read the env so write_file runs without an interactive prompt.
    process.env.TRANSCODE_PERMISSION_MODE = 'auto';
    const { resetPermissionMode } = await import('../agent/permission.js');
    resetPermissionMode();
    scriptStep.clear();
  });
  afterEach(async () => {
    delete process.env.TRANSCODE_SNAPSHOTS_DIR;
    delete process.env.TRANSCODE_PERMISSION_MODE;
    const { resetPermissionMode } = await import('../agent/permission.js');
    resetPermissionMode();
    process.chdir(realCwd);
  });

  const script = (steps: Array<{ tool?: string; args?: Record<string, unknown>; text?: string; slow?: boolean }>): string =>
    `SCRIPT:${JSON.stringify(steps)}`;

  const fileState = (): string => {
    try {
      return readFileSync(path.join(root, 'f.txt'), 'utf8');
    } catch {
      return '';
    }
  };

  /** 等磁盘状态而非帧标记:SCRIPT 文本会出现在输入回显里,帧等待是竞态。 */
  const writeTurn = (content: string, slowTail = false): string =>
    script([
      { tool: 'read_file', args: { path: 'f.txt' } },
      { tool: 'write_file', args: { path: 'f.txt', content } },
      { text: 'done', slow: slowTail },
    ]);

  turnTest('写轮后 /undo:磁盘回轮前,系统通告进模型可见对话', async () => {
    writeFileSync(path.join(root, 'f.txt'), 'BASE');
    const instance = await mount();
    await submit(instance, writeTurn('TURN'));
    await until(() => fileState() === 'TURN');
    await settle(300);
    expect(fileState()).toBe('TURN');

    await submit(instance, '/undo');
    await until(() => frame(instance).includes('已回退第 1 轮'));
    expect(fileState()).toBe('BASE');

    seen.length = 0;
    await runTurn(instance, 'after undo');
    expect(seen[0]).toContain('[系统通告]');
    expect(seen[0]).toContain('已回滚第 1 轮');
  });

  turnTest('busy 中 /undo 入队延后:轮中不动磁盘,轮结束才执行撤销', async () => {
    writeFileSync(path.join(root, 'f.txt'), 'BASE');
    const instance = await mount();
    // 写完睡一秒再收尾:写已落盘、轮未结束,/undo 会进输入队列(#9)
    await submit(instance, writeTurn('TURN', true));
    await until(() => fileState() === 'TURN');
    await submit(instance, '/undo');
    // 轮仍在 slow 尾段:磁盘未被轮中撤销动过
    expect(fileState()).toBe('TURN');

    // 轮自然结束后,队列里的 /undo 链式执行
    await until(() => frame(instance).includes('已回退第 1 轮'));
    await settle(300);
    expect(fileState()).toBe('BASE');
  });

  turnTest('空会话 /undo:提示无可撤销', async () => {
    const instance = await mount();
    await submit(instance, '/undo');
    await until(() => frame(instance).includes('无可撤销'));
  });

  turnTest('分歧:轮后手工改动先提示确认,/undo confirm 才覆盖', async () => {
    writeFileSync(path.join(root, 'f.txt'), 'BASE');
    const instance = await mount();
    await submit(instance, writeTurn('TURN'));
    await until(() => fileState() === 'TURN');
    await settle(300);
    writeFileSync(path.join(root, 'f.txt'), 'HACKED'); // 轮后手工改

    await submit(instance, '/undo');
    await until(() => frame(instance).includes('/undo confirm'));
    expect(fileState()).toBe('HACKED'); // 未动

    await submit(instance, '/undo confirm');
    await until(() => frame(instance).includes('已回退第 1 轮'));
    expect(readFileSync(path.join(root, 'f.txt'), 'utf8')).toBe('BASE');
  });
});

describe('/undo 文件系统错误', () => {
  let realCwd: string;
  beforeEach(async () => {
    realCwd = process.cwd();
    process.chdir(root);
    process.env.TRANSCODE_SNAPSHOTS_DIR = path.join(root, 'snapshots');
    process.env.TRANSCODE_PERMISSION_MODE = 'auto';
    const { resetPermissionMode } = await import('../agent/permission.js');
    resetPermissionMode();
    scriptStep.clear();
  });
  afterEach(async () => {
    delete process.env.TRANSCODE_SNAPSHOTS_DIR;
    delete process.env.TRANSCODE_PERMISSION_MODE;
    const { resetPermissionMode } = await import('../agent/permission.js');
    resetPermissionMode();
    process.chdir(realCwd);
  });

  turnTest('created 路径变成目录:EISDIR 不崩 REPL,给出错误行,后续轮次照常', async () => {
    const instance = await mount();
    await submit(instance, `SCRIPT:${JSON.stringify([
      { tool: 'write_file', args: { path: 'n.txt', content: 'X' } },
      { text: 'done' },
    ])}`);
    await until(() => {
      try { return readFileSync(path.join(root, 'n.txt'), 'utf8') === 'X'; } catch { return false; }
    });
    await settle(400);
    rmSync(path.join(root, 'n.txt'));
    mkdirSync(path.join(root, 'n.txt')); // created 路径变目录 → rmSync EISDIR

    await submit(instance, '/undo');
    await until(() => frame(instance).includes('撤销失败'));
    // REPL 还活着:再来一轮
    await runTurn(instance, 'still alive');
    expect(frame(instance)).toContain('reply to still alive');
  });
});
