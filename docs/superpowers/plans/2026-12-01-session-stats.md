# 会话统计(session stats)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每个会话把观测事件(token/工具/权限/slash/耗时/压缩)随会话记录落盘,会话结束折叠写入 `~/.transcode/stats/<项目>/<会话id>.json`。

**Architecture:** `SessionRecord` 增加可选 `events` 数组,随现有每轮 `saveSession` 原子落盘(崩溃安全);`runAgentLoop` 返回值携带本轮事件;`src/sessions/stats.ts` 提供纯函数 `foldRecord` 与原子写 `writeStatsFile`;REPL 与 ACP 在退出/关会话时折叠落盘。

**Tech Stack:** TypeScript( strict) + Bun test;LangChain `usage_metadata` 统一 token 字段;复用 store 的 tmp+rename 原子写与 `projectSlugDir`。

**Spec:** `docs/superpowers/specs/2026-12-01-session-stats-design.md`(注意其中【裁定】块:计划阶段修正了 5 处设计细节,以裁定为准)。

## Global Constraints

- 测试隔离:凡碰真实目录的测试,先设 `TRANSCODE_SESSIONS_DIR`、`TRANSCODE_STATS_DIR` 指向临时目录;REPL 级测试复用 `src/permission-rules.integration.test.ts` 的 harness 与凭据清理约定。
- 隐私红线:事件里不允许出现 API key、文件内容、消息正文;bash 对象只取命令前两个词。
- token 只认 `usage_metadata` 地面真值,不估算、不二次请求。
- `import type` 允许 store ↔ stats 的类型环;stats 到 store 的 `projectSlugDir` 是值导入,store 对 stats 只能 `import type`,不得反向成环。
- 提交信息用仓库惯例(feat:/fix:/test:,首行英文)。
- 每个任务收尾跑 `bun run typecheck` 必须零错误。

---

### Task 1: SessionEvent 类型 + SessionRecord.events

**Files:**
- Create: `src/sessions/stats.ts`(本任务只含类型)
- Modify: `src/sessions/store.ts`(SessionRecord / SessionRecordInput / buildSessionRecord)
- Test: `src/sessions/store.test.ts`(追加用例)

**Interfaces:**
- Consumes: 无。
- Produces: `type SessionEvent`(stats.ts,判别联合,后所有任务用);`SessionRecord.events?: SessionEvent[]`;`SessionRecordInput.events?: SessionEvent[] | null`。

- [ ] **Step 1: 写失败测试**(追加到 `src/sessions/store.test.ts`)

```ts
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import type { SessionEvent } from './stats.js';

describe('SessionRecord.events', () => {
  it('buildSessionRecord 带上非空 events,空/null 不写字段', () => {
    const base = { id: 's1', title: 't', createdAt: 1, cwd: '/x', model: 'glm', messages: [new HumanMessage('hi')] };
    const ev: SessionEvent = { type: 'roundEnd', durationMs: 5, ts: 2 };
    const withEvents = buildSessionRecord({ ...base, events: [ev] });
    expect(withEvents.events).toEqual([ev]);
    const without = buildSessionRecord({ ...base, events: [] });
    expect('events' in without).toBe(false);
    const nulled = buildSessionRecord({ ...base, events: null });
    expect('events' in nulled).toBe(false);
  });

  it('saveSession → readSessionRecord 往返保留 events;旧格式(无 events)读出 undefined', () => {
    process.env.TRANSCODE_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-store-'));
    const record = buildSessionRecord({
      id: 's2', title: 't', createdAt: 1, cwd: '/x', model: 'glm',
      messages: [new AIMessage({ content: '', tool_calls: [{ id: 'c1', name: 'bash', args: { command: 'ls' } }] })],
      events: [{ type: 'toolCall', name: 'bash', object: 'ls', error: false, durationMs: 3, ts: 1 }],
    });
    saveSession(record);
    const back = readSessionRecord(path.join(process.env.TRANSCODE_SESSIONS_DIR, projectSlugDir('/x'), 's2.json'));
    expect(back?.events).toEqual(record.events);
    // 旧格式:手工写一份没有 events 的文件
    const legacy = { ...JSON.parse(JSON.stringify({ ...record, events: undefined })), id: 's3' };
    delete legacy.events;
    fs.writeFileSync(path.join(process.env.TRANSCODE_SESSIONS_DIR, projectSlugDir('/x'), 's3.json'), JSON.stringify(legacy));
    const old = readSessionRecord(path.join(process.env.TRANSCODE_SESSIONS_DIR, projectSlugDir('/x'), 's3.json'));
    expect(old?.events).toBeUndefined();
  });
});
```

(测试文件里缺的 import——`fs`/`os`/`path`/`buildSessionRecord`/`saveSession`/`readSessionRecord`/`projectSlugDir`——按该文件现有 import 区补齐。)

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/sessions/store.test.ts`
Expected: FAIL — `Cannot find module './stats.js'` 或 events 断言失败。

- [ ] **Step 3: 实现**

新建 `src/sessions/stats.ts`(本任务只有类型;SessionEvent 字段语义见 spec §一/§二):

```ts
/** One observation inside a conversation; persisted on the session record. */
export type SessionEvent =
  | {
      type: 'usage';
      /** Model spec actually used for this call (routed role or session model). */
      model: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      ts: number;
    }
  | {
      type: 'toolCall';
      name: string;
      /** Classified object: bash first two words / file path / url hostname / pattern / role. */
      object?: string;
      error: boolean;
      durationMs: number;
      ts: number;
    }
  | {
      type: 'permission';
      name: string;
      decision: 'allowed' | 'denied' | 'alwaysAllowed' | 'alwaysDenied';
      ts: number;
    }
  | { type: 'slash'; name: string; ts: number }
  | { type: 'roundEnd'; durationMs: number; ts: number }
  | { type: 'compaction'; ts: number };
