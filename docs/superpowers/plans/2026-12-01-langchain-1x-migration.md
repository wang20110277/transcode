# LangChain 1.x 迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 transcode 从 @langchain 0.3/0.4 + openai 4 + zod 3 迁到 @langchain 1.x + openai 7 + zod 4,根除启动时的 punycode DEP0040 告警,行为零变化。

**Architecture:** 特征测试先行 — 升级前先用 wire 级测试钉住当前正确行为(出站参数字符串化、MCP schema 往返、usage 洪水过滤、多轮工具冒烟),然后一次性升级依赖并清算编译错,特征测试原样通过即为迁移证明。

**Tech Stack:** TypeScript (ESM)、bun(build/test)、@langchain/core+openai+anthropic 1.x、zod 4、@modelcontextprotocol/sdk 1.32(不动)。

**Spec:** `docs/superpowers/specs/2026-12-01-langchain-1x-migration-design.md`(本 plan 从 spec 出发,执行者两个都读)

## Global Constraints

- Node >= 20 下限不动;openai@7、@anthropic-ai/sdk、三个 @langchain 包的 engines 声明若抬升 Node 下限 → 停下回 spec 决策
- `@modelcontextprotocol/sdk` 留在 `^1`,不升不降
- openai-compat.test.ts 现有断言不允许语义弱化(允许加测试、调整 import)
- 不改用户可见行为、不做顺手重构、不采用 LangChain 1.x 新特性
- 版本目标(package.json):`@langchain/core ^1.5.1`、`@langchain/openai ^1.8.5`、`@langchain/anthropic ^1.6.6`、`zod ^4.6.6`
- 验收口径:model:check 按"glmc 真实跑通 + 留存输出"计,不以 exit 0 计

## Review Focus

1. **GLM 1210**:assistant 历史 tool_calls 若以对象 arguments 出站,第二轮起被网关拒绝 → wire 必须是 JSON 字符串(Task 1 测试钉住)
2. **无 role SSE 流**:GLM 偶发 delta 无 role,tool_calls 增量被吞成空响应(既有测试 openai-compat.test.ts:167 已覆盖,迁移中必须保持绿)
3. **MCP 派生 schema 往返**:jsonSchemaToZod 输出经 bindTools 上线,1.x 换了 zod→JSON-Schema 转换器后 parameters 形状不能变形(Task 2)
4. **usage-per-chunk 网关**:core 1.x 若改合并告警文案,过滤静默失效 → TUI 每 token 三行噪音(Task 3 加固为零告警断言)
5. **Node 20 全局安装用户**:依赖抬 engines 或发不可解析语法 → 装不上(Task 6 核对)

---

### Task 1: 出站 wire 特征测试 — assistant 历史 arguments 必须字符串出站

**Files:**
- Modify: `src/provider/openai-compat.test.ts`(文件末尾加 describe)

**Interfaces:**
- Consumes: `toolCallArgsSafeFetch`(src/provider/openai-compat.ts:130,已存在)、`ChatOpenAI`、`AIMessage`/`HumanMessage`
- Produces: 测试 `出站 assistant 历史 tool_calls arguments 是 JSON 字符(wire 级)`,Task 5 迁移后必须原样通过

- [ ] **Step 1: 写测试(在既有 `glm 无 role 流回归` describe 之后加)**

