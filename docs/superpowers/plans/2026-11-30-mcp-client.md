# MCP 客户端实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** transcode 接入 MCP 服务器(stdio + streamable HTTP),工具以 `mcp__<server>__<tool>` 进入会话工具表,受权限规则约束,REPL 与 ACP 同源。

**Architecture:** 官方 `@modelcontextprotocol/sdk` 管 Client 与传输;`src/mcp/` 新建四个模块(配置规范化、JSON Schema→zod、工具包装、连接管理器);工具表**每会话隔离**——MCP 工具不进全局 `AGENT_TOOLS`,由 REPL/ACP 每次 prompt 显式传 `options.tools`。权限规则 `mcp__` 前缀走结构校验。

**Tech Stack:** `@modelcontextprotocol/sdk` ^1(zod ^3 peer 与仓内一致)、bun test、TypeScript ESM。

**Spec:** `docs/superpowers/specs/2026-11-30-mcp-client-design.md`(含 builder 审查轮裁定块——失败矩阵、每会话隔离、结构校验等,执行者须同读)

## Global Constraints

- 新依赖只允许 `@modelcontextprotocol/sdk`(^1);安装后同步两个锁文件:`bun add @modelcontextprotocol/sdk@^1 && npm install --package-lock-only`。
- MCP 工具**永不**进 `AGENT_TOOLS`/dispatch 池;只经 `options.tools` 进入会话(`loop.ts:525` 的 `tools.find(...) ?? findAgentTool(...)` 天然先查会话表,`findAgentTool` 只搜全局,因此自动满足"兜底不服务 MCP")。
- 工具名前缀 `mcp__`;server 名校验 `[a-zA-Z0-9_-]+`;工具段含 `/`、空白或控制字符 → 跳过该工具并收集警告;复合名冲突先到先得。
- 输出截断复用 bash 预算:`MAX_BASH_OUTPUT=30_000 / HEAD=15_000 / TAIL=10_000`。
- 调用超时默认 60_000ms,per-server `timeout` 可配;连接超时 REPL 10s、ACP 5s(每服务器,并行)。
- 合并优先级 ACP > 项目 > 用户,按 server 名整服务器覆盖。
- 配置错误/连不上:跳过并记录,永不阻塞会话或抛出。
- 测试框架 bun test,测试与源码同目录 `*.test.ts`;测试 fixture 写到 `os.tmpdir()`,不新增仓库脚本文件。

## Review Focus

按危害排序,每条在归属任务有对应测试钉住:

1. **超长 MCP 输出**——调用返回 >30k 文本时截断而非撑爆上下文。测试:Task 3(InMemory server 返回 40k 字符,断言 head/tail 与截断标注)。
2. **挂死的服务器**——调用永不返回时 60s 超时且错误文本回给模型,不堵死串行路径。测试:Task 3(用可配的短 timeout 钉;超时映射为 `ok:false` 文本)。
3. **非法工具名/复合名冲突**——server 给出 `a/b` 类工具名或两源算出同名时跳过+警告,不重命名不改写。测试:Task 4(manager.problems 收集,tools() 不含被跳过项)。
4. **恢复会话后服务器不再可用**——旧消息保留、模型幻觉调用走 Unknown tool 而非崩溃。测试:Task 7(ACP load 无 mcpServers 时工具表为空,prompt 路径不抛)。
5. **`mcp__` 规则拼错服务器名**——静默失效,启动不误报 invalid 规则警告。测试:Task 5(`mcp__nope` 解析为合法规则且不在 invalid;`mcp__x(y)` 报 invalid 并引导)。

---

### Task 1: JSON Schema → zod 转换器 + SDK 依赖

**Files:**
- Modify: `package.json`(安装依赖,两个锁文件随之)
- Create: `src/mcp/json-schema-zod.ts`
- Test: `src/mcp/json-schema-zod.test.ts`

**Interfaces:**
- Consumes: 无(纯函数,仅 zod)
- Produces: `jsonSchemaToZod(schema: unknown): z.ZodObject<z.ZodRawShape>` — 顶层按 object schema 处理;属性支持 `string`/`number`/`integer`/`boolean`/`array`(`items` 递归)/`enum`;`type` 数组含 `"null"` 或无 `type` → 宽松处理;不认识的形状 → `z.unknown()`;整体返回 `z.object({...}).passthrough()`(服务端校验兜底)。Task 3 依赖此签名。