```

`src/sessions/store.ts` 三处改动:

```ts
import type { SessionEvent } from './stats.js';   // import type:只类型环,允许

export interface SessionRecord {
  // …现有字段不动…
  /** Observability events, appended per round. Absent in pre-stats records. */
  events?: SessionEvent[];
}

export interface SessionRecordInput {
  // …现有字段不动…
  events?: SessionEvent[] | null;
}

export function buildSessionRecord(input: SessionRecordInput): SessionRecord {
  const { summary, events, ...rest } = input;
  return {
    ...rest,
    updatedAt: Date.now(),
    ...(summary ? { summary } : {}),
    ...(events && events.length > 0 ? { events } : {}),
  };
}
```

(`serialize`/`saveSession` 不用改:`JSON.stringify({...record, messages})` 原样带出 events。)

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/sessions/store.test.ts && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/sessions/stats.ts src/sessions/store.ts src/sessions/store.test.ts
git commit -m "feat: SessionRecord carries observability events (store layer)"
```

---

### Task 2: foldRecord + classifyToolObject(纯函数)

**Files:**
- Modify: `src/sessions/stats.ts`
- Test: `src/sessions/stats.test.ts`(新建)

**Interfaces:**
- Consumes: `SessionEvent`(Task 1);`SessionRecord`(store);`splitTurns`(compact.ts,已存在)。
- Produces:
  - `classifyToolObject(name: string, input: Record<string, unknown>): string | undefined`
  - `interface SessionStats`(字段见下)与 `foldRecord(record: SessionRecord): SessionStats`
  - Task 3/6/7 直接消费这两个函数。

- [ ] **Step 1: 写失败测试** `src/sessions/stats.test.ts`

```ts
import { HumanMessage } from '@langchain/core/messages';
import { classifyToolObject, foldRecord, type SessionEvent } from './stats.js';
import type { SessionRecord } from './store.js';

const ev = (e: Omit<SessionEvent, 'ts'> & { ts?: number }): SessionEvent =>
  ({ ts: 1, ...e }) as SessionEvent;

const record = (over: Partial<SessionRecord>): SessionRecord => ({
  id: 's', title: 't', createdAt: 1000, updatedAt: 6000, cwd: '/p', model: 'glm',
  messages: [new HumanMessage('hi')], ...over,
});

describe('classifyToolObject', () => {
  it('bash 取前两个词;write/edit 取路径;read 取目录;glob/grep 取 pattern;web_fetch 取域名;web_search 取 query 前两词;ask/dispatch 取角色', () => {
    expect(classifyToolObject('bash', { command: 'npm run test -- -v' })).toBe('npm run');
    expect(classifyToolObject('write_file', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(classifyToolObject('read_file', { path: 'src/deep/b.ts' })).toBe('src/deep');
    expect(classifyToolObject('glob', { pattern: '**/*.ts' })).toBe('**/*.ts');
    expect(classifyToolObject('web_fetch', { url: 'https://example.com/x?y=1' })).toBe('example.com');
    expect(classifyToolObject('web_search', { query: 'bun test timeout 处理' })).toBe('bun test');
    expect(classifyToolObject('dispatch_agent', { role: 'research', task: 'x' })).toBe('research');
    expect(classifyToolObject('todo_write', { todos: [] })).toBeUndefined();
    expect(classifyToolObject('bash', { command: '  ' })).toBeUndefined();
  });
});

describe('foldRecord', () => {
  it('聚合 token/models/tools/permissions/skills/compactions/rounds', () => {
    const events: SessionEvent[] = [
      ev({ type: 'usage', model: 'glm', inputTokens: 100, outputTokens: 10, ts: 1 }),
      ev({ type: 'usage', model: 'glm', inputTokens: 50, outputTokens: 5, cacheReadTokens: 30 }),
      ev({ type: 'usage', model: 'deepseek' }),                       // 网关没给 → unknown
      ev({ type: 'toolCall', name: 'read_file', object: 'src', error: false, durationMs: 4 }),
      ev({ type: 'toolCall', name: 'read_file', object: 'docs', error: true, durationMs: 2 }),
      ev({ type: 'toolCall', name: 'bash', object: 'git status', error: false, durationMs: 9 }),
      ev({ type: 'permission', name: 'bash', decision: 'alwaysAllowed' }),
      ev({ type: 'permission', name: 'bash', decision: 'denied' }),
      ev({ type: 'slash', name: 'compact' }),
      ev({ type: 'slash', name: 'compact' }),
      ev({ type: 'compaction' }),
      ev({ type: 'roundEnd', durationMs: 1000 }),
      ev({ type: 'roundEnd', durationMs: 2000 }),
    ];
    const stats = foldRecord(record({ events }));
    expect(stats.rounds).toBe(2);
    expect(stats.coverage).toBe('full');
    expect(stats.tokens).toEqual({ input: 150, output: 15, cacheRead: 30, unknownCalls: 1 });
    expect(stats.models).toEqual({ glm: 2, deepseek: 1 });
    expect(stats.tools.read_file).toEqual({ count: 2, errors: 1, objects: ['src', 'docs'] });
    expect(stats.tools.bash).toEqual({ count: 1, errors: 0, objects: ['git status'] });
    expect(stats.permissions).toEqual({
      ask: 2, allowed: 0, denied: 1, alwaysAllowed: 1, alwaysDenied: 0, byTool: { bash: 2 },
    });
    expect(stats.skills).toEqual({ compact: 2 });
    expect(stats.compactions).toBe(1);
    expect(stats.durationMs).toBe(5000);
  });

  it('objects 去重保首见序,截断到 50;旧会话(无事件)coverage=partial 且各计数为 0', () => {
    const events: SessionEvent[] = Array.from({ length: 60 }, (_, i) =>
      ev({ type: 'toolCall', name: 'read_file', object: `dir-${i}`, error: false, durationMs: 1 }));
    const stats = foldRecord(record({ events }));
    expect(stats.tools.read_file.objects).toHaveLength(50);
    expect(stats.tools.read_file.objects[0]).toBe('dir-0');
    expect(stats.tools.read_file.objects[49]).toBe('dir-49');

    const old = foldRecord(record({}));   // 无 events 字段
    expect(old.coverage).toBe('partial');
    expect(old.rounds).toBe(0);
    expect(old.tokens.unknownCalls).toBe(0);
    expect(Object.keys(old.tools)).toHaveLength(0);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/sessions/stats.test.ts`