```ts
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
        modelName: 'm', openAIApiKey: 'test-key', temperature: 0,
        configuration: { baseURL: `http://localhost:${server.port}/v1`, fetch: toolCallArgsSafeFetch },
      });
      const history = [
        new HumanMessage('list files'),
        new AIMessage({ content: '', tool_calls: [
          { id: 'c1', name: 'glob', args: { pattern: 'src/**/*.ts' } },  // 对象 args = 0.x 原样出站的形态
        ] }),
        new HumanMessage('continue'),
      ];
      for await (const _ of await model.stream(history)) { /* 排空 */ }
      const args = captured.messages[1].tool_calls[0].function.arguments;
      expect(typeof args).toBe('string');                       // wire 断言,版本无关
      expect(JSON.parse(args)).toEqual({ pattern: 'src/**/*.ts' });
    } finally {
      await server.stop();
    }
  });
});
```

- [ ] **Step 2: 跑测试确认通过(0.x 上特征已成立)**

Run: `bun test src/provider/openai-compat.test.ts`
Expected: 全部 PASS(新测试证明 safeFetch 改写真实生效)

- [ ] **Step 3: Commit**

```bash
git add src/provider/openai-compat.test.ts
git commit -m "test: wire 级钉住 assistant 历史 tool_calls arguments 字符串出站"
```

---

### Task 2: MCP 派生 schema 的出站 wire 测试

**Files:**
- Modify: `src/mcp/tools.test.ts`(加 describe;先读该文件沿用其 import 惯例)

**Interfaces:**
- Consumes: `jsonSchemaToZod`(src/mcp/json-schema-zod.ts)、`bindableTools`(src/agent/tools/index.ts:56,真实绑定路径)、`AgentTool`(src/agent/tools/types.ts:49)、`ChatOpenAI`
- Produces: 测试 `MCP 派生 schema → bindTools → 出站 parameters 形状正确`,Task 5 迁移后必须原样通过

- [ ] **Step 1: 写测试**

构造一个 McpToolDef 风格的 JSON Schema(`{ type: 'object', properties: { pattern: { type: 'string', description: 'glob' }, limit: { type: 'number' } }, required: ['pattern'] }`),经 `jsonSchemaToZod` 得 schema,组一个最小 AgentTool(name `mcp__srv__search`,execute 返回 `''`),走 `bindableTools([tool])` 得到的 StructuredToolInterface 传给 `ChatOpenAI.bindTools`。Bun.serve 捕获请求体,返回最小 SSE(同 Task 1 形态)。断言:

```ts
const fn = captured.tools[0].function;
expect(fn.name).toBe('mcp__srv__search');
expect(fn.parameters.properties.pattern.type).toBe('string');
expect(fn.parameters.properties.limit.type).toBe('number');
expect(fn.parameters.required).toEqual(['pattern']);
```

- [ ] **Step 2: 跑测试确认通过(0.x 走 zod-to-json-schema 路径)**

Run: `bun test src/mcp/tools.test.ts`
Expected: 全部 PASS

- [ ] **Step 3: Commit**

```bash
git add src/mcp/tools.test.ts
git commit -m "test: MCP 派生 schema 经 bindTools 的出站 parameters wire 断言"
```

---

### Task 3: library-noise 测试加固为版本无关断言

**Files:**
- Modify: `src/provider/library-noise.test.ts:122-127`

**Interfaces:**
- Consumes: 既有 `streamAndCapture()`(合成 usage-per-chunk 网关 + 真实客户端,已存在)
- Produces: 零告警断言;Task 5 里若变红 → 更新 `CHUNK_MERGE_NOISE`(library-noise.ts:13)至 1.x 新文案

- [ ] **Step 1: 改断言**

第三个测试 `a gateway reporting usage on every streamed chunk no longer floods the console` 中,把

```ts
expect(warnings.filter(line => line.includes(NOISE))).toEqual([]);
```

改为

```ts
expect(warnings).toEqual([]); // 文案无关:该场景下库不应产生任何告警;
                             // 1.x 改文案/改行为都会在此暴露,而非静默漏过
