# transcode ACP 协议说明

transcode 实现了 [Agent Client Protocol (ACP) v1](https://agentclientprotocol.com/) 的最小子集，通过 stdin/stdout 上的换行分隔 JSON-RPC 2.0 通信。transonce、multica 等客户端可以把 transcode 当作一个本地 ACP runtime 启动。

## 启动

```bash
transcode acp
# 或
bun bin/transcode.ts acp
```

约束：

- stdout **只**输出 JSON-RPC 帧，一行一个。
- 日志、警告、第三方库的 `console.log` 全部重定向到 stderr。
- 进程在 stdin 关闭或收到 SIGINT/SIGTERM 时退出。

## 方法

### 客户端 → Agent

| 方法 | 说明 |
| --- | --- |
| `initialize` | 握手，返回协议版本和能力 |
| `authenticate` | MVP 恒返回 `null`（不要求认证） |
| `agent/models` | transcode 扩展：免会话返回模型目录 `{models: [{modelId, name}]}`。**线上拉取**已配置 key 通道(GET /models,并行,通道级超时 5s)的真实模型,单通道失败回退 curated/已配模型;无 key 通道不显示;网关多模型全列(`gw1:MODEL` spec)。CLI 等价 `transcode models` |
| `session/new` | 创建进程内 session，返回 `sessionId` 和模型列表。`params.model` 非法（未知前缀/拼法）直接 `invalidParams`，**不静默回退默认模型**；空白视为未提供 |
| `session/prompt` | 执行一个 turn，流式发送 `session/update`，最后返回 `stopReason`。可选 `outputSchema`（JSON Schema 普通对象）开启结构化输出，见下文 |
| `ping` | transcode 扩展：liveness + 轮内进度快照 `{busy}`；忙时附 `elapsedMs`/`toolCalls`/`lastTool`/`tokens`（本轮口径，逐轮复位；usage 事件缺失则 `tokens` 缺省）。transport 逐行独立派发，**prompt 进行中即可时应答**；多个 session 同时忙时进度反映最近开始的轮。无 capability 广告 |
| `session/set_model` | 切换后续 turn 使用的模型 |
| `session/cancel` | 取消当前 turn（也支持作为 notification） |
| `session/load` / `session/resume` | 进程内命中返回同一 session；否则从 `~/.transcode/sessions` 磁盘恢复（重启后续问），仍无 `-32002` |
| `session/list` | transcode 扩展：按 `cwd` 返回该项目磁盘会话（`sessionId`/`title`/`updatedAt`，新→旧）。**与 REPL 共享同一存储**：同一项目在 REPL 里的会话也会出现在列表中；cwd 按符号链接规范匹配（/tmp 与 /private/tmp 等价） |
| `session/close` | 关闭活跃 session（磁盘记录保留，可再 `load`） |
| `session/set_config_option` | MVP 接受但忽略 |
| `session/request_permission` | **Agent → 客户端** 的请求，见下文 |

`initialize` 返回：

```json
{
  "protocolVersion": 1,
  "agentInfo": { "name": "transcode", "version": "0.1.0" },
  "agentCapabilities": {
    "loadSession": true,
    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
    "mcpCapabilities": { "http": true, "sse": false }
  },
  "authMethods": []
}
```

`session/new` 参数：

```json
{
  "cwd": "/absolute/task/workspace",
  "mcpServers": [],
  "model": "deepseek"
}
```

`model` 可省略，省略时使用 `TRANSCODE_MODEL` 或默认 `opus`。`mcpServers` 数组（stdio：`{name, command, args?, env?}`；HTTP：`{name, url, headers?}`）与 `~/.transcode.json`、`.transcode/mcp.json` 合并（同名 ACP 覆盖文件配置），并行连接（每服务器 5 秒超时），失败或结构错误跳过并在 stderr 出一行 `[transcode] mcp: ...`，不影响会话。工具以 `mcp__<server>__<tool>` 进入会话工具表，权限按模式把关（`ask` 时走 `session/request_permission`）。`session/load` 同样接受 `mcpServers`；不带时仅用文件配置。

返回：

```json
{
  "sessionId": "ses_...",
  "models": {
    "availableModels": [
      { "modelId": "opus", "name": "Claude Opus" },
      { "modelId": "gpt", "name": "GPT-4o" }
    ],
    "currentModelId": "deepseek"
  }
}
```

### `session/prompt`

请求：

```json
{
  "sessionId": "ses_...",
  "prompt": [{ "type": "text", "text": "修复这个测试失败" }]
}
```

响应：

```json
{ "stopReason": "end_turn" }
```

`stopReason` 取值：`end_turn`、`max_turn_requests`、`refusal`、`cancelled`。

同一个 session 同时只处理一个 prompt；并发调用返回 `-32000`。

#### 结构化输出（`outputSchema`）

`session/prompt` 可带 `outputSchema`（JSON Schema 普通对象，非对象/数组 → `invalidParams` + stderr `error:` 行）。语义：

- **agent 循环照常**——中间轮次的工具调用与产出不受约束；schema 只约束最终回复。
- 支持子集与 MCP 工具 schema 一致（同一转换器）：**根类型** `object`（或带 `properties`/`required`）走转换器子集；根类型为 `array`/`string`/`number`/`integer`/`boolean`/`null` 做原生类型检查；union/`$ref` 等其余根宽松通过（JSON 合法即收，不实际约束）。
- **流式契约（行为变更）**：schema 轮次的 `agent_message_chunk` 不随流转发；宿主本轮收到**恰好一个**该类更新——校验通过后的最终 JSON（已剥 \`\`\`json 围栏，可直接 `JSON.parse`）。thought/工具/权限类更新照发。
- 校验失败自动**修复重问一次**（同历史、禁用工具）；修复后仍不合格 → stderr `error: model output failed schema validation`，`stopReason: "refusal"`。
- 非 `end_turn` 收尾（取消/轮次上限/停滞/流错误）不校验不修复：末条 AI 文本原样作一个 chunk 冲出，失败 `stopReason` 即信号。
- 提示引导非协议保证：依赖模型合规 + 校验兜底，任意 OpenAI 兼容网关可用；不探测网关原生 `response_format` 能力。
- schema 与修复轮均留在会话历史（`/resume`、宿主重放可见）。

## 流式事件

所有事件都是 `session/update` notification：

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "ses_...",
    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "..." } }
  }
}
```

支持的事件：

| `sessionUpdate` | 说明 |
| --- | --- |
| `agent_message_chunk` | 助手文本增量 |
| `agent_thought_chunk` | 思考增量（MVP 模型暂不产生） |
| `tool_call` | 工具开始：`toolCallId`、`name`、`title`、`kind`、`status: "pending"`、`rawInput` |
| `tool_call_update` | 工具结束：`toolCallId`、`status: "completed" \| "failed"`、`content` |

工具标题使用 ACP 常见前缀，便于 transonce / multica 等客户端映射：

- `terminal: <command>`
- `read: <path>`
- `write: <path>`
- `patch: <path>`
- `search: <pattern>`

工具结果示例：

```json
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "call_1",
  "status": "completed",
  "name": "bash",
  "content": [
    { "type": "content", "content": { "type": "text", "text": "hello\n\n[exit] code=0" } }
  ]
}
```

## 权限流程

默认 `auto` 模式不发送 `session/request_permission`。除命中 `deny` 的调用外，危险操作和命中 `ask` 的调用也会直接执行。以下是 `ask` 模式下普通变更的授权请求：

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "session/request_permission",
  "params": {
    "sessionId": "ses_...",
    "toolCall": {
      "toolCallId": "call_1",
      "title": "terminal: rm -rf build",
      "kind": "execute",
      "status": "pending",
      "rawInput": { "command": "rm -rf build" }
    },
    "options": [
      { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
      { "optionId": "allow_always", "name": "Always allow", "kind": "allow_always" },
      { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
    ]
  }
}
```

客户端选择允许：

```json
{ "jsonrpc": "2.0", "id": 7, "result": { "outcome": { "outcome": "selected", "optionId": "allow_once" } } }
```

选择拒绝或 `{"outcome":{"outcome":"cancelled"}}` 都会让工具返回失败，但不会中断整个 turn。

`allow_always` 允许这一次，并在本会话内记住归纳出的一类调用（如 `bash(npm test*)`），之后同类调用不再请求。`reject_always` 拒绝，并把这一类记成拒绝。因为配置里的 `ask` 规则而发出的请求只有「允许一次」和「拒绝」两个选项。

配置里的权限规则（`~/.transcode.json` 的 `permissions`，写法见 README 的「权限规则」）对 ACP 同样生效：命中 deny 直接拒绝、不请求；`ask` 模式下，只有非危险操作且未命中 ask 时，allow 才可免问。写错的规则会被忽略，`initialize` 时往 stderr 写一行。

**`ask` 模式下的危险操作**只提供拒绝和一次性批准，拒绝在前。宿主必须向用户显示 `toolCall.title`、`rawInput` 和本次 `options`，由用户明确选择。批准项的 `kind` 为 `allow_once`，`optionId` 为每次新生成的 `confirm-…`；响应必须原样返回本次选项 ID。硬编码 `allow_once`、`allow_always`、旧 ID、取消均按拒绝处理。协议无法验证宿主是否真的展示了对话框，不要配置自动选择批准项的宿主。

超时 60 秒或客户端不支持该方法时，按拒绝处理。

权限模式：

| `TRANSCODE_PERMISSION_MODE` | 行为 |
| --- | --- |
| `auto`（默认，与 REPL 一致） | 不请求授权；除命中 deny 外直接执行，包括危险操作 |
| `ask` | 变更类工具向客户端请求授权 |
| `plan` | 只读；变更被拒并引导 Agent 以实施方案（`PLAN READY`）收尾，不向客户端请求授权 |

## 模型解析

`session/new` / `session/set_model` / `TRANSCODE_MODEL` 使用同一套解析：

1. 注册表 id：`opus`、`gpt`、`deepseek`、`glm`、`minimax`、`kimi`
2. `provider:model`：`openai:gpt-4o`、`anthropic:claude-sonnet-4-20250514`、`deepseek:deepseek-chat`、`kimi:kimi-k3.1-pro` 等
3. 裸模型名：按名字推断 provider（`claude*` / `deepseek*` / `glm*` / `kimi*` / `minimax*`），否则走 `TRANSCODE_DEFAULT_PROVIDER`（默认 `openai`）
4. 空值：`TRANSCODE_MODEL` → `ANTHROPIC_DEFAULT_FABLE_MODEL_NAME` / `ANTHROPIC_DEFAULT_FABLE_MODEL` / `ANTHROPIC_MODEL`（当配置了 `ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_BASE_URL`）→ `opus`

Anthropic 适配器会：

- 用 `ANTHROPIC_BASE_URL` 作为 `anthropicApiUrl`
- 在 `ANTHROPIC_API_KEY` 缺失时用 `ANTHROPIC_AUTH_TOKEN` 作为 key 和 bearer token
- 去掉 LangChain 默认的 `top_k = -1` / `top_p = -1`，否则部分兼容网关会直接返回 400

OpenAI 兼容网关可以用 `OPENAI_BASE_URL` 覆盖 base URL；`TRANSCODE_BASE_URL` 覆盖所有 provider。API Key 优先取 provider 对应变量，其次 `TRANSCODE_API_KEY`。

## 与 multica 的兼容点

- multica 的 `hermes` 协议家族会用 `<command> acp` 启动本地 runtime，因此 transcode 提供 `acp` 子命令。
- multica 通过 `initialize` → `session/new` → `session/prompt` 驱动一个 turn。
- 任务 brief 通常出现在 prompt 文本和/或 workspace 的 `AGENTS.md` 中；transcode 两者都会读取。
- `ask` 模式下，若 multica 固定返回 `allow_once`，危险操作会被拒绝；须支持用户选择并回传本次请求的实际 `optionId`。
- transcode 广告 `loadSession`：`session/load` 走磁盘存储；同一进程内复用 session 保留内存中的对话历史。
- MCP 支持 stdio 与 streamable HTTP；multica 传来的 `mcpServers` 会连接并进入工具表，失败跳过（stderr 一行），不阻塞 `session/new`。

## 宿主约定(机器可读诊断)

- **错误行**:运行性失败(模型/网关/密钥错误、意外异常)在 stderr 稳定输出一行 `error: <message>`;stdout 始终是纯 JSON-RPC 帧。协议层结果(session 未找到、方法不存在等)不产生 `error:` 行。宿主可 grep `^error: ` 透传给用户。
- **bg 退出 notice**:后台任务(`bash run_in_background`)在**空闲时**退出、且宿主在 initialize 声明过 `clientCapabilities.session.notices: {}` 时,agent 发一条 `session/update`(`sessionUpdate: "notice"`,`severity` info/按退出码 error,标题"后台任务 bg-N 已退出")——ACP 没有自主开轮通道,这条 notice 就是空闲期的任务完成通知;未声明该能力则不发(spec MUST NOT)。turn 内的接棒由 `monitor(wait: true)` 工具承担(阻塞至退出,上限 10 分钟);退出码与时长随会话统计落盘。
- **信号退出**:SIGINT/SIGTERM 时 stderr 输出 `[transcode] <信号>: shutting down` 后尽快退出(退出码 0)。

## 调试

```bash
# 协议 smoke test（不需要 API Key）
bun run test:acp

# 手动观察协议帧
TRANSCODE_MOCK=1 bun bin/transcode.ts acp
```

手工发送一帧：

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"manual","version":"0"},"clientCapabilities":{}}}' \
  | TRANSCODE_MOCK=1 bun bin/transcode.ts acp
```

stderr 上会看到 `[transcode] ACP server ready`、session 创建、权限拒绝等诊断信息；stdout 只应出现 JSON。
