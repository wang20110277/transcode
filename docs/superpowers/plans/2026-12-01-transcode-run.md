# transcode run(非交互执行)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `transcode run "提示词"` 非交互执行一次 agent 任务:stdout 出结果(text/json),会话与统计落盘,给脚本/CI/计划任务用。

**Architecture:** 新编排层 `src/run.ts`(executeRun:模型解析 → systemPrompt → runAgentLoop 单轮 → 会话/stats 落盘 → 结构化 RunResult);cli.ts 只加子命令解析与打印;输出与退出码由纯函数 `deriveRunOutcome` 决定(可单测)。v1 不接 MCP。

**Tech Stack:** TypeScript strict + Bun test;复用 runAgentLoop / buildSystemPrompt / loadProjectContext / resolveContextTokens / sessions store / stats(foldRecord, writeStatsFile);TRANSCODE_MOCK 测试路径。

**Spec:** `docs/superpowers/specs/2026-12-01-transcode-run-design.md`(权限默认 readonly 已由用户拍板;spec 为最高依据)。

## Global Constraints

- 隔离约定:测试设 `TRANSCODE_SESSIONS_DIR`/`TRANSCODE_STATS_DIR`/`TRANSCODE_CONFIG_PATH` 指向临时目录,并清凭据(复用 `src/session-stats.integration.test.ts` 的环境清理模式)。
- stdout 纯净:text 模式 stdout 只含最终回复;json 模式 stdout 只含一个 JSON 对象;一切诊断走 stderr。
- `bun run typecheck` 每任务零错误;提交信息 feat:/test:/docs: 英文首行。

---

### Task 1: run.ts 核心(编排 + 纯结果推导 + 落盘)

**Files:**
- Create: `src/run.ts`
- Modify: `src/sessions/stats.ts`(加 `usageTotals`,REPL 的内联求和换用它)
- Modify: `src/screens/REPL.tsx`(Σ 求和改用 `usageTotals`,一处)
- Test: `src/run.test.ts`(新建)

**Interfaces:**
- Consumes: `runAgentLoop`(`AgentLoopResult.events`)、`createModel`/`preferredModelId`、`buildSystemPrompt`/`loadProjectContext`、`resolveContextTokens`、`newSessionId`/`buildSessionRecord`/`saveSession`、`foldRecord`/`writeStatsFile`、`classifyToolObject` 不需要(loop 已在 events 里给 object)。
- Produces(Task 2 消费):

```ts
export interface RunUsage { input: number; output: number; cacheRead: number; unknownCalls: number }
export interface RunToolCall { name: string; object?: string; error: boolean; durationMs: number }
export interface RunOutcome {
  exitCode: number;               // 0 | 1
  stopReason: string;
  reply: string;                  // 最终 AI 回复全文(可空)
  permissionBlocked: boolean;     // mode≠auto 且存在 error 工具调用(宽松信号,见 spec §二)
  stderrHint?: string;            // 权限引导行 / 错误原文
}
export interface RunResult extends RunOutcome {
  sessionId: string; model: string; mode: string; cwd: string;
  usage: RunUsage; toolCalls: RunToolCall[];
}
export function deriveRunOutcome(args: {
  stopReason: string; reply: string; events: SessionEvent[]; mode: string;
}): RunOutcome;
export async function executeRun(options: {
  prompt: string; cwd: string; mode?: PermissionMode; modelSpec?: string;
  model?: BaseChatModel;   // 测试注入
}): Promise<RunResult>;
```

- stats.ts 增加:`export function usageTotals(events: SessionEvent[]): RunUsage 同形`(input/output/cacheRead 求和 + input&output 全缺省计 unknownCalls;口径与 foldRecord 的 tokens 一致)。

- [ ] **Step 1: 失败测试** `src/run.test.ts`

