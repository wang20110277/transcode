# MCP 客户端(阶段二 #6)— 设计

日期:2026-11-30 · 状态:待确认 · 基线:transcode 0.15.2

> 【裁定 2026-11-30·builder 审查轮】① 工具表**每会话隔离**:每次 prompt 都显式传 `options.tools`(REPL 与 ACP 同一穿线方式);`findAgentTool` 兜底不再服务 MCP 工具(MCP 名只在会话表解析),防多会话串台。② 失败矩阵(§一):从未连上=无工具注册,幻觉调用走现有 Unknown tool;中途断连=工具留在注册表,execute 回错误文本。③ `isEnabled` 按"注册时已连接",断连不把工具踢出每轮表。④ 恢复会话的 MCP 配置:`session/load` params 里 `mcpServers` 有则用、无则文件配置兜底,store 格式不动。⑤ `mcp__` 前缀规则改**结构校验**(形状合法即接受,不查成员表),拼错服务器静默失效不标 invalid。⑥ 调用超时沿用 SDK 默认 60s,per-server `timeout` 可配。⑦ `mcpCapabilities` 翻真 `{http:true, sse:false}`,`docs/ACP.md` 随本轮更新。⑧ 工具名含 `/`/空白/控制字符 → 跳过该工具并警告;复合名冲突(`mcp__a__b__c` 双源)先到先得,后者跳过+警告。

## 意图

transcode 能接 MCP 服务器:stdio 与 streamable HTTP 两种传输,工具以 `mcp__<server>__<tool>` 暴露给模型,受已有权限规则约束。配置三来源:`~/.transcode.json`、项目 `.transcode/mcp.json`、ACP `session/new` 传入的 `mcpServers`。REPL 与 ACP 同源。选型:**官方 `@modelcontextprotocol/sdk` 管 Client 与传输(握手、版本协商、分页、分帧),工具包装自己做**——`AgentTool` 的 kind/isMutating/isReadOnly/权限钩子是本仓契约,通用适配器(@langchain/mcp)不认识它,外层还得再包一层;全手写 JSON-RPC 则把分帧/SSE 会话头/重连这些协议细节 bug 重灾区搬进仓库。

## 一、连接与生命周期

- 每个服务器一个 SDK `Client`(协议细节全交 SDK:initialize、capabilities、工具列表分页、超时)。
- **REPL**:启动后台连接,不阻塞 UI;工具就绪即并入会话工具表。
- **ACP**:`session/new` 时并行连接(每服务器 5s 超时),`session/new` 等连接完成再返回——宿主假定 new 之后工具即可用,异步注入会让行为不确定。失败的服务器 stderr 一行并跳过,不拖垮会话。
- 连接失败/断连的补救,按状态分三种(失败矩阵):
  - **从未连上**(command 不存在、连接超时):拿不到工具列表,不注册任何工具;模型幻觉调用走现有 "Unknown tool" 文案;`/mcp` 显示 failed·原因。
  - **中途断连**(曾连上):工具**留在注册表**,调用时 `execute` 返回错误文本给模型("MCP server `<name>` is not connected"),模型可换路径;`/mcp` 显示 disconnected。
  - **恢复会话后旧调用**:历史消息原样;本次连上的工具正常执行,没连上的同 Unknown tool。
  - 不自动重连(v1);重连 = 重启会话。
- **工具表每会话隔离**:REPL 与 ACP 每次 prompt 都显式传 `options.tools = [...AGENT_TOOLS, ...本会话 mcp 工具]`(现走全局 `AGENT_TOOLS` 默认值的两个调用点改为穿线);`findAgentTool` 兜底对 MCP 名不生效(只在会话表解析),防止 ACP 多会话不同 `mcpServers` 串台。
- 会话恢复(loadSession):`session/load` params 带来的 `mcpServers` 有则用,没有则文件配置兜底;**store 格式不动**;历史里的旧 `mcp__` 调用消息原样保留。

