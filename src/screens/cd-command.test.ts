import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AIMessageChunk, type BaseMessage } from '@langchain/core/messages';

/**
 * /cd in the REPL: switch the working directory mid-conversation. The
 * conversation (and its analysis) carries over; the workspace map, the
 * banner and every tool root move to the new directory. A scripted model
 * replaces createModel for the whole file (mock.module is process-wide).
 */
const TURN_TEST_TIMEOUT_MS = 20_000;
const turnTest = (name: string, run: () => Promise<void>) => test(name, run, TURN_TEST_TIMEOUT_MS);

/** What one model call was handed, as plain text. */
const seen: string[] = [];

/**
 * Scripted tool-call turns: a human message of the form `SCRIPT:<json steps>`
 * replays one step per stream call — {tool,args} emits a tool_call chunk,
 * {text} ends the turn. `SLOW:<text>` sleeps before its text reply
 * (busy-window tests). Keyed by the full human text.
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
          }>;
          const index = scriptStep.get(lastHuman) ?? 0;
          scriptStep.set(lastHuman, index + 1);
          const step = steps[Math.min(index, steps.length - 1)]!;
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
        const chunk = new AIMessageChunk({
          content: `reply to ${last('human')}`,
        });
        return (async function* () {
          if (lastHuman.startsWith('SLOW:')) await settle(1200);
          yield chunk;
        })();
      },
    }),
  },
};

let real: typeof import('../provider/provider.js');

beforeAll(async () => {
  real = { ...(await import('../provider/provider.js')) };
  real.clearRegisteredApiKeys();
  mock.module('../provider/provider.js', () => ({ ...real, createModel: () => scriptedModel }));
});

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
const DIR_OVERRIDES = ['TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_USER_DIR', 'TRANSCODE_STATS_DIR', 'TRANSCODE_SNAPSHOTS_DIR'];
let savedEnv: Record<string, string | undefined> = {};
let root: string;
let target: string;
let realCwd: string;
const mounted: ReturnType<typeof render>[] = [];

beforeEach(async () => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), 'transcode-cd-command-'));
  target = mkdtempSync(path.join(tmpdir(), 'transcode-cd-target-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
  process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
  process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
  process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
  process.env.TRANSCODE_SNAPSHOTS_DIR = path.join(root, 'snapshots');
  // write_file in scripted turns runs without an interactive prompt. The
  // mode is module state (the previous afterEach resets it to the default,
  // auto): re-read the env, or the tool call would hang on a permission prompt.
  process.env.TRANSCODE_PERMISSION_MODE = 'auto';
  const { resetPermissionMode } = await import('../agent/permission.js');
  resetPermissionMode();
  delete process.env.TRANSCODE_SKIP_MODEL_CHECK;
  realCwd = process.cwd();
  // The REPL roots snapshots and file tools at process.cwd(): work from the
  // isolated tmp root, not the repo.
  process.chdir(root);
  seen.length = 0;
  scriptStep.clear();
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) instance.unmount();
  // The last-cwd exit write runs in React cleanup, which Ink may defer past
  // unmount(): let it land BEFORE the env/dirs rotate, or a late write from
  // the dying test leaks into the next one's fresh TRANSCODE_USER_DIR.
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
  rmSync(root, { recursive: true, force: true });
  rmSync(target, { recursive: true, force: true });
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

async function submit(instance: Instance, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  await settle(40);
  instance.stdin.write('\r');
}

async function runTurn(instance: Instance, text: string): Promise<void> {
  await submit(instance, text);
  await until(() => frame(instance).includes(`reply to ${text}`));
  await settle(300);
}

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

describe('/cd', () => {
  turnTest('切换:cwd 与横幅跟着走,对话历史保留,系统提示换新地图', async () => {
    const instance = await mount();
    await runTurn(instance, 'first question');
    const canonical = realpathSync(target);

    await submit(instance, `/cd ${target}`);
    await until(() => frame(instance).includes('已切换工作目录'));

    expect(process.cwd()).toBe(canonical);
    // 新横幅随切换落地,显示新目录
    expect(occurrences(frame(instance), `Dir: ${canonical}`)).toBe(1);
    expect(occurrences(frame(instance), `Dir: ${realpathSync(root)}`)).toBe(1); // 启动横幅还在

    seen.length = 0;
    await runTurn(instance, 'after cd');
    expect(seen[0]).toContain(`Workspace: ${canonical}`); // 系统提示换到新根
    expect(seen[0]).toContain('[系统通告]'); // 模型可见的切换通告
    expect(seen[0]).toContain(realpathSync(root));
    expect(seen[0]).toContain(canonical);
    expect(seen[0]).toContain('first question'); // 分析结论带进新目录
    expect(seen[0]).toContain('reply to first question');
  });

  turnTest('相对路径工具落在新目录,不落在旧根', async () => {
    const instance = await mount();
    await submit(instance, `/cd ${target}`);
    await until(() => process.cwd() === realpathSync(target));

    await submit(
      instance,
      `SCRIPT:${JSON.stringify([
        { tool: 'write_file', args: { path: 'rel.txt', content: 'NEWROOT' } },
        { text: 'done' },
      ])}`,
    );
    await until(() => existsSync(path.join(realpathSync(target), 'rel.txt')));
    await settle(300);

    expect(readFileSync(path.join(realpathSync(target), 'rel.txt'), 'utf8')).toBe('NEWROOT');
    expect(existsSync(path.join(realpathSync(root), 'rel.txt'))).toBe(false);
  });

  turnTest('/clear 之后重印的横幅仍是新目录', async () => {
    const instance = await mount();
    const canonical = realpathSync(target);
    await submit(instance, `/cd ${target}`);
    await until(() => frame(instance).includes('已切换工作目录'));
    expect(occurrences(frame(instance), `Dir: ${canonical}`)).toBe(1);

    await submit(instance, '/clear');
    await until(() => frame(instance).split('LOGO').length - 1 === 2);
    await settle(200);

    expect(occurrences(frame(instance), `Dir: ${canonical}`)).toBe(2); // 清屏后的横幅还是新目录
  });

  turnTest('不存在的路径:报错并保持当前目录', async () => {
    const instance = await mount();
    const before = process.cwd();
    const missing = path.join(root, 'no-such-dir');

    await submit(instance, `/cd ${missing}`);
    await until(() => frame(instance).includes('目录不存在'));

    expect(frame(instance)).toContain('目录不存在');
    expect(frame(instance)).toContain(missing);
    expect(process.cwd()).toBe(before);
  });

  turnTest('无参数:显示当前工作目录', async () => {
    const instance = await mount();
    await submit(instance, '/cd');
    await until(() => frame(instance).includes('当前工作目录'));
    expect(frame(instance)).toContain('当前工作目录');
    expect(frame(instance)).toContain(realpathSync(root));
    expect(process.cwd()).toBe(realpathSync(root));
  });

  turnTest('busy 中 /cd 入队,轮结束后生效', async () => {
    const instance = await mount();
    const canonical = realpathSync(target);
    await submit(instance, 'SLOW:hello');
    await settle(300);

    await submit(instance, `/cd ${target}`);
    await settle(300);
    expect(process.cwd()).toBe(realpathSync(root)); // 轮中不切换

    await until(() => process.cwd() === canonical);
    await settle(300);
    expect(frame(instance)).toContain('已切换工作目录'); // 队列重放执行了切换
    expect(process.cwd()).toBe(canonical);
  });

  turnTest('路径补全:输入子目录前缀弹窗列出候选,Tab 补全,Enter 切换', async () => {
    mkdirSync(path.join(target, 'unique-sub'));
    const instance = await mount();
    // 只打字不回车:输入 `/cd <target>/uni`
    for (const ch of `/cd ${target}/uni`) instance.stdin.write(ch);
    await until(() => frame(instance).includes('unique-sub/')); // 弹窗候选

    instance.stdin.write('\t'); // Tab 补全
    await settle(200);
    expect(frame(instance)).toContain('unique-sub/▎'); // 输入行已补全(尾随光标符)

    instance.stdin.write('\r');
    await until(() => frame(instance).includes('已切换工作目录'));
    expect(process.cwd()).toBe(realpathSync(path.join(target, 'unique-sub')));
  });

  turnTest('路径补全分页:9 个子目录两页,←→ 翻页,Enter 补全页外候选', async () => {
    const ws = path.join(root, 'ws');
    mkdirSync(ws);
    for (let i = 1; i <= 9; i++) mkdirSync(path.join(ws, `d0${i}`));
    const instance = await mount();
    // 只打字不回车:输入 `/cd ws/`,9 个子目录 → 页 1 显示前 8 个 + 页码
    for (const ch of '/cd ws/') instance.stdin.write(ch);
    await until(() => frame(instance).includes('d01/'));
    expect(frame(instance)).toContain('d08/');
    expect(frame(instance)).toContain('(1/2)');
    expect(frame(instance)).not.toContain('d09/'); // 第 9 个不在页内

    instance.stdin.write('\x1b[C'); // →:翻到第 2 页
    await settle(200);
    expect(frame(instance)).toContain('d09/');
    expect(frame(instance)).toContain('(2/2)');
    expect(frame(instance)).not.toContain('d01/'); // 页 1 行不渲染

    instance.stdin.write('\r'); // Enter:补全页 2 高亮的 d09
    await settle(200);
    expect(frame(instance)).toContain('ws/d09/▎'); // 输入行已补全
  });

  turnTest('路径补全分页:↑↓ 跨页(页尾 ↓ 进下页页头,页头 ↑ 回上页页尾)', async () => {
    const ws = path.join(root, 'ws');
    mkdirSync(ws);
    for (let i = 1; i <= 9; i++) mkdirSync(path.join(ws, `d0${i}`));
    const instance = await mount();
    for (const ch of '/cd ws/') instance.stdin.write(ch);
    await until(() => frame(instance).includes('d01/'));
    // ↓ ×8:前 7 次走到页 1 尾,第 8 次越页尾 → 页 2 页头(d09);每键一拍,防同 tick 合帧
    for (let i = 0; i < 8; i++) {
      instance.stdin.write('\x1b[B');
      await settle(60);
    }
    expect(frame(instance)).toContain('d09/');
    expect(frame(instance)).toContain('(2/2)');
    instance.stdin.write('\x1b[A'); // ↑ 越页头回页 1 尾(d08)
    await settle(200);
    expect(frame(instance)).toContain('d08/');
    expect(frame(instance)).not.toContain('d09/');
  });

  turnTest('退出时记录最后工作目录', async () => {
    const file = path.join(process.env.TRANSCODE_USER_DIR!, 'last-cwd');
    const instance = await mount();
    await submit(instance, `/cd ${target}`);
    await until(() => process.cwd() === realpathSync(target));
    await settle(100);

    // 手动卸载并从 afterEach 清单移除(重复 unmount 不必要)
    mounted.splice(mounted.indexOf(instance), 1);
    instance.unmount();
    await settle(150);

    expect(readFileSync(file, 'utf8').trim()).toBe(realpathSync(target));
  });

  turnTest('未 /cd 的会话退出不写 last-cwd', async () => {
    const file = path.join(process.env.TRANSCODE_USER_DIR!, 'last-cwd');
    const instance = await mount();
    await settle(100);

    mounted.splice(mounted.indexOf(instance), 1);
    instance.unmount();
    await settle(150);

    expect(existsSync(file)).toBe(false);
  });
});