Expected: FAIL — foldRecord/classifyToolObject 未定义。

- [ ] **Step 3: 实现**(追加到 `src/sessions/stats.ts`)

```ts
import path from 'node:path';
import type { SessionRecord } from './store.js';
import { splitTurns } from './compact.js';

export interface SessionStats {
  schema: 1;
  sessionId: string;
  cwd: string;
  title: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  rounds: number;
  coverage: 'full' | 'partial';
  tokens: { input: number; output: number; cacheRead: number; unknownCalls: number };
  models: Record<string, number>;
  tools: Record<string, { count: number; errors: number; objects: string[] }>;
  permissions: {
    ask: number;
    allowed: number;
    denied: number;
    alwaysAllowed: number;
    alwaysDenied: number;
    byTool: Record<string, number>;
  };
  skills: Record<string, number>;
  compactions: number;
}

const MAX_OBJECTS_PER_TOOL = 50;

function firstWords(text: unknown, count = 2): string | undefined {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean).slice(0, count).join(' ');
  return words || undefined;
}

/** Tuning-oriented object classification (privacy: no full commands, paths only). */
export function classifyToolObject(name: string, input: Record<string, unknown>): string | undefined {
  switch (name) {
    case 'bash':
      return firstWords(input.command);
    case 'read_file': {
      const value = String(input.path ?? '');
      if (!value) return undefined;
      const dir = path.dirname(value);
      return dir === '.' ? undefined : dir;
    }
    case 'write_file':
    case 'edit_file':
      return String(input.path ?? '') || undefined;
    case 'glob':
    case 'grep':
      return String(input.pattern ?? '') || undefined;
    case 'web_fetch':
      try {
        return new URL(String(input.url ?? '')).hostname || undefined;
      } catch {
        return undefined;
      }
    case 'web_search':
      return firstWords(input.query);
    case 'ask_model':
    case 'dispatch_agent':
      return String(input.role ?? '') || undefined;
    default:
      return undefined;
  }
}

export function foldRecord(record: SessionRecord): SessionStats {
  const events = record.events ?? [];
  const tokens = { input: 0, output: 0, cacheRead: 0, unknownCalls: 0 };
  const models: Record<string, number> = {};
  const tools: SessionStats['tools'] = {};
  const permissions = { ask: 0, allowed: 0, denied: 0, alwaysAllowed: 0, alwaysDenied: 0, byTool: {} as Record<string, number> };
  const skills: Record<string, number> = {};
  let rounds = 0;
  let compactions = 0;

  for (const event of events) {
    switch (event.type) {
      case 'usage': {
        models[event.model] = (models[event.model] ?? 0) + 1;
        if (event.inputTokens === undefined && event.outputTokens === undefined) {
          tokens.unknownCalls += 1;
        } else {
          tokens.input += event.inputTokens ?? 0;
          tokens.output += event.outputTokens ?? 0;
          tokens.cacheRead += event.cacheReadTokens ?? 0;
        }
        break;
      }
      case 'toolCall': {
        const entry = (tools[event.name] ??= { count: 0, errors: 0, objects: [] });
        entry.count += 1;
        if (event.error) entry.errors += 1;
        if (event.object && !entry.objects.includes(event.object) && entry.objects.length < MAX_OBJECTS_PER_TOOL) {
          entry.objects.push(event.object);
        }
        break;
      }
      case 'permission': {
        permissions[event.decision] += 1;
        permissions.byTool[event.name] = (permissions.byTool[event.name] ?? 0) + 1;
        break;
      }
      case 'slash':
        skills[event.name] = (skills[event.name] ?? 0) + 1;
        break;
      case 'roundEnd':
        rounds += 1;
        break;
      case 'compaction':
        compactions += 1;
        break;
    }
  }
  permissions.ask = permissions.allowed + permissions.denied + permissions.alwaysAllowed + permissions.alwaysDenied;

  return {
    schema: 1,
    sessionId: record.id,
    cwd: record.cwd,
    title: record.title,
    startedAt: record.createdAt,
    endedAt: record.updatedAt,
    durationMs: Math.max(0, record.updatedAt - record.createdAt),
    rounds,
    // 旧会话恢复后继续用:恢复前的轮次无事件,如实标注。
    coverage: events.length === 0 && splitTurns(record.messages).turns.length > 0 ? 'partial' : 'full',
    tokens,
    models,
    tools,
    permissions,
    skills,
    compactions,
  };
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/sessions/stats.test.ts && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/sessions/stats.ts src/sessions/stats.test.ts
git commit -m "feat: foldRecord + classifyToolObject — pure session stats aggregation"
```