```ts
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveRunOutcome, executeRun } from './run.js';
import { usageTotals } from './sessions/stats.js';
import type { SessionEvent } from './sessions/stats.js';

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

describe('executeRun(mock 路径,真落盘)', () => {
  beforeEach(() => {
    process.env.TRANSCODE_MOCK = '1';
    process.env.TRANSCODE_CONFIG_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-cfg-')), 'config.json');
    fs.writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
    process.env.TRANSCODE_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ses-'));
    process.env.TRANSCODE_STATS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'run-sta-'));
  });
  afterEach(() => {
    for (const key of ['TRANSCODE_MOCK', 'TRANSCODE_CONFIG_PATH', 'TRANSCODE_SESSIONS_DIR', 'TRANSCODE_STATS_DIR'])
      delete process.env[key];
  });

  test('mock 纯文本轮:exit 0、回复、会话与 stats 真实落盘、usage 全 0(mock 无 usage 事件)', async () => {
    const result = await executeRun({ prompt: '你好', cwd: '/tmp/run-cwd' });
    expect(result.exitCode).toBe(0);
    expect(result.reply).toContain('[mock] 你好');
    expect(result.stopReason).toBe('end_turn');
    expect(result.mode).toBe('readonly');           // 默认 readonly
    const slugDir = path.join(process.env.TRANSCODE_SESSIONS_DIR!, '-tmp-run-cwd');
    expect(fs.existsSync(path.join(slugDir, `${result.sessionId}.json`))).toBe(true);
    const stats = JSON.parse(fs.readFileSync(path.join(process.env.TRANSCODE_STATS_DIR!, '-tmp-run-cwd', `${result.sessionId}.json`), 'utf8'));
    expect(stats.rounds).toBe(1);
    expect(result.usage).toEqual({ input: 0, output: 0, cacheRead: 0, unknownCalls: 0 });
  });

  test('mock 工具轮(MOCK_TOOL_BASH,echo 属只读,readonly 放行):toolCalls 入账', async () => {
    const result = await executeRun({ prompt: 'MOCK_TOOL_BASH 跑一下', cwd: '/tmp/run-cwd' });
    expect(result.exitCode).toBe(0);
    const bash = result.toolCalls.find((call) => call.name === 'bash');
    expect(bash?.object).toBe('echo mock');
    expect(bash?.error).toBe(false);
  });
});
```

(环境隔离若与文件内既有模式冲突,以仓库现有 harness 惯例为准调整;slug `-tmp-run-cwd` 按 projectSlugDir 规则。)

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/run.test.ts` → FAIL(executeRun/deriveRunOutcome/usageTotals 未定义)。

- [ ] **Step 3: 实现**

`src/sessions/stats.ts` 追加(口径与 foldRecord.tokens 完全一致,foldRecord 内部改用它):

```ts
/** Usage totals over events; the same accounting foldRecord applies to tokens. */
export function usageTotals(events: SessionEvent[]): {
  input: number; output: number; cacheRead: number; unknownCalls: number;
} {
  const totals = { input: 0, output: 0, cacheRead: 0, unknownCalls: 0 };
  for (const event of events) {
    if (event.type !== 'usage') continue;
    if (event.inputTokens === undefined && event.outputTokens === undefined) totals.unknownCalls += 1;
    totals.input += event.inputTokens ?? 0;
    totals.output += event.outputTokens ?? 0;
    totals.cacheRead += event.cacheReadTokens ?? 0;
  }
  return totals;
}
```

REPL.tsx 的 Σ 求和段(~1039-1049)替换为 `const { input: inSum, output: outSum, unknownCalls: unknown } = usageTotals(result.events); const usageCount = result.events.filter((e) => e.type === 'usage').length; const line = tokenLine(inSum, outSum, unknown, usageCount);`(import 加 usageTotals;行为零变化)。

`src/run.ts`:

```ts
import { HumanMessage, AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AGENT_TOOLS, createToolSession } from './agent/tools/index.js';
import { runAgentLoop, type StopReason } from './agent/loop.js';
import { buildSystemPrompt, loadProjectContext } from './agent/system-prompt.js';
import { resolveContextTokens } from './sessions/compact.js';
import { newSessionId, buildSessionRecord, saveSession } from './sessions/store.js';
import { foldRecord, usageTotals, writeStatsFile, type SessionEvent } from './sessions/stats.js';
import { createModel, preferredModelId } from './provider/provider.js';
import type { PermissionMode } from './agent/permission.js';

export interface RunUsage { input: number; output: number; cacheRead: number; unknownCalls: number }
export interface RunToolCall { name: string; object?: string; error: boolean; durationMs: number }
export interface RunOutcome {
  exitCode: number; stopReason: string; reply: string; permissionBlocked: boolean; stderrHint?: string;
}
export interface RunResult extends RunOutcome {
  sessionId: string; model: string; mode: string; cwd: string; usage: RunUsage; toolCalls: RunToolCall[];
}

const DEFAULT_RUN_MODEL = () => preferredModelId() ?? 'opus';

function replyText(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.getType() !== 'ai') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content))
      return content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('');
  }
  return '';
}

