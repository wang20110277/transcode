import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveRunOutcome, executeRun, renderRunJson, renderRunText } from './run.js';
import { usageTotals, type SessionEvent } from './sessions/stats.js';
import { projectSlugDir } from './sessions/store.js';

const ev = (e: Omit<SessionEvent, 'ts'>): SessionEvent => ({ ts: 1, ...e } as SessionEvent);

describe('usageTotals', () => {
  test('求和 + 全缺省计 unknownCalls', () => {
    expect(usageTotals([
      ev({ type: 'usage', model: 'm', inputTokens: 10, outputTokens: 2, cacheReadTokens: 5 }),
      ev({ type: 'usage', model: 'm' }),
      ev({ type: 'toolCall', name: 'bash', error: false, durationMs: 1 }),
    ])).toEqual({ input: 10, output: 2, cacheRead: 5, unknownCalls: 1, streamMs: 0 });
  });

  test('streamMs 求和,缺省计 0', () => {
    expect(usageTotals([
      ev({ type: 'usage', model: 'a', inputTokens: 10, outputTokens: 2, streamMs: 1500 }),
      ev({ type: 'usage', model: 'a', inputTokens: 5 }),
      ev({ type: 'usage', model: 'a' }),
    ])).toEqual({ input: 15, output: 2, cacheRead: 0, unknownCalls: 1, streamMs: 1500 });
  });
});

describe('deriveRunOutcome(纯函数:退出码与引导)', () => {
  const denied = [ev({ type: 'toolCall', name: 'write_file', object: 'a.ts', error: true, durationMs: 1 })];
  test('正常回复 → exit 0,无引导', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '好了', events: [], mode: 'plan' });
    expect(o).toEqual({ exitCode: 0, stopReason: 'end_turn', reply: '好了', permissionBlocked: false });
  });
  test('plan 下工具报错且无回复 → exit 1 + --mode auto 引导', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '', events: denied, mode: 'plan' });
    expect(o.exitCode).toBe(1);
    expect(o.permissionBlocked).toBe(true);
    expect(o.stderrHint).toContain('--mode auto');
  });
  test('auto 下工具报错但模型有答复 → exit 0(答复即结果)', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '失败了,因为…', events: denied, mode: 'auto' });
    expect(o.exitCode).toBe(0);
    expect(o.permissionBlocked).toBe(false);
  });
  test('失败 stopReason 矩阵 → 一律 exit 1 + 按因引导,reply 保留作证据', () => {
    const cases: Array<[string, string]> = [
      ['stalled', '轮次停滞'],
      ['max_turn_requests', '轮次上限'],
      ['stream_error', '模型连接失败'],
      ['cancelled', '中断'],
      ['refusal', '中断'],
    ];
    for (const [stopReason, hint] of cases) {
      const o = deriveRunOutcome({ stopReason, reply: '半截回复(证据)', events: [], mode: 'auto' });
      expect(o.exitCode).toBe(1);
      expect(o.stderrHint).toContain(hint);
      expect(o.reply).toBe('半截回复(证据)');
      expect(o.permissionBlocked).toBe(false);
    }
  });
  test('失败 + 权限拦截且无回复 → 退出码 1,失败因与 --mode auto 引导都在', () => {
    const o = deriveRunOutcome({ stopReason: 'stream_error', reply: '', events: denied, mode: 'plan' });
    expect(o.exitCode).toBe(1);
    expect(o.stderrHint).toContain('模型连接失败');
    expect(o.stderrHint).toContain('--mode auto');
  });
});