- [ ] **Step 1: 安装依赖**

Run: `bun add @modelcontextprotocol/sdk@^1 && npm install --package-lock-only`
Expected: bun.lock 与 package-lock.json 均更新;`bun test` 全绿(无回归)。

- [ ] **Step 2: 写失败测试** — 覆盖:常见类型各一(enum 数组值精确)、integer→`z.number().int()`、`["string","null"]`→`.nullable()`、未知形状(`allOf`)→ 接受任意对象且不抛、非 object 顶层(空 schema)→ passthrough 空对象。示例主测试:

```ts
const schema = {
  type: 'object',
  properties: {
    q: { type: 'string' },
    n: { type: 'integer' },
    tags: { type: 'array', items: { type: 'string' } },
    mode: { enum: ['fast', 'slow'] },
    note: { type: ['string', 'null'] },
  },
  required: ['q'],
};
const parsed = jsonSchemaToZod(schema).safeParse({ q: 'x', n: 1, tags: ['a'], mode: 'fast', note: null });
expect(parsed.success).toBe(true);
```

- [ ] **Step 3: 运行确认失败** — Run: `bun test src/mcp/json-schema-zod.test.ts`;Expected: FAIL(模块不存在)。
- [ ] **Step 4: 实现 `jsonSchemaToZod`** — 递归下降一屏内;`$defs`/`allOf`/`oneOf`/`anyOf`/`not` 一律落 `z.unknown()`,不为它们写转换。
- [ ] **Step 5: 运行确认通过** — 同 Step 3,Expected: PASS。
- [ ] **Step 6: Commit** — `git add package.json bun.lock package-lock.json src/mcp/json-schema-zod.ts src/mcp/json-schema-zod.test.ts && git commit -m "feat: MCP json schema → zod converter + SDK dep"`

### Task 2: 配置规范化与三来源合并

**Files:**
- Create: `src/mcp/config.ts`
- Modify: `src/config.ts`(`TranscodeConfig` 增加一行:`mcpServers?: Record<string, unknown>;`,注释指向 mcp/config.ts)
- Test: `src/mcp/config.test.ts`

**Interfaces:**
- Consumes: `loadConfig()`(`src/config.ts`)、`contextAncestors`/`gitRootOf`(`src/agent/context-files.ts`,nearest→root)
- Produces(Task 4/6/7 依赖):

```ts
export type McpServerSpec =
  | { name: string; source: 'user' | 'project' | 'acp'; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; timeout?: number }
  | { name: string; source: 'user' | 'project' | 'acp'; transport: 'http'; url: string; headers?: Record<string, string>; timeout?: number };

/** Record<string, spec>(~/.transcode.json 的 mcpServers 或 .transcode/mcp.json 全文)→ 规范列表;坏的跳过并进 problems。 */
export function normalizeFileMcpServers(raw: unknown, source: 'user' | 'project'): { servers: McpServerSpec[]; problems: string[] };
/** ACP session/new|load 的数组元素:{name, command, args?, env?} | {name, url, headers?};无 name 或既无 command 又无 url → 跳过。 */
export function normalizeAcpMcpServers(raw: unknown[]): { servers: McpServerSpec[]; problems: string[] };
/** 用户级 = loadConfig().mcpServers;项目级 = contextAncestors 逐级找 .transcode/mcp.json,同名 server 深者优先。 */
export async function loadMcpSources(cwd: string): Promise<{ user: McpServerSpec[]; project: McpServerSpec[]; problems: string[] }>;
/** 合并:acp > project > user,按 name 整服务器覆盖;name 冲突不告警(设计即覆盖)。 */
export function mergeMcpSources(user: McpServerSpec[], project: McpServerSpec[], acp: McpServerSpec[]): McpServerSpec[];
```

