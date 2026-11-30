import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerSpec } from './config.js';
import { getMcpManager, McpManager, setMcpManager } from './manager.js';

const spec = (over: Partial<McpServerSpec> & { name: string }): McpServerSpec =>
  ({ source: 'user', transport: 'stdio', command: 'x', ...over } as McpServerSpec);

/** 起一个内存 MCP 服务器,把 client 端 transport 交给 manager 的 transportFor 注入。 */
function memoryPair(tools: () => unknown) {
  const server = new Server({ name: 'mem', version: '0.0.1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, tools as never);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  return { server, clientT, serverT };
}

afterEach(() => {
  setMcpManager(undefined);
});

describe('McpManager.connect (in-memory)', () => {
  test('两服务器并行连接:tools() 汇总、statuses 状态与工具列表', async () => {
    const a = memoryPair(async () => ({ tools: [{ name: 'one', description: 'x', inputSchema: { type: 'object', properties: {} } }] }));
    const b = memoryPair(async () => ({ tools: [{ name: 'two', description: 'y', inputSchema: { type: 'object', properties: {} } }] }));
    const ca = new Client({ name: 't', version: '0' });
    const cb = new Client({ name: 't', version: '0' });
    await Promise.all([a.server.connect(a.serverT), b.server.connect(b.serverT)]);

    const manager = await McpManager.connect([spec({ name: 'a' }), spec({ name: 'b' })], {
      transportFor: (s) => (s.name === 'a' ? a.clientT : b.clientT),
    });
    expect(manager.statuses().map((s) => `${s.name}:${s.state}:${s.tools.length}`)).toEqual([
      'a:connected:1',
      'b:connected:1',
    ]);
    expect(manager.tools().map((t) => t.name)).toEqual(['mcp__a__one', 'mcp__b__two']);
    await ca.close().catch(() => {});
    await cb.close().catch(() => {});
    await manager.close();
  });

  test('listTools 挂起 + connectTimeoutMs → failed,manager 不 reject', async () => {
    const hung = memoryPair(() => new Promise(() => {}));
    await hung.server.connect(hung.serverT).catch(() => {});
    const manager = await McpManager.connect([spec({ name: 'slow' })], {
      connectTimeoutMs: 100,
      transportFor: () => hung.clientT,
    });
    const status = manager.statuses()[0]!;
    expect(status.state).toBe('failed');
    expect(status.error).toContain('timed out');
    expect(manager.tools()).toEqual([]);
    await manager.close();
  });

  test('服务器断连 → disconnected,工具仍留在 tools()', async () => {
    const pair = memoryPair(async () => ({ tools: [{ name: 'keep', description: 'x', inputSchema: { type: 'object', properties: {} } }] }));
    await pair.server.connect(pair.serverT);
    const manager = await McpManager.connect([spec({ name: 'drop' })], {
      transportFor: () => pair.clientT,
    });
    expect(manager.statuses()[0]!.state).toBe('connected');
    await pair.server.close();
    await Bun.sleep(30);
    expect(manager.statuses()[0]!.state).toBe('disconnected');
    expect(manager.tools().map((t) => t.name)).toEqual(['mcp__drop__keep']);
    await manager.close();
  });

  test('非法工具名 → problems 一条,tools() 不含', async () => {
    const pair = memoryPair(async () => ({ tools: [{ name: 'a/b', description: 'x', inputSchema: { type: 'object', properties: {} } }, { name: 'ok', inputSchema: { type: 'object', properties: {} } }] }));
    await pair.server.connect(pair.serverT);
    const manager = await McpManager.connect([spec({ name: 'hyg' })], {
      transportFor: () => pair.clientT,
    });
    expect(manager.problems().length).toBe(1);
    expect(manager.problems()[0]).toContain('a/b');
    expect(manager.tools().map((t) => t.name)).toEqual(['mcp__hyg__ok']);
    await manager.close();
  });

  test('复合名冲突 → 先到先得,problems 一条', async () => {
    const p1 = memoryPair(async () => ({ tools: [{ name: 'y__z', description: 'first', inputSchema: { type: 'object', properties: {} } }] }));
    const p2 = memoryPair(async () => ({ tools: [{ name: 'z', description: 'second', inputSchema: { type: 'object', properties: {} } }] }));
    await Promise.all([p1.server.connect(p1.serverT), p2.server.connect(p2.serverT)]);
    const manager = await McpManager.connect([spec({ name: 'x' }), spec({ name: 'x__y' })], {
      transportFor: (s) => (s.name === 'x' ? p1.clientT : p2.clientT),
    });
    expect(manager.tools().map((t) => t.name)).toEqual(['mcp__x__y__z']);
    expect(manager.problems().length).toBe(1);
    expect(manager.problems()[0]).toContain('冲突');
    await manager.close();
  });

  test('stdio 真实 spawn:fixture 回显服务器', async () => {
    const require = createRequire(import.meta.url);
    const inject = (id: string): string =>
      pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${id}`)).href;
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-fixture-'));
    const fixturePath = path.join(dir, 'server.mjs');
    writeFileSync(
      fixturePath,
      `import { Server } from '${inject('server/index.js')}';\n` +
        `import { StdioServerTransport } from '${inject('server/stdio.js')}';\n` +
        `import { ListToolsRequestSchema, CallToolRequestSchema } from '${inject('types.js')}';\n` +
        `const server = new Server({ name: 'echo-srv', version: '0.0.1' }, { capabilities: { tools: {} } });\n` +
        `server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] }));\n` +
        `server.setRequestHandler(CallToolRequestSchema, async (request) => ({ content: [{ type: 'text', text: 'echo' }] }));\n` +
        `await server.connect(new StdioServerTransport());\n`,
    );
    try {
      const manager = await McpManager.connect([
        spec({ name: 'echosrv', command: process.execPath, args: [fixturePath] }),
      ], { connectTimeoutMs: 15_000 });
      const status = manager.statuses()[0]!;
      expect(status.state).toBe('connected');
      expect(manager.tools().map((t) => t.name)).toEqual(['mcp__echosrv__echo']);
      await manager.close();
      // close 后 client 应终止;子进程退出由 stdio 管道关闭完成
      expect(manager.statuses()[0]!.state).toBe('disconnected');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('mcp manager singleton', () => {
  test('set/get/清空', async () => {
    expect(getMcpManager()).toBeUndefined();
    const pair = memoryPair(async () => ({ tools: [] }));
    await pair.server.connect(pair.serverT);
    const manager = await McpManager.connect([], { transportFor: () => pair.clientT });
    setMcpManager(manager);
    expect(getMcpManager()).toBe(manager);
    setMcpManager(undefined);
    expect(getMcpManager()).toBeUndefined();
    await manager.close();
  });
});

describe('review fixes', () => {
  test('listTools 分页:跟随 nextCursor 拿全所有页', async () => {
    const server = new Server({ name: 'mem', version: '0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      if ((request.params as { cursor?: string } | undefined)?.cursor === 'page2') {
        return { tools: [{ name: 'p2b', description: 'x', inputSchema: { type: 'object', properties: {} } }] };
      }
      return {
        tools: [{ name: 'p1a', description: 'x', inputSchema: { type: 'object', properties: {} } }],
        nextCursor: 'page2',
      };
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const manager = await McpManager.connect([spec({ name: 'pg' })], { transportFor: () => clientT });
    expect(manager.tools().map((t) => t.name)).toEqual(['mcp__pg__p1a', 'mcp__pg__p2b']);
    await manager.close();
  });

  test('stdio transport 的 stderr 被消费(不留在无人读的 pipe 里)', async () => {
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const require = createRequire(import.meta.url);
    const inject = (id: string): string =>
      pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${id}`)).href;
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-drain-'));
    const fixturePath = path.join(dir, 'server.mjs');
    writeFileSync(
      fixturePath,
      `import { Server } from '${inject('server/index.js')}';\n` +
        `import { StdioServerTransport } from '${inject('server/stdio.js')}';\n` +
        `import { ListToolsRequestSchema } from '${inject('types.js')}';\n` +
        `process.stderr.write('noisy\\n');\n` +
        `const server = new Server({ name: 'echo-srv', version: '0.0.1' }, { capabilities: { tools: {} } });\n` +
        `server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] }));\n` +
        `await server.connect(new StdioServerTransport());\n`,
    );
    try {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [fixturePath],
        env: { ...(process.env as Record<string, string>) },
        stderr: 'pipe',
      });
      const manager = await McpManager.connect([spec({ name: 'drain' })], {
        connectTimeoutMs: 15_000,
        transportFor: () => transport,
      });
      expect(manager.statuses()[0]!.state).toBe('connected');
      expect(transport.stderr?.readableFlowing).toBe(true);
      await manager.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
