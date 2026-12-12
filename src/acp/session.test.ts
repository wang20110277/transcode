import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getSession, type SessionRecord } from '../sessions/store.js';
import { resetPermissionMode, setPermissionMode } from '../agent/permission.js';
import { clearSessionRules } from '../agent/permission-rules.js';
import { AcpSession, type AcpSessionHost } from './session.js';

const fakeHost: AcpSessionHost = {
  sendUpdate: () => {},
  requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }),
};

/** The host's next permission answer (permission-polarity cases drive askPermission directly). */
let mockOptionId = 'reject';
const mockHost: AcpSessionHost = {
  sendUpdate: () => {},
  requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: mockOptionId } }),
};
const mockHostRespond = (optionId: string): void => {
  mockOptionId = optionId;
};

let sessionsDir: string;
let statsDir: string;
let workspace: string;

beforeEach(() => {
  sessionsDir = mkdtempSync(path.join(tmpdir(), 'transcode-acp-sessions-'));
  statsDir = mkdtempSync(path.join(tmpdir(), 'transcode-acp-stats-'));
  workspace = mkdtempSync(path.join(tmpdir(), 'transcode-acp-ws-'));
  process.env.TRANSCODE_SESSIONS_DIR = sessionsDir;
  // close() folds stats — every close() here must stay off the real ~/.transcode.
  process.env.TRANSCODE_STATS_DIR = statsDir;
  process.env.TRANSCODE_MOCK = '1';
});

afterEach(() => {
  delete process.env.TRANSCODE_SESSIONS_DIR;
  delete process.env.TRANSCODE_STATS_DIR;
  delete process.env.TRANSCODE_MOCK;
  rmSync(sessionsDir, { recursive: true, force: true });
  rmSync(statsDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function recordFile(session: AcpSession): string {
  // saveSession slugs by realpath since the clearing round — mirror it.
  const real = require('node:fs').realpathSync(workspace);
  const projectDir = real.replace(/[\\/:]/g, '-');
  return path.join(sessionsDir, projectDir, `${session.id}.json`);
}

async function round(session: AcpSession, text: string): Promise<void> {
  await session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text }] });
}

