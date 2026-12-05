# TransOnce 结构化输出与 ping/心跳 — 设计

日期:2026-12-05 · 状态:设计已批准(brainstorming 当轮拍板:方案 A)

## 意图

TransOnce 2026-11-28 六条反馈的第 5/6 条(当轮最低优先级延后,2026-12-05 立项):宿主要求每个提示词自带 JSON Schema,agent 循环跑完后最终回复是符合该 schema 的结构化数据;宿主在等待长轮次时发 ping 探活,应答附带进度。需求三问已确认:**schema 按提示词逐次携带;要跑完整 agent 循环(工具照常);ping 应答带进度信息**。

方案取舍(已拍板 A):
- **A. 提示引导 + 收尾校验 + 一次修复重问**(选定)——零网关能力探测,任意 OpenAI 兼容网关可跑,不动循环语义;
- B. 原生 `response_format: json_schema` 优先、失败降级——否:逐调用耦合(最后一调无法预知)、与工具并用受限、GLM 网关支持未实证;日后可作按网关增强;
- C. 强制 `final_answer` 工具——否:重写循环收尾契约,会话历史语义全变。

## 设计

### 1. 结构化输出(session/prompt 参数)

- **参数**:`session/prompt` 增可选 `outputSchema`(JSON Schema 对象,支持子集与 MCP 工具 schema 一致——同一转换器 `jsonSchemaToZod`);非对象或转换器拒绝 → `invalidParams` RpcError + stderr `error:` 行(沿用 ergonomics 轮约定)。
- **引导**:本轮系统提示追加一节"最终回复必须是只含符合此 schema 的 JSON,不带解释或代码围栏";系统提示每轮重建,schema 段不外漏到后续轮次。中间轮次(工具调用、中间产出)不受约束。
- **收尾校验**:`runAgentLoop` 返回后、`trimHistory` 前,取会话最后一条 AI 消息:剥离首尾 ```json 围栏(仅此一种归一化)→ JSON.parse → zod `safeParse`。
- **一次修复重问**:不合格 → 追加 HumanMessage(校验错误 + 原 schema + "只回复修正后的 JSON")再调模型一次,**该次禁用工具**(terminal 性质);再校验。
  - 修复成功:修复后的 AI 消息照常入史(无效尝试保留在前——历史诚实,/resume 安全);
  - 仍不合格:stderr `error: model output failed schema validation`,轮次按 `refusal` 收尾(错误文本作为 agent 消息发给宿主),与既有运营失败路径同型。
- **交付形态**:最终回复文本即 JSON 本身,宿主自行解析;transcode 的校验是质量保证,不改写内容。

### 2. ping/心跳(扩展方法)

- **方法**:`ping` request,无参数(TransOnce 若已在发自有方法名,映射一行)。transport 逐行独立派发(`void handleLine`),`session/prompt` 等待中即可并发应答——已核实,无串行队列。
- **应答**:`{ busy: boolean }`;忙时增补进度字段(反映当前忙会话):`elapsedMs`(本轮起算,新增 turnStartedAt)、`toolCalls`(本轮工具调用数)、`lastTool`(最近工具名)、`tokens: { in, out }`(本轮累计)。全部由现有 `onEvent` 流派生的活内存计数,不读盘、不改落盘格式;空闲时进度字段缺省。
- **多会话边角**:跨会话并发 prompt 时进度字段反映最近开始的一轮,如实文档。

### 3. 文档

`docs/ACP.md`:两处新契约(参数与方法)写明,含支持子集、降级语义(提示引导非协议保证)、修复一次的边界。

## 非目标

- 原生 `response_format`/网关能力探测(方案 B,留作日后增强);`final_answer` 工具(方案 C)。
- 多次修复重试、schema 失败的自动降级为普通轮次(失败即诚实失败)。
- REPL 侧结构化输出(仅 ACP;REPL 要的是日后另议)。
- ping 推送事件流(`session/update` 已有工具事件流,ping 是拉取式快照);取消语义(`session/cancel` 已有)。

## 验收口径

- `outputSchema` 合法 + 模型一次合规:正常轮次,最终消息过校验,stopReason `end_turn`。
- `outputSchema` 合法 + 首答不合规格(含围栏包裹):修复重问一次后合规——最终 AI 消息为纯 JSON,历史含无效尝试。
- 修复后仍不合格:stopReason `refusal`,stderr 含 `error: model output failed schema validation`。
- `outputSchema` 非法(非对象/转换器拒):`invalidParams` + stderr `error:` 行,轮次不启动。
- 无 schema 的 `session/prompt`:行为与现状逐字节一致(回归钉)。
- `ping` 空闲:`{busy:false}` 无进度字段;长轮次进行中 `ping` 即时应答(早于 prompt 返回),进度字段与实际工具/用量一致;未知方法不因此改变错误形态。
- 全程仅 ACP 面:REPL 与 `transcode run` 行为不变。
