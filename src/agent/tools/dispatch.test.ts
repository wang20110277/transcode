import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentLoopOptions, AgentLoopResult } from '../loop.js';
import { createDispatchAgentTool, fileRolePrompt } from './dispatch.js';
import { discoverAgentFiles } from '../../custom/agents.js';
import { readFileTool } from './files.js';
import { globTool } from './search.js';
import { setRouting } from '../../provider/provider.js';
import { createToolSession } from './session.js';

const pool = [readFileTool, globTool];
const runs: AgentLoopOptions[] = [];
const runLoopStub = async (options: AgentLoopOptions): Promise<AgentLoopResult> => {
  runs.push(options);
  return {
    stopReason: 'end_turn',
    messages: [new HumanMessage('task'), new AIMessage('调查结论：风险 A 和 B')],
    events: [],
  };
};
const noopModel = {} as BaseChatModel;

let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-dispatch-test-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(configDir, 'config.json');
  runs.length = 0;
  setRouting('research', 'deepseek');
});
afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  delete process.env.TRANSCODE_SUBAGENT_MAX_TURNS;
  rmSync(configDir, { recursive: true, force: true });
});

function makeTool() {
  return createDispatchAgentTool({ runLoop: runLoopStub, tools: pool, model: noopModel });
}

describe('dispatch_agent', () => {
  test('runs a nested loop for the routed role and returns its final report', async () => {
    const tool = makeTool();
    const session = createToolSession('/tmp');
    const report = await tool.execute(
      { role: 'research', task: '调查鉴权链路' },
      { cwd: '/tmp', session },
    );

    expect(report).toBe('调查结论：风险 A 和 B');
    expect(runs.length).toBe(1);
    const run = runs[0]!;
    expect(run.maxTurns).toBe(25);
    expect(String((run.messages[0] as HumanMessage).content)).toBe('调查鉴权链路');
    expect(run.systemPrompt).toMatch(/sub-?agent|子代理/i);
    expect(run.tools?.map((item) => item.name).sort()).toEqual(['glob', 'read_file']);
  });

  test('is a mutating tool so dispatch requires user authorization', () => {
    const tool = makeTool();
    expect(tool.isMutating).toBe(true);
    expect(tool.isReadOnly?.({ role: 'research', task: 'x' })).toBeFalsy();
  });

  test('unknown role lists the configured roles', async () => {
    const tool = makeTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'nope', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/Unknown role "nope".*research/);
  });

  test('unknown tool names in the whitelist are rejected', async () => {
    const tool = makeTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute(
        { role: 'research', task: 'x', tools: ['read_file', 'nuclear_launch'] },
        { cwd: '/tmp', session },
      ),
    ).rejects.toThrow(/nuclear_launch/);
  });

  test('dispatch_agent itself can never be whitelisted (no recursion)', async () => {
    const tool = makeTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute(
        { role: 'research', task: 'x', tools: ['dispatch_agent'] },
        { cwd: '/tmp', session },
      ),
    ).rejects.toThrow(/dispatch_agent/);
  });

  test('TRANSCODE_SUBAGENT_MAX_TURNS overrides the turn cap', async () => {
    process.env.TRANSCODE_SUBAGENT_MAX_TURNS = '7';
    const tool = makeTool();
    const session = createToolSession('/tmp');
    await tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session });
    expect(runs[0]!.maxTurns).toBe(7);
  });

  test('forwards sub-agent tool activity to the parent as prefixed events', async () => {
    const emitted: Array<{ name: string; title: string }> = [];
    const tool = createDispatchAgentTool({
      runLoop: async (options) => {
        void options.onEvent?.({
          type: 'tool_call',
          toolCallId: 'sub-1',
          name: 'grep',
          title: 'search: auth',
          kind: 'search',
          input: {},
        });
        void options.onEvent?.({
          type: 'text',
          text: 'should not be forwarded',
        });
        return {
          stopReason: 'end_turn',
          messages: [new HumanMessage('t'), new AIMessage('报告')],
        };
      },
      tools: pool,
      model: noopModel,
    });

    const report = await tool.execute(
      { role: 'research', task: 'x' },
      {
        cwd: '/tmp',
        session: createToolSession('/tmp'),
        emit: (event) => {
          if (event.type === 'tool_call') {
            emitted.push({ name: event.name, title: event.title });
          }
        },
      },
    );

    expect(report).toBe('报告');
    expect(emitted).toEqual([{ name: 'grep', title: '[research] search: auth' }]);
  });

  test('子 agent 的 events 并入 ctx.collectEvents,子 roundEnd 被剥掉', async () => {
    const collected: Array<{ type: string }> = [];
    const runLoop = async () => ({
      stopReason: 'end_turn' as const,
      messages: [new AIMessage('report')],
      events: [
        { type: 'usage', model: 'deepseek', inputTokens: 7, outputTokens: 2, ts: 1 },
        { type: 'roundEnd', durationMs: 9, ts: 2 },
      ],
    });
    const tool = createDispatchAgentTool({ runLoop, tools: pool, model: noopModel });
    await tool.execute(
      { role: 'research', task: 'look' },
      { cwd: '/x', session: createToolSession('/x'), collectEvents: (events) => collected.push(...events) } as never,
    );
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({ type: 'usage', model: 'deepseek' });
  });

  test('an empty sub-agent report is an error', async () => {
    const tool = createDispatchAgentTool({
      runLoop: async () => ({ stopReason: 'end_turn', messages: [new HumanMessage('t')] }),
      tools: pool,
      model: noopModel,
    });
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/报告|report/i);
  });

  test('失败轮不把更早一轮的文本当成报告(stream_error 记录不了末轮消息)', async () => {
    // 失败轮不再写空 assistant 消息,"最后一条 AI 消息"会是上一轮的导语——
    // 绝不能把它当作子代理的调查报告交出去。
    const tool = createDispatchAgentTool({
      runLoop: async () => ({
        stopReason: 'stream_error' as const,
        messages: [new HumanMessage('t'), new AIMessage('我先看看这个项目……')],
        events: [],
      }),
      tools: pool,
      model: noopModel,
    });
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/报告|report/i);
  });

  test('达到轮次上限同样不算交付报告', async () => {
    const tool = createDispatchAgentTool({
      runLoop: async () => ({
        stopReason: 'max_turn_requests' as const,
        messages: [new HumanMessage('t'), new AIMessage('还在排查中')],
        events: [],
      }),
      tools: pool,
      model: noopModel,
    });
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/报告|report/i);
  });
});