describe('AcpSession 持久化', () => {
  test('persist 保住 summary(REPL /compact 摘要不丢)', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    const record = getSession(session.id)!;
    record.summary = '早期轮次的摘要 digest';
    const restored = AcpSession.fromRecord(fakeHost, record);
    restored.persist();
    expect(getSession(session.id)?.summary).toBe('早期轮次的摘要 digest');
  });

  test('标题生成不阻塞响应(后台补写)', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮'); // mock 无 provider,先落盘
    // 手工装一个"永不返回"的模型,模拟慢网关的标题调用
    (session as unknown as { lastProviderModel?: unknown }).lastProviderModel = {
      invoke: () => new Promise(() => {}),
    };
    (session as unknown as { titleGenerated: boolean }).titleGenerated = false;
    await round(session, '第二轮'); // 修复前:finally 内联 await → 挂死超时
    expect(existsSync(recordFile(session))).toBe(true);
  });

  test('close 后的晚到 persist 不再写盘', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    const before = JSON.parse(readFileSync(recordFile(session), 'utf8')) as SessionRecord;
    session.close();
    await new Promise((r) => setTimeout(r, 5));
    session.persist(); // 孤儿轮的 finally 晚到落盘
    const after = JSON.parse(readFileSync(recordFile(session), 'utf8')) as SessionRecord;
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  test('#83 ACP 链路保住出生项目钉子:新会话记 cwd、fromRecord 继承、persist 透传、close 落出生目录', async () => {
    const slug = (p: string): string =>
      require('node:fs').realpathSync(p).replace(/[\\/:]/g, '-');
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮'); // mock 轮产生事件
    // 新会话生于当前目录。
    expect(getSession(session.id)?.originCwd).toBe(workspace);

    // 跨项目状态:记录 cwd 已随当前目录走,出生项目必须随记录继承。
    const crossCwd = mkdtempSync(path.join(tmpdir(), 'transcode-acp-other-'));
    try {
      const born = getSession(session.id)!;
      const restored = AcpSession.fromRecord(fakeHost, { ...born, cwd: crossCwd, originCwd: workspace });
      restored.persist();
      expect(getSession(session.id)?.originCwd).toBe(workspace); // 钉子不丢

      restored.close();
      const statsFiles = readdirSync(statsDir, { recursive: true })
        .map((f) => String(f))
        .filter((f) => f.endsWith('.json'));
      expect(statsFiles).toHaveLength(1);
      const statsPath = path.join(statsDir, statsFiles[0]!);
      expect(path.dirname(statsPath).includes(slug(workspace))).toBe(true);
      expect(path.dirname(statsPath).includes(slug(crossCwd))).toBe(false);
      expect((JSON.parse(readFileSync(statsPath, 'utf8')) as { cwd: string }).cwd).toBe(workspace);
    } finally {
      rmSync(crossCwd, { recursive: true, force: true });
    }
  });

  test('取消轮的悬空 tool_calls 落盘前补占位 ToolMessage', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    session.messages.push(
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'c1', name: 'bash', args: { command: 'ls' } },
          { id: 'c2', name: 'read_file', args: { path: 'a' } },
        ],
      }),
      new ToolMessage({ content: 'out', tool_call_id: 'c1', name: 'bash' }),
    );
    session.persist();
    const record = getSession(session.id)!;
    const tools = record.messages.filter((m) => m.getType() === 'tool') as ToolMessage[];
    const c2 = tools.find((t) => t.tool_call_id === 'c2');
    expect(c2).toBeDefined();
    expect(String(c2!.content)).toContain('cancelled');
  });

  test('finalizeRound:同步落回退标题,模型标题后台补写', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '帮我看看这个项目');
    let release!: (value: { content: string }) => void;
    const gate = new Promise<{ content: string }>((resolve) => {
      release = resolve;
    });
    const internal = session as unknown as {
      lastProviderModel?: unknown;
      titleGenerated: boolean;
      finalizeRound: () => void;
      titleUpgradeDone?: Promise<void>;
    };
    internal.lastProviderModel = { invoke: () => gate };
    internal.titleGenerated = false;

    internal.finalizeRound(); // 必须立即返回,不等模型
    session.persist();
    const before = JSON.parse(readFileSync(recordFile(session), 'utf8')) as SessionRecord;
    expect(before.title).not.toBe('模型起的标题');

    release({ content: '模型起的标题' });
    await internal.titleUpgradeDone;
    const after = JSON.parse(readFileSync(recordFile(session), 'utf8')) as SessionRecord;
    expect(after.title).toBe('模型起的标题');
  });

  test('一轮 prompt 后落盘,文件含标题与消息', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '你好,帮我看看项目');

    const file = recordFile(session);
    expect(existsSync(file)).toBe(true);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;
    expect(typeof stored.title).toBe('string');
    expect(stored.title.length).toBeGreaterThan(0);
    expect(stored.cwd).toBe(workspace);
    expect(stored.model).toBe('glmc:glm-5.3-flash');
    expect(JSON.stringify(stored.messages)).toContain('你好,帮我看看项目');
  });

  test('tool_calls 消息链往返:persist → fromRecord 不丢 id/args', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    session.messages.push(
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'c1', name: 'bash', args: { command: 'ls' } }],
      }),
      new ToolMessage({ content: 'out', tool_call_id: 'c1', name: 'bash' }),
    );
    session.persist();

    const stored = JSON.parse(readFileSync(recordFile(session), 'utf8'));
    expect(JSON.stringify(stored.messages)).toContain('"tool_calls"');
    expect(JSON.stringify(stored.messages)).toContain('"tool_call_id":"c1"');

    const record = getSession(session.id) as SessionRecord; // 生产同款反序列化路径
    const restored = AcpSession.fromRecord(fakeHost, record);
    const ai = restored.messages.find((m) => m.getType() === 'ai' && (m as AIMessage).tool_calls?.length) as AIMessage;
    expect(ai?.tool_calls?.[0]?.id).toBe('c1');
    expect(ai?.tool_calls?.[0]?.name).toBe('bash');
    const tool = restored.messages.find((m) => m.getType() === 'tool') as ToolMessage;
    expect(tool?.tool_call_id).toBe('c1');
  });

  test('第二轮更新同一文件,消息增长', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    const file = recordFile(session);
    const first = JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;
    await new Promise((r) => setTimeout(r, 5)); // updatedAt 毫秒分辨
    await round(session, '第二轮');
    const second = JSON.parse(readFileSync(file, 'utf8')) as SessionRecord;

    expect(second.id).toBe(first.id);
    expect(second.messages.length).toBeGreaterThan(first.messages.length);
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
  });
});

