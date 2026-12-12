import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { askRole, clearRegisteredApiKeys, createModel, registerApiKey, setCustomModel, setRouting, verifyModel } from './provider.js';
import { loadConfig } from '../config.js';

/** askRole against a local stub gateway (same harness shape as the
 * custom-gateway tests): what matters here is the onUsage payload, in
 * particular its call-duration ms. */

let configDir: string;
const servers: ReturnType<typeof Bun.serve>[] = [];

beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-ask-role-test-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(configDir, 'config.json');
  delete process.env.TRANSCODE_BASE_URL;
  process.env.TRANSCODE_API_KEY = 'k';
  clearRegisteredApiKeys();
  servers.length = 0;
});
afterEach(async () => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  delete process.env.TRANSCODE_BASE_URL;
  delete process.env.TRANSCODE_API_KEY;
  rmSync(configDir, { recursive: true, force: true });
  for (const gateway of servers) await gateway.stop?.();
  servers.length = 0;
});

const COMPLETION = {
  id: 'c1',
  object: 'chat.completion',
  model: 'qwen3.6-35b-fp8',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

/** Starts the minimal gateway: /v1/chat/completions answers a completion with usage. */
function startGateway(): string {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/chat/completions') return Response.json(COMPLETION);
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server);
  return `http://localhost:${server.port!}`;
}

describe('askRole onUsage 载荷', () => {
  test('带调用耗时 ms', async () => {
    const root = startGateway();
    setCustomModel({ baseUrl: `${root}/v1`, model: 'qwen3.6-35b-fp8' });
    setRouting('vision', 'custom');
    const payloads: Array<{ model: string; input?: number; output?: number; ms: number }> = [];
    const text = await askRole('vision', '描述这张截图', undefined, {
      onUsage: u => payloads.push(u),
    });
    expect(text).toBe('pong');
    expect(payloads).toHaveLength(1);
    expect(typeof payloads[0]!.ms).toBe('number');
    expect(payloads[0]!.ms).toBeGreaterThanOrEqual(0);
  });
});

describe('无 key 不拦(本地部署)', () => {
  test('verifyModel:无 key 也能 ping 通不鉴权的本地端点', async () => {
    delete process.env.TRANSCODE_API_KEY; // 脚手架设的 env key 会遮住"缺 key"路径
    const root = startGateway();
    const result = await verifyModel('custom', '', { baseUrl: `${root}/v1`, model: 'qwen3.6-35b-fp8' });
    expect(result.ok).toBe(true);
  });

  test('createModel:无 key 不 throw,客户端可构造', () => {
    delete process.env.TRANSCODE_API_KEY;
    setCustomModel({ baseUrl: 'http://127.0.0.1:1/v1', model: 'local-model' });
    expect(() => createModel('custom')).not.toThrow();
  });

  test('registerApiKey:空串跳过落盘,不遮蔽 env 回退', () => {
    registerApiKey('custom', '');
    expect(loadConfig().apiKeys?.custom).toBeUndefined();
  });
});