## 二、工具形态

- 名字 `mcp__<server>__<tool>`:server 名取配置键(ACP 取元素的 `name`),校验 `[a-zA-Z0-9_-]+`,非法名跳过该服务器。前缀已隔离命名空间,与内置工具不可能撞名。
- `description` 取服务端原样;schema:JSON Schema → zod,覆盖常见类型(object / string / number / integer / boolean / array / enum / nullable),**转不动的字段退化为 passthrough**,由服务端校验兜底,校验错误文本回给模型。
- `isMutating`:默认 `true`(ask 模式会问,安全侧);服务端 `annotations.readOnlyHint === true` 时按只读(`isMutating: false`),ask 模式免确认。`destructiveHint` 不区分(v1)。`kind` 统一 `other`。
- 输出上限:MCP 工具输出统一截断,复用 bash 的 `truncateMiddle` 预算与样式(head + `... [N bytes truncated] ...` + tail);`image` 内容块走现有 `InvokeResult.images` 多模态通道,其余非文本类型转文字摘要。
- `isEnabled`:按"注册时已连接"判定——中途断连不把工具踢出每轮表(见§一失败矩阵)。
- 调用超时:沿用 SDK 默认 60s;per-server `timeout`(毫秒)字段可配。超时报错文本回给模型,不挂死串行路径。
- 名字卫生:server 名与工具段校验——工具段含 `/`、空白或控制字符的**跳过该工具**并 stderr 警告(不改写,保证权限规则可预测);两处来源算出同一 `mcp__` 复合名时先到先得,后者跳过+警告。
- 工具执行沿用现有串行路径与权限判定,不进 `dispatch_agent` 池(v1,子 agent 不带 MCP 工具)。

## 三、配置来源与合并

- 格式(Claude Desktop 风格):stdio `{"command", "args?", "env?"}`,HTTP `{"url", "headers?"}`。允许 `http://`(内网定位,文档注明)。
- 来源优先级:**ACP > 项目 > 用户**,按服务器名整服务器覆盖(不做字段级合并)。
  - 用户:`~/.transcode.json` 顶层 `mcpServers`。
  - 项目:`.transcode/mcp.json` 独立文件;行走规则与 commands 一致(cwd 向上至 git 根,深者优先;无 git 仅 cwd)。
  - ACP:`session/new` 的 `mcpServers` 数组(stdio: `{name, command, args?, env?}`;HTTP: `{name, url}`,以 ACP 规范为准,plan 时核对)。
- 结构错误(缺 command/url、类型不对):该服务器跳过——ACP 侧 stderr 一行,REPL 侧 `/mcp` 里显示。

## 四、权限

- MCP 工具名经会话工具表自动进入规则名空间(`loop.ts` 的 `ruleToolNames` 已从 `options.tools` 取名),deny > ask > allow 与模式交互全部沿用。
- **`mcp__` 前缀规则走结构校验**:`toolNames.includes` 成员校验用的是启动时的静态 `AGENT_TOOL_NAMES`,早于任何服务器连上——`mcp__` 开头的规则按名字形状合法性接受(`mcp__` 前缀 + 合法段),不查成员表;命名了未配置/拼错服务器的规则**静默失效**(不标 invalid,启动时无法预知会话会连什么)。非 `mcp__` 规则维持成员校验不变。
- 规则写法新增**工具段尾部通配**:`"allow": ["mcp__github__create_issue"]` 整工具,`"deny": ["mcp__github*"]` 管一个服务器(通配仅允许尾部,`*` 不在中间)。MCP 规则**不接受 pattern**——`mcp__x(y)` 报 invalid,错误信息引导写成前缀通配。
- "总是允许"记住:整工具规则(名字已含服务器,粒度够;不按参数泛化)。
- 只读判定接入第二节:`readOnlyHint` 工具在 readonly/plan 模式可用,无 hint 的按 mutating。

## 五、REPL 面