describe('Minor 清账 E 组', () => {
  test('#18 首轮即失败(无 human)不落垃圾记录', async () => {
    delete process.env.TRANSCODE_MOCK;
    const { writeFileSync: wf } = await import('node:fs');
    const configPath = path.join(sessionsDir, 'cfg.json');
    // 确定性构造期失败:custom 槽未配置任何地址(createModel 直 throw,
    // 不走网络——缺 key 不再是失败路径,见"apikey 可空")。
    wf(configPath, '{}');
    process.env.TRANSCODE_CONFIG_PATH = configPath;
    try {
      const session = new AcpSession(fakeHost, workspace, 'custom');
      const result = await session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text: 'hi' }] });
      expect(result.stopReason).toBe('refusal');
      expect(existsSync(recordFile(session))).toBe(false);
    } finally {
      process.env.TRANSCODE_MOCK = '1';
      delete process.env.TRANSCODE_CONFIG_PATH;
    }
  });

  test('#17 persist 抛错不卡 busy,下一轮照常', async () => {
    const session = new AcpSession(fakeHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, '第一轮');
    const { chmodSync } = await import('node:fs');
    chmodSync(path.dirname(recordFile(session)), 0o500); // 项目目录只读,写入必炸
    try {
      const result = await session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text: '第二轮' }] });
      expect(result.stopReason).toBe('end_turn');
      const internal = session as unknown as { busy: boolean };
      expect(internal.busy).toBe(false);
    } finally {
      chmodSync(path.dirname(recordFile(session)), 0o700);
    }
  });

  test('#19 fromRecord 钉住空 model,不落 env 回退', async () => {
    process.env.TRANSCODE_MODEL = 'deepseek';
    try {
      const record = { id: 'ses_x', title: 't', createdAt: 1, updatedAt: 1, cwd: workspace, model: '', messages: [] };
      const session = AcpSession.fromRecord(fakeHost, record);
      expect((session as unknown as { modelSpec: string }).modelSpec).toBe('');
    } finally {
      delete process.env.TRANSCODE_MODEL;
    }
  });
});

describe('forwardEvent 对 tool_progress 与未知类型的安全', () => {
  test('tool_progress 静默丢弃,不产生 sendUpdate、不抛', () => {
    const updates: unknown[] = [];
    const host: AcpSessionHost = {
      sendUpdate: (update: never) => updates.push(update),
      requestPermission: fakeHost.requestPermission,
    };
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const forward = (event: never) =>
      (session as unknown as { forwardEvent(event: never): void }).forwardEvent(event);
    expect(() =>
      forward({ type: 'tool_progress', name: 'bash', tail: 'x' } as never),
    ).not.toThrow();
    expect(updates).toHaveLength(0);
  });

  test('未知事件类型不落入 tool_call_update 兜底(守卫生效)', () => {
    const updates: unknown[] = [];
    const host: AcpSessionHost = {
      sendUpdate: (update: never) => updates.push(update),
      requestPermission: fakeHost.requestPermission,
    };
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const forward = (event: never) =>
      (session as unknown as { forwardEvent(event: never): void }).forwardEvent(event);
    expect(() => forward({ type: 'some_future_event' } as never)).not.toThrow();
    expect(updates).toHaveLength(0);
  });
});