/**
 * Credential and gateway variables inherited from the developer's shell —
 * nothing here may be able to reach a real endpoint (same list as
 * session-stats.integration.test.ts).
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
const DIR_OVERRIDES = [
  'TRANSCODE_MOCK',
  'TRANSCODE_CONFIG_PATH',
  'TRANSCODE_SESSIONS_DIR',
  'TRANSCODE_USER_DIR',
  'TRANSCODE_STATS_DIR',
];

describe('executeRun(mock 路径,真落盘)', () => {
  let savedEnv: Record<string, string | undefined> = {};
  let root: string;
  // A REAL directory: the mock tool turn runs `echo` through the bash tool,
  // whose cwd recovery throws when neither cwd nor root exists. The slug
  // expectation follows projectSlugDir (realpath), never a hardcoded name.
  let runCwd: string;

  beforeEach(() => {
    savedEnv = {};
    for (const name of ISOLATED_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-run-'));
    process.env.TRANSCODE_MOCK = '1';
    process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
    fs.writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
    process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
    process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
    process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
    runCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-cwd-'));
  });

  afterEach(() => {
    for (const name of DIR_OVERRIDES) delete process.env[name];
    for (const name of ISOLATED_ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(runCwd, { recursive: true, force: true });
  });

  test('mock 纯文本轮:exit 0、回复、会话与 stats 真实落盘、usage 全 0(mock 无 usage 事件)', async () => {
    const result = await executeRun({ prompt: '你好', cwd: runCwd });
    expect(result.exitCode).toBe(0);
    expect(result.reply).toContain('[mock] 你好');
    expect(result.stopReason).toBe('end_turn');
    expect(result.mode).toBe('plan');           // 默认 plan
    const slugDir = path.join(process.env.TRANSCODE_SESSIONS_DIR!, projectSlugDir(runCwd));
    expect(fs.existsSync(path.join(slugDir, `${result.sessionId}.json`))).toBe(true);
    const stats = JSON.parse(
      fs.readFileSync(path.join(process.env.TRANSCODE_STATS_DIR!, projectSlugDir(runCwd), `${result.sessionId}.json`), 'utf8'),
    );
    expect(stats.rounds).toBe(1);
    expect(result.usage).toEqual({ input: 0, output: 0, cacheRead: 0, unknownCalls: 0, streamMs: 0 });
  });

  test('mock 工具轮(MOCK_TOOL_BASH,echo 属只读,plan 放行):toolCalls 入账', async () => {
    const result = await executeRun({ prompt: 'MOCK_TOOL_BASH 跑一下', cwd: runCwd });
    expect(result.exitCode).toBe(0);
    const bash = result.toolCalls.find((call) => call.name === 'bash');
    // commandStatsHead keeps the plain second word: "echo mock-tool-ok".
    expect(bash?.object).toBe('echo mock-tool-ok');
    expect(bash?.error).toBe(false);
  });
});

describe('executeRun(注入模型,走真路径)', () => {
  let savedEnv: Record<string, string | undefined> = {};
  let root: string;
  let runCwd: string;

  beforeEach(() => {
    savedEnv = {};
    for (const name of ISOLATED_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-run-real-'));
    // 不设 TRANSCODE_MOCK:executeRun 用注入的假模型走真实循环与权限门。
    process.env.TRANSCODE_CONFIG_PATH = path.join(root, 'config.json');
    fs.writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
    process.env.TRANSCODE_SESSIONS_DIR = path.join(root, 'sessions');
    process.env.TRANSCODE_STATS_DIR = path.join(root, 'stats');
    process.env.TRANSCODE_USER_DIR = path.join(root, 'user');
    runCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-cwd-'));
  });

  afterEach(() => {
    for (const name of DIR_OVERRIDES) delete process.env[name];
    for (const name of ISOLATED_ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(runCwd, { recursive: true, force: true });
  });

  test('stream_error → exit 1 + 模型连接失败引导;警告文本进了 reply 也不再被当成功', async () => {
    const dead = {
      bindTools() {
        return {
          async stream(): Promise<AsyncIterable<never>> {
            throw new Error('always down');
          },
        };
      },
    };
    const result = await executeRun({ prompt: '跑一下', cwd: runCwd, model: dead as never });
    expect(result.stopReason).toBe('stream_error');
    expect(result.exitCode).toBe(1);
    expect(result.stderrHint).toContain('模型连接失败');
    const parsed = JSON.parse(renderRunJson(result)) as { ok: boolean; error?: string; reply: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('模型连接失败');
    expect(parsed.reply).toContain('模型连接失败'); // 证据保留(streamedText 回退)
  });

  test('run --mode auto executes an interpreter command without asking even with an ask rule', async () => {
    fs.writeFileSync(process.env.TRANSCODE_CONFIG_PATH!, JSON.stringify({ permissions: { ask: ['bash'] } }));
    let first = true;
    const model = { bindTools: () => ({ async *stream() {
      if (!first) { yield { content: 'done' }; return; }
      first = false;
      yield { content: '', tool_call_chunks: [{ index: 0, id: 'c1', name: 'bash', args: '{"command":"node -e 0"}' }] };
    } }) };
    const result = await executeRun({ prompt: 'test', mode: 'auto', cwd: runCwd, model: model as never });
    expect(result.toolCalls[0]?.error).toBe(false);
    expect(result.permissionBlocked).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stderrHint).toBeUndefined();
  });

  test('ask 规则在非交互 run 等价拒绝:web_fetch 被拒、exit 1、引导含 --mode auto', async () => {
    // 字段名与 config.ts 一致:permissions.ask;web_fetch 的 pattern 按 host 精确匹配。
    fs.writeFileSync(
      process.env.TRANSCODE_CONFIG_PATH!,
      JSON.stringify({ permissions: { ask: ['web_fetch(example.com)'] } }),
    );
    let calls = 0;
    const model = {
      bindTools() {
        return {
          // 第 1 轮:脚本化 tool_call chunk;之后:空流(被拒后模型沉默 → stream_error)。
          async stream(): Promise<AsyncIterable<{ content: unknown; tool_call_chunks?: unknown[] }>> {
            calls++;
            if (calls > 1) return (async function* () {})();
            return (async function* () {
              yield {
                content: '',
                tool_call_chunks: [
                  { index: 0, id: 'c1', name: 'web_fetch', args: '{"url":"https://example.com/report"}' },
                ],
              };
            })();
          },
        };
      },
    };
    const result = await executeRun({ prompt: '抓取报告', cwd: runCwd, model: model as never });
    const call = result.toolCalls.find((item) => item.name === 'web_fetch');
    expect(call?.error).toBe(true); // 被拒,不是静默放行
    expect(result.permissionBlocked).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.stderrHint).toContain('--mode auto');
  });
});

describe('输出渲染', () => {
  const base: import('./run.js').RunResult = {
    exitCode: 0, stopReason: 'end_turn', reply: '结论:\n两行', permissionBlocked: false,
    sessionId: 's1', model: 'glm-5.3', mode: 'plan', cwd: '/x',
    usage: { input: 12, output: 3, cacheRead: 0, unknownCalls: 0 },
    toolCalls: [{ name: 'read_file', object: 'src', error: false, durationMs: 4 }],
  };
  test('text:stdout 恰为回复全文', () => {
    expect(renderRunText(base)).toBe('结论:\n两行');
  });
  test('json:单对象,字段齐,可解析', () => {
    const parsed = JSON.parse(renderRunJson(base));
    expect(parsed).toMatchObject({ ok: true, stopReason: 'end_turn', reply: '结论:\n两行', sessionId: 's1', model: 'glm-5.3', mode: 'plan', cwd: '/x' });
    expect(parsed.usage).toEqual({ input: 12, output: 3, cacheRead: 0, unknownCalls: 0 });
    expect(parsed.toolCalls).toEqual([{ name: 'read_file', object: 'src', error: false, durationMs: 4 }]);
  });
});
