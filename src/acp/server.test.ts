import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { JsonRpcTransport } from './transport.js';
import { AcpServer } from './server.js';

interface Frame {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

let sessionsDir: string;
let statsDir: string;
let workspaceA: string;
let workspaceB: string;

beforeEach(() => {
  sessionsDir = mkdtempSync(path.join(tmpdir(), 'transcode-acp-srv-sessions-'));
  statsDir = mkdtempSync(path.join(tmpdir(), 'transcode-acp-srv-stats-'));
  workspaceA = mkdtempSync(path.join(tmpdir(), 'transcode-acp-srv-a-'));
  workspaceB = mkdtempSync(path.join(tmpdir(), 'transcode-acp-srv-b-'));
  // #29: tests must not read the developer's real ~/.transcode.json —
  // catalog assertions are key-scoped and machine keys would leak in.
  process.env.TRANSCODE_CONFIG_PATH = path.join(sessionsDir, 'config.json');
  process.env.TRANSCODE_SESSIONS_DIR = sessionsDir;
  // session/close folds stats — keep that off the real ~/.transcode too.
  process.env.TRANSCODE_STATS_DIR = statsDir;
  process.env.TRANSCODE_MOCK = '1';
});

afterEach(() => {
  delete process.env.TRANSCODE_SESSIONS_DIR;
  delete process.env.TRANSCODE_STATS_DIR;
  delete process.env.TRANSCODE_MOCK;
  delete process.env.TRANSCODE_CONFIG_PATH;
  rmSync(sessionsDir, { recursive: true, force: true });
  rmSync(statsDir, { recursive: true, force: true });
  rmSync(workspaceA, { recursive: true, force: true });
  rmSync(workspaceB, { recursive: true, force: true });
});

/** 内存 JSON-RPC 客户端:写行到 input,按 id 配对读 output。 */
function makeServer(): {
  call: (method: string, params?: unknown) => Promise<Frame>;
  outputText: () => string;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  new AcpServer(new JsonRpcTransport(input, output));

  let buffer = '';
  let allOutput = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (frame: Frame) => void }>();
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    allOutput += chunk;
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line) continue;
      const frame = JSON.parse(line) as Frame;
      if (frame.id !== undefined && pending.has(frame.id)) {
        pending.get(frame.id)!.resolve(frame);
        pending.delete(frame.id);
      }
    }
  });

  return {
    call(method: string, params: unknown = {}) {
      const id = nextId++;
      const promise = new Promise<Frame>((resolve) => pending.set(id, { resolve }));
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return promise;
    },
    outputText: () => allOutput,
  };
}

describe('session/list 与 session/close', () => {
  test('list 只出本项目且新→旧', async () => {
    const server = makeServer();
    const older = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await server.call('session/prompt', {
      sessionId: older.sessionId,
      prompt: [{ type: 'text', text: '旧会话' }],
    });
    await new Promise((r) => setTimeout(r, 5));
    const newer = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await server.call('session/prompt', {
      sessionId: newer.sessionId,
      prompt: [{ type: 'text', text: '新会话' }],
    });
    const other = (await server.call('session/new', { cwd: workspaceB })).result as {
      sessionId: string;
    };
    await server.call('session/prompt', {
      sessionId: other.sessionId,
      prompt: [{ type: 'text', text: '别的项目' }],
    });

    const frame = await server.call('session/list', { cwd: workspaceA });
    const sessions = (frame.result as { sessions: Array<{ sessionId: string; title: string; updatedAt: number }> })
      .sessions;
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.sessionId).toBe(newer.sessionId);
    expect(sessions[1]!.sessionId).toBe(older.sessionId);
    expect(typeof sessions[0]!.title).toBe('string');
    expect(sessions[0]!.updatedAt).toBeGreaterThan(0);
  });

  test('close 后 prompt 报 -32002,load 仍可拉起', async () => {
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await server.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '第一轮' }],
    });

    const closed = await server.call('session/close', { sessionId: created.sessionId });
    expect(closed.error).toBeUndefined();

    const prompted = await server.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '不该成功' }],
    });
    expect(prompted.error?.code).toBe(-32002);

    const reloaded = await server.call('session/load', { sessionId: created.sessionId });
    expect((reloaded.result as { sessionId: string }).sessionId).toBe(created.sessionId);
  });
});