describe('AcpSession MCP lifecycle', () => {
  test('close() 关掉会话的 MCP manager(子进程不残留)', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const { McpManager } = await import('../mcp/manager.js');
    const server = new Server({ name: 'mem', version: '0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }) as never);
    let serverClosed = false;
    server.onclose = () => {
      serverClosed = true;
    };
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);

    const session = new AcpSession(fakeHost, workspace, undefined as never);
    await session.connectMcp(
      [{ name: 'x', source: 'acp', transport: 'stdio', command: 'y' }],
      { transportFor: () => clientT },
    );
    session.close();
    await Bun.sleep(30);
    expect(serverClosed).toBe(true);
  });

  test('connectMcp 重复调用:先关旧 manager 再接新的', async () => {
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const makeServer = (): { server: InstanceType<typeof Server>; clientT: unknown } => {
      const server = new Server({ name: 'mem', version: '0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }) as never);
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      void server.connect(serverT);
      return { server, clientT };
    };
    const first = makeServer();
    const second = makeServer();
    await Bun.sleep(20);
    let firstClosed = false;
    first.server.onclose = () => {
      firstClosed = true;
    };

    const session = new AcpSession(fakeHost, workspace, undefined as never);
    const { McpManager } = await import('../mcp/manager.js');
    const opts = { transportFor: (s: { name: string }) => (s.name === 'a' ? first.clientT : second.clientT) };
    await session.connectMcp([{ name: 'a', source: 'acp', transport: 'stdio', command: 'x' }], opts as never);
    await session.connectMcp([{ name: 'b', source: 'acp', transport: 'stdio', command: 'x' }], { transportFor: () => second.clientT } as never);
    await Bun.sleep(30);
    expect(firstClosed).toBe(true);
    session.close();
  });
});

describe('AcpSession 会话统计', () => {
  test('prompt 事件随 persist 落盘,close 写 stats;权限事件含极性;空会话 close 不写', async () => {
    // ask 模式:auto/readonly 的早退不发权限事件,极性用例必须走到 host 问答。
    // 默认模式现在是 auto——必须显式钉住 ask,不能依赖默认值。
    setPermissionMode('ask');
    clearSessionRules();
    // 不存在的 cwd → projectSlugDir 走原文拼写 fallback(/tmp 是符号链接,realpath 会变 /private)。
    const cwd = '/tmp/acp-stats-cwd';
    try {
      const session = new AcpSession(mockHost, cwd, 'glmc:glm-5.3-flash');
      await round(session, 'hello');

      const dir = path.join(sessionsDir, '-tmp-acp-stats-cwd');
      const persisted = JSON.parse(readFileSync(path.join(dir, `${session.id}.json`), 'utf8')) as SessionRecord;
      expect((persisted.events ?? []).length).toBeGreaterThanOrEqual(1); // mock 路径也有 roundEnd

      // 权限事件极性:mock prompt 触发不了人问,直接驱动 askPermission
      // (bind:取出方法会丢 this,host 就找不到了)。
      const ask = (session as unknown as {
        askPermission: (request: never, signal: AbortSignal) => Promise<boolean>;
      }).askPermission.bind(session);
      const signal = new AbortController().signal;
      const mkRequest = (alwaysRule?: string) =>
        ({
          toolCallId: 'x',
          name: 'bash',
          title: 't',
          kind: 'execute',
          input: { command: 'make test' },
          ...(alwaysRule ? { alwaysRule } : {}),
        }) as never;
      mockHostRespond('reject');
      expect(await ask(mkRequest(), signal)).toBe(false);
      mockHostRespond('reject_always');
      expect(await ask(mkRequest('bash(make*)'), signal)).toBe(false);
      mockHostRespond('allow_once');
      expect(await ask(mkRequest('bash(make*)'), signal)).toBe(true);
      mockHostRespond('allow_always');
      expect(await ask(mkRequest('bash(make*)'), signal)).toBe(true);
      // rememberAlways 只进内存 sessionRules(不落 ~/.transcode.json),清理见 finally。
      const events = (session as unknown as { events: Array<{ type: string; decision?: string }> }).events;
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'permission', name: 'bash', decision: 'denied' }),
          expect.objectContaining({ type: 'permission', decision: 'alwaysDenied' }),
          expect.objectContaining({ type: 'permission', decision: 'allowed' }),
          expect.objectContaining({ type: 'permission', decision: 'alwaysAllowed' }),
        ]),
      );

      session.close();
      const statsProjectDir = path.join(statsDir, '-tmp-acp-stats-cwd');
      const files = readdirSync(statsProjectDir);
      expect(files).toEqual([`${session.id}.json`]);
      const stats = JSON.parse(readFileSync(path.join(statsProjectDir, files[0]!), 'utf8'));
      expect(stats.rounds).toBe(1);
      expect(stats.coverage).toBe('full');
      expect(stats.permissions.allowed).toBe(1);
      expect(stats.permissions.denied).toBe(1);
      expect(stats.permissions.alwaysAllowed).toBe(1);
      expect(stats.permissions.alwaysDenied).toBe(1);
      expect(stats.permissions.ask).toBe(4);

      // 全新空会话:close 不产生文件
      const fresh = new AcpSession(mockHost, cwd, 'glmc:glm-5.3-flash');
      fresh.close();
      expect(readdirSync(statsProjectDir)).toHaveLength(1);
    } finally {
      resetPermissionMode();
      clearSessionRules();
    }
  });
});