- [ ] **Step 1: 写失败测试** — 覆盖:stdio/url 两种规范形态;缺 command/url、command 非字符串、server 名非法(空/含 `/`)→ problems + 跳过;ACP 元素 `{name, command}`、`{name, url}`、无 name → 各一行;merge 同名 ACP 覆盖 project、project 覆盖 user;`loadMcpSources` 用临时目录钉"最近一级 mcp.json 赢":tmp 下 `git init` 一个仓库、嵌套两层目录各放 `.transcode/mcp.json`(同名 server 不同 command),从深目录调用 → 深者赢。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/mcp/config.test.ts`;Expected: FAIL。
- [ ] **Step 3: 实现** — normalize 校验:server 名 `/^[a-zA-Z0-9_-]+$/`;stdio 必须非空 `command` 字符串;http 必须 `http(s)://` 可解析(`new URL`);`args`/`env`/`headers` 类型不符整 server 跳过;`timeout` 正数才收。
- [ ] **Step 4: 运行确认通过** — Expected: PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: MCP server config normalize + three-source merge"`(含 src/config.ts 一行)

### Task 3: truncateMiddle 共享 + MCP 工具包装

**Files:**
- Modify: `src/agent/tools/fs-utils.ts`(从 `bash.ts` 移入并导出 `truncateMiddle` 与三个常量,命名加注释"bash 与 MCP 共用预算")
- Modify: `src/agent/tools/bash.ts`(删本地定义,改 import;行为零变化)
- Create: `src/mcp/tools.ts`
- Test: `src/mcp/tools.test.ts`

**Interfaces:**
- Consumes: `jsonSchemaToZod`(Task 1)、`McpServerSpec`(Task 2)、SDK `Client`(类型 `McpClient = Client`,import 自 `@modelcontextprotocol/sdk/client/index.js`)
- Produces(Task 4 依赖):

```ts
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

/** 服务端工具定义的结构子集(不 import SDK 的 zod schema 类型)。 */
export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

/** `mcp__<server>__<tool>`;server 名或工具段含非法字符(`/`、空白、控制字符)→ undefined。 */
export function mcpToolName(server: string, tool: string): string | undefined;

export function wrapMcpTool(client: Client, spec: McpServerSpec, def: McpToolDef, opts: { isConnected: () => boolean }): AgentTool;
```

`wrapMcpTool` 行为(spec §二 + 裁定):name=`mcpToolName`,undefined 则调用方跳过(不在此抛);`description` 服务端原样(缺省 `MCP tool ${def.name}`);schema=`jsonSchemaToZod(def.inputSchema)`;`isMutating = annotations.readOnlyHint !== true`,`kind: 'other'`,readOnlyHint 时 `isReadOnly: () => true`;`title(input)` = `` `${spec.name}: ${def.name}` ``;`isEnabled: () => true`。`execute`:`isConnected()` 为 false → `{ ok: false, output: 'MCP server `<name>` is not connected' }`;否则 `client.callTool({ name: def.name, arguments: input }, undefined, { timeout: spec.timeout ?? 60_000 })`;`isError` 或抛错 → `ok:false` + 错误文本(超时/断连原文带 server 名);`content[]` 的 `text` 拼接、`image` → `images`(data/mimeType→mediaType),`resource`/`audio`/其余 → 单行摘要;文本合计过 `truncateMiddle`。

- [ ] **Step 1: 写失败测试** — 用 `InMemoryTransport.createLinkedPair()`(import 自 `@modelcontextprotocol/sdk/inMemory.js`)+ SDK `Server`(import 自 `.../server/index.js`,`setRequestHandler(CallToolRequestSchema, ...)`)起内存服务器。覆盖:`mcpToolName` 合法/非法表驱动;readOnlyHint=true → `isMutating false` 且 `isReadOnly()` true,无 hint → mutating;execute 正常文本返回;isError → ok:false;text+image 混合 content → output+images;40k 文本 → 截断标注出现且总长 ≤ 30k 预算;`isConnected: () => false` → not connected 文案;client.callTool reject → 错误文本 ok:false;短 timeout + 永不 resolve 的 handler → ok:false 超时文本。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/mcp/tools.test.ts src/agent/tools/bash.test.ts`;Expected: 新测试 FAIL,bash.test.ts PASS(移动前)。
- [ ] **Step 3: 实现** — 先做 truncateMiddle 搬移并跑 `bun test src/agent/tools/` 确认全绿,再写 wrapMcpTool。
- [ ] **Step 4: 运行确认通过** — 同 Step 2,Expected: 全 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: wrap MCP tools as AgentTool (truncation, images, timeout, read-only)"`

### Task 4: McpManager 连接管理

**Files:**
- Create: `src/mcp/manager.ts`
- Test: `src/mcp/manager.test.ts`

