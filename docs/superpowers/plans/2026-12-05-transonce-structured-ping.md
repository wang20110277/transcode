# TransOnce 结构化输出与 ping/心跳 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ACP `session/prompt` 支持逐次 `outputSchema`(agent 循环照常,`end_turn` 收尾校验 + 一次 `tools: []` 修复重问 + 单 chunk 交付),新增 `ping` 扩展方法(并发应答 + 轮内进度)。

**Architecture:** 校验/引导/修复文案收进新文件 `src/acp/structured-output.ts`(纯函数);`AcpSession.prompt` 负责接线(系统段注入、text 事件过滤、收尾校验、修复轮、单 chunk 交付);`ping` 走 server switch + `AcpSession.liveProgress()`(onEvent 流派生的活内存计数)。transport 逐行派发已保证并发,不动。

**Tech Stack:** TypeScript + bun(test/typecheck),zod(经既有 `jsonSchemaToZod`),零新依赖。

**Spec:** `docs/superpowers/specs/2026-12-05-transonce-structured-output-ping-design.md`

## Global Constraints

- 无 schema 的 `session/prompt` 行为与现状逐字节一致(含流式)——回归钉。
- 校验仅 `stopReason === 'end_turn'`;其余收尾不校验不修复,末条 AI 文本原样作一个 chunk,stopReason 即失败信号。
- 流式契约:schema 轮次 `agent_message_chunk` 不随流转发;宿主本轮**恰好一个**该类更新 = 最终 JSON(修复场景只发修复后那段)。`agent_thought_chunk`/工具/权限类更新照发。
- 围栏归一化仅一种:剥首尾 \`\`\`json 围栏再 parse。
- 修复轮:`tools: []`、同一 `messages` 数组、events 入会话账;schema 随修复 HumanMessage 留史。
- 精确文案:
  - server 拒参 stderr:`error: invalid outputSchema`
  - 修复失败 stderr:`error: model output failed schema validation`
  - 系统段(schemaSystemSection 尾部附 schema 的 JSON.stringify):`## 结构化输出\n本提示词附带输出 schema。完成全部工具调用后,你的最终回复必须是只包含一个符合以下 JSON Schema 的 JSON 值,不要解释,不要代码围栏:\n`
  - 修复 HumanMessage:`上方的最终回复未通过输出 schema 校验:\n<error>\n请只回复修正后的 JSON(符合原 schema),不要解释,不要调用工具。原 schema:\n<schemaJSON>`