describe('agent/models', () => {
  const PROVIDER_KEY_ENV = [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY', 'GLM_API_KEY', 'MINIMAX_API_KEY', 'KIMI_API_KEY', 'TRANSCODE_API_KEY',
  ];

  test('线上拉取假网关多模型;无 key 通道不现', async () => {
    const gateway = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/v1/models') {
          return Response.json({ data: [{ id: 'ma' }, { id: 'mb' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const saved: Record<string, string | undefined> = {};
    for (const name of PROVIDER_KEY_ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ profiles: { gw1: { baseUrl: `http://localhost:${gateway.port}/v1`, model: 'mb' } } }),
    );
    try {
      const server = makeServer();
      const frame = await server.call('agent/models');
      const models = (frame.result as { models: Array<{ modelId: string; name: string }> })
        .models;
      expect(models.some((model) => model.modelId === 'gw1:ma')).toBe(true);
      expect(models.some((model) => model.modelId === 'gw1:mb')).toBe(true);
      expect(models.some((model) => model.modelId === 'glmc')).toBe(false);
      expect(models.every((model) => typeof model.name === 'string')).toBe(true);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await gateway.stop();
    }
  });

  test('session/new 的 availableModels 同为具体规格', async () => {
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ apiKeys: { glmc: 'test-key' } }),
    );
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
      models: { availableModels: Array<{ modelId: string }> };
    };
    expect(
      created.models.availableModels.some((model) => model.modelId === 'glmc:glm-5.3-flash'),
    ).toBe(true);
  });

  test('#28 默认模型的 unshift 行显示注册表名而非裸 id', async () => {
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ apiKeys: { glmc: 'test-key' } }),
    );
    process.env.TRANSCODE_MODEL = 'glmc';
    try {
      const server = makeServer();
      const created = (await server.call('session/new', { cwd: workspaceA })).result as {
        models: { availableModels: Array<{ modelId: string; name: string }> };
      };
      const head = created.models.availableModels[0]!;
      expect(head.modelId).toBe('glmc');
      expect(head.name).toBe('GLM Coding Plan');
    } finally {
      delete process.env.TRANSCODE_MODEL;
    }
  });
});

describe('session/new 模型校验与 error: stderr 约定', () => {
  test('无效 model → invalidParams + error: 行只进 stderr', async () => {
    const server = makeServer();
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const frame = await server.call('session/new', { cwd: workspaceA, model: 'glmz:x' });
      expect(frame.error?.code).toBe(-32602);
      expect(frame.error?.message).toContain('invalid model id');
      expect(
        writes.some((line) => line.startsWith('error: ') && line.includes('invalid model id')),
      ).toBe(true);
      // stdout 是 JSON-RPC 通道,error: 行不得污染
      expect(server.outputText()).not.toContain('error:');
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
  });

  test('空白 model 视为未提供;合法 spec 照常创建', async () => {
    const server = makeServer();
    const blank = await server.call('session/new', { cwd: workspaceA, model: '  ' });
    expect((blank.result as { sessionId?: string }).sessionId).toBeTruthy();
    const ok = await server.call('session/new', { cwd: workspaceA, model: 'glmc:glm-5.3-flash' });
    expect((ok.result as { sessionId?: string }).sessionId).toBeTruthy();
  });
});

describe('session/load 走磁盘', () => {
  test('initialize 声明 loadSession: true', async () => {
    const server = makeServer();
    const frame = await server.call('initialize');
    const caps = frame.result as { agentCapabilities: { loadSession: boolean } };
    expect(caps.agentCapabilities.loadSession).toBe(true);
  });

  test('跨"进程"恢复:重启后 load 同 id 续问', async () => {
    const first = makeServer();
    const created = (await first.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await first.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '第一轮' }],
    });
    // 模拟进程退出:丢弃 first,全新 server/transport,同一 sessions 目录
    const second = makeServer();
    const loaded = await second.call('session/load', { sessionId: created.sessionId });
    expect(((loaded.result as { sessionId: string }).sessionId)).toBe(created.sessionId);

    const continued = await second.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '第二轮' }],
    });
    expect((continued.result as { stopReason: string }).stopReason).toBe('end_turn');
  });

  test('未知 id → -32002', async () => {
    const server = makeServer();
    const frame = await server.call('session/load', { sessionId: 'ses_does-not-exist' });
    expect(frame.error?.code).toBe(-32002);
  });

  test('磁盘 JSON 损坏 → -32002 不崩', async () => {
    const first = makeServer();
    const created = (await first.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await first.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '第一轮' }],
    });

    const { realpathSync } = await import('node:fs');
    const projectDir = realpathSync(workspaceA).replace(/[\\/:]/g, '-');
    writeFileSync(path.join(sessionsDir, projectDir, `${created.sessionId}.json`), '{broken');

    const second = makeServer();
    const frame = await second.call('session/resume', { sessionId: created.sessionId });
    expect(frame.error?.code).toBe(-32002);
  });
});