**Interfaces:**
- Consumes: `wrapMcpTool`/`mcpToolName`(Task 3)、`McpServerSpec`(Task 2)、SDK `Client`/`StdioClientTransport`/`StreamableHTTPClientTransport`/`InMemoryTransport`
- Produces(Task 6/7 依赖):

```ts
export type McpServerState = 'connecting' | 'connected' | 'failed' | 'disconnected';
export interface McpStatus {
  name: string; transport: 'stdio' | 'http'; source: 'user' | 'project' | 'acp';
  state: McpServerState; tools: string[]; error?: string;
}
export interface McpConnectOptions { connectTimeoutMs?: number } // 默认 10_000

export class McpManager {
  /** 并行连接全部服务器;永不 reject——失败记入状态。stdio 的 env:{...process.env, ...spec.env}(继承+覆盖);stderr 'pipe'。 */
  static async connect(servers: McpServerSpec[], opts?: McpConnectOptions): Promise<McpManager>;
  tools(): AgentTool[];      // 已注册工具;连接时先注册→之后不变
  statuses(): McpStatus[];
  problems(): string[];      // 名字卫生跳过/复合名冲突/连接失败的 stderr 级文案
  close(): Promise<void>;    // 逐个 client.close();close 后 isConnected() 全 false
}
export function setMcpManager(m: McpManager | undefined): void;
export function getMcpManager(): McpManager | undefined;
```

连接流程:每服务器 `new Client({ name: 'transcode', version: VERSION })`(VERSION 取 `src/version.ts`)+ 对应 transport → `connect()` 包一层超时;成功 `listTools()` → 逐个 `mcpToolName` 验名(wrapMcpTool 返回 null 语义由 manager 判断:`mcpToolName` undefined → problems + 跳过)、跨服务器复合名 Set 去重(先到先得,后者 problems)、`wrapMcpTool` 的 `isConnected` 闭包读该 server 的状态位。client `onclose` 回调把状态置 `disconnected`。状态从 connected 变 disconnected 后 **工具仍留在 tools()** (裁定②)。

- [ ] **Step 1: 写失败测试** — InMemoryTransport 为主:两服务器并行连接、tools() 汇总、statuses 状态与 toolCount;一个服务器 handler 挂起 + connectTimeoutMs 100 → state 'failed' 且 manager 不 reject;connect 成功后 `client.close()`(直接调服务器端 close)→ 状态 disconnected 但 tools() 仍含其工具、isConnected false;非法工具名(server 返回 `name: 'a/b'`)→ problems 一条、tools() 不含;两 server 撞复合名 → 先到先得 + problems;`setMcpManager`/`getMcpManager` 单例读写。一个 stdio 真实 spawn:fixture 脚本(SDK `Server` 起 stdio,tools 列表一个 echo)写到 `os.tmpdir()` 临时目录,`command: process.execPath, args: [fixturePath]` → connected 且 tools() 含 `mcp__<名>__echo`。**fixture 的 SDK import 用 `createRequire(import.meta.url).resolve('@modelcontextprotocol/sdk/server/index.js')` 解析出的绝对 file:// URL 以模板字符串注入**——ESM 从 tmp 无法裸解析仓库 node_modules。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/mcp/manager.test.ts`;Expected: FAIL。
- [ ] **Step 3: 实现** — 超时用 `Promise.race` + `setTimeout`(记得 unref 或 clearTimeout);InMemoryTransport 测试里 fixture server 的 `server.close()` 触发 client onclose。
- [ ] **Step 4: 运行确认通过** — Expected: PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: McpManager — parallel connect, status, name hygiene, singleton"`

### Task 5: 权限规则 `mcp__` 结构校验 + 尾部通配

**Files:**
- Modify: `src/agent/permission-rules.ts`(`PermissionRule` 增 `wildcard?: boolean`;`parseOne`/`ruleMatches` 各加一个分支)
- Test: `src/agent/permission-rules.test.ts`(已有文件追加)

