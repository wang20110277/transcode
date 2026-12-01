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
    ])).toEqual({ input: 10, output: 2, cacheRead: 5, unknownCalls: 1 });
  });
});

describe('deriveRunOutcome(纯函数:退出码与引导)', () => {
  const denied = [ev({ type: 'toolCall', name: 'write_file', object: 'a.ts', error: true, durationMs: 1 })];
  test('正常回复 → exit 0,无引导', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '好了', events: [], mode: 'readonly' });
    expect(o).toEqual({ exitCode: 0, stopReason: 'end_turn', reply: '好了', permissionBlocked: false });
  });
  test('readonly 下工具报错且无回复 → exit 1 + --mode auto 引导', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '', events: denied, mode: 'readonly' });
    expect(o.exitCode).toBe(1);
    expect(o.permissionBlocked).toBe(true);
    expect(o.stderrHint).toContain('--mode auto');
  });
  test('auto 下工具报错但模型有答复 → exit 0(答复即结果)', () => {
    const o = deriveRunOutcome({ stopReason: 'end_turn', reply: '失败了,因为…', events: denied, mode: 'auto' });
    expect(o.exitCode).toBe(0);
    expect(o.permissionBlocked).toBe(false);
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
    expect(result.mode).toBe('readonly');           // 默认 readonly
    const slugDir = path.join(process.env.TRANSCODE_SESSIONS_DIR!, projectSlugDir(runCwd));
    expect(fs.existsSync(path.join(slugDir, `${result.sessionId}.json`))).toBe(true);
    const stats = JSON.parse(
      fs.readFileSync(path.join(process.env.TRANSCODE_STATS_DIR!, projectSlugDir(runCwd), `${result.sessionId}.json`), 'utf8'),
    );
    expect(stats.rounds).toBe(1);
    expect(result.usage).toEqual({ input: 0, output: 0, cacheRead: 0, unknownCalls: 0 });
  });

  test('mock 工具轮(MOCK_TOOL_BASH,echo 属只读,readonly 放行):toolCalls 入账', async () => {
    const result = await executeRun({ prompt: 'MOCK_TOOL_BASH 跑一下', cwd: runCwd });
    expect(result.exitCode).toBe(0);
    const bash = result.toolCalls.find((call) => call.name === 'bash');
    // commandStatsHead keeps the plain second word: "echo mock-tool-ok".
    expect(bash?.object).toBe('echo mock-tool-ok');
    expect(bash?.error).toBe(false);
  });
});

describe('输出渲染', () => {
  const base: import('./run.js').RunResult = {
    exitCode: 0, stopReason: 'end_turn', reply: '结论:\n两行', permissionBlocked: false,
    sessionId: 's1', model: 'glm-5.3', mode: 'readonly', cwd: '/x',
    usage: { input: 12, output: 3, cacheRead: 0, unknownCalls: 0 },
    toolCalls: [{ name: 'read_file', object: 'src', error: false, durationMs: 4 }],
  };
  test('text:stdout 恰为回复全文', () => {
    expect(renderRunText(base)).toBe('结论:\n两行');
  });
  test('json:单对象,字段齐,可解析', () => {
    const parsed = JSON.parse(renderRunJson(base));
    expect(parsed).toMatchObject({ ok: true, stopReason: 'end_turn', reply: '结论:\n两行', sessionId: 's1', model: 'glm-5.3', mode: 'readonly', cwd: '/x' });
    expect(parsed.usage).toEqual({ input: 12, output: 3, cacheRead: 0, unknownCalls: 0 });
    expect(parsed.toolCalls).toEqual([{ name: 'read_file', object: 'src', error: false, durationMs: 4 }]);
  });
});
