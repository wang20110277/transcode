import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import {
  clearRegisteredApiKeys,
  registerApiKey,
  resolveModel,
  saveCustomProfile,
  setCustomModel,
} from '../provider/provider.js';
import REPL from './REPL.js';

/**
 * The custom-gateway flow of /models, against a gateway routed like NewAPI:
 * the API lives under /v1 and every other path answers 200 with the web page.
 * Saved gateways are listed with their address; a new one is saved only once
 * its connectivity check passes.
 */

let configDir: string;
let configPath: string;
const servers: ReturnType<typeof Bun.serve>[] = [];
const mounted: ReturnType<typeof render>[] = [];

/**
 * Credential and gateway variables inherited from the developer's shell
 * (e.g. another agent CLI's). They must not leak into this test: a mis-navigated
 * keystroke that reaches the chat path would then make a REAL model request.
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
let savedEnv: Record<string, string | undefined> = {};

const WEB_PAGE = '<!doctype html><html><body><div id="root"></div></body></html>';
const COMPLETION = {
  id: 'c1',
  object: 'chat.completion',
  model: 'qwen3.6-35b-fp8',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

beforeEach(() => {
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-custom-flow-test-'));
  configPath = path.join(configDir, 'config.json');
  process.env.TRANSCODE_CONFIG_PATH = configPath;
  delete process.env.TRANSCODE_BASE_URL;
  delete process.env.TRANSCODE_PERMISSION_MODE;
  clearRegisteredApiKeys();
  servers.length = 0;
});
afterEach(async () => {
  for (const instance of mounted.splice(0)) instance.unmount();
  delete process.env.TRANSCODE_CONFIG_PATH;
  delete process.env.TRANSCODE_BASE_URL;
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(configDir, { recursive: true, force: true });
  for (const gateway of servers) await gateway.stop?.();
  servers.length = 0;
});

/** Starts a NewAPI-like gateway and returns its root URL (no /v1). */
function startGateway(
  options: {
    chat?: { status: number; body: string; type: string };
    models?: string[];
    /** Model name the completion reports (`served`); default the listed one. */
    served?: string;
  } = {},
): string {
  const models = options.models ?? ['qwen3.6-35b-fp8'];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/models') {
        return Response.json({ object: 'list', data: models.map(id => ({ id })) });
      }
      if (pathname === '/v1/chat/completions') {
        if (options.chat) {
          return new Response(options.chat.body, {
            status: options.chat.status,
            headers: { 'content-type': options.chat.type },
          });
        }
        return Response.json({ ...COMPLETION, model: options.served ?? COMPLETION.model });
      }
      // Unknown paths: NewAPI answers with 200 + the web page.
      return new Response(WEB_PAGE, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  });
  servers.push(server);
  return `http://localhost:${server.port!}`;
}