- mock 夹具契约(prompt 文本标记驱动):`MOCK_SCHEMA_OK` → 回围栏包裹的合法 JSON;`MOCK_SCHEMA_BAD_TWICE` → 恒回围栏坏 JSON;`MOCK_SCHEMA_FENCE_FIRST` → 常规回围栏坏 JSON,当末条 human 消息含"未通过输出 schema 校验"时回纯文本合法 JSON。
- ping 无 capability 广告(沿 `agent/models` 先例);不做 REPL/`transcode run` 面。
- 测试 bun:test,每任务 RED→GREEN,提交信息中文 + `feat(acp)`/`test(acp)`/`docs:` 前缀,尾行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`;每任务收尾 `bun run typecheck`。

## Review Focus

- 首答即围栏包裹的合法 JSON → 剥围栏过校验、零修复、恰好一个 chunk → Task 3 夹具 MOCK_SCHEMA_OK 钉。
- schema 轮中途 cancel → 不校验不修复、busy 复位、末条文本一个 chunk → Task 3(cancel 用例)。
- 修复轮历史落盘形态:无效尝试 + 修复 Human + 修复后 AI 都在 `messages`(session/load 可回放)→ Task 3 断言 messages 序列。
- ping 的 toolCalls/lastTool 是**本轮**计数(逐轮复位,非会话累计)→ Task 4 两轮连发断言。
- mock 无 usage 事件时 ping 的 tokens 缺省不崩(如实省略)→ Task 4 断言字段缺省。

---

### Task 1: outputSchema 参数面(server)

**Files:**
- Modify: `src/acp/protocol.ts:46-49`(AcpPromptParams)
- Modify: `src/acp/server.ts:147-156`(session/prompt case)
- Test: `src/acp/server.test.ts`

**Interfaces:**
- Produces: `AcpPromptParams.outputSchema?: unknown`;server 校验后以普通对象传入 `session.prompt`(Task 3 消费 `params.outputSchema`)。

- [ ] **Step 1: RED** — 三用例:`outputSchema` 为数组 / 为字符串 → RpcError `invalidParams` 且 stderr 含 `error: invalid outputSchema`,轮次不启动(busy 未置);缺省 → 行为同现状(不抛)。沿 session/new 模型校验的显式 stderr 先例(server.ts:234-239 一带)。
- [ ] **Step 2: 跑测确认失败** — `bun test src/acp/server.test.ts` · FAIL(现状未知参数被忽略)
- [ ] **Step 3: 实现** — protocol 加字段;server case 内 `typeof outputSchema === 'object' && outputSchema !== null && !Array.isArray(outputSchema)` 否则 `process.stderr.write('error: invalid outputSchema\n')` + throw RpcError(invalidParams);合法则随 params 传递
- [ ] **Step 4: GREEN + typecheck**
- [ ] **Step 5: Commit** — `feat(acp): session/prompt 收 outputSchema 参数,非法普通对象外拒参`

### Task 2: 结构化输出纯函数

**Files:**
- Create: `src/acp/structured-output.ts`
- Test: `src/acp/structured-output.test.ts`

**Interfaces:**
- Consumes: `jsonSchemaToZod`(src/mcp/json-schema-zod.ts:15)。
- Produces(Task 3/夹具依赖):

```ts
export function stripJsonFences(text: string): string;
export function validateStructuredOutput(
  text: string,
  schema: object,
): { ok: true; value: unknown } | { ok: false; error: string };
export function schemaSystemSection(schema: object): string; // 精确文案见 Global Constraints
export function repairHumanMessage(error: string, schema: object): string; // 同上
```

- [ ] **Step 1: RED** — 用例:剥 ```json 围栏(前后空白容忍);无围栏原样;仅剥首尾一对(中段围栏不动)。校验:合法 JSON+合 schema → ok+value;围栏包裹的合法 → ok;JSON 语法坏 → ok:false 且 error 含解析错误;类型不符(zod)→ ok:false 含 zod 首条 issue;schema 宽容形状(unknown 字段)空过。文案两函数按 Global Constraints 逐字断言(含 schema 的 JSON.stringify 嵌入)。
- [ ] **Step 2: 确认失败** — `bun test src/acp/structured-output.test.ts` · FAIL(模块不存在)
- [ ] **Step 3: 实现** — stripJsonFences 正则 `^```(?:json)?\s*([\s\S]*?)\s*```$`;validate = strip → JSON.parse → `jsonSchemaToZod(schema).safeParse`(转换器从不抛,未知形状空过——注释声明该宽容度沿 MCP 口径)
- [ ] **Step 4: GREEN + typecheck**
- [ ] **Step 5: Commit** — `feat(acp): 结构化输出纯函数——围栏剥离/校验/引导与修复文案`

### Task 3: session 集成(流式契约 + 校验 + 修复 + 交付)

