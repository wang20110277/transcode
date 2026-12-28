import { describe, expect, test } from 'bun:test';
import { ChatOpenAI } from '@langchain/openai';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import {
  dropContentlessMessagesInBody,
  ensureAssistantRoleInSSE,
  serializeToolCallArgsInBody,
  stripPinnedSamplingParamsInBody,
  toolCallArgsSafeFetch,
} from './openai-compat.js';

describe('serializeToolCallArgsInBody', () => {
  test('对象 arguments 序列化为字符串(glm 1210 修复)', () => {
    const body = JSON.stringify({
      model: 'm',
      messages: [
        { role: 'assistant', content: 'hi', tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'glob', arguments: { pattern: '**/*' } } },
        ] },
      ],
    });
    const fixed = JSON.parse(serializeToolCallArgsInBody(body));
    expect(fixed.messages[0].tool_calls[0].function.arguments).toBe('{"pattern":"**/*"}');
  });

  test('字符串 arguments 原样保留(合规网关零影响)', () => {
    const body = JSON.stringify({
      messages: [
        { role: 'assistant', tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"a"}' } },
        ] },
      ],
    });
    expect(JSON.parse(serializeToolCallArgsInBody(body))).toEqual(JSON.parse(body));
  });

  test('非 assistant 消息与其他字段不动;坏 JSON 原样返回', () => {
    const body = JSON.stringify({
      messages: [
        { role: 'user', content: { foo: { bar: 1 } } },
        { role: 'assistant', content: '', tool_calls: [] },
      ],
      tools: [{ type: 'function', function: { name: 'x', parameters: { a: 1 } } }],
    });
    expect(JSON.parse(serializeToolCallArgsInBody(body))).toEqual(JSON.parse(body));
    expect(serializeToolCallArgsInBody('not json')).toBe('not json');
  });
});

/** 2026-11-28 真实捕获:glm-5.3-flash 偶发流——delta 无 role,tool_calls 完整。 */
const CAPTURED_ROLELESS_SSE = [
  'data: {"id":"20261128104545f884606964d54faa","created":1795833946,"object":"chat.completion.chunk","model":"glm-5.3-flash","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_f8bc12462f08417ca17155f7","index":0,"type":"function","function":{"name":"read_file","arguments":"{\\"limit\\":100,\\"offset\\":1,\\"path\\":\\"ht/ht-agent/README.md\\"}"}}]}}]}',
  '',
  'data: {"id":"20261128104545f884606964d54faa","created":1795833946,"object":"chat.completion.chunk","model":"glm-5.3-flash","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_9d724f05c8554d31afa8359c","index":1,"type":"function","function":{"name":"bash","arguments":"{\\"command\\":\\"ls -R ht-agent/src\\"}"}}]}}]}',
  '',
  'data: {"id":"20261128104545f884606964d54faa","created":1795833946,"object":"chat.completion.chunk","model":"glm-5.3-flash","choices":[{"index":0,"finish_reason":"tool_calls","delta":{"role":"assistant","content":""}}],"usage":{"prompt_tokens":8444,"completion_tokens":123,"total_tokens":8567,"completion_tokens_details":{"reasoning_tokens":122}}}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n');

function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

async function collectText(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += new TextDecoder().decode(chunk);
  return out;
}

function dataLinesOf(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      out.push(JSON.parse(line.slice(5)));
    } catch {
      // [DONE] 与坏 JSON 行不参与断言(另行用 includes 验证原样保留)
    }
  }
  return out;
}

