import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { clearRegisteredApiKeys, getAvailableModels, registerApiKey } from '../provider/provider.js';
import REPL from './REPL.js';

/**
 * The /models vendor flow's key-first gate, against a fake DeepSeek
 * endpoint (fetch patched — no real network): a saved key is live-verified
 * BEFORE the model list appears (curated never pads — a new model must be
 * visible), a verified pick switches directly (no key re-ask), and a bad
 * saved key bounces back to the key phase with a notice.
 */

const ISOLATED_ENV = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'TRANSCODE_MODEL',
  'TRANSCODE_API_KEY',
  'TRANSCODE_BASE_URL',
  'GLM_API_KEY',
  'DEEPSEEK_API_KEY',
];
let savedEnv: Record<string, string | undefined> = {};
let configDir: string;
let configPath: string;
const mounted: ReturnType<typeof render>[] = [];

// The fake endpoint's answers (per-scenario mutable).
let deepseekModels: string[] = ['deepseek-v9-new'];
let deepseekStatus = 200;
/** Injected latency for the stale-callback race tests (0 = instant). */
let deepseekDelayMs = 0;
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const url = String(input);
    if (url === 'https://api.openai.com/v1/models') {
      const headers = new Headers((init as RequestInit)?.headers);
      if (headers.get('authorization') !== 'Bearer sk-direct-123') return new Response(null, { status: 401 });
      return Response.json({ data: [{ id: 'gpt-live-new' }] });
    }
    if (url.startsWith('https://api.deepseek.com/v1/models')) {
      if (deepseekDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, deepseekDelayMs));
      }
      if (deepseekStatus === 200) {
        return Response.json({ object: 'list', data: deepseekModels.map((id) => ({ id })) });
      }
      return new Response('{"error":"bad key"}', { status: 401 });
    }
    if (url.startsWith('https://api.deepseek.com/v1/chat/completions')) {
      return Response.json({
        id: 'c1',
        object: 'chat.completion',
        model: 'deepseek-v9-new',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    return realFetch(input as Parameters<typeof realFetch>[0], init as Parameters<typeof realFetch>[1]);
  }) as typeof realFetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-models-vendor-flow-'));
  configPath = path.join(configDir, 'config.json');
  process.env.TRANSCODE_CONFIG_PATH = configPath;
  delete process.env.TRANSCODE_PERMISSION_MODE;
  clearRegisteredApiKeys();
});
afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  delete process.env.TRANSCODE_CONFIG_PATH;
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name]!;
  }
  rmSync(configDir, { recursive: true, force: true });
});

/** ink-testing-library returns raw ANSI; strip SGR so coloured spans compare as text. */
const plain = (frame: string): string => frame.replace(/\x1b\[[0-9;]*m/g, '');
/** Key handlers are re-bound one render behind the frame: let it land before the next key. */
const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Instance = ReturnType<typeof render>;

function mount(modelId = 'stub'): Instance {
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId, setModelId: () => {} },
      banner: { logo: 'LOGO', model: 'stub', dir: '/tmp' },
    }),
  );
  mounted.push(instance);
  return instance;
}

async function press(instance: Instance, key: string): Promise<void> {
  instance.stdin.write(key);
  await settle();
}

/** Types text, waits for the handlers to see it, then presses Enter and waits again. */
async function submit(instance: Instance, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  // A burst-typed "/models" + Enter would hit the slash popup's completion
  // branch (its candidates lag one keystroke) instead of submitting.
  await settle(30);
  await press(instance, '\r');
}

/** /models → navigate Down to the registry vendor row → Enter. */
async function pickVendor(instance: Instance, id: string): Promise<void> {
  const idx = getAvailableModels().findIndex((m) => m.id === id);
  for (let i = 0; i < idx; i++) await press(instance, '\x1b[B');
  await press(instance, '\r');
}

describe('vendor key-first gate in /models', () => {
  test('存好 key:live 验证通过才出列表,选中即切不再问 key', async () => {
    registerApiKey('deepseek', 'saved-key');
    deepseekModels = ['deepseek-v9-new'];   // 不在 curated——live-only 才可见
    deepseekStatus = 200;
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');
    await settle(400);
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('deepseek-v9-new');        // live 到手
    expect(frame).not.toContain('deepseek-flash');    // curated 没垫底(curated 有 flash,live 没有)
    await press(instance, '\r');                      // Enter 选第一个 → model_check → 预算菜单
    await settle(400);
    // 一按 Enter 直达预算菜单 = 中途没进 key 相位(进了的话这里会是 key 提示)
    expect(plain(instance.lastFrame() ?? '')).toContain('上下文预算');
    await press(instance, '\r');                      // 默认预算 → 切换落地
    await settle(300);
    expect(loadConfig().model).toBe('deepseek:deepseek-v9-new');   // 选中即切,key 没重问
  });

  test('存坏 key:验证失败回弹 key 相位并附提示', async () => {
    registerApiKey('deepseek', 'bad-key');
    deepseekStatus = 401;
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');
    await settle(400);
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('已存 key 验证失败');
    expect(frame).not.toContain('deepseek-flash');    // curated 未垫底,失败直接回弹
  });

  test('空结果不进缓存:回弹后重进同厂商仍会重验再回弹', async () => {
    registerApiKey('deepseek', 'bad-key');
    deepseekStatus = 401;
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');
    await settle(400);
    expect(plain(instance.lastFrame() ?? '')).toContain('已存 key 验证失败');
    await press(instance, '\x1b');                     // Esc 退出 key 相位
    await settle(200);
    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');
    await settle(400);
    // 空没被缓存:重进同厂商再验一遍,仍然回弹
    expect(plain(instance.lastFrame() ?? '')).toContain('已存 key 验证失败');
  });

  test('无 key:直接进 key 相位(现状不变),答 key 后出列表', async () => {
    clearRegisteredApiKeys();
    deepseekStatus = 200;
    deepseekModels = ['deepseek-v9-new'];
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');
    await settle(300);
    // keyless 相位(fresh-key 路径维持现状):答 key → curated 先出 + live 到了替换
    await submit(instance, 'fresh-key');
    await settle(400);
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('deepseek-v9-new');
  });

  test('OpenAI 无 BASE_URL 时使用官方 /v1/models 和已存 key', async () => {
    registerApiKey('gpt', 'sk-direct-123');   // 已存 key 但 OPENAI_BASE_URL 已被隔离删掉
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'gpt');
    await settle(300);
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('gpt-live-new');
    expect(frame).not.toContain('gpt-4o');
  });

  test('验证窗口期进入后续相位:迟到的空结果不拽回 key 相位', async () => {
    registerApiKey('deepseek', 'slow-key');
    deepseekStatus = 401;
    deepseekDelayMs = 700;   // 迟到的验证结果
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'deepseek');   // 门控起,列表空、loading 中
    await settle(100);                        // 仍在验证窗口内
    await press(instance, '\r');             // 空列表 → 只剩"自定义模型名…"行
    await submit(instance, 'custom-model-x');// 提交名字 → beginKeyStep(model_apikey)
    await settle(900);                        // 迟到的空结果此刻落地
    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).not.toContain('已存 key 验证失败');   // 不再拽回 key 相位
    expect(frame).toContain('apikey');                 // 仍在 model_apikey(已键入的自定义名不丢)
    deepseekDelayMs = 0;
  });
}, 30_000);