describe('shutdownNotice', () => {
  test('返回带信号名的一行原因', async () => {
    const { shutdownNotice } = await import('./server.js');
    expect(shutdownNotice('SIGTERM')).toBe('[transcode] SIGTERM: shutting down\n');
    expect(shutdownNotice('SIGINT')).toBe('[transcode] SIGINT: shutting down\n');
  });
});

describe('审查修复:易用性补丁', () => {
  test('set_model 同样校验,无效 id 报 invalidParams', async () => {
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    const bad = await server.call('session/set_model', {
      sessionId: created.sessionId,
      modelId: 'glmz:x',
    });
    expect(bad.error?.code).toBe(-32602);
    const ok = await server.call('session/set_model', {
      sessionId: created.sessionId,
      modelId: 'glmc:glm-5.3-flash',
    });
    expect((ok.result as { models: unknown[] }).models).toBeTruthy();
  });

  test('空模型段(glgc:)在 session/new 即被拒', async () => {
    const server = makeServer();
    const frame = await server.call('session/new', { cwd: workspaceA, model: 'glmc:' });
    expect(frame.error?.code).toBe(-32602);
  });

  test('例行协议未命中不再刷 error: 行', async () => {
    const server = makeServer();
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      await server.call('session/load', { sessionId: 'ses_missing' });
      await server.call('no/such-method', {});
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
    expect(writes.some((line) => line.startsWith('error: '))).toBe(false);
  });

  test('prompt 的运行性失败写 error: 行(provider 错误)', async () => {
    delete process.env.TRANSCODE_MOCK; // 需要 createModel/网络路径真跑
    // 确定性失败:profile 指向必拒端口,连接即刻 ECONNREFUSED
    const configPath = path.join(sessionsDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        profiles: { deadgw: { baseUrl: 'http://127.0.0.1:9/v1', model: 'x' } },
      }),
    );
    process.env.TRANSCODE_CONFIG_PATH = configPath;
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA, model: 'deadgw' })).result as {
      sessionId: string;
    };
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const frame = await server.call('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      expect((frame.result as { stopReason: string }).stopReason).toBe('refusal');
      expect(writes.some((line) => line.startsWith('error: '))).toBe(true);
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
      process.env.TRANSCODE_MOCK = '1';
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });
});

describe('gw1:MODEL 经 ACP 全链路(spec 验收)', () => {
  test('session/new 直接接受 gw1:model-a 并建会话', async () => {
    writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ profiles: { gw1: { baseUrl: 'http://gw1/v1', model: 'mb' } } }),
    );
    const server = makeServer();
    const frame = await server.call('session/new', { cwd: workspaceA, model: 'gw1:model-a' });
    expect(frame.error).toBeUndefined();
    expect((frame.result as { sessionId: string }).sessionId).toBeTruthy();
    expect((frame.result as { models: { currentModelId: string } }).models.currentModelId).toBe(
      'gw1:model-a',
    );
  });
});

