import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createToolSession, invokeTool } from '../agent/tools/index.js';
import type { ToolContext } from '../agent/tools/types.js';
import type { McpServerSpec } from './config.js';
import { mcpToolName, wrapMcpTool, type McpToolDef } from './tools.js';

const ctx: ToolContext = { cwd: '/tmp', session: createToolSession('/tmp') };

const spec = (over: Partial<McpServerSpec> = {}): McpServerSpec =>
  ({ name: 'myserver', source: 'user', transport: 'stdio', command: 'x', ...over } as McpServerSpec);

/** 内存 MCP 服务器 + 已连接的 client;handler 决定 callTool 的返回。 */
async function makePair(
  handler: (name: string, args: unknown) => Promise<unknown>,
  tools: McpToolDef[] = [{ name: 'echo', description: 'Echo it', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }],
): Promise<{ client: Client; seenArgs: unknown[] }> {
  const server = new Server({ name: 'test-srv', version: '0.0.1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  const seenArgs: unknown[] = [];
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    seenArgs.push(request.params.arguments);
    return handler(request.params.name, request.params.arguments);
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'transcode-test', version: '0.0.0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, seenArgs };
}

describe('mcpToolName', () => {
  const cases: Array<[string, string, string | undefined]> = [
    ['github', 'create_issue', 'mcp__github__create_issue'],
    ['a', 'b', 'mcp__a__b'],
    ['bad/name', 'x', undefined],
    ['a', 'bad name', undefined],
    ['a', 'bad\u0000name', undefined],
    ['a', '', undefined],
    ['a', 'search.web', undefined],
    ['a', '工具', undefined],
    ['a'.repeat(56), 'tool', undefined],
    ['bad name', 'x', undefined],
  ];
  for (const [server, tool, expected] of cases) {
    test(`mcpToolName(${JSON.stringify(server)}, ${JSON.stringify(tool)})`, () => {
      expect(mcpToolName(server, tool)).toBe(expected);
    });
  }
});

describe('wrapMcpTool shape', () => {
  test('readOnlyHint=true → 只读;无 annotations → mutating', async () => {
    const { client } = await makePair(async () => ({ content: [] }));
    const ro = wrapMcpTool(client, spec(), { name: 'read', annotations: { readOnlyHint: true } }, { isConnected: () => true });
    expect(ro.isMutating).toBe(false);
    expect(ro.isReadOnly?.({})).toBe(true);
    expect(ro.kind).toBe('other');
    const mut = wrapMcpTool(client, spec(), { name: 'write' }, { isConnected: () => true });
    expect(mut.isMutating).toBe(true);
    expect(mut.isReadOnly?.({})).toBeUndefined();
  });

  test('name/description/title/isEnabled', async () => {
    const { client } = await makePair(async () => ({ content: [] }));
    const tool = wrapMcpTool(client, spec(), { name: 'echo', description: 'Echo it' }, { isConnected: () => true });
    expect(tool.name).toBe('mcp__myserver__echo');
    expect(tool.description).toBe('Echo it');
    expect(tool.title({ q: 'hi' })).toBe('myserver: echo');
    expect(tool.isEnabled?.()).toBe(true);
    const bare = wrapMcpTool(client, spec(), { name: 'bare' }, { isConnected: () => true });
    expect(bare.description).toBe('MCP tool bare');
  });
});

describe('wrapMcpTool execute', () => {
  test('正常文本 + 参数透传', async () => {
    const { client, seenArgs } = await makePair(async () => ({ content: [{ type: 'text', text: 'hello' }] }));
    const tool = wrapMcpTool(client, spec(), { name: 'echo' }, { isConnected: () => true });
    const result = await invokeTool(tool, { q: 'hi' }, ctx);
    expect(result.ok).toBe(true);
    expect(result.output).toBe('hello');
    expect(seenArgs).toEqual([{ q: 'hi' }]);
  });

  test('isError → ok:false 且文本回给模型', async () => {
    const { client } = await makePair(async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }));
    const tool = wrapMcpTool(client, spec(), { name: 'echo' }, { isConnected: () => true });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('boom');
    expect(result.output).toContain('myserver');
  });

  test('text+image 混合 → output + images', async () => {
    const { client } = await makePair(async () => ({
      content: [
        { type: 'image', data: 'Zm9v', mimeType: 'image/png' },
        { type: 'text', text: 'pic above' },
        { type: 'resource', resource: { uri: 'file:///x', text: 'body' } },
      ],
    }));
    const tool = wrapMcpTool(client, spec(), { name: 'shot' }, { isConnected: () => true });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(true);
    expect(result.output).toContain('pic above');
    expect(result.output).toContain('file:///x');
    expect(result.images).toEqual([{ data: 'Zm9v', mediaType: 'image/png' }]);
  });

  test('40k 文本截断:含截断标注且长度受限', async () => {
    const big = 'x'.repeat(40_000);
    const { client } = await makePair(async () => ({ content: [{ type: 'text', text: big }] }));
    const tool = wrapMcpTool(client, spec(), { name: 'big' }, { isConnected: () => true });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(true);
    expect(result.output).toContain('truncated');
    expect(result.output.length).toBeLessThan(30_000);
    expect(result.output.startsWith('x')).toBe(true);
    expect(result.output.endsWith('x')).toBe(true);
  });

  test('断连 → not connected 文案', async () => {
    const { client } = await makePair(async () => ({ content: [] }));
    const tool = wrapMcpTool(client, spec(), { name: 'echo' }, { isConnected: () => false });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('not connected');
    expect(result.output).toContain('myserver');
  });

  test('服务端抛错 → ok:false,文案带 server 名', async () => {
    const { client } = await makePair(async () => {
      throw new Error('kaboom');
    });
    const tool = wrapMcpTool(client, spec(), { name: 'echo' }, { isConnected: () => true });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('myserver');
    expect(result.output).toContain('kaboom');
  });

  test('超时(短 timeout + 永不 resolve)→ ok:false', async () => {
    const { client } = await makePair(async () => new Promise(() => {}));
    const tool = wrapMcpTool(client, spec({ timeout: 100 }), { name: 'slow' }, { isConnected: () => true });
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('myserver');
  });

  test('schema 转换:required 缺失被拒', async () => {
    const { client } = await makePair(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const tool = wrapMcpTool(
      client,
      spec(),
      { name: 'echo', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
      { isConnected: () => true },
    );
    const result = await invokeTool(tool, {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('Invalid input');
  });
});