export function deriveRunOutcome(args: {
  stopReason: string; reply: string; events: SessionEvent[]; mode: string;
}): RunOutcome {
  const permissionBlocked = args.mode !== 'auto' && args.events.some((e) => e.type === 'toolCall' && e.error);
  const outcome: RunOutcome = { exitCode: 0, stopReason: args.stopReason, reply: args.reply, permissionBlocked };
  if (permissionBlocked && !args.reply.trim()) {
    outcome.exitCode = 1;
    outcome.stderrHint = `提示:任务需要变更类操作,加 --mode auto 放开(当前 ${args.mode})`;
  }
  return outcome;
}

export async function executeRun(options: {
  prompt: string; cwd: string; mode?: PermissionMode; modelSpec?: string; model?: BaseChatModel;
}): Promise<RunResult> {
  const mode = options.mode ?? 'readonly';
  const spec = options.modelSpec ?? DEFAULT_RUN_MODEL();
  const provider = options.model ? undefined : (process.env.TRANSCODE_MOCK === '1' ? undefined : createModel(spec));
  const systemPrompt = buildSystemPrompt(await loadProjectContext(options.cwd));
  const budget = resolveContextTokens(spec);
  const messages: BaseMessage[] = [new HumanMessage(options.prompt)];
  const result = await runAgentLoop({
    model: options.model ?? provider?.model,
    modelSpec: spec,
    cwd: options.cwd,
    messages,
    systemPrompt,
    tools: AGENT_TOOLS,
    permissionMode: mode,
    ...(budget.enabled && budget.tokens > 0 ? { contextTokens: budget.tokens } : {}),
    toolSession: createToolSession(options.cwd),
    onEvent: () => undefined,
  });
  const events = result.events;
  const reply = replyText(result.messages);
  const outcome = deriveRunOutcome({ stopReason: result.stopReason, reply, events, mode });
  const sessionId = newSessionId();
  const record = buildSessionRecord({
    id: sessionId,
    title: options.prompt.replace(/\s+/g, ' ').trim().slice(0, 24) || 'run',
    createdAt: Date.now(),
    cwd: options.cwd,
    model: spec,
    messages: result.messages,
    summary: null,
    events,
  });
  saveSession(record);
  writeStatsFile(foldRecord(record), options.cwd);
  return {
    ...outcome,
    sessionId, model: spec, mode, cwd: options.cwd,
    usage: usageTotals(events),
    toolCalls: events.flatMap((e) => (e.type === 'toolCall'
      ? [{ name: e.name, ...(e.object ? { object: e.object } : {}), error: e.error, durationMs: e.durationMs }]
      : [])),
  };
}
```

(createModel 在 mock 下跳过(与 ACP 同模式);非 mock 的抛错由 cli 层 catch → stderr + exit 1,见 Task 2。`AIMessage` 若仅类型使用改 import type。)

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/run.test.ts src/sessions/stats.test.ts && bun run typecheck`
Expected: PASS(含 usageTotals 后 foldRecord 内部复用不改变既有测试结果)。

- [ ] **Step 5: Commit**

```bash
git add src/run.ts src/run.test.ts src/sessions/stats.ts src/screens/REPL.tsx
git commit -m "feat: executeRun — non-interactive agent run with session/stats persistence"
```

---

### Task 2: cli 子命令 + 输出(text/json)+ 集成

**Files:**
- Modify: `src/cli.ts`(run 子命令:参数解析、打印、退出码)
- Modify: `src/run.ts`(若需 `renderRunOutput` 导出,见下)
- Test: `src/run.test.ts`(追加渲染用例)+ `src/run.cli.test.ts`(新建,子进程冒烟)

**Interfaces:**
- Consumes: Task 1 的 `RunResult`。
- Produces: `transcode run` 可执行;`renderRunText(result): string`(stdout 文本)、`renderRunJson(result): string`(单 JSON 行)——放 run.ts 导出,cli 只打印。

- [ ] **Step 1: 失败测试**(追加)

```ts
// src/run.test.ts 追加
import { renderRunJson, renderRunText } from './run.js';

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
```

```ts
// src/run.cli.test.ts(子进程冒烟,隔离 env 传给子进程)
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

describe('transcode run 子进程', () => {
  test('text 模式:stdout 恰为 mock 回复,exit 0;工具行进 stderr', () => {
    const env = {
      ...process.env,
      TRANSCODE_MOCK: '1',
      TRANSCODE_CONFIG_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cfg-')), 'c.json'),
      TRANSCODE_SESSIONS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cli-ses-')),
      TRANSCODE_STATS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cli-sta-')),
    };
    fs.writeFileSync(env.TRANSCODE_CONFIG_PATH, '{}');
    const proc = spawnSync('bun', [path.join(import.meta.dir, '..', 'bin', 'transcode.ts'), 'run', '你好'], { env, encoding: 'utf8' });
    fs.writeFileSync(env.TRANSCODE_CONFIG_PATH, '{}');
    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe('[mock] 你好');
    expect(proc.stderr).not.toContain('⚙');   // 纯文本轮无工具行
  }, 30000);
});
```