```

- [ ] **Step 2: 跑测试确认 0.x 上仍绿**

Run: `bun test src/provider/library-noise.test.ts`
Expected: 全部 PASS

- [ ] **Step 3: Commit**

```bash
git add src/provider/library-noise.test.ts
git commit -m "test: library-noise 断言改为零告警,不依赖 0.x 告警文案"
```

---

### Task 4: model-check 扩展两阶段(验收载体)

**Files:**
- Modify: `scripts/model-check.ts`

**Interfaces:**
- Consumes: `createModel`/`resolveModel`(已有)、`tool` from `@langchain/core/tools`、`z` from `zod`、`AIMessage`/`HumanMessage`/`ToolMessage` from `@langchain/core/messages`
- Produces: 两阶段脚本 — 阶段 1 文本流(现状),阶段 2 多轮工具调用;任一阶段失败 exit 1

- [ ] **Step 1: 加阶段 2(echo 工具轮)**

阶段 1(现有文本流)不动。之后加:

```ts
// Phase 2: 多轮工具调用 — 第二轮请求携带 assistant tool_calls 历史,
// 是 GLM 1210(参数字符串化)与无 role 流两个修复的真实网关证明。
const echo = tool(
  async ({ value }) => `echo:${String(value)}`,
  { name: 'echo', description: 'Echo the value back verbatim.',
    schema: z.object({ value: z.string().describe('text to echo') }) },
);
```

流程:`const bound = provider.model.bindTools([echo])` → `bound.invoke('Call the echo tool with value "ping".')` → 取 `first.tool_calls?.[0]`(无则打印 FAIL 并 exit 1)→ `echo.invoke(call.args)` 得结果 → `bound.invoke([ HumanMessage(原 prompt), first, new ToolMessage({ tool_call_id: call.id, content: 结果 }) ])` → 打印 `tool_call:`(name/args)与 `final:`(最终文本,空则 FAIL exit 1)。每阶段打印 `phase1: PASS/FAIL`、`phase2: PASS/FAIL`。

- [ ] **Step 2: typecheck**

Run: `bun run typecheck`
Expected: 干净(scripts/ 在 tsconfig 覆盖内;若不在,以 `bun build --target=node scripts/model-check.ts --packages=external --outfile /dev/null` 代替)

- [ ] **Step 3: 真实网关跑一次(0.x 基线,留存输出)**

Run: `bun run model:check glmc`(npm script 会转发参数;或你惯用的 spec)
Expected: 两阶段 PASS;输出贴进提交后的任务记录(这是迁移前后对比的基线)

- [ ] **Step 4: Commit**

```bash
git add scripts/model-check.ts
git commit -m "feat(scripts): model-check 两阶段 — 文本轮 + 多轮工具调用轮"
```

---

### Task 5: 依赖升级 + 编译清算(迁移核心)

**Files:**
- Modify: `package.json`(dependencies 四行)
- Modify: `bun.lock`(bun install 产物)
- Modify: 编译错清单指向的所有文件(预期:src/provider/provider.ts、src/agent/tools/index.ts、src/agent/tools/types.ts、src/mcp/json-schema-zod.ts、messages 相关 import、src/provider/library-noise.ts)

**Interfaces:**
- Consumes: Task 1-3 的特征测试(不许改)、既有全部测试
- Produces: 1.x 下 tsc 干净 + `bun test` 全绿 + 无 DEP0040 的依赖树

- [ ] **Step 1: 改版本 + 安装**

package.json dependencies 改为:`"@langchain/anthropic": "^1.6.6"`、`"@langchain/core": "^1.5.1"`、`"@langchain/openai": "^1.8.5"`、`"zod": "^4.6.6"`;其余不动。`bun install`。

- [ ] **Step 2: engines 核对(Node >= 20 约束)**

Run: `for p in openai @anthropic-ai/sdk @langchain/core @langchain/openai @langchain/anthropic; do node -p "JSON.stringify(require('./node_modules/$p/package.json').engines ?? 'none') + ' $p'"; done`
Expected: 每行 none 或 node 下限 <= 20。任何 "> 20" → 停,回 spec 决策点。

- [ ] **Step 3: DEP0040 即时验证(迁移目的)**

Run: `node --trace-deprecation -e "import('openai').then(() => console.log('imported'))"`
Expected: 无 DEP0040,打印 imported

- [ ] **Step 4: 全量编译错清单并按域清算**

Run: `bun run typecheck`
按域修(顺序:provider → tools → messages → mcp):

- provider.ts `buildChatModel`:ChatOpenAI/ChatAnthropic 的选项名以 1.x 类型为准(`configuration.fetch` 是否仍在类型里是关键 — 在,则零改动;被移除,则在 Step 6 应对)
- `StructuredToolInterface`(/tools)、`ZodObject<ZodRawShape>` 与 `ZodTypeAny`(→ `z.ZodType` 等 zod 4 等价物)、`@langchain/core/messages` 子路径 import
- 只修编译与类型等价,**不顺手重构、不改行为**

- [ ] **Step 5: 全量测试**

Run: `bun test`
Expected: 全绿。特征测试(Task 1-3)必须**不改一字**通过 — 这是迁移证明。分支处置:

- Task 1 红 + 服务端捕获到对象 arguments → openai v7 以 `Request` 形态调 fetch,改写静默失效 → 扩展 `toolCallArgsSafeFetch` 防御 Request 输入(读 body → 改写 → 重建 Request),补一行测试注释
- Task 3 红(捕获到新告警)→ 把 `CHUNK_MERGE_NOISE`(library-noise.ts:13)更新为 1.x 实际文案,测试里同步
- 既有 glm 无 role 流测试(openai-compat.test.ts:167)红 → 1.x converter 行为变化,以"wire 进、chunk 出"的等价语义修测试断言方式,**不得删除覆盖**

- [ ] **Step 6: ChatAnthropic top_k/top_p 复核**

读 1.x `@langchain/anthropic` 源码确认默认值是否仍 -1 且仍逐请求转发;`invocationKwargs: { top_k: undefined, top_p: undefined }` 的压制语义保持。1.x 若已不再默认转发,保留该行(无害)并在行旁注释更新一句结论。

- [ ] **Step 7: typecheck + build 双干净**

Run: `bun run typecheck && bun run build`
Expected: 都干净

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat!: migrate to @langchain 1.x + openai 7 + zod 4 — kills punycode DEP0040"
```