---

### Task 3: writeStatsFile 落盘

**Files:**
- Modify: `src/sessions/stats.ts`
- Test: `src/sessions/stats.test.ts`(追加)

**Interfaces:**
- Consumes: `foldRecord`/`SessionStats`(Task 2);`projectSlugDir`(store.ts,已存在)。
- Produces: `statsFilePath(cwd: string, sessionId: string): string`;`writeStatsFile(stats: SessionStats, cwd: string): string`(返回落盘路径)。

- [ ] **Step 1: 追加失败测试**

```ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statsFilePath, writeStatsFile } from './stats.js';

describe('writeStatsFile', () => {
  it('写到 TRANSCODE_STATS_DIR/<项目slug>/<sessionId>.json,原子无 .tmp 残留', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-dir-'));
    process.env.TRANSCODE_STATS_DIR = root;
    const stats = foldRecord(record({ id: 'sess-1', events: [ev({ type: 'roundEnd', durationMs: 1 })] }));
    const target = writeStatsFile(stats, '/some/project');
    expect(target).toBe(path.join(root, '-some-project', 'sess-1.json'));
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readdirSync(path.join(root, '-some-project')).some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).sessionId).toBe('sess-1');
    // statsFilePath 是纯路径计算,不依赖 env 已设
    expect(statsFilePath('/a/b', 'id9')).toContain('id9.json');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/sessions/stats.test.ts`
Expected: FAIL — statsFilePath 未定义。

- [ ] **Step 3: 实现**(追加到 `src/sessions/stats.ts`)

```ts
import fs from 'node:fs';
import { homedir } from 'node:os';
import { projectSlugDir } from './store.js';

const statsRoot = (): string =>
  process.env.TRANSCODE_STATS_DIR ?? path.join(homedir(), '.transcode', 'stats');

export function statsFilePath(cwd: string, sessionId: string): string {
  return path.join(statsRoot(), projectSlugDir(cwd), `${sessionId}.json`);
}

/** Atomic write, same tmp+rename pattern as saveSession. Returns the target path. */
export function writeStatsFile(stats: SessionStats, cwd: string): string {
  const target = statsFilePath(cwd, stats.sessionId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stats, null, 2));
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
  return target;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/sessions/stats.test.ts && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/sessions/stats.ts src/sessions/stats.test.ts
git commit -m "feat: writeStatsFile — atomic stats dump under TRANSCODE_STATS_DIR"
```

---

### Task 4: loop 发事件(usage / toolCall / compaction)+ 返回 events

**Files:**
- Modify: `src/agent/loop.ts`
- Test: `src/agent/loop.events.test.ts`(新建,自带假模型,不动现有 loop.test.ts)

**Interfaces:**
- Consumes: `SessionEvent`、`classifyToolObject`(Task 1/2)。
- Produces: `AgentLoopResult.events: SessionEvent[]`(必需字段;Task 5/6/7 消费)。roundEnd 语义 = 一次 `runAgentLoop` 调用。

- [ ] **Step 1: 写失败测试** `src/agent/loop.events.test.ts`

```ts
import { AIMessage, HumanMessage, AIMessageChunk, SystemMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { runAgentLoop } from './loop.js';

const chunkModel = (chunks: Array<Record<string, unknown>>): BaseChatModel => {
  let bound = false;
  const model = {
    bindTools() {
      bound = true;
      return model;
    },
    async stream() {
      return (async function* () {
        for (const chunk of chunks) yield new AIMessageChunk(chunk as never);
      })();
    },
  };
  void bound;
  return model as unknown as BaseChatModel;
};

const run = async (chunks: Array<Record<string, unknown>>) => {
  const events: unknown[] = [];
  const result = await runAgentLoop({
    model: chunkModel(chunks),
    modelSpec: 'glm-test',
    cwd: '/tmp/loop-events',
    messages: [new SystemMessage('sys'), new HumanMessage('hi')],
    systemPrompt: 'sys',
    onEvent: () => undefined,
  });
  return result;
};

describe('runAgentLoop events', () => {
  it('纯文本回合:usage(带 modelSpec)+ roundEnd,无 toolCall', async () => {
    const result = await run([
      { content: 'hello' },
      { content: '', usage_metadata: { input_tokens: 11, output_tokens: 3, total_tokens: 14 } },
    ]);
    expect(result.stopReason).toBe('end_turn');
    const usage = result.events.find((e) => e.type === 'usage') as { model: string; inputTokens?: number };
    expect(usage.model).toBe('glm-test');
    expect(usage.inputTokens).toBe(11);
    expect(result.events.filter((e) => e.type === 'roundEnd')).toHaveLength(1);
    expect(result.events.some((e) => e.type === 'toolCall')).toBe(false);
  });

  it('网关没给 usage_metadata:usage 事件仍在,token 字段缺省(unknown)', async () => {
    const result = await run([{ content: 'hi' }]);
    const usage = result.events.find((e) => e.type === 'usage') as { inputTokens?: number };
    expect(usage).toBeDefined();
    expect(usage.inputTokens).toBeUndefined();
  });

  it('工具回合:toolCall 事件带归类对象与 error 标记', async () => {
    const { findAgentTool } = await import('./tools/index.js');
    const tool = findAgentTool('read_file');
    expect(tool).toBeDefined();
    const result = await run([
      { content: '', tool_call_chunks: [{ index: 0, id: 'c1', name: 'read_file', args: '{"path": "src/loop.ts"}' }] },
      { content: '' },
    ]);
    const call = result.events.find((e) => e.type === 'toolCall') as {
      name: string; object?: string; error: boolean; durationMs: number;
    };
    expect(call.name).toBe('read_file');
    expect(call.object).toBe('src');
    expect(call.error).toBe(false);
    expect(typeof call.durationMs).toBe('number');
  });
});
```