/** ink-testing-library returns raw ANSI; strip SGR so coloured spans compare as text. */
const plain = (frame: string): string => frame.replace(/\x1b\[[0-9;]*m/g, '');
/** Key handlers are re-bound one render behind the frame: let it land before the next key. */
const settle = (ms = 150): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type Instance = ReturnType<typeof render>;

function mount(setModelId: (id: string) => void = () => {}, modelId: string = 'stub'): Instance {
  const instance = render(
    React.createElement(REPL, {
      ctx: { modelId, setModelId },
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

/** Types text without pressing Enter (what a search query looks like to the picker). */
async function typeText(instance: Instance, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  await settle();
}

/** 150 names without digits, so the picker's ordering is plain alphabetical: model-aa … model-ft. */
function manyModels(): string[] {
  return Array.from({ length: 150 }, (_, i) => {
    const letter = (n: number) => String.fromCharCode(97 + n);
    return `model-${letter(Math.floor(i / 26))}${letter(i % 26)}`;
  });
}

/** Types text, waits for the handlers to see it, then presses Enter and waits again. */
async function submit(instance: Instance, text: string): Promise<void> {
  for (const ch of text) instance.stdin.write(ch);
  // A burst-typed "/models" + Enter would hit the slash popup's completion
  // branch (its candidates lag one keystroke) instead of submitting.
  await settle(30);
  await press(instance, '\r');
}

/** /models → the custom vendor (last row: Up wraps from the first) → its gateway list. */
async function openCustomGateways(instance: Instance): Promise<void> {
  await submit(instance, '/models');
  await press(instance, '\x1b[A');
  await press(instance, '\r');
}

/** /models → navigate Down to a registry vendor row → Enter (key-first/model flow). */
async function pickVendor(instance: Instance, id: string): Promise<void> {
  const { getAvailableModels } = await import('../provider/provider.js');
  const idx = getAvailableModels().findIndex((m) => m.id === id);
  for (let i = 0; i < idx; i++) await press(instance, '\x1b[B');
  await press(instance, '\r');
}

describe('custom gateways in /models', () => {
  test('a gateway typed with a root address lists its live models and is saved with the versioned path', async () => {
    const root = startGateway();
    const instance = mount();
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\r'); // nothing saved yet: the list only offers "+ 新建自定义模型…"
    await submit(instance, root); // BASE_URL, typed as a bare root address
    await submit(instance, 'k'); // API key
    await settle();

    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('qwen3.6-35b-fp8');
    expect(frame).toContain('网关实时列表');

    await press(instance, '\r'); // Enter on the live-list entry: verify, then budget picker
    await settle();
    expect(plain(instance.lastFrame() ?? '')).toContain('上下文预算');

    await press(instance, '\r'); // default budget → the switch is applied and the entry saved
    expect(resolveModel('qwen3.6-35b-fp8').baseUrl).toBe(`${root}/v1`);
  });

  test('本地无鉴权网关:apikey 留空也能列出模型并保存切换', async () => {
    const root = startGateway();
    const instance = mount();
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\r'); // 新建
    await submit(instance, root); // baseurl
    await submit(instance, ''); // apikey 留空
    await settle();

    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('qwen3.6-35b-fp8'); // live 列表无 key 照常
    expect(frame).not.toContain('API key 不能为空');

    await press(instance, '\r'); // 选中 → 连通检查 → 预算
    await settle();
    await press(instance, '\r'); // 默认预算 → 切换生效
    expect(resolveModel('qwen3.6-35b-fp8').baseUrl).toBe(`${root}/v1`);
  });

  test('厂商已存 key:verify 失败回弹 key 相位并附提示(先验证后选模型)', async () => {
    registerApiKey('gpt', 'sk-saved-123456');
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1'; // 死端口:verify 必败且快
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'gpt'); // 已存 key → live 验证先行(不再直进模型列表)
    await settle(1000); // 死端口连接拒绝是瞬时的;留余量给探测回落

    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('已存 key 验证失败'); // 回弹 key 相位 + 失败提示(key 先行恢复)
    expect(frame).not.toContain('回车沿用'); // 不再走"选完模型后的 key 提示"
    expect(frame).not.toContain('gpt-4o'); // curated 未垫底——列表在验证通过前不出现
  }, 20_000);

  test('厂商留空无 key:verify 失败后重输 key 不崩,重试照常', async () => {
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1'; // 死端口:两轮 verify 都必败
    const instance = mount();
    await settle();

    await submit(instance, '/models');
    await pickVendor(instance, 'gpt'); // 无存 key → 先问 key
    await settle(300);
    await submit(instance, ''); // 留空 = 无 key 继续
    await settle(500);
    await press(instance, '\r'); // 选第一个模型 → finalize('') → verify 必败

    await settle(6000);
    const failed = plain(instance.lastFrame() ?? '');
    expect(failed).toContain('请重新输入 key'); // 失败引导可见(而非崩溃/冻结)

    await submit(instance, 'sk-second-attempt'); // 重输 key → 应再次走 verify
    await settle(6000);
    const frame = plain(instance.lastFrame() ?? '');
    expect((frame.match(/连通失败/g) ?? []).length).toBeGreaterThanOrEqual(2); // 第二次 verify 真跑了
  }, 20_000);

  test('a saved gateway is listed with its address instead of jumping straight to the key prompt', async () => {
    setCustomModel({ baseUrl: 'http://10.162.5.19:3000/v1', model: 'qwen3.6-35b-fp8' }); // saved by an older version
    const instance = mount();
    await settle();

    await openCustomGateways(instance);

    const frame = plain(instance.lastFrame() ?? '');
    expect(frame).toContain('qwen3.6-35b-fp8');
    expect(frame).toContain('http://10.162.5.19:3000/v1'); // the address is what was missing
    expect(frame).toContain('新建自定义模型');
    expect(frame).not.toContain('apikey');
  });

  test('a new gateway is saved as its own entry next to the existing one and becomes the active model', async () => {
    const root = startGateway();
    // An entry saved by an older version; 127.0.0.1:1 refuses connections at once.
    setCustomModel({ baseUrl: 'http://127.0.0.1:1/v1', model: 'old-model' });
    const picks: string[] = [];
    const instance = mount(id => picks.push(id));
    await settle();

    await openCustomGateways(instance);
    expect(plain(instance.lastFrame() ?? '')).toContain('http://127.0.0.1:1/v1');
    await press(instance, '\x1b[B'); // down to "+ 新建自定义模型…"
    await press(instance, '\r');
    await submit(instance, root);
    await submit(instance, 'k');
    await settle();
    await press(instance, '\x1b[A'); // wraps from the first model to "自定义模型名…"
    await press(instance, '\r');
    await submit(instance, 'qwen3.6-35b-fp8'); // model name → connectivity check
    await settle();

    expect(plain(instance.lastFrame() ?? '')).toContain('上下文预算');
    expect(resolveModel('custom').baseUrl).toBe('http://127.0.0.1:1/v1'); // the older entry is untouched

    await press(instance, '\r'); // default budget → the switch is applied
    expect(picks.at(-1)).toBe('qwen3.6-35b-fp8');
    expect(resolveModel('qwen3.6-35b-fp8').baseUrl).toBe(`${root}/v1`); // saved on its own
  });

  test('a gateway that fails its connectivity check is not saved', async () => {
    const root = startGateway({ chat: { status: 401, body: '{"error":{"message":"bad key"}}', type: 'application/json' } });
    setCustomModel({ baseUrl: 'http://127.0.0.1:1/v1', model: 'old-model' });
    const instance = mount();
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\x1b[B');
    await press(instance, '\r');
    await submit(instance, root);
    await submit(instance, 'k');
    await settle();
    await press(instance, '\x1b[A');
    await press(instance, '\r');
    await submit(instance, 'qwen3.6-35b-fp8');
    await settle();

    expect(plain(instance.lastFrame() ?? '')).toContain('连通失败');
    expect(loadConfig().profiles).toBeUndefined();
    expect(resolveModel('custom').baseUrl).toBe('http://127.0.0.1:1/v1');
  });

  test('a saved entry is switched to from the list, reusing its saved key', async () => {
    const root = startGateway();
    const name = saveCustomProfile({ baseUrl: `${root}/v1`, model: 'qwen3.6-35b-fp8' });
    registerApiKey(name, 'k');
    const picks: string[] = [];
    const instance = mount(id => picks.push(id));
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\r'); // the saved entry → its key prompt
    expect(plain(instance.lastFrame() ?? '')).toContain('回车沿用'); // the saved key is offered

    await press(instance, '\r'); // reuse it → connectivity check
    await settle();
    expect(plain(instance.lastFrame() ?? '')).toContain('上下文预算');

    await press(instance, '\r'); // default budget → the switch is applied
    expect(picks.at(-1)).toBe('qwen3.6-35b-fp8');
  });

  test('the context budget picked for a new gateway is recorded under that entry, not under the staging name', async () => {
    const root = startGateway();
    const instance = mount();
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\r'); // + 新建自定义模型…
    await submit(instance, root);
    await submit(instance, 'k');
    await settle();
    await press(instance, '\r'); // the live-list entry: verify, then budget picker
    await settle();
    await press(instance, '\x1b[B'); // second choice: 128k
    await press(instance, '\r'); // apply

    const byModel = loadConfig().autoCompact?.byModel ?? {};
    expect(byModel['qwen3.6-35b-fp8']).toBe(128_000);
    expect(byModel['custom']).toBeUndefined(); // "custom" is the legacy entry's budget key
  });

  test('a long model list scrolls with the highlight instead of pushing it off screen', async () => {
    const root = startGateway({ models: manyModels() });
    const instance = mount();
    await settle();

    await openCustomGateways(instance);
    await press(instance, '\r');
    await submit(instance, root);
    await submit(instance, 'k');
    await settle();

    // The test terminal is 100 rows tall: the whole frame has to fit in it.
    const top = plain(instance.lastFrame() ?? '').trimEnd();
    expect(top.split('\n').length).toBeLessThanOrEqual(100);
    expect(top).toContain('❯ model-aa'); // the highlighted row is on screen…
    expect(top).not.toContain('model-ft'); // …and the far end of the list is scrolled out
    expect(top).toContain('↓ 向下');

    await press(instance, '\x1b[A'); // wraps from the first row to the last: "自定义模型名…"

    const end = plain(instance.lastFrame() ?? '').trimEnd();
    expect(end).toContain('❯ 自定义模型名…');
    expect(end).toContain('model-ft');
    expect(end).not.toContain('❯ model-aa');
    expect(end).toContain('↑ 向上');
  });

  describe('switch line for a new custom gateway', () => {
    /** Creates a gateway entry for a model id that cannot be an entry name as-is. */
    async function createEntry(instance: Instance, root: string): Promise<void> {
      await openCustomGateways(instance);
      await press(instance, '\r'); // + 新建自定义模型…
      await submit(instance, root);
      await submit(instance, 'k');
      await settle();
      await press(instance, '\x1b[A'); // wraps to "自定义模型名…"
      await press(instance, '\r');
      await submit(instance, 'Qwen/Qwen3.8-27B'); // "/" is not allowed in an entry name
      await settle();
      await press(instance, '\r'); // default budget → the switch is applied
    }

    test('does not claim another model when the entry name is only a sanitised form of the model', async () => {
      const root = startGateway({ served: 'Qwen/Qwen3.8-27B' });
      const instance = mount();
      await settle();

      await createEntry(instance, root);

      const landed = plain(instance.lastFrame() ?? '');
      expect(landed).toContain('已切换到 Qwen-Qwen3.8-27B');
      expect(landed).not.toContain('实际生效');
    });

    test('still names the model the gateway really serves when it differs', async () => {
      const root = startGateway({ served: 'renamed-upstream' });
      const instance = mount();
      await settle();

      await createEntry(instance, root);

      expect(plain(instance.lastFrame() ?? '')).toContain('实际生效 renamed-upstream');
    });
  });

  describe('searching the model list', () => {
    /** Opens the custom-gateway picker for a gateway listing `models`, live list loaded. */
    async function openPicker(instance: Instance, models: string[]): Promise<void> {
      const root = startGateway({ models });
      await openCustomGateways(instance);
      await press(instance, '\r'); // + 新建自定义模型…
      await submit(instance, root);
      await submit(instance, 'k');
      await settle();
    }

    test('typing narrows a long list to the matches, best ones first, within one screen', async () => {
      const instance = mount();
      await settle();
      await openPicker(instance, [...manyModels(), 'ft-anchor', 'zzz']);

      await typeText(instance, 'ft');

      const frame = plain(instance.lastFrame() ?? '').trimEnd();
      expect(frame).toContain('搜索');
      expect(frame).toContain('ft-anchor');
      expect(frame).toContain('model-ft');
      expect(frame).not.toContain('model-aa'); // non-matches are gone
      expect(frame).not.toContain('zzz');
      // "ft-anchor" starts with the query, so it ranks above "model-ft".
      expect(frame.indexOf('ft-anchor')).toBeLessThan(frame.indexOf('model-ft'));
      expect(frame.split('\n').length).toBeLessThanOrEqual(100); // still fits the terminal
    });

    test('a query without matches says so, and Enter offers the typed text as a model name', async () => {
      const instance = mount();
      await settle();
      await openPicker(instance, manyModels());

      await typeText(instance, 'zzz');
      expect(plain(instance.lastFrame() ?? '')).toContain('没有匹配的模型');

      await press(instance, '\r'); // "自定义模型名…"
      expect(plain(instance.lastFrame() ?? '')).toContain('自定义模型名> zzz');
    });

    test('Esc clears the search first and leaves the picker only when pressed again', async () => {
      const instance = mount();
      await settle();
      await openPicker(instance, manyModels());

      await typeText(instance, 'ft');
      await press(instance, '\x1b'); // clear the search

      let frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('↑↓ 选择模型'); // still in the picker…
      expect(frame).toContain('model-aa'); // …with the full list back
      expect(frame).not.toContain('搜索');

      await press(instance, '\x1b'); // now leave it
      frame = plain(instance.lastFrame() ?? '');
      expect(frame).not.toContain('↑↓ 选择模型');
      expect(frame).toContain('Cancelled.');
    });
  });

  describe('deleting a saved gateway', () => {
    /** Two saved entries; the first is under the cursor when the list opens. */
    function saveTwo(): void {
      saveCustomProfile({ baseUrl: 'https://a.example/v1', model: 'alpha' });
      saveCustomProfile({ baseUrl: 'https://b.example/v1', model: 'beta' });
    }

    test('d asks for confirmation and removes nothing until then', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, 'd');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('删除 alpha');
      expect(frame).toContain('y 确认');
      expect(Object.keys(loadConfig().profiles ?? {})).toEqual(['alpha', 'beta']);
    });

    test('ctrl+d is not a delete request', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, '\x04');

      expect(plain(instance.lastFrame() ?? '')).not.toContain('y 确认');
    });

    for (const key of ['y', 'Y']) {
      test(`${JSON.stringify(key)} removes the entry, reports it, and the list no longer shows it`, async () => {
        saveTwo();
        registerApiKey('alpha', 'sk-alpha');
        const instance = mount();
        await settle();

        await openCustomGateways(instance);
        await press(instance, 'd');
        await press(instance, key);

        expect(Object.keys(loadConfig().profiles ?? {})).toEqual(['beta']);
        expect(loadConfig().apiKeys?.alpha).toBeUndefined();
        const frame = plain(instance.lastFrame() ?? '');
        expect(frame).toContain('已删除自定义模型 alpha');
        expect(frame).not.toContain('alpha  https://a.example/v1'); // the list row is gone…
        expect(frame).toContain('beta  https://b.example/v1'); // …the other entry is not
        expect(frame).not.toContain('y 确认');
      });
    }

    test('a key other than y only dismisses the confirmation', async () => {
      saveTwo();
      registerApiKey('alpha', 'sk-alpha'); // Enter on the entry would offer to reuse it
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, 'd');
      await press(instance, '\r'); // neither confirms nor uses the entry

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).not.toContain('y 确认');
      expect(frame).not.toContain('回车沿用');
      expect(frame).toContain('新建自定义模型'); // still the gateway list
      expect(Object.keys(loadConfig().profiles ?? {})).toEqual(['alpha', 'beta']);

      await press(instance, 'd'); // the list is back to normal: d asks again
      expect(plain(instance.lastFrame() ?? '')).toContain('y 确认');
    });

    test('Esc dismisses the confirmation first and keeps the list open', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, 'd');
      await press(instance, '\x1b');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).not.toContain('y 确认');
      expect(frame).toContain('新建自定义模型'); // still the gateway list…
      expect(frame).not.toContain('选择厂商'); // …not the vendor list above it

      await press(instance, '\x1b'); // the next Esc leaves the list, as before
      expect(plain(instance.lastFrame() ?? '')).toContain('选择厂商');
    });

    test('the model in use is refused with a hint', async () => {
      saveTwo();
      const instance = mount(undefined, 'alpha'); // the session runs on the first entry
      await settle();

      await submit(instance, '/models');
      await press(instance, '\r'); // the cursor starts on custom: that is where the active model lives
      await press(instance, 'd');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('正在使用');
      expect(frame).not.toContain('y 确认');
      expect(Object.keys(loadConfig().profiles ?? {})).toEqual(['alpha', 'beta']);
    });

    test('the legacy slot is refused while the session runs on a custom: spec', async () => {
      setCustomModel({ baseUrl: 'http://127.0.0.1:1/v1', model: 'old-model' });
      const instance = mount(undefined, 'custom:old-model');
      await settle();

      await submit(instance, '/models');
      await press(instance, '\r'); // starts on custom, like any saved gateway
      await press(instance, 'd');

      expect(plain(instance.lastFrame() ?? '')).toContain('正在使用');
      expect(loadConfig().custom).toEqual({ baseUrl: 'http://127.0.0.1:1/v1', model: 'old-model' });
    });

    test('after a refusal another entry can still be deleted, and the hint goes away', async () => {
      saveTwo();
      const instance = mount(undefined, 'alpha');
      await settle();

      await submit(instance, '/models');
      await press(instance, '\r');
      await press(instance, 'd'); // refused: alpha is in use
      await press(instance, '\x1b[B');
      await press(instance, 'd'); // beta is not

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('删除 beta');
      expect(frame).not.toContain('正在使用');
    });

    test('d on "+ 新建自定义模型…" does nothing, and the row still works', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, '\x1b[B');
      await press(instance, '\x1b[B');
      expect(plain(instance.lastFrame() ?? '')).toContain('❯ + 新建自定义模型…'); // the cursor is on the "new" row
      await press(instance, 'd');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).not.toContain('y 确认');
      expect(frame).toContain('❯ + 新建自定义模型…');
      expect(Object.keys(loadConfig().profiles ?? {})).toEqual(['alpha', 'beta']);

      await press(instance, '\r'); // the row still starts a new gateway
      expect(plain(instance.lastFrame() ?? '')).toContain('baseurl> ');
    });

    test('the next entry takes the highlighted slot after a removal', async () => {
      saveCustomProfile({ baseUrl: 'https://a.example/v1', model: 'alpha' });
      saveCustomProfile({ baseUrl: 'https://b.example/v1', model: 'beta' });
      saveCustomProfile({ baseUrl: 'https://c.example/v1', model: 'gamma' });
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, '\x1b[B'); // beta
      await press(instance, 'd');
      await press(instance, 'y');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('❯ gamma'); // gamma moved up into the highlighted slot
      expect(frame).not.toContain('❯ alpha');
    });

    test('removing the last entry leaves the cursor on the "new" row', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, '\x1b[B'); // beta, the last entry
      await press(instance, 'd');
      await press(instance, 'y');

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('❯ + 新建自定义模型…');
      expect(frame).not.toContain('beta  https'); // gone from the list
    });

    test('the list says that entries can be deleted', async () => {
      saveTwo();
      const instance = mount();
      await settle();

      await openCustomGateways(instance);

      expect(plain(instance.lastFrame() ?? '')).toContain('删除');
    });

    test('a refusal hint does not survive leaving and reopening the list', async () => {
      saveTwo();
      const instance = mount(undefined, 'beta');
      await settle();

      await submit(instance, '/models');
      await press(instance, '\r');
      await press(instance, '\x1b[B'); // beta: the list opens on its first entry
      await press(instance, 'd'); // refused: beta is in use
      await press(instance, '\x1b'); // back to the vendors
      await press(instance, '\r'); // custom again: the cursor is back on alpha

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('❯ alpha');
      expect(frame).not.toContain('正在使用');
    });
  });

  describe('the header after a model switch', () => {
    test('is printed again under the switch line, for the model switched to', async () => {
      const root = startGateway();
      registerApiKey(saveCustomProfile({ baseUrl: `${root}/v1`, model: 'alpha' }), 'k');
      const instance = mount();
      await settle();

      await openCustomGateways(instance);
      await press(instance, '\r'); // the saved entry → its key prompt
      await press(instance, '\r'); // reuse the key → connectivity check → budget picker
      await settle();
      await press(instance, '\r'); // default budget → the switch is applied

      const frame = plain(instance.lastFrame() ?? '');
      expect(frame).toContain('已切换到 alpha');
      // The startup header is printed once and cannot change in place (Static):
      // the switch prints it again, so the header in view names the model in use.
      const headers = [...frame.matchAll(/Model: (\S+)/g)].map(match => match[1]);
      expect(headers).toEqual(['stub', 'alpha']);
      expect(frame.indexOf('Model: alpha')).toBeGreaterThan(frame.indexOf('已切换到 alpha'));
    });
  });
});
