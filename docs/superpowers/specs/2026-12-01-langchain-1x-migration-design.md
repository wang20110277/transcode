# LangChain 1.x 迁移设计(根除 punycode DEP0040 告警)

日期:2026-12-01
状态:已批准方案,待 builder 预审

## 背景与动机

Node 21+ 弃用内置 `punycode` 模块(DEP0040)。`transcode` 每次启动都在
stderr 打一行告警,根因链:

```
@langchain/openai 0.4(锁 openai ^4.87.3)
 → openai@4 import 时无条件加载 node-fetch@2 兜底
  → whatwg-url@5 → 内置 punycode → DEP0040
```

`openai@5+` 改用原生 fetch、零依赖,告警自然消失。但 `@langchain/openai`
0.x 线全部锁 `openai ^4.87.3`,必须升到 `@langchain/openai 1.x`(带
`openai ^7`),而这要求 `@langchain/core 1.x`(硬依赖 `zod ^4.6.6`)与
`@langchain/anthropic 1.x`(共享 core)。因此本次迁移是一次同位的全家升级。

## 目标

- `transcode` 启动(含 `--help`、REPL、ACP)不再出现 DEP0040 告警
- LangChain 三包 + zod 升至 1.x / v4 线,现有行为不变
- GLM 两个网关修复(工具参数字符串出站、SSE role 注入)在迁移后继续生效
- `bun test`、`tsc --noEmit`、真实网关冒烟全部通过

## 非目标

- 不借机重构 provider 层、不新增功能、不改用户可见行为
- 不动 `@modelcontextprotocol/sdk`(1.32.2 已支持 `zod ^3.25 || ^4`)
- 不追求 LangChain 1.x 新特性的采用(如新 agent API),只求等价迁移

## 版本矩阵

| 依赖 | 现版 | 目标 | 备注 |
|------|------|------|------|
| `@langchain/core` | ^0.3 | ^1.5.1 | 迁移锚点,硬要求 zod ^4.6.6 |
| `@langchain/openai` | ^0.4 | ^1.8.5 | 传递带入 openai ^7.47(零依赖) |
| `@langchain/anthropic` | ^0.3 | ^1.6.6 | 传递带入 @anthropic-ai/sdk ^0.103 |
| `zod` | ^3.25.0 | ^4(≥4.6.6) | 项目内 18 文件,API 面标准 |
| `@modelcontextprotocol/sdk` | ^1 | 不动 | 1.32.2 已装,声明 `zod ^3.25‖^4` |

注:`zod-to-json-schema` 不会离开依赖树 — MCP SDK 1.32.2 自身依赖它;
但它只服务 MCP 侧,不在 DEP0040 链路上。1.x core 的结构化输出走原生转换。

## 现状耦合面(recon 结论)

项目对 LangChain 的 API 面很窄:

- `@langchain/core/messages`:HumanMessage、AIMessage、AIMessageChunk、
  SystemMessage、ToolMessage、BaseMessage、MessageContent、ToolCall、
  ToolCallChunk(约 30 处 import)
- `@langchain/core/language_models/chat_models`:BaseChatModel(类型 + 1 处
  值引用 `model.generate()`)
- `@langchain/core/tools`:`tool()` 工厂、StructuredToolInterface
- `@langchain/openai`:ChatOpenAI(2 处)
- `@langchain/anthropic`:ChatAnthropic(1 处,provider.ts 的 buildChatModel)

zod 用法(18 文件)以 `z.object` + 原始类型 + `.describe()` 为主;唯一的
v4 敏感点:`ZodTypeAny` 类型引用(3 处,v4 有 `z.ZodType` 替代)与
`.passthrough()`(v4 弃用但可用,见 json-schema-zod.ts)。未见 `z.record`
单参数、errorMap、deepPartial 等高危 API。另有 `z.ZodObject<z.ZodRawShape>`
泛型引用(src/agent/tools/types.ts),tsc 可验证,按 tools 先行的清算顺序
自然覆盖。

`src/mcp/json-schema-zod.ts`(MCP JSON Schema → zod)覆盖平面对象、原始
类型、数组、枚举、nullable;复杂结构降级 `z.unknown()` — 与 zod 版本无
强耦合。

## 关键风险与对策

1. **`configuration: { fetch }` 注入点**(GLM 修复的挂载处,
   provider.ts:602-605)。openai SDK v7 的 ClientOptions 是否仍接受自定义
   `fetch` 待安装后验证(读 `node_modules/openai` 的 .d.ts + 单测)。
   若被移除,备选注入点:(a) openai client 层的 fetch 包装(如有);
   (b) 退回在 `toolCallArgsSafeFetch` 内通过全局 fetch 打补丁的受控包装。
   验证标准:openai-compat.test.ts 现有断言不改而过。
   同源隐患:openai v7 若以预构造的 `Request` 对象(而非 `(url, init)` +
   字符串 body)调用注入的 fetch,`toolCallArgsSafeFetch` 的出站改写会
   静默失效 — 函数级单测全绿,但 GLM 多轮工具调用实际丢失。对策:新增
   穿透真实 `ChatOpenAI` 的 wire 级单测(mock fetch 捕获出站 body,断言
   arguments 已字符串化),并让 safe-fetch 防御性处理 Request 形态。