---

### Task 6: 构建、冒烟与收尾

**Files:**
- Modify: `CHANGELOG.md`(新版本条目)

**Interfaces:**
- Consumes: Task 4 的两阶段 model-check、验收口径(glmc 真实输出留存)
- Produces: 发版就绪状态(reviewer 门禁属流程,不在本 plan 内)

- [ ] **Step 1: CLI 级 DEP0040 验证**

Run: `node --trace-deprecation dist/cli.js --help`
Expected: 无 DEP0040(Node 22 上)

- [ ] **Step 2: Node 20 可加载**

Run: `source ~/.nvm/nvm.sh && nvm exec 20 node dist/cli.js --version`(nvm 无 20 则 `nvm install 20` 后重试)
Expected: 打印版本号、无语法/加载错误。做不到(无 nvm/无 20)→ 记录"engines 已核对、运行时未验"并继续,不算失败。

- [ ] **Step 3: mock ACP 冒烟**

Run: `bun run test:acp`
Expected: 通过

- [ ] **Step 4: 真实网关两阶段冒烟(验收 #3,留存输出)**

Run: `bun run model:check glmc`(spec 同 Task 4 Step 3 基线)
Expected: 两阶段 PASS,输出留存进任务记录;与 0.x 基线对照。失败即阻断,不允许带病过审。

- [ ] **Step 5: 真实 ACP 冒烟(有凭据则跑)**

Run: `bun run test:acp:real`
Expected: 通过;无 ANTHROPIC 凭据 → 明示 skipped,不阻塞。

- [ ] **Step 6: CHANGELOG + Commit**

CHANGELOG 加未发布条目:迁移内容一句、根除 DEP0040 一句、GLM 修复存活验证一句。

```bash
git add CHANGELOG.md
git commit -m "docs: changelog — langchain 1.x migration"
```

之后走审查门禁(reviewer 通过才发版,版本号惯例按仓库现行)。