- [ ] **Step 2: 跑测试确认失败** → `bun test src/run.test.ts src/run.cli.test.ts`(子命令不存在:usage 退出非 0 / 渲染函数未定义)。

- [ ] **Step 3: 实现**

`src/run.ts` 追加:

```ts
export function renderRunText(result: RunResult): string {
  return result.reply;
}

export function renderRunJson(result: RunResult): string {
  return JSON.stringify({
    ok: result.exitCode === 0,
    stopReason: result.stopReason,
    ...(result.stderrHint ? { error: result.stderrHint } : {}),
    reply: result.reply,
    sessionId: result.sessionId,
    model: result.model,
    mode: result.mode,
    cwd: result.cwd,
    usage: result.usage,
    toolCalls: result.toolCalls,
  });
}
```

`src/cli.ts` 在 `models` 分支后加(沿用既有动态 import 风格;用法错误退出码 1):

```ts
  if (command === 'run') {
    const positional = rest.filter((arg) => !arg.startsWith('--'));
    const flag = (name: string): string | undefined => {
      const index = rest.indexOf(`--${name}`);
      return index >= 0 ? rest[index + 1] : undefined;
    };
    const prompt = positional.join(' ').trim();
    if (!prompt || rest.includes('--help') || rest.includes('-h')) {
      process.stderr.write('Usage: transcode run "提示词" [--format text|json] [--mode readonly|auto|plan] [--model <spec>]\n');
      process.exitCode = 1;
      return;
    }
    const format = flag('format') ?? 'text';
    const mode = (flag('mode') ?? 'readonly') as 'readonly' | 'auto' | 'plan';
    const modelSpec = flag('model');
    if (!['text', 'json'].includes(format) || !['readonly', 'auto', 'plan'].includes(mode)) {
      process.stderr.write(`无效参数:--format ${format} / --mode ${mode}\n`);
      process.exitCode = 1;
      return;
    }
    const { executeRun, renderRunText, renderRunJson } = await import('./run.js');
    try {
      const result = await executeRun({ prompt, cwd: process.cwd(), mode, modelSpec });
      for (const call of result.toolCalls)
        process.stderr.write(`⚙ ${call.name}${call.object ? ` ${call.object}` : ''} ${call.error ? '✗' : '✓'}\n`);
      if (result.stderrHint) process.stderr.write(`${result.stderrHint}\n`);
      process.stdout.write(format === 'json' ? renderRunJson(result) : renderRunText(result));
      if (format !== 'json' && !renderRunText(result).endsWith('\n')) process.stdout.write('\n');
      process.exitCode = result.exitCode;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`error: ${message}\n`);
      if (format === 'json') process.stdout.write(JSON.stringify({ ok: false, stopReason: 'refusal', error: message }));
      process.exitCode = 1;
    }
    return;
  }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/run.test.ts src/run.cli.test.ts src/cli.test.ts && bun run typecheck`
Expected: PASS(cli.test.ts 既有用法测试无回归)。

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts src/run.ts src/run.test.ts src/run.cli.test.ts
git commit -m "feat: transcode run — CLI subcommand with text/json output"
```

---

### Task 3: 文档 + 全量验证

**Files:**
- Modify: `README.md`(命令清单与一段用法)、`CHANGELOG.md`(未发布段)
- 无新源码。

- [ ] **Step 1: README** — 命令一览处补 `transcode run "提示词" [--format text|json] [--mode readonly|auto|plan] [--model <spec>]`;正文加一小节「非交互执行」:三条示例(脚本管道 / Windows 计划任务 / CI),注明默认 readonly、stderr 是工具行与引导、json 含 sessionId 可 `/resume`。
- [ ] **Step 2: CHANGELOG 未发布段**加:`- 新增:transcode run 非交互执行(默认 readonly,--mode auto 放开;--format json 含用量与会话 id)。`
- [ ] **Step 3: 全量验证**

Run: `bun run typecheck && bun test`
Expected: 全绿(时序敏感基线按既有规则处置:失败若属 bash/负载家族,单文件复跑确认后记录)。

- [ ] **Step 4: Commit**

```bash
git add README.md CHANGELOG.md
git commit -m "docs: transcode run usage and changelog entry"
```