**Interfaces:**
- Consumes: 现有 `parsePermissionRules`/`ruleMatches`/`evaluatePermission`(签名全部不变)
- Produces: `mcp__` 开头的规则在 `parseOne` 里**不查 toolNames 成员**(启动时静态表早于连接):剥掉至多一个尾部 `*`,余下部分匹配 `/^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_-]+)+$/`(`mcp__x` 单段无工具段不合法)→ 合法规则,`wildcard: hadStar`,`tool` 存剥星后的名字,`text` 保留原样含星;带 pattern(`mcp__x(y)`)→ invalid,reason 引导"用尾部通配,如 mcp__server*";`ruleMatches`:`rule.tool.startsWith('mcp__')` → `wildcard ? call.name.startsWith(rule.tool) : call.name === rule.tool`。session 规则(rememberAlways 默认分支)对 mcp 工具天然产出整工具规则,零改动。

- [ ] **Step 1: 写失败测试**(追加到现有测试文件的 describe) — 表驱动:`mcp__github__create_issue`(合法)、`mcp__github*`(合法+wildcard)、`mcp__github`(单段,invalid)、`mcp__x(y)`(invalid,reason 含"通配")、`mcp__bad name*`(invalid);`ruleMatches`:wildcard 规则匹配 `mcp__github__a`/`mcp__github__b` 不匹配 `mcp__gitlab__a`;exact 只匹配全名;拼错服务器 `mcp__nope*` 在 `parsePermissionRules` 结果中是合法规则**不在 invalid**;`evaluatePermission` deny 通配规则挡住 mutating 调用。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/agent/permission-rules.test.ts`;Expected: FAIL。
- [ ] **Step 3: 实现** — 只动 `parseOne` 开头(在 `toolNames.includes` 之前分流)与 `ruleMatches` 开头;`evaluatePermission`/`alwaysRule`/`commandAllowed` 不动。
- [ ] **Step 4: 运行确认通过** — Run: `bun test src/agent/permission-rules.test.ts src/permission-rules.integration.test.ts`;Expected: 全 PASS(存量规则行为零变化)。
- [ ] **Step 5: Commit** — `git commit -am "feat: mcp__ permission rules — structural validation + trailing wildcard"`

### Task 6: REPL 接线 + /mcp 命令

**Files:**
- Modify: `src/screens/REPL.tsx`(启动后台连接、每轮传 tools、注册单例;约三处)
- Modify: `src/commands.ts`(新增 `/mcp` 内置命令)
- Test: `src/commands.test.ts`(追加 /mcp;REPL 接线本身靠 Task 4 管理器测试 + typecheck + 存量测试护航)

**Interfaces:**
- Consumes: `McpManager`/`getMcpManager`(Task 4)、`loadMcpSources`/`mergeMcpSources`(Task 2)、`AGENT_TOOLS`(现有)
- Produces: REPL 每次 `runAgentLoop` 调用(REPL.tsx:841 区域)增一行 `tools: [...AGENT_TOOLS, ...(mcpRef.current?.tools() ?? [])]`;`useEffect`(挂载时,参照 invalidRulesWarning 那个 effect 的写法)异步执行 `loadMcpSources(process.cwd())` → `mergeMcpSources(user, project, [])` → `McpManager.connect(merged)`(默认 10s)→ 成功 `mcpRef.current = mgr; setMcpManager(mgr)`、`problems()` 有则 `addHistory` 警告行;失败 catch 同样只加历史行,永不抛。

`/mcp` 命令(spec §五):`name: 'mcp'`,`description: 'List MCP servers, tools and status'`;execute 无参数时:`getMcpManager()` 为 undefined → `'未配置 MCP 服务器。在 ~/.transcode.json 或 .transcode/mcp.json 里加 mcpServers。'`;有 → 逐行 `name(来源·类型): 状态(工具数) — 错误/原因`,下行缩进列工具名;problems 附加在末尾。不实现子命令(v1)。

- [ ] **Step 1: 写失败测试**(`src/commands.test.ts` 追加;参照现有内置命令测试的断言风格) — 无 manager → 提示语含 `~/.transcode.json`;有 manager(setMcpManager 注入内存服务器构成的实例,测试后清掉)→ 输出含 server 名、`connected`、工具名;failed 服务器行含 error 文本。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/commands.test.ts`;Expected: FAIL。
- [ ] **Step 3: 实现** — commands.ts 的 `/mcp` + REPL.tsx 三处接线;REPL 不新增 useEffect 之外的机制。
- [ ] **Step 4: 运行确认通过** — Run: `bun test src/commands.test.ts src/mcp/ && bun run typecheck`;Expected: 全 PASS,typecheck 零错。
- [ ] **Step 5: Commit** — `git commit -am "feat: REPL wires MCP tools per prompt; /mcp lists servers"`