describe('session/prompt outputSchema(方案 A)', () => {
  const SCHEMA = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };

  function capturingHost(): {
    host: AcpSessionHost;
    updates: Array<{ sessionUpdate: string; content?: { text?: string } }>;
  } {
    const updates: Array<{ sessionUpdate: string; content?: { text?: string } }> = [];
    const host: AcpSessionHost = {
      sendUpdate: (_sessionId, update) => {
        updates.push(update as unknown as { sessionUpdate: string; content?: { text?: string } });
      },
      requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }),
    };
    return { host, updates };
  }
  const textChunks = (updates: Array<{ sessionUpdate: string; content?: { text?: string } }>): string[] =>
    updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content?.text ?? '');

  test('MOCK_SCHEMA_OK:围栏合法 JSON 一次过,恰一个文本 chunk(剥围栏交付)', async () => {
    const { host, updates } = capturingHost();
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const r = await session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: 'MOCK_SCHEMA_OK' }],
      outputSchema: SCHEMA,
    });
    expect(r.stopReason).toBe('end_turn');
    const chunks = textChunks(updates);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe('{"answer": "ok"}');
  });

  test('MOCK_SCHEMA_FENCE_FIRST:修复一次后合规,只发修复后那段;历史三段式', async () => {
    const { host, updates } = capturingHost();
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const r = await session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: 'MOCK_SCHEMA_FENCE_FIRST' }],
      outputSchema: SCHEMA,
    });
    expect(r.stopReason).toBe('end_turn');
    const chunks = textChunks(updates);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBe('{"answer": "repaired"}');
    const messages = (session as unknown as { messages: Array<{ getType(): string; content: unknown }> }).messages;
    const tail = messages.slice(-3).map(m => ({ type: m.getType(), text: String(m.content) }));
    expect(tail[0]!.type).toBe('ai');
    expect(tail[0]!.text).toContain('"answer": 42'); // 无效尝试留史
    expect(tail[1]!.type).toBe('human');
    expect(tail[1]!.text).toContain('未通过输出 schema 校验'); // 修复 Human 带 schema
    expect(tail[1]!.text).toContain('"answer"');
    expect(tail[2]!.type).toBe('ai');
    expect(tail[2]!.text).toContain('{"answer": "repaired"}');
  });

  test('MOCK_SCHEMA_BAD_TWICE:修复仍失败 → refusal + stderr error 行', async () => {
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const { host, updates } = capturingHost();
      const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
      const r = await session.prompt({
        sessionId: session.id,
        prompt: [{ type: 'text', text: 'MOCK_SCHEMA_BAD_TWICE' }],
        outputSchema: SCHEMA,
      });
      expect(r.stopReason).toBe('refusal');
      expect(
        writes.some(line => line.startsWith('error: ') && line.includes('model output failed schema validation')),
      ).toBe(true);
      const chunks = textChunks(updates);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain('model output failed schema validation');
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
  });

  test('schema 轮中途 cancel:不校验不修复,busy 复位,无文本 chunk', async () => {
    const { host, updates } = capturingHost();
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const p = session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: 'MOCK_SCHEMA_OK' }],
      outputSchema: SCHEMA,
    });
    session.cancel();
    const r = await p;
    expect(r.stopReason).toBe('cancelled');
    expect(textChunks(updates)).toHaveLength(0);
    const messages = (session as unknown as { messages: Array<{ getType(): string; content: unknown }> }).messages;
    expect(messages.some(m => m.getType() === 'human' && String(m.content).includes('未通过输出 schema 校验'))).toBe(false);
    expect((session as unknown as { busy: boolean }).busy).toBe(false);
  });

  test('无 schema:文本 chunk 照常随流(回归钉)', async () => {
    const { host, updates } = capturingHost();
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const r = await session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: '普通一轮' }],
    });
    expect(r.stopReason).toBe('end_turn');
    expect(textChunks(updates)).toEqual(['[mock] 普通一轮']);
  });
});