describe('ensureAssistantRoleInSSE', () => {
  test('首个无 role 的 delta 注入 assistant;后续无 role 的不再改写', async () => {
    const secondRoleless =
      'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ id: 'c2', index: 1, function: { name: 'bash', arguments: '{}' } }] } }],
      }) +
      '\n\n';
    const out = await collectText(ensureAssistantRoleInSSE(streamOf(CAPTURED_ROLELESS_SSE + secondRoleless)));
    const lines = dataLinesOf(out);
    expect((lines[0] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBe('assistant');
    // 注入后 role 已确立:后续无 role 的 tool_calls 增量原样保留(交给 defaultRole 学习)
    expect((lines[1] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBeUndefined();
    // 原本带 role 的收尾块不动
    expect((lines[2] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBe('assistant');
    expect((lines[3] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBeUndefined();
  });

  test('首个 delta 自带 role → 全程逐字节透传', async () => {
    const sse = [
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'think' } }] }),
      '',
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' } }] }),
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const out = await collectText(ensureAssistantRoleInSSE(streamOf(sse)));
    expect(out).toBe(sse);
  });

  test('网络分块把 JSON 拆开也能正确注入;[DONE] 与坏 JSON 原样', async () => {
    const out = await collectText(
      ensureAssistantRoleInSSE(
        streamOf('data: {"choices":[{"index":0,"delta":{"tool_', 'calls":[{"id":"c1","index":0,"function":{"name":"read_file","arguments":"{}"}}]}}]}\n', '\ndata: not-json\n\ndata: [DONE]\n\n'),
      ),
    );
    const lines = dataLinesOf(out);
    expect((lines[0] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBe('assistant');
    expect(out).toContain('data: not-json');
    expect(out.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });
});

describe('toolCallArgsSafeFetch(SSE role 注入)', () => {
  test('event-stream 无 role → 注入且 content-length 剔除;JSON 响应逐字节透传', async () => {
    const json = JSON.stringify({ ok: true });
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/v1/chat/completions') {
          return new Response(CAPTURED_ROLELESS_SSE, {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(json, { headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      const sseRes = await toolCallArgsSafeFetch(`http://localhost:${server.port}/v1/chat/completions`);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseRes.headers.get('content-length')).toBeNull();
      const text = await sseRes.text();
      const lines = dataLinesOf(text);
      expect((lines[0] as { choices: [{ delta: { role?: string } }] }).choices[0].delta.role).toBe('assistant');
      expect(text).toContain('"name":"read_file"');

      const jsonRes = await toolCallArgsSafeFetch(`http://localhost:${server.port}/other`);
      expect(await jsonRes.text()).toBe(json);
    } finally {
      await server.stop();
    }
  });
});

describe('glm 无 role 流回归(@langchain/openai 消费)', () => {
  test('无 role 的 tool_calls 增量仍被 LangChain 识别(修复前 0 个)', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        await request.text(); // 排空请求体
        return new Response(CAPTURED_ROLELESS_SSE, {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'glm-5.3-flash',
        apiKey: 'test-key',
        temperature: 0,
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      const stream = await model.stream([new HumanMessage('看下项目')]);
      let toolChunks = 0;
      const names: string[] = [];
      for await (const chunk of stream) {
        for (const toolCall of chunk.tool_call_chunks ?? []) {
          toolChunks++;
          if (toolCall.name) names.push(toolCall.name);
        }
      }
      expect(toolChunks).toBe(2);
      expect(names).toEqual(['read_file', 'bash']);
    } finally {
      await server.stop();
    }
  });
});

describe('出站 wire:assistant 历史 tool_calls arguments 字符串化', () => {
  test('穿透真实 ChatOpenAI:服务端捕获的请求体里 arguments 是字符串', async () => {
    let captured: any;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        captured = await request.json(); // 服务端捕获 = 真实上线字节
        return new Response(
          'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'm',
        apiKey: 'test-key',
        temperature: 0,
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      const history = [
        new HumanMessage('list files'),
        new AIMessage({ content: '', tool_calls: [
          { id: 'c1', name: 'glob', args: { pattern: 'src/**/*.ts' } }, // 对象 args;0.4.9 起上游也 stringify(chat_models.js:197),此处钉的是 wire 契约
        ] }),
        new HumanMessage('continue'),
      ];
      for await (const _ of await model.stream(history)) {
        // 排空
      }
      const args = captured.messages[1].tool_calls[0].function.arguments;
      expect(typeof args).toBe('string'); // wire 断言,版本无关
      expect(JSON.parse(args)).toEqual({ pattern: 'src/**/*.ts' });
    } finally {
      await server.stop();
    }
  });
});

/** 2026-12-28 真实捕获:选 kimi 后 /models 连通测试报错(见 kimi 回归)。 */
const KIMI_PINNED = {
  model: 'kimi-k3.1-pro',
  messages: [{ role: 'user', content: 'ping' }],
  temperature: 0,
  top_p: 1,
  n: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  stream: false,
};

describe('stripPinnedSamplingParamsInBody(Kimi 固定采样参数)', () => {
  test('Moonshot 端点 → 固定参数全部剔除,其余字段不动', () => {
    const fixed = JSON.parse(
      stripPinnedSamplingParamsInBody(
        JSON.stringify(KIMI_PINNED),
        'https://api.moonshot.cn/v1/chat/completions',
      ),
    );
    expect(fixed).toEqual({
      model: 'kimi-k3.1-pro',
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
    });
  });

  test('国际站 api.moonshot.ai 同样剔除;子域与大小写不误伤', () => {
    for (const url of ['https://api.moonshot.ai/v1/chat/completions', 'https://API.MOONSHOT.CN/v1/chat/completions']) {
      expect(JSON.parse(stripPinnedSamplingParamsInBody(JSON.stringify(KIMI_PINNED), url)).temperature).toBeUndefined();
    }
    // 相似但非 Moonshot 的主机不受影响
    const lookalike = stripPinnedSamplingParamsInBody(
      JSON.stringify({ model: 'gpt-4o', temperature: 0 }),
      'https://api.moonshot.cn.evil.example/v1/chat/completions',
    );
    expect(JSON.parse(lookalike).temperature).toBe(0);
  });

  test('非 Moonshot 网关转发 kimi-… id → 按模型名剔除', () => {
    const fixed = JSON.parse(
      stripPinnedSamplingParamsInBody(JSON.stringify(KIMI_PINNED), 'https://relay.example.com/v1/chat/completions'),
    );
    expect(fixed.temperature).toBeUndefined();
    expect(fixed.top_p).toBeUndefined();
  });

  test('第三方主机上的开源权重 id(moonshotai/Kimi-…)不受影响', () => {
    const body = JSON.stringify({ model: 'moonshotai/Kimi-K2-Instruct', temperature: 0 });
    expect(stripPinnedSamplingParamsInBody(body, 'https://api.siliconflow.cn/v1/chat/completions')).toBe(body);
  });

  test('其余网关逐字节透传;坏 JSON 与无固定参数的请求不动', () => {
    const body = JSON.stringify({ model: 'gpt-4o', messages: [], temperature: 0 });
    expect(stripPinnedSamplingParamsInBody(body, 'https://api.openai.com/v1/chat/completions')).toBe(body);
    expect(stripPinnedSamplingParamsInBody('not json', 'https://api.moonshot.cn/v1/chat/completions')).toBe('not json');
    const clean = JSON.stringify({ model: 'kimi-k3.1-pro', messages: [] });
    expect(stripPinnedSamplingParamsInBody(clean, 'https://api.moonshot.cn/v1/chat/completions')).toBe(clean);
  });
});

describe('kimi 出站 wire:固定采样参数不出站(400 invalid temperature 修复)', () => {
  test('穿透真实 ChatOpenAI:服务端看到的请求体里没有 temperature', async () => {
    let captured: any;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        captured = await request.json();
        return Response.json({
          id: 'c1',
          object: 'chat.completion',
          model: 'kimi-k3.1-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        });
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'kimi-k3.1-pro',
        apiKey: 'test-key',
        temperature: 0, // buildChatModel 的固定构造参数
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      await model.invoke([new HumanMessage('ping')]);
      expect(captured.model).toBe('kimi-k3.1-pro');
      expect(captured.temperature).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  test('非 kimi 模型仍带 temperature: 0(合规网关零影响)', async () => {
    let captured: any;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        captured = await request.json();
        return Response.json({
          id: 'c1',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        });
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'gpt-4o',
        apiKey: 'test-key',
        temperature: 0,
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      await model.invoke([new HumanMessage('ping')]);
      expect(captured.temperature).toBe(0);
    } finally {
      await server.stop();
    }
  });
});

/**
 * 2026-12-28 真实捕获:切到 kimi 后每轮必 400 `the message at position N with
 * role 'assistant' must not be empty` —— 历史里存着失败轮留下的空 assistant。
 * 下列形状均对 api.moonshot.cn / kimi-k3.1-pro 实测过。
 */
describe('dropContentlessMessagesInBody(Moonshot 400 空 assistant 修复)', () => {
  const poisoned = {
    model: 'kimi-k3.1-pro',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '继续' },
      { role: 'assistant', content: '' },
      { role: 'user', content: '继续' },
      { role: 'assistant', content: '' },
    ],
  };

  test('空 assistant 被剔除;其余消息与字段不动', () => {
    const fixed = JSON.parse(dropContentlessMessagesInBody(JSON.stringify(poisoned)));
    expect(fixed.model).toBe('kimi-k3.1-pro');
    expect(fixed.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '继续' },
      { role: 'user', content: '继续' },
    ]);
  });

  test('null / [] / [{text:""}] / 缺 content 的 assistant 同样剔除(实测均 400)', () => {
    for (const content of [null, [], [{ type: 'text', text: '' }]]) {
      const body = JSON.stringify({
        messages: [
          { role: 'user', content: 'a' },
          { role: 'assistant', content },
          { role: 'user', content: 'b' },
        ],
      });
      expect(JSON.parse(dropContentlessMessagesInBody(body)).messages).toEqual([
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
      ]);
    }
    const missing = JSON.stringify({
      messages: [{ role: 'user', content: 'a' }, { role: 'assistant' }, { role: 'user', content: 'b' }],
    });
    expect(JSON.parse(dropContentlessMessagesInBody(missing)).messages).toHaveLength(2);
  });

  test('空 user / 空 system 同样剔除(实测同样 400)', () => {
    const body = JSON.stringify({
      messages: [
        { role: 'system', content: '' },
        { role: 'user', content: '' },
        { role: 'user', content: 'real' },
      ],
    });
    expect(JSON.parse(dropContentlessMessagesInBody(body)).messages).toEqual([
      { role: 'user', content: 'real' },
    ]);
  });

  test('带 tool_calls / reasoning_content / function_call / audio 的空 assistant 保留', () => {
    // 剔除任何一条都会让紧随其后的 tool 结果变成孤儿。
    const call = { id: 'c1', type: 'function', function: { name: 'glob', arguments: '{}' } };
    const body = JSON.stringify({
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c1', content: '' },
        { role: 'assistant', content: '', reasoning_content: 'think' },
        { role: 'assistant', content: '', function_call: { name: 'f', arguments: '{}' } },
        { role: 'assistant', content: '', audio: { id: 'a1' } },
      ],
    });
    expect(dropContentlessMessagesInBody(body)).toBe(body);
  });

  test('空 tool 结果与空白字符串 content 不动(实测合法)', () => {
    const call = { id: 'c1', type: 'function', function: { name: 'glob', arguments: '{}' } };
    const body = JSON.stringify({
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c1', content: '' },
        { role: 'assistant', content: ' ' },
      ],
    });
    expect(dropContentlessMessagesInBody(body)).toBe(body);
  });

  test('合规请求逐字节透传;坏 JSON 与无 messages 原样返回', () => {
    const body = JSON.stringify({
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
      temperature: 0,
    });
    expect(dropContentlessMessagesInBody(body)).toBe(body);
    expect(dropContentlessMessagesInBody('not json')).toBe('not json');
    expect(dropContentlessMessagesInBody(JSON.stringify({ model: 'm' }))).toBe(JSON.stringify({ model: 'm' }));
  });

  test('全部消息都空 → 原样返回(不把 400 换成 messages must not be empty)', () => {
    const body = JSON.stringify({ messages: [{ role: 'assistant', content: '' }] });
    expect(dropContentlessMessagesInBody(body)).toBe(body);
  });
});

describe('kimi 出站 wire:空 assistant 历史不出站(400 must not be empty 修复)', () => {
  test('穿透真实 ChatOpenAI:服务端看到的请求体里没有空 assistant', async () => {
    let captured: any;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        captured = await request.json();
        return Response.json({
          id: 'c1',
          object: 'chat.completion',
          model: 'kimi-k3.1-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        });
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'kimi-k3.1-pro',
        apiKey: 'test-key',
        temperature: 0,
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      await model.invoke([
        new HumanMessage('继续'),
        new AIMessage({ content: '' }),
        new HumanMessage('继续'),
        new AIMessage({ content: '' }),
        new HumanMessage('继续'),
      ]);
      expect(captured.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user', 'user']);
      expect(captured.temperature).toBeUndefined(); // 与既有 kimi 修复叠加,互不干扰
    } finally {
      await server.stop();
    }
  });

  test('带 tool_calls 的空 assistant 仍出站(工具轮不被误删)', async () => {
    let captured: any;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        captured = await request.json();
        return Response.json({
          id: 'c1',
          object: 'chat.completion',
          model: 'kimi-k3.1-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        });
      },
    });
    try {
      const model = new ChatOpenAI({
        modelName: 'kimi-k3.1-pro',
        apiKey: 'test-key',
        temperature: 0,
        configuration: {
          baseURL: `http://localhost:${server.port}/v1`,
          fetch: toolCallArgsSafeFetch,
        },
      });
      await model.invoke([
        new HumanMessage('list files'),
        new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'glob', args: { pattern: '**/*' } }] }),
        new ToolMessage({ content: 'file-a', tool_call_id: 'c1', name: 'glob' }),
      ]);
      expect(captured.messages).toHaveLength(3);
      expect(captured.messages[1].tool_calls).toHaveLength(1);
      expect(typeof captured.messages[1].tool_calls[0].function.arguments).toBe('string');
    } finally {
      await server.stop();
    }
  });
});

describe('resolveMaxTokens', () => {
  test('未设环境变量 → undefined(不限制,思考模型不被 8192 截断)', async () => {
    const { resolveMaxTokens } = await import('./openai-compat.js');
    delete process.env.TRANSCODE_MAX_TOKENS;
    expect(resolveMaxTokens({})).toBeUndefined();
  });
  test('环境变量设置 → 有限正数', async () => {
    const { resolveMaxTokens } = await import('./openai-compat.js');
    expect(resolveMaxTokens({ TRANSCODE_MAX_TOKENS: '4096' })).toBe(4096);
    expect(resolveMaxTokens({ TRANSCODE_MAX_TOKENS: 'bogus' })).toBeUndefined();
  });
});