- `/mcp` 内置命令:列服务器——名字 / 来源(用户/项目) / 类型(stdio/http) / 状态(connected·N tools / failed·原因) / 工具名列表。无子命令,重连靠重启会话(v1)。
- 工具行、权限提示、"总是允许"记忆:`mcp__` 工具照常走现有 UI。
- 系统提示不加节(工具经 `tools` 数组对模型可见,与内置一致)。

## 六、ACP 面

- `session/new` 合并三来源后连接,工具进入会话工具表(每轮 `bindTools`);`mcpServers` 的 stderr "ignoring" 提示删除;`initialize` 的 `mcpCapabilities` 翻真 `{http: true, sse: false}`(宿主据此决定是否发 `mcpServers`),`docs/ACP.md` 相应段落随本轮更新。
- `session/load` params 的 `mcpServers` 有则并入(与 new 同一合并逻辑),无则文件配置兜底。
- 权限走现有 `requestPermission` 通道,"总是允许" 文案 = 整工具规则文本。

## 方案取舍

- **A(本设计)**:官方 SDK 管 Client+传输,包装自己做。正确性与仓库契约兼得。
- B:全手写 JSON-RPC 客户端 —— 否。stdio 分帧、streamable HTTP 的 SSE 会话头、超时重连都是协议细节 bug 重灾区,多 500+ 行高危代码只省一个依赖。
- C:SDK + @langchain/mcp 适配器 —— 否。适配器按通用 LangChain 图设计,不认识 `AgentTool` 契约(kind/isMutating/isReadOnly/权限钩子),外层还得再包一层,多一个依赖白加。

## 非目标(v1)

- OAuth、resources / prompts / sampling、工具多时的延迟加载(roadmap 明说推后)。
- 自动重连、`/mcp reconnect`;`.mcp.json`(Claude Code 布局)兼容;MCP 工具进 dispatch 池。
- Windows 专项验证(随 Windows 加固轮走)。

## 安全

- stdio 服务器是用户自己配置的本地进程,信任级与用户手敲 bash 命令同级;env 默认继承当前进程环境、配置 `env` 覆盖(内网工具常需凭证,README 注明含义)。
- 权限规则兜底:无 `readOnlyHint` 的工具一律按 mutating,ask 模式必问;deny 规则与通配可用。
- MCP 输出与内置工具输出同通道(模型看工具结果,信任级不变),截断防上下文爆炸;HTTP 仅 `http(s)` 校验,URL 解析失败跳过。

## 验收口径

- 配一个本地 stdio 测试服务器(临时 fixtures,不入库):REPL `/mcp` 显示 connected 与工具列表;ask 模式调用无 hint 工具弹确认、`readOnlyHint` 工具免问;"总是允许"后同工具不再问,`/permissions` 显示整工具规则。
- `"deny": ["mcp__test*"]` → 模型收到拒绝文案不重试;`"allow": ["mcp__test__echo"]` → ask 模式直通。
- 项目 `.transcode/mcp.json` 与用户配置同名服务器 → 项目赢;ACP 传入同名 → ACP 赢。
- ACP `session/new` 传 `mcpServers` → 工具可用,stderr 不再出现 "ignoring";宿主允许一次/总是允许两条路都通。
- 服务器 command 不存在 → 该服务器 failed、其余功能正常,`/mcp` 显示原因;其工具不存在于工具表,模型幻觉调用走 Unknown tool。
- 中途断连(测试中 kill 子进程)→ 同名工具仍在表里,调用返回 "not connected" 错误文本,模型可换路径。
- ACP 同进程开两个会话、`mcpServers` 不同 → 各自只见自己的 MCP 工具,权限规则名空间不串台。
- 超长输出 → truncateMiddle 样式截断;恢复会话 → 服务器按 load params(或文件配置)重连、旧消息保留、工具表按本次连接重建。
- `"deny": ["mcp__github*"]` 在服务器连上之前写入配置 → 启动不报 invalid 规则警告。
