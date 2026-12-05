# TransOnce 结构化输出与 ping/心跳 — 设计

日期:2026-12-05 · 状态:设计已批准(方案 A 拍板;builder check 已过,裁定已折入)

## 意图

TransOnce 2026-11-28 六条反馈的第 5/6 条(当轮最低优先级延后,2026-12-05 立项):宿主要求每个提示词自带 JSON Schema,agent 循环跑完后最终回复是符合该 schema 的结构化数据;宿主在等待长轮次时发 ping 探活,应答附带进度。需求三问已确认:**schema 按提示词逐次携带;要跑完整 agent 循环(工具照常);ping 应答带进度信息**。流式契约拍板:**schema 轮次不流式文本,校验通过后一次性交付**。

方案取舍(已拍板 A):
- **A. 提示引导 + 收尾校验 + 一次修复重问**(选定)——零网关能力探测,任意 OpenAI 兼容网关可跑,不动循环语义;
- B. 原生 `response_format: json_schema` 优先、失败降级——否:逐调用耦合(最后一调无法预知)、与工具并用受限、GLM 网关支持未实证;日后可作按网关增强;
- C. 强制 `final_answer` 工具——否:重写循环收尾契约,会话历史语义全变。

## 设计

### 1. 结构化输出(session/prompt 参数)

- **参数**:`session/prompt` 增可选 `outputSchema`(JSON Schema 对象,支持子集与 MCP 工具 schema 一致——同一转换器 `jsonSchemaToZod`)。合法性判据 = 非空、非数组的普通对象;否则 `invalidParams` RpcError + stderr `error:` 行(沿 ergonomics 轮约定;协议错误默认不写该行,需显式写,同 session/new 模型校验先例)。转换器**从不拒绝**:未知形状降级 `z.unknown()` 空过(union/`$defs` 等不实际约束)——与 MCP 工具 schema 同一宽容度,ACP.md 如实文档。
- **引导**:本轮系统提示追加一节"最终回复必须是只含符合此 schema 的 JSON,不带解释或代码围栏"。系统提示每轮重建,schema 系统段不外漏到后续轮次;但修复轮的 HumanMessage 会把 schema **留在会话历史**(诚实历史,/resume 可见——"不外漏"仅指系统提示段)。中间轮次(工具调用、中间产出)不受约束。
- **流式契约(拍板 i)**:`outputSchema` 激活时,本轮 `agent_message_chunk` **不转发**(中间叙述文本不实时显示);工具、权限、用量等其余 `session/update` 照发(进度不受影响)。校验通过后,最终 JSON 以**恰好一个** `agent_message_chunk` 一次性发给宿主——契约:"schema 轮的文本流 = 一段合法 JSON"。修复场景同理:只发修复后那一段。
- **收尾校验**:仅当 `stopReason === 'end_turn'`——取消/停滞/轮次上限/流错误的末条消息不是"答案",不校验不修复,末条文本原样作一个 chunk 冲给宿主(失败 stopReason 已是明确信号,无特殊标记)。校验对象为会话最后一条 AI 消息:剥离首尾 \`\`\`json 围栏(仅此一种归一化)→ JSON.parse → zod `safeParse`。
- **一次修复重问**:不合格 → 追加 HumanMessage(校验错误 + 原 schema + "只回复修正后的 JSON")后,同一 `messages` 数组再跑一次 `runAgentLoop` 且 `tools: []`(terminal 性质;无工具轮自然不 bindTools),修复轮 events 照常入会话账(用量记账);再校验。
  - 修复成功:修复后 AI 消息按上述流式契约交付(无效尝试保留在历史但不转发分块);
  - 仍不合格:stderr `error: model output failed schema validation`,轮次按 `refusal` 收尾(错误文本作为 agent 消息),与既有运营失败路径同型。
- **交付形态**:最终回复文本即 JSON 本身,宿主解析唯一一段文本;transcode 的校验是质量保证,不改写内容。

### 2. ping/心跳(扩展方法)

- **方法**:`ping` request,无参数(TransOnce 若已在发自有方法名,映射一行)。transport 逐行独立派发(`void handleLine`,transport.ts:57),`session/prompt` 等待中即可并发应答——已核实,无串行队列;不做 capability 广告(沿 `agent/models` 先例)。
- **应答**:`{ busy: boolean }`;忙时增补进度字段(反映当前忙会话):`elapsedMs`(本轮起算,新增 turnStartedAt)、`toolCalls`(本轮工具调用数)、`lastTool`(最近工具名)、`tokens: { in, out }`(本轮累计,按现有 usage 事件如实求和——压缩摘要调用无 usage 事件,可能偏少,文档如实)。全部为 `onEvent` 流派生的活内存计数,不读盘、不改落盘格式;空闲时进度字段缺省。
- **多会话边角**:跨会话并发 prompt 时进度字段反映最近开始的一轮,如实文档。

### 3. 文档与披露

`docs/ACP.md`:两处新契约(参数与方法)写明,含支持子集与宽容度、流式契约(**行为变更**:schema 轮文本不流式)、修复一次的边界、非 `end_turn` 收尾语义。CHANGELOG 随发版标 **变更**。

## 非目标

- 原生 `response_format`/网关能力探测(方案 B,留作日后增强);`final_answer` 工具(方案 C)。
- 多次修复重试、schema 失败自动降级为普通轮次(失败即诚实失败)。
- REPL 侧结构化输出(仅 ACP);无 schema 时流式行为不变(回归钉)。
- ping 推送事件流(`session/update` 已有工具事件流,ping 是拉取式快照);取消语义(`session/cancel` 已有)。

## 验收口径

- `outputSchema` 合法 + 模型一次合规:正常轮次;宿主本轮**恰好一个** `agent_message_chunk`,内容过校验;工具事件照发;stopReason `end_turn`。
- 首答围栏包裹/不合规格:修复一次后合规——宿主仍只收到一个 chunk(修复后 JSON),历史含无效尝试与修复轮。
- 修复后仍不合格(mock 夹具两轮都坏):stopReason `refusal`,stderr 含 `error: model output failed schema validation`。
- `outputSchema` 非法(非对象):`invalidParams` + stderr `error:` 行,轮次不启动。
- 非 `end_turn` 收尾(取消/轮次上限):不校验不修复,末条文本一个 chunk,stopReason 对应失败值。
- 无 schema 的 `session/prompt`:行为与现状逐字节一致(含流式)——回归钉。
- `ping` 空闲:`{busy:false}`;长轮次进行中 `ping` 即时应答(早于 prompt 返回),`toolCalls/lastTool/tokens` 与实际事件一致;未知方法错误形态不变。
- mock 模式扩展夹具:含围栏坏 JSON → 触发修复;两轮坏 → refusal;全链路免 key 可测。
- 全程仅 ACP 面:REPL 与 `transcode run` 行为不变。