describe('liveProgress(轮内计数)', () => {
  test('tool_call/usage 喂计数;轮末复位;第二轮从零;tokens 无则缺省', async () => {
    const updates: unknown[] = [];
    const host: AcpSessionHost = {
      sendUpdate: (_sessionId, update) => {
        updates.push(update);
      },
      requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }),
    };
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    const p = session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: 'MOCK_SCHEMA_OK' }],
      outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
    });
    let prog = session.liveProgress();
    expect(prog.busy).toBe(true);
    expect(prog.toolCalls).toBe(0);
    expect(prog.tokens).toBeUndefined();
    const tap = (event: never) =>
      (session as unknown as { tapTurnProgress(event: never): void }).tapTurnProgress(event);
    tap({ type: 'tool_call', toolCallId: 'x', name: 'bash', title: 't', kind: 'execute', input: {} } as never);
    tap({ type: 'usage', inputTokens: 5, outputTokens: 7 } as never);
    prog = session.liveProgress();
    expect(prog.busy).toBe(true);
    expect(prog.toolCalls).toBe(1);
    expect(prog.lastTool).toBe('bash');
    expect(prog.tokens).toEqual({ in: 5, out: 7 });
    expect(prog.elapsedMs).toBeGreaterThanOrEqual(0);
    await p;
    expect(session.liveProgress()).toEqual({ busy: false });
    const p2 = session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text: '第二轮' }] });
    prog = session.liveProgress();
    expect(prog.busy).toBe(true);
    expect(prog.toolCalls).toBe(0);
    expect(prog.lastTool).toBeUndefined();
    expect(prog.tokens).toBeUndefined();
    await p2;
  });
});

describe('修复轮 Important#2/#3(轮跨度与修复 stopReason)', () => {
  const SCHEMA = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };
  const probes = <T extends object>(s: T) => s as unknown as { messages: Array<{ getType(): string; content: unknown }> };

  test('取消的 schema 轮不冲出上一轮的旧答案', async () => {
    const updates: unknown[] = [];
    const host: AcpSessionHost = {
      sendUpdate: (_id, update) => {
        updates.push(update);
      },
      requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }),
    };
    const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
    // 第一轮不带 schema 但走夹具:历史里留下一条真实 AIMessage(旧答案)
    await session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text: 'MOCK_SCHEMA_OK' }] });
    const chunksBefore = updates.filter(u => (u as { sessionUpdate?: string }).sessionUpdate === 'agent_message_chunk').length;
    const p = session.prompt({
      sessionId: session.id,
      prompt: [{ type: 'text', text: 'MOCK_SCHEMA_OK' }],
      outputSchema: SCHEMA,
    });
    session.cancel();
    const r = await p;
    expect(r.stopReason).toBe('cancelled');
    const chunks = updates.filter(u => (u as { sessionUpdate?: string }).sessionUpdate === 'agent_message_chunk') as Array<{ content?: { text?: string } }>;
    expect(chunks.length).toBe(chunksBefore); // 本轮零新增文本 chunk
  });

  test('修复轮被取消:报 cancelled,不报 schema 校验失败,不落错误消息', async () => {
    const writes: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      const updates: unknown[] = [];
      const host: AcpSessionHost = {
        sendUpdate: (_id, update) => {
          updates.push(update);
        },
        requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'once' } }),
      };
      const session = new AcpSession(host, workspace, 'glmc:glm-5.3-flash');
      const p = session.prompt({
        sessionId: session.id,
        prompt: [{ type: 'text', text: 'MOCK_SLOW_REPAIR MOCK_SCHEMA_FENCE_FIRST' }],
        outputSchema: SCHEMA,
      });
      // 等修复 Human 落地(确定性窗口:修复轮 sleep 80ms)
      const deadline = Date.now() + 2000;
      while (
        !probes(session).messages.some(m => m.getType() === 'human' && String(m.content).includes('未通过输出 schema 校验')) &&
        Date.now() < deadline
      ) {
        await new Promise(r => setTimeout(r, 5));
      }
      session.cancel();
      const r = await p;
      expect(r.stopReason).toBe('cancelled');
      expect(writes.some(line => line.includes('model output failed schema validation'))).toBe(false);
      const messages = probes(session).messages;
      expect(messages.some(m => m.getType() === 'ai' && String(m.content).includes('[transcode error]'))).toBe(false);
    } finally {
      (process.stderr as unknown as { write: typeof process.stderr.write }).write = originalWrite;
    }
  });
});