describe('dispatch_agent 文件式角色', () => {
  let agentsDir: string;
  const profiles: string[] = [];
  const recordingModel = (profile: string): BaseChatModel => {
    profiles.push(profile);
    return noopModel;
  };

  beforeEach(() => {
    agentsDir = mkdtempSync(path.join(tmpdir(), 'transcode-dispatch-agents-'));
    process.env.TRANSCODE_AGENT_FILES_HOME = agentsDir;
    profiles.length = 0;
  });
  afterEach(() => {
    delete process.env.TRANSCODE_AGENT_FILES_HOME;
    rmSync(agentsDir, { recursive: true, force: true });
  });

  function putAgentFile(file: string, raw: string): void {
    writeFileSync(path.join(agentsDir, file), raw);
  }

  function fileTool() {
    return createDispatchAgentTool({ runLoop: runLoopStub, tools: pool, model: recordingModel });
  }

  test('#42 agent 文件在发现与派发之间被删:fileRolePrompt 具名抛错,不静默裸契约', async () => {
    putAgentFile('ghost.md', '---\ndescription: d\nmodel: glmc\n---\n角色正文。');
    const entry = (await discoverAgentFiles('/tmp')).find((e) => e.name === 'ghost')!;
    rmSync(entry.filePath); // 发现之后、构建提示词之前文件消失
    expect(() => fileRolePrompt(entry)).toThrow(/ghost\.md|vanished/);
  });

  test('角色命中文件:正文+契约尾段,frontmatter model 生效', async () => {
    putAgentFile(
      'auditor.md',
      '---\ndescription: 审查代码\ntools: read_file\nmodel: glmc\n---\n你是安全审查员。',
    );
    const tool = fileTool();
    const session = createToolSession('/tmp');
    const report = await tool.execute(
      { role: 'auditor', task: '审查 x' },
      { cwd: '/tmp', session },
    );
    expect(report).toBe('调查结论：风险 A 和 B');
    expect(profiles).toEqual(['glmc']);
    const prompt = runs[0]!.systemPrompt!;
    expect(prompt).toContain('你是安全审查员。');
    expect(prompt).toContain('final, self-contained report');
    expect(runs[0]!.tools?.map((t) => t.name)).toEqual(['read_file']);
    // 嵌套 loop 带上解析出的 spec,嵌套 dispatch 的缺省不丢
    expect(runs[0]!.modelSpec).toBe('glmc');
  });

  test('/route 同名赢,文件正文不进系统提示', async () => {
    putAgentFile('research.md', '---\ndescription: 文件角色\nmodel: glmc\n---\n文件正文。');
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session });
    expect(profiles).toEqual(['deepseek']);
    expect(runs[0]!.systemPrompt).not.toContain('文件正文');
  });

  test('文件 pinned tools + 调用显式传 tools 报错列固定白名单', async () => {
    putAgentFile(
      'pinned.md',
      '---\ndescription: d\ntools: read_file, glob\n---\nbody',
    );
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute(
        { role: 'pinned', task: 'x', tools: ['read_file', 'bash'] },
        { cwd: '/tmp', session },
      ),
    ).rejects.toThrow(/fixed tool whitelist.*read_file, glob|read_file, glob.*fixed tool whitelist/s);
  });

  test('pinned tools 含池外名,派发时报错列可用工具', async () => {
    putAgentFile(
      'badpool.md',
      '---\ndescription: d\ntools: read_file, nuclear_launch\n---\nbody',
    );
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'badpool', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/nuclear_launch.*Available:.*read_file/s);
  });

  test('文件无 model 时缺省会话模型 spec', async () => {
    putAgentFile('nomodel.md', '---\ndescription: d\n---\n正文');
    const tool = fileTool();
    const session = createToolSession('/tmp');
    session.modelSpec = 'glmc';
    await tool.execute({ role: 'nomodel', task: 'x' }, { cwd: '/tmp', session });
    expect(profiles).toEqual(['glmc']);
  });

  test('model 双缺时报错含角色名', async () => {
    putAgentFile('orphan.md', '---\ndescription: d\n---\n正文');
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'orphan', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/orphan.*model|model.*orphan/i);
  });

  test('17K 正文截断后契约段仍在', async () => {
    putAgentFile('big.md', `---\ndescription: d\nmodel: glmc\n---\n${'长'.repeat(20_000)}`);
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await tool.execute({ role: 'big', task: 'x' }, { cwd: '/tmp', session });
    const prompt = runs[0]!.systemPrompt!;
    expect(prompt.length).toBeLessThan(17_500);
    expect(prompt).toContain('truncated');
    expect(prompt).toContain('final, self-contained report');
  });

  test('未知角色报错列两来源', async () => {
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'ghost', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/Unknown role "ghost".*(\/route|agent file).*(\/route|agent file)/s);
  });

  test('文件角色的上下文预算按其 model 解析(不是父会话/默认)', async () => {
    writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ autoCompact: { byModel: { glmc: 30000 } } }),
    );
    putAgentFile(
      'budgeted.md',
      '---\ndescription: d\nmodel: glmc\ntools: read_file\n---\n正文',
    );
    const tool = fileTool();
    const session = createToolSession('/tmp');
    await tool.execute({ role: 'budgeted', task: 'x' }, { cwd: '/tmp', session });
    expect(runs[0]!.contextTokens).toBe(30000);
  });

  test('model 写错时错误含角色名与文件路径', async () => {
    putAgentFile(
      'badmodel.md',
      '---\ndescription: d\nmodel: nosuchprovider:whatever\n---\n正文',
    );
    const tool = createDispatchAgentTool({
      runLoop: runLoopStub,
      tools: pool,
      model: () => {
        throw new Error('Missing API key for nosuchprovider (nosuchprovider:whatever)');
      },
    });
    const session = createToolSession('/tmp');
    await expect(
      tool.execute({ role: 'badmodel', task: 'x' }, { cwd: '/tmp', session }),
    ).rejects.toThrow(/badmodel.*badmodel\.md|badmodel\.md.*badmodel/s);
  });
});

describe('snapshot 并轮', () => {
  test('嵌套循环收到父 snapshot', async () => {
    const session = createToolSession('/tmp');
    let nested: unknown;
    const tool = createDispatchAgentTool({
      runLoop: async (options) => {
        nested = options.snapshot;
        return { stopReason: 'end_turn', messages: [new HumanMessage('t'), new AIMessage('ok')], events: [] };
      },
      tools: pool,
      model: noopModel,
    });
    const parent = { ensureOriginal: () => Promise.resolve() } as unknown as import('../../snapshots/engine.js').TurnSnapshot;
    await tool.execute({ role: 'research', task: 'x' }, { cwd: '/tmp', session, snapshot: parent });
    expect(nested).toBe(parent);
  });
});