(假模型形状以 `src/agent/loop.test.ts` 里现成的构造为准——先打开它,若已有等价 helper 就复用,只保证上面三个断言成立。)

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/loop.events.test.ts`
Expected: FAIL — `result.events` 为 undefined / TS 类型错误。

- [ ] **Step 3: 实现 loop.ts**

(a) import 与类型:

```ts
import { classifyToolObject, type SessionEvent } from '../sessions/stats.js';

export interface AgentLoopResult {
  stopReason: StopReason;
  messages: BaseMessage[];
  events: SessionEvent[];
}

function modelIdOf(model: BaseChatModel | undefined): string {
  if (!model) return 'unknown';
  const candidate = model as unknown as { modelName?: string; model?: string };
  return candidate.modelName ?? candidate.model ?? 'unknown';
}
```

(b) 把现有 `runAgentLoop` 整体改名 `runAgentLoopInner`,并加第二参数 `events: SessionEvent[]`(内部所有 `return { …, messages }` 不动);新外壳:

```ts
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const result = await runAgentLoopInner(options, events);
  events.push({ type: 'roundEnd', durationMs: Date.now() - startedAt, ts: Date.now() });
  return { ...result, events };
}

async function runAgentLoopInner(
  options: AgentLoopOptions,
  events: SessionEvent[],
): Promise<AgentLoopResult> {
```

(TRANSCODE_MOCK 早退分支在 inner 内,照旧;外壳统一补 roundEnd。)

(c) usage 事件——流消费成功后(`consumed = true;` 之后、`parseToolCalls` 之前):

```ts
      consumed = true;

      const usage = finalChunk?.usage_metadata;
      events.push({
        type: 'usage',
        model: options.modelSpec ?? modelIdOf(options.model),
        ...(usage && typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
        ...(usage && typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
        ...(usage && typeof usage.input_token_details?.cache_read === 'number'
          ? { cacheReadTokens: usage.input_token_details.cache_read }
          : {}),
        ts: Date.now(),
      });
```

(d) toolCall 事件——`for (const call of toolCalls)` 循环内:循环开头(`const input = …` 之后)记 `const callStartedAt = Date.now();`;在 `totalToolCalls++;` 之前插入:

```ts
      const object = classifyToolObject(call.name, input);
      events.push({
        type: 'toolCall',
        name: call.name,
        ...(object ? { object } : {}),
        error: !result.ok,
        durationMs: Date.now() - callStartedAt,
        ts: Date.now(),
      });
```

(e) loop 内自动压缩成功后(compaction try 块,`messages.push(...compacted);` 之后):

```ts
        events.push({ type: 'compaction', ts: Date.now() });
```

(f) mock 路径同样发事件(Task 6 集成测试依赖):`runMockTurn` 签名改为 `(options, prompt, events: SessionEvent[])`,inner 的 TRANSCODE_MOCK 早退调用处传入 `events`;在 mock bash 分支 `result` 计算之后、`options.messages.push` 之前:

```ts
    const object = classifyToolObject('bash', input);
    events.push({
      type: 'toolCall',
      name: 'bash',
      ...(object ? { object } : {}),
      error: !result.ok,
      durationMs: 0,
      ts: Date.now(),
    });
```

- [ ] **Step 4: 跑测试确认通过(含既有 loop 测试回归)**

Run: `bun test src/agent/loop.events.test.ts src/agent/loop.test.ts && bun run typecheck`
Expected: PASS(既有 loop.test.ts 若有对 `runAgentLoop` 返回值的结构断言,补 `events` 字段即可)。

- [ ] **Step 5: Commit**

```bash
git add src/agent/loop.ts src/agent/loop.events.test.ts
git commit -m "feat: agent loop emits usage/toolCall/compaction events and returns them"
```

---

### Task 5: 子 agent 事件并入(dispatch)

**Files:**
- Modify: `src/agent/tools/types.ts`(ToolContext 增加 collectEvents)
- Modify: `src/agent/tools/index.ts`(invokeTool 透传 collectEvents——先 grep 确认 ctx 是否整体传给 execute)
- Modify: `src/agent/tools/dispatch.ts`(sub events 并入,剥掉子 roundEnd)
- Modify: `src/agent/loop.ts`(invokeTool 调用处传入 collectEvents)
- Test: `src/agent/tools/dispatch.test.ts`(追加)

**Interfaces:**
- Consumes: `AgentLoopResult.events`(Task 4)。
- Produces: `ToolContext.collectEvents?: (events: SessionEvent[]) => void`——Task 6/7 无依赖,仅 dispatch 使用。

- [ ] **Step 1: 追加失败测试**(到 `src/agent/tools/dispatch.test.ts`,复用文件里现有的 ctx/deps fixture 构造)

```ts
it('子 agent 的 events 并入 ctx.collectEvents,子 roundEnd 被剥掉', async () => {
  const collected: Array<{ type: string }> = [];
  const runLoop = async () => ({
    stopReason: 'end_turn' as const,
    messages: [new AIMessage('report')],
    events: [
      { type: 'usage', model: 'deepseek', inputTokens: 7, outputTokens: 2, ts: 1 },
      { type: 'roundEnd', durationMs: 9, ts: 2 },
    ],
  });
  // 必须有工具池(缺它 dispatch 在连线检查处抛错)+ research 路由:
  // 两者的 fixture 都复用本文件现有用例的做法(deps.tools 传最小 read_file stub;
  // beforeEach 已 setRouting('research', …) 就不要重复,清理约定照旧)。
  const tool = createDispatchAgentTool({ runLoop, tools: testToolPool });
  await tool.execute(
    { role: 'research', task: 'look' },
    { cwd: '/x', session: createToolSession('/x'), collectEvents: (events) => collected.push(...events) } as never,
  );
  expect(collected).toHaveLength(1);
  expect(collected[0]).toMatchObject({ type: 'usage', model: 'deepseek' });
});
```

(fixture 里缺的 import/参数按该测试文件现状补;若现有 fixture 是共享构造函数,给它加可选 collectEvents。)

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/tools/dispatch.test.ts`
Expected: FAIL — collected 为空(collectEvents 未接线)。

- [ ] **Step 3: 实现**

`types.ts` 的 ToolContext 增加:

```ts
  /** Observability sink: sub-agent loops push their session events here. */
  collectEvents?: (events: import('../sessions/stats.js').SessionEvent[]) => void;
```

`index.ts`:先 `grep -n "invokeTool" src/agent/tools/index.ts` 确认 execute 的 ctx 构造——若整个 ctx 对象透传,则无需改动;若逐字段构造,把 `collectEvents: context.collectEvents` 加进透传对象。

`loop.ts` 的 `invokeTool(tool, input, {…})` 调用(Task 4 后位于 ~589 行)增加一项:

```ts
                collectEvents: (subEvents) => {
                  // 子 agent 的 usage/toolCall 并入本回合;roundEnd 已由外壳按父轮计,丢弃。
                  events.push(...subEvents.filter((event) => event.type !== 'roundEnd'));
                },
```

`dispatch.ts` 的 `runLoop!({...})` 调用(192 行起)返回后立即:

```ts
      ctx.collectEvents?.(result.events ?? []);
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/agent/tools/dispatch.test.ts src/agent/loop.events.test.ts && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/agent/tools/types.ts src/agent/tools/index.ts src/agent/tools/dispatch.ts src/agent/tools/dispatch.test.ts src/agent/loop.ts
git commit -m "feat: sub-agent session events merge into the parent round"
```

---

### Task 6: REPL 接线 + 退出落盘

**Files:**
- Modify: `src/screens/REPL.tsx`
- Test: `src/session-stats.integration.test.ts`(新建,复用 permission-rules.integration.test.ts 的 harness)

**Interfaces:**
- Consumes: `result.events`(Task 4)、`foldRecord`/`writeStatsFile`(Task 2/3)、`SessionEvent`(Task 1)。
- Produces: REPL 会话记录带 events;`~/.transcode/stats/` 在退出时出现统计文件。

- [ ] **Step 1: 写失败测试** `src/session-stats.integration.test.ts`

harness 复制 `src/permission-rules.integration.test.ts` 的模式(环境隔离 + turnTest;先把该文件读一遍,凭据清理照抄):

```ts
// 核心流程(harness 照抄 permission-rules.integration.test.ts:隔离 env + 凭据清理 + turnTest):
// 1. TRANSCODE_SESSIONS_DIR / TRANSCODE_STATS_DIR 指向 tmp;TRANSCODE_MOCK=1。
// 2. turnTest 发一条含 "MOCK_TOOL_BASH" 的输入,等回合结束(≤8s 轮询)。
// 3. 发 "/exit",等退出(≤8s 轮询)。
// 4. 断言 stats 文件(TRANSCODE_STATS_DIR/<slug>/<uuid>.json,slug 由 cwd 派生):
//    rounds === 1(mock 一轮 = 一次 runAgentLoop;/exit 不跑 loop);
//    coverage === 'full';
//    tokens 恰为 { input: 0, output: 0, cacheRead: 0, unknownCalls: 0 }(mock 无 usage_metadata);
//    tools.bash === { count: 1, errors: 0, objects: ['echo mock'] }(Task 4 (f) 的 mock 事件);
//    slash === { exit: 1 };
//    permissions 四个决策计数全为 0(mock 的 echo 属只读不进人问;denied 的覆盖在 Task 7)。
// 5. 断言 TRANSCODE_SESSIONS_DIR 会话 JSON 的 events ≥ 3:
//    恰含 toolCall(bash) + roundEnd + slash(name 'exit')。
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/session-stats.integration.test.ts`
Expected: FAIL — stats 目录无文件。

- [ ] **Step 3: 实现 REPL.tsx(七处改动)**

(a) import:`foldRecord, writeStatsFile, type SessionEvent`(from '../sessions/stats.js')。

(b) 状态:在 `messagesRef` 声明旁加 `const eventsRef = useRef<SessionEvent[]>([]);`。

(c) 事件累积:prompt 流程里 `runAgentLoop` 返回后(882 行调用、~935 行 result 可用处)加:

```ts
        eventsRef.current.push(...result.events);
```

(d) 落盘点穿线——四处 `buildSessionRecord` 都加 `events: eventsRef.current,`:
- 主 persist(`const persist = () => saveSession(buildSessionRecord({…})`,~982 行);
- 自动压缩(`autoCompactIfNeeded`,~771 行);
- `/compact`(~1521 行);
- resume 压缩(`resumeWith`→`runCompaction` 的 record,~620 行用的是磁盘 record 自带 events,无需穿线,只需在 `saveSession(outcome.record);` 后追加压缩事件,见 (f))。

(e) 新会话/恢复的事件生命周期:
- `if (!conversationRef.current) {` 块(~985 行)开头加 `eventsRef.current = [];`(全新会话,事件归零);
- `applyResume`(grep 定位)开头加 `eventsRef.current = record.events ?? [];`;
- `/new` 分支(grep `cmdName === 'new'`):进入分支先调 `flushSessionStats()`(见 (g)),再 `eventsRef.current = [];`。

(f) 行为事件:
- slash 派发(1571 行 `const cmd = findCommand(cmdName);` 之前,确认输入以 `/` 开头进入派发后):

```ts
      eventsRef.current.push({ type: 'slash', name: cmdName, ts: Date.now() });
```

- 压缩事件:三处 `runCompaction` 成功分支(`outcome.compressed` 为真、`saveSession(outcome.record);` 之后)各加:

```ts
          eventsRef.current.push({ type: 'compaction', ts: Date.now() });
```

- 权限事件:grep `askInTerminal` 的定义,在每个决策点(`return true` / `return false` / 记录 always 规则处)推送:

```ts
// 允许:y/a/回车确认 →
eventsRef.current.push({ type: 'permission', name: request.name, decision: 'allowed', ts: Date.now() });
// "总是允许"(a,rememberAlways(…, 'allow') 处)→ decision: 'alwaysAllowed'
// 拒绝:n/Esc → decision: 'denied'
```

(g) 退出落盘——组件体内加:

```ts
  const flushSessionStats = (): void => {
    const conversation = conversationRef.current;
    if (!conversation || eventsRef.current.length === 0) return;
    try {
      writeStatsFile(
        foldRecord(
          buildSessionRecord({
            id: conversation.id,
            title: conversationTitleRef.current,
            createdAt: conversation.createdAt,
            cwd: process.cwd(),
            model: ctx.modelId,
            messages: messagesRef.current,
            summary: summaryRef.current,
            events: eventsRef.current,
          }),
        ),
        process.cwd(),
      );
    } catch (error) {
      process.stderr.write(`[transcode] stats write failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
```

调用点:两处 `exit()` 之前(~1617 行 `/exit` 命令的 `if (result.exit) {` 块内、~1784 行空闲态退出前)与 `/new` 分支(见 (e))。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/session-stats.integration.test.ts src/screens/REPL.test.tsx 2>/dev/null; bun test src/session-stats.integration.test.ts && bun run typecheck`
Expected: PASS(REPL 既有测试如有落盘结构断言,随 events 字段补齐)。

- [ ] **Step 5: Commit**

```bash
git add src/screens/REPL.tsx src/session-stats.integration.test.ts
git commit -m "feat: REPL accumulates session events and folds stats on exit"
```

---

### Task 7: ACP 接线 + close 落盘

**Files:**
- Modify: `src/acp/session.ts`
- Test: ACP 侧单测(文件定位:`grep -rln "AcpSession" src --include='*.test.ts'` 命中的既有测试文件追加;若以 `scripts/acp-smoke.ts` 为主则在该 smoke 末尾加断言)

**Interfaces:**
- Consumes: `result.events`(Task 4)、`foldRecord`/`writeStatsFile`(Task 2/3)。
- Produces: ACP 会话记录带 events;`session/close` 后 stats 文件出现。

- [ ] **Step 1: 写失败测试**(追加到 AcpSession 的既有测试文件;mock host 模式照抄文件内现有用例)

```ts
it('prompt 事件随 persist 落盘,close 写 stats;权限事件含极性;空会话 close 不写', async () => {
  process.env.TRANSCODE_MOCK = '1';
  process.env.TRANSCODE_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stats-s-'));
  process.env.TRANSCODE_STATS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stats-d-'));
  const session = new AcpSession(mockHost, '/tmp/acp-stats-cwd', 'glm-test');
  await session.prompt({ prompt: [{ type: 'text', text: 'hello' }] });

  const dir = path.join(process.env.TRANSCODE_SESSIONS_DIR!, '-tmp-acp-stats-cwd');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, `${session.id}.json`), 'utf8'));
  expect(persisted.events.length).toBeGreaterThanOrEqual(1); // mock 路径也有 roundEnd

  // 权限事件极性:mock prompt 触发不了人问,直接驱动 askPermission(mock host 的
  // requestPermission 返回值改成可配置;若文件里已有等价 helper 就复用)。
  const ask = (session as unknown as {
    askPermission: (request: never, signal: AbortSignal) => Promise<boolean>;
  }).askPermission;
  const signal = new AbortController().signal;
  const mkRequest = (alwaysRule?: string) =>
    ({
      toolCallId: 'x', name: 'bash', title: 't', kind: 'execute',
      input: { command: 'make test' }, ...(alwaysRule ? { alwaysRule } : {}),
    }) as never;
  mockHostRespond('reject');
  expect(await ask(mkRequest(), signal)).toBe(false);
  mockHostRespond('reject_always');
  expect(await ask(mkRequest('bash(make*)'), signal)).toBe(false);
  const events = (session as unknown as { events: Array<{ type: string; decision?: string }> }).events;
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'permission', name: 'bash', decision: 'denied' }),
    expect.objectContaining({ type: 'permission', decision: 'alwaysDenied' }),
  ]));
  // rememberAlways 若落盘,按本文件既有权限用例的隔离方式处理(不许碰真实配置)。

  session.close();
  const statsDir = path.join(process.env.TRANSCODE_STATS_DIR!, '-tmp-acp-stats-cwd');
  const files = fs.readdirSync(statsDir);
  expect(files).toEqual([`${session.id}.json`]);
  const stats = JSON.parse(fs.readFileSync(path.join(statsDir, files[0]!), 'utf8'));
  expect(stats.rounds).toBe(1);
  expect(stats.coverage).toBe('full');
  expect(stats.permissions.denied).toBe(1);
  expect(stats.permissions.alwaysDenied).toBe(1);

  // 全新空会话:close 不产生文件
  const fresh = new AcpSession(mockHost, '/tmp/acp-stats-cwd', 'glm-test');
  fresh.close();
  expect(fs.readdirSync(statsDir)).toHaveLength(1);
});
```

(mock host 构造与 `mockHostRespond` 以该文件现有 helper 为准;`/tmp/acp-stats-cwd` 的 slug 为 `-tmp-acp-stats-cwd`。)

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/acp/`(按 Step 1 实际落点)
Expected: FAIL — stats 目录无文件 / record 无 events。

- [ ] **Step 3: 实现 session.ts(五处改动)**

(a) import:`foldRecord, writeStatsFile, type SessionEvent`(from '../sessions/stats.js')。

(b) 字段与恢复:`private events: SessionEvent[] = [];`(加在 `summary` 声明旁);`fromRecord` 里加 `session.events = record.events ?? [];`。

(c) prompt():`runAgentLoop` 返回后(319 行 `});` 之后、`this.trimHistory();` 之前)加:

```ts
      this.events.push(...result.events);
```

(d) persist():`buildSessionRecord({…})` 增加 `events: this.events,`。

(e) askPermission():`choice` 计算之后、`return` 之前加:

```ts
      this.events.push({
        type: 'permission',
        name: request.name,
        decision:
          choice === 'always'
            ? 'alwaysAllowed'
            : choice === 'reject_always'
              ? 'alwaysDenied'
              : choice === 'once'
                ? 'allowed'
                : 'denied',
        ts: Date.now(),
      });
```

(mode auto/readonly 早退与 host 异常 deny 不发事件——机械判定不属人问。)

(f) close():改为先落 stats 再置 closed(空会话跳过):

```ts
  close(): void {
    if (this.events.length > 0) {
      try {
        writeStatsFile(
          foldRecord(
            buildSessionRecord({
              id: this.id,
              title: this.title,
              createdAt: this.createdAt,
              cwd: this.cwd,
              model: this.modelSpec,
              messages: this.messages,
              summary: this.summary,
              events: this.events,
            }),
          ),
          this.cwd,
        );
      } catch (error) {
        process.stderr.write(`error: stats write failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    this.closed = true;
    this.cancel();
    void this.mcp?.close().catch(() => undefined);
    this.mcp = undefined;
  }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test src/acp/ && bun run test:acp && bun run typecheck`
Expected: PASS(smoke 脚本行为不变;若 smoke 因 stats 文件新增输出变化,同步更新断言)。

- [ ] **Step 5: Commit**

```bash
git add src/acp/session.ts <测试文件>
git commit -m "feat: ACP session accumulates events and folds stats on close"
```

---

### Task 8: 全量验证 + spec 裁定回写

**Files:**
- Modify: `docs/superpowers/specs/2026-12-01-session-stats-design.md`(顶部加【裁定】块)
- 无新源码。

- [ ] **Step 1: spec 顶部(引用块之前)加裁定块,记录计划阶段的 5 处修正:**

```markdown
> 【裁定 2026-12-01·计划阶段】① permission 事件在 `requestPermission` **实现处**(REPL `askInTerminal` / ACP `askPermission`)发出,不在 loop——loop 的 `RequestPermission` 只回 boolean,拿不到 "always";规则/模式的机械 deny 不属人问,由 `toolCall.error` 覆盖。② decision 枚举拆为 `allowed` / `denied` / `alwaysAllowed` / `alwaysDenied`(ACP 的 `reject_always` 有极性);`ask` = 四者之和。③ usage 事件**始终发**(token 字段可缺省),`unknownCalls` 因此可数;原"没给就不记"语义作废。④ 对象归类:glob/grep 记 pattern(非路径);web_search 记 query 前两词(无域名);web_fetch 记 hostname。⑤ roundEnd 以一次 `runAgentLoop` 调用为一轮;子 agent 的 roundEnd 并入父回合时丢弃(父轮已计墙钟),usage/toolCall 保留。
```

- [ ] **Step 2: 全量验证**

Run: `bun run typecheck && bun test`
Expected: 全绿。若 REPL 级用例出现时序敏感偶发,先查真因(项目约定:不加时长掩盖),确认与本改动无关后按既有 flaky 基线处理。

- [ ] **Step 3: 手工冒烟(可选,真实网关)**

```bash
bun run dev   # REPL 里随便做一轮,退出后检查 ~/.transcode/stats/<slug>/<id>.json 的 tokens 是否非零
```

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-12-01-session-stats-design.md
git commit -m "docs: session stats spec — record plan-stage rulings"
```