**Files:**
- Modify: `src/acp/session.ts`(prompt、forwardEvent、字段)
- Modify: `src/agent/loop.ts` mock 段(runMockTurn 夹具,`MOCK_SCHEMA_*` 契约见 Global Constraints)
- Test: `src/acp/session.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `params.outputSchema`;Task 2 全部导出;`runAgentLoop`(tools 空数组不 bindTools,loop.ts:412-415)。
- Produces: 无新导出(行为);`this.messages` 在修复场景含[无效 AI,修复 Human,修复后 AI]。

- [ ] **Step 1: RED — mock 夹具先落**(runMockTurn 识别 prompt 标记与"未通过输出 schema 校验"修复标记,三档回复见 Global Constraints;夹具自身用直接断言钉一档防回归)
- [ ] **Step 2: RED — session 五用例**(TRANSCODE_MOCK=1 harness):
  1. MOCK_SCHEMA_OK:宿主恰收一个 agent_message_chunk(围栏内 JSON 文本),thought/tool 更新照发,stopReason end_turn;
  2. MOCK_SCHEMA_FENCE_FIRST:先收零个文本 chunk,修复后恰一个(纯 JSON);messages 终态三段式;stopReason end_turn;
  3. MOCK_SCHEMA_BAD_TWICE:一个 chunk(错误文本路径既有行为),stopReason refusal,stderr 含 `error: model output failed schema validation`;
  4. cancel(signal abort):不校验不修复,末条文本一个 chunk,busy 复位;
  5. 无 schema 回归:文本 chunk 随流多个,与现状一致。
- [ ] **Step 3: 跑测确认失败** — `bun test src/acp/session.test.ts` · FAIL
- [ ] **Step 4: 实现** — prompt():`this.turnSchema`(含则)置位 + `turnStartedAt = Date.now()`;systemPrompt 尾接 `schemaSystemSection`;forwardEvent:`turnSchema` 活跃时 `event.type === 'text'` 直接 return(其余照旧,max_turns 通知同理被拦,由收尾统一交付);loop 返回后:非 end_turn → 取末条 AI 文本作单 chunk,清态;end_turn → `validateStructuredOutput`,失败则 push `HumanMessage(repairHumanMessage(...))` 再跑 `runAgentLoop`(同参但 `tools: []`、events 累加 `this.events`)再验;终态合法 → 单 chunk 发最终 AI 文本;仍失败 → 既有 refusal 模板(stderr 行 + AIMessage + chunk);finally 清 `turnSchema`/busy(既有)
- [ ] **Step 5: GREEN + typecheck + 全量** — `bun test && bun run typecheck`
- [ ] **Step 6: Commit** — `feat(acp): schema 轮收尾校验与单 chunk 交付;mock 夹具三档`

### Task 4: ping 方法与轮内进度

**Files:**
- Modify: `src/acp/server.ts`(handleRequest 增 case)
- Modify: `src/acp/session.ts`(liveProgress + 计数字段)
- Test: `src/acp/server.test.ts`

**Interfaces:**
- Consumes: Task 3 的 `turnStartedAt`;onEvent 流(usage/toolCall 事件)。
- Produces: `AcpSession.liveProgress(): { busy: boolean; elapsedMs?: number; toolCalls?: number; lastTool?: string; tokens?: { in: number; out: number } }`;server `ping` → 首个 busy 会话的 liveProgress,无忙会话 `{ busy: false }`。

- [ ] **Step 1: RED** — 三用例:空闲 `{busy:false}`(无进度字段);prompt 进行中(未应答前)发 ping → ping 应答**先于** prompt 应答到达,`busy:true`、`elapsedMs >= 0`、`toolCalls/lastTool` 与 mock 轮工具一致、无 usage 事件时 `tokens` 缺省;两轮连发后第二问 ping → toolCalls 为本轮计数(复位验证)
- [ ] **Step 2: 跑测确认失败** — FAIL(方法不存在,methodNotFound)
- [ ] **Step 3: 实现** — session:prompt() 置 `turnStartedAt`,onEvent 内 usage 累加 `turnTokens`、toolCall 置 `turnToolCalls++/turnLastTool`,轮起复位;liveProgress 按接口拼装(进度字段仅忙时出现);server:case 'ping' 遍历 sessions 找 busy(取最近置忙者),无则 `{ busy: false }`
- [ ] **Step 4: GREEN + typecheck**
- [ ] **Step 5: Commit** — `feat(acp): ping 扩展方法——并发应答与轮内进度字段`

### Task 5: ACP.md 文档

**Files:**
- Modify: `docs/ACP.md`

**Interfaces:** 无。

- [ ] **Step 1: 撰写** — `session/prompt` 参数表加 `outputSchema`(支持子集与宽容度、end_turn 门控、单 chunk 流式契约标**行为变更**、修复一次边界、非 end_turn 语义);扩展方法节加 `ping`(应答形状、进度字段口径、多会话边角、无 capability 广告)
- [ ] **Step 2: 校对** — 与 spec 验收口径逐条对照
- [ ] **Step 3: Commit** — `docs: ACP.md 契约——outputSchema 与 ping`

---

## Self-Review 记录

1. **Spec 覆盖**:参数校验→T1;引导/围栏/校验/文案→T2;流式契约/修复/交付/夹具→T3;ping 并发+进度+复位→T4;文档披露→T5。CHANGELOG 随发版(spec §3)。无缺口。
2. **步进扫描**:文案逐字钉在 Global Constraints;夹具三档契约钉死;实现步骤给签名+落点不给函数体。
3. **类型一致**:`validateStructuredOutput` 返回判别式、`liveProgress` 形状在 T2/T3/T4 间一致;`turnSchema/turnStartedAt` 于 T3 产 T4 用。
4. **Review Focus 五条**分别回钉 T3(三条)/T4(两条)。
5. **比例**:spec 60 行,plan 5 任务;唯一代码块是接口签名。