describe('permission object 发射(评审修复 Critical#1)', () => {
  test('应答事件带归类 object;两次同对象 → repeatAsks 端到端成活', async () => {
    // 极性路径要走 host 问答,模式必须是 ask——默认模式现在是 auto。
    setPermissionMode('ask');
    const session = new AcpSession(mockHost, workspace, 'glmc:glm-5.3-flash');
    await round(session, 'hello');
    const ask = (session as unknown as {
      askPermission: (request: never, signal: AbortSignal) => Promise<boolean>;
    }).askPermission.bind(session);
    const signal = new AbortController().signal;
    const mkRequest = () =>
      ({
        toolCallId: 'x',
        name: 'bash',
        title: 't',
        kind: 'execute',
        input: { command: 'make test' },
      }) as never;
    mockHostRespond('reject');
    expect(await ask(mkRequest(), signal)).toBe(false);
    mockHostRespond('reject');
    expect(await ask(mkRequest(), signal)).toBe(false);
    const events = (session as unknown as { events: Array<{ type: string; object?: string }> }).events;
    const permissionEvents = events.filter(e => e.type === 'permission');
    expect(permissionEvents.length).toBe(2);
    expect(permissionEvents.every(e => typeof e.object === 'string' && e.object.length > 0)).toBe(true);
    session.close();
    // Stats slugs use the realpath'd cwd (recordFile precedent).
    const dir = path.join(
      statsDir,
      require('node:fs').realpathSync(workspace).replace(/[\\/:]/g, '-'),
    );
    const files = readdirSync(dir);
    const stats = JSON.parse(readFileSync(path.join(dir, files[0]!), 'utf8')) as {
      permissions: { repeatAsks: Array<{ name: string; object: string; count: number }> };
    };
    expect(stats.permissions.repeatAsks).toEqual([
      { name: 'bash', object: permissionEvents[0]!.object, count: 2 },
    ]);
  });
});

describe('清账 #75:真实工具轮的 ping 计数接线', () => {
  test('MOCK_TOOL_BASH 轮进行中 liveProgress 反映 onEvent 流(toolCalls/lastTool)', async () => {
    const session = new AcpSession(mockHost, workspace, 'glmc:glm-5.3-flash');
    const p = session.prompt({ sessionId: session.id, prompt: [{ type: 'text', text: 'MOCK_TOOL_BASH' }] });
    const deadline = Date.now() + 5000;
    let prog = session.liveProgress();
    while (Date.now() < deadline && !(prog.busy && (prog.toolCalls ?? 0) >= 1)) {
      await new Promise(r => setTimeout(r, 5));
      prog = session.liveProgress();
    }
    expect(prog.busy).toBe(true);
    expect(prog.toolCalls).toBeGreaterThanOrEqual(1);
    expect(prog.lastTool).toBe('bash');
    await p;
    expect(session.liveProgress()).toEqual({ busy: false });
  });
});