2. **ChatAnthropic 选项名**:`invocationKwargs` / `anthropicApiUrl` /
   `clientOptions` / `anthropicApiKey` 在 1.x 的去留由 typecheck 定;
   特别要复核 `top_k/top_p = -1` 那条 workaround(1.x 若不再默认 -1 转发,
   该行可简化,但保守起见先等价保留、验证后清理)。
3. **SSE role 注入的前提**:0.x converter 的 `defaultRole` 学习行为若在
   1.x 改变(原生兼容 role-less delta),`ensureAssistantRoleInSSE` 变成
   无害冗余;注入本身是字节级 pass-through 安全的,保留即可,结论写进
   CHANGELOG 或代码注释。
4. **AIMessageChunk 合并语义**:agent 循环重度依赖 chunk 流合并;1.x 若
   有合并行为变化,靠现有单测 + 真实网关冒烟暴露。
5. **library-noise.ts 告警过滤**:src/provider/library-noise.ts 过滤
   core 0.x 的一条精确告警文案(SiliconFlow 类网关每 chunk 上报 usage
   触发)。core 1.x 若改文案或数值合并行为,过滤静默失效 → TUI 每 token
   三行噪音回归。对策:合成双 chunk 流(本地 mock)在 1.x 下重推导告警
   文案并更新过滤,纳入单测。
6. **MCP 工具 wire 往返**:MCP 派生 schema(jsonSchemaToZod 输出,含
   `.passthrough()`)经 bindTools 走 core 1.x 原生 zod→JSON-Schema 转换
   上线。现有测试只断言 zod 侧。对策:wire 级单测 — MCP 派生 schema →
   bindTools → mock fetch 捕获出站 `tools[].function.parameters` 断言。

## 约束

- **Node >= 20 下限保持不变**(README 对全局安装用户的承诺;仓库无
  engines 字段、无 CI 矩阵兜底)。安装后核对 openai@7 / @anthropic-ai/sdk
  0.103 / core 1.x 的 engines 声明,任何抬升都视为决策点回本文件。
- DEP0040 断言在 Node 21+ 上才有意义(开发机 22 执行);Node 20 上该
  断言天然不触发,不算失败。

## 实施要点(给 plan 的输入,不是步骤清单)

- 单分支一次升级(分阶段无独立价值;zod 3.25 的 /v4 子路径是丢弃性工作)
- `bun install` 后先 `tsc --noEmit` 拿到全量编译错清单,按 provider →
  tools → messages → mcp 顺序清算
- 升级后跑 `node --trace-deprecation dist/cli.js --help` 断言无 DEP0040
  (这是本次迁移的验收线,进测试或冒烟脚本)
- openai-compat.test.ts、provider 相关测试必须原样通过(允许 import 路径
  调整,不允许语义弱化)
- **model-check.ts 扩展为两阶段**:现有文本轮 + 多轮工具调用轮(绑定一个
  本地 echo 工具:模型发起 tool_call → 回传结果 → 拿到最终回答)— 这是
  验收 #3 的载体,也是 GLM 修复 #1 在真实网关上的运行时证明
- 新增 wire 级单测两件:出站 body 参数字符串化断言(风险 1)、MCP 派生
  schema 的出站 parameters 断言(风险 6)
- 发版前:`bun run model:check` 走 GLM coding 网关真实冒烟(两阶段,
  覆盖两个 GLM 修复的路径),等 reviewer 审查后才发布

## 验收标准

1. `node --trace-deprecation` 启动无 DEP0040(Node 21+ 上执行)
2. `bun test` 全绿(含新增 wire 级测试)、`tsc --noEmit` 干净
3. `bun run model:check`(GLM coding 网关)两阶段通过 — 文本轮 + 多轮
   工具调用轮(脚本本次扩展),两个 compat 修复存活的运行时证明。
   **口径:留存真实运行输出为准,不以 exit 0 计**(无 key 的
   skip-as-success 不算通过)
4. ACP 冒烟:`test:acp` 通过;`test:acp:real` 有 ANTHROPIC 凭据则跑、
   无则明示 skipped,不阻塞发版
5. engines 核对:目标三包 + openai@7 + @anthropic-ai/sdk 的 Node 下限
   均 <= 20;`dist/cli.js` 在 Node 20 下可加载

## 已考虑并放弃的方案

- **入口过滤 shim 消音**(`process.on('warning')` 滤 DEP0040):治标,
  依赖树里的 node-fetch@2/whatwg-url 还在,且给 bin 入口加结构复杂度
- **只升 openai 到 5/6、LangChain 留 0.x**:不可行,@langchain/openai
  0.x 锁 openai ^4;硬 override 会破坏 peer 语义
- **分阶段迁移**(zod 先行 → LangChain 后行):中间态无交付价值,
  总工作量更大