describe('ACP MCP 支持', () => {
  const ctxRequire = createRequire(import.meta.url);
  const sdkUrl = (id: string): string =>
    pathToFileURL(ctxRequire.resolve(`@modelcontextprotocol/sdk/${id}`)).href;

  /** echo fixture:连上后写 marker,提供一个 echo 工具。 */
  function writeEchoFixture(dir: string, markerPath: string): string {
    const fixturePath = path.join(dir, 'acp-echo.mjs');
    writeFileSync(
      fixturePath,
      `import { Server } from '${sdkUrl('server/index.js')}';\n` +
        `import { StdioServerTransport } from '${sdkUrl('server/stdio.js')}';\n` +
        `import { ListToolsRequestSchema, CallToolRequestSchema } from '${sdkUrl('types.js')}';\n` +
        `import { writeFileSync } from 'node:fs';\n` +
        `const server = new Server({ name: 'echo-srv', version: '0.0.1' }, { capabilities: { tools: {} } });\n` +
        `server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] }));\n` +
        `server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'echo' }] }));\n` +
        `await server.connect(new StdioServerTransport());\n` +
        `writeFileSync(${JSON.stringify(markerPath)}, 'ok');\n`,
    );
    return fixturePath;
  }

  function captureStderr(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = function (chunk: unknown): boolean {
      lines.push(String(chunk));
      return true;
    } as typeof process.stderr.write;
    return { lines, restore: () => { process.stderr.write = original; } };
  }

  test('initialize 声明 mcpCapabilities { http: true, sse: false }', async () => {
    const server = makeServer();
    const frame = await server.call('initialize');
    const caps = frame.result as { agentCapabilities: { mcpCapabilities: { http: boolean; sse: boolean } } };
    expect(caps.agentCapabilities.mcpCapabilities).toEqual({ http: true, sse: false });
  });

  test('session/new 带 mcpServers(fixture)→ 连接、prompt 正常、stderr 无 ignoring', async () => {
    const fixtureDir = mkdtempSync(path.join(tmpdir(), 'acp-mcp-fix-'));
    const markerPath = path.join(fixtureDir, 'marker');
    const fixturePath = writeEchoFixture(fixtureDir, markerPath);
    const captured = captureStderr();
    try {
      const server = makeServer();
      const created = (await server.call('session/new', {
        cwd: workspaceA,
        mcpServers: [{ name: 'echox', command: process.execPath, args: [fixturePath] }],
      })).result as { sessionId: string };
      expect(created.sessionId).toBeTruthy();
      // fixture 连接后写 marker:连接确实发生(stdio spawn + listTools)
      const deadline = Date.now() + 10_000;
      while (!existsSync(markerPath) && Date.now() < deadline) await Bun.sleep(50);
      expect(existsSync(markerPath)).toBe(true);

      const prompted = await server.call('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: '你好' }],
      });
      expect(prompted.error).toBeUndefined();
      const all = captured.lines.join('');
      expect(all).not.toContain('ignoring');
      expect(all).not.toContain('mcp server "echox"');
    } finally {
      captured.restore();
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test('mcpServers 坏元素(缺 name)→ session/new 仍成功,stderr 有跳过原因', async () => {
    const captured = captureStderr();
    try {
      const server = makeServer();
      const created = (await server.call('session/new', {
        cwd: workspaceA,
        mcpServers: [{ command: 'x', args: ['1'] }],
      })).result as { sessionId: string };
      expect(created.sessionId).toBeTruthy();
      expect(captured.lines.join('')).toContain('缺 name');
    } finally {
      captured.restore();
    }
  });

  test('session/load 不带 mcpServers → 恢复成功,prompt 不抛', async () => {
    const first = makeServer();
    const created = (await first.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    await first.call('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '第一轮' }] });
    const second = makeServer();
    const loaded = (await second.call('session/load', { sessionId: created.sessionId })).result as {
      sessionId: string;
    };
    expect(loaded.sessionId).toBe(created.sessionId);
    const continued = await second.call('session/prompt', {
      sessionId: loaded.sessionId,
      prompt: [{ type: 'text', text: '第二轮' }],
    });
    expect(continued.error).toBeUndefined();
  });
});

describe('session/prompt outputSchema 校验', () => {
  test('非普通对象 → invalidParams + error: 行只进 stderr', async () => {
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      for (const bad of [[{ type: 'object' }], 'not-an-object', 42, null]) {
        const frame = await server.call('session/prompt', {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'hi' }],
          outputSchema: bad,
        });
        expect(frame.error?.code).toBe(-32602);
        expect(frame.error?.message).toContain('outputSchema');
      }
      expect(
        writes.some((line) => line.startsWith('error: ') && line.includes('invalid outputSchema')),
      ).toBe(true);
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
  });

  test('合法普通对象或缺省 → 不因参数被拒', async () => {
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    const ok = await server.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '普通一轮' }],
      outputSchema: { type: 'object', properties: { answer: { type: 'string' } } },
    });
    expect(ok.error?.code).not.toBe(-32602);
    const plain = await server.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '再来一轮' }],
    });
    expect(plain.error).toBeUndefined();
  });
});

describe('ping 扩展方法', () => {
  test('空闲 → {busy:false} 无进度字段', async () => {
    const server = makeServer();
    await server.call('session/new', { cwd: workspaceA });
    const frame = await server.call('ping');
    expect(frame.result).toEqual({ busy: false });
  });

  test('prompt 进行中 ping 即时应答:busy true,应答先于 prompt 返回;mock 无 usage → tokens 缺省', async () => {
    const server = makeServer();
    const created = (await server.call('session/new', { cwd: workspaceA })).result as {
      sessionId: string;
    };
    const promptFrame = server.call('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '普通一轮' }],
    });
    const pingFrame = server.call('ping');
    const ping = await pingFrame;
    expect(ping.result).toMatchObject({ busy: true });
    expect(typeof (ping.result as { elapsedMs?: number }).elapsedMs).toBe('number');
    expect((ping.result as { tokens?: unknown }).tokens).toBeUndefined();
    const prompt = await promptFrame;
    expect(prompt.error).toBeUndefined();
  });

  test('未知方法错误形态不变(methodNotFound)', async () => {
    const server = makeServer();
    const frame = await server.call('definitely/not/a/method');
    expect(frame.error?.code).toBe(-32601);
  });
});