### Task 7: ACP 接线 + 能力位 + 文档

**Files:**
- Modify: `src/acp/server.ts`(createSession、session/load、initialize 能力位、删 "ignoring" stderr)
- Modify: `src/acp/session.ts`(AcpSession 增 `private mcp?: McpManager` + `connectMcp` + prompt 传 tools)
- Modify: `docs/ACP.md`、`README.md`(mcpServers 配置段:三来源、格式、env 继承语义、权限规则写法)
- Test: `src/acp/server.test.ts`(追加;现有 ACP 测试模式为协议级 mock)

**Interfaces:**
- Consumes: `McpManager`/`normalizeAcpMcpServers`/`loadMcpSources`/`mergeMcpSources`(Task 2/4)
- Produces:
  - `initialize` 的 `mcpCapabilities` 由 `{ http: false, sse: false }` 改 `{ http: true, sse: false }`(server.ts:104)。
  - `createSession`:删 server.ts:227-231 的 ignoring 块;改为 `const acp = normalizeAcpMcpServers(params.mcpServers ?? [])`,`const { user, project } = await loadMcpSources(cwd)`,`const merged = mergeMcpSources(user, project, acp.servers)`,`await session.connectMcp(merged, { connectTimeoutMs: 5_000 })`(在 `sessionNewResult` 前);`problems` 与 failed 状态各打一行 stderr(`[transcode] mcp <name>: <原因>`)。
  - `session/load`/`session/resume`(server.ts:127):`params.mcpServers` 是数组时经 `normalizeAcpMcpServers` 与文件来源合并,`await session.connectMcp(merged, { connectTimeoutMs: 5_000 })`;没有 → 仅文件来源(裁定④:store 格式不动)。
  - `AcpSession.prompt`(session.ts:285 区域)的 `runAgentLoop` 增 `tools: [...AGENT_TOOLS, ...(this.mcp?.tools() ?? [])]`;`connectMcp(servers, opts?)` 即 `this.mcp = await McpManager.connect(...)` 一行薄壳。

- [ ] **Step 1: 写失败测试**(`src/acp/server.test.ts` 追加,参照现有 createSession/prompt 测试的 fake host 模式) — session/new 带 mcpServers(stdio 指向 tmp fixture,Task 4 同款)→ 响应后 prompt 走工具表且 stderr 不含 "ignoring";initialize 响应 `mcpCapabilities.http === true`;session/load 不带 mcpServers → 会话可恢复、prompt 不抛、工具表无 MCP 工具(裁定④);`mcpServers` 含坏元素 → session/new 仍成功,stderr 有跳过原因。
- [ ] **Step 2: 运行确认失败** — Run: `bun test src/acp/`;Expected: 追加用例 FAIL,存量 PASS。
- [ ] **Step 3: 实现** — 按上述四处落点改;docs 两处:AcpMCP.md(ACP.md)mcpServers 段从"被忽略"改为受支持(写明 load 也收、5s 超时、失败跳过),README 加 `mcpServers` 配置段(三来源、stdio/http 格式、env 默认继承进程环境+配置覆盖的含义、`mcp__` 权限规则示例两条:整工具与尾部通配)。
- [ ] **Step 4: 运行确认通过** — Run: `bun test src/acp/ src/mcp/ && bun run typecheck`;Expected: 全 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: ACP session MCP support — capabilities, connect, load params; docs"`

---

## 完成核对(映射 spec 验收)

- spec §二形态/§三合并 → Task 1-3;§四权限 → Task 5;§五 REPL → Task 6;§六 ACP → Task 7;§一生命周期与失败矩阵 → Task 3/4(矩阵三态)+ Task 7(load)。
- 验收口径逐条:stdio 服务器全链路(ask/总是允许/只读)在 Task 3+4+5 的组合测试与 Task 7 ACP 用例覆盖;deny/allow 规则 Task 5;来源覆盖 Task 2;failed 服务器 Task 4;截断 Task 3;恢复会话 Task 7;`mcp__` 规则不误报 Task 5。
- 收尾:`bun test` 全量 + `bun run typecheck` + `bun run build`(prepublishOnly 同款)通过后进审查轮(按 [[feature-workflow-and-review-gate]] 流程)。
