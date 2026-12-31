# transcode

多模型 AI 编码 Agent CLI。当前 MVP 的目标是：**作为本地 Agent 被 transonce、multica 等客户端通过 ACP 调用**。

- 终端侧：Ink REPL（`/help` 列出全部命令，一览见下文「REPL 命令」）
- Agent 侧：`transcode acp` 启动 ACP v1 stdio 服务，供 transonce、multica 等客户端调用
- 脚本侧：`transcode run "提示词"` 非交互执行一次任务，结果打到 stdout（见下文「非交互执行」）
- 模型侧：档案（Profile）+ 角色（Role）路由——一个模型 ID 对应一个地址，不同任务可派发不同模型（含子 Agent）
- 工具侧：`read_file` / `write_file` / `edit_file` / `glob` / `grep` / `bash` / `bash_output` / `monitor` / `todo_write` / `ask_model` / `dispatch_agent` / `web_fetch` / `web_search` / `memory_save` / `memory_delete`

## 环境要求

- Node.js >= 22（全局安装用户；入口为编译后的 `dist/cli.js`，`#!/usr/bin/env node`。0.21.0 起下限由 20 抬至 22，随 @langchain/openai 1.x / openai 7 的 engines 要求）
- Bun >= 1.3（仅本仓库开发/构建需要）
- 至少一个模型提供商的 API Key

**平台**：macOS / Linux / Windows。Windows 上 bash 工具按这个顺序选 shell：`TRANSCODE_SHELL` 显式指定 → 环境里的 `SHELL`（bash / zsh）→ Git Bash（自动探测 `C:\Program Files\Git\bin\bash.exe` 等常见位置）→ PowerShell 7 → 系统自带的 Windows PowerShell 5，所以没装 Git Bash 也能直接用。超时终止走 `taskkill /T /F` 杀进程树，路径在 Windows/Git-Bash 两种形态间自动转换。

```bash
bun install
```

也可以全局安装（v0.12.1 起无需 Bun，npm 会用 Node 运行编译产物）：

```bash
npm i -g @trans-ai/trans-code
# 或在本仓库内
bun link
```

## 配置模型

三种方式，从简到繁：

**1. 环境变量**（注册表 id 或 `provider:model`）：

```bash
# 注册表 id: opus | gpt | deepseek | glm | glmc | minimax | kimi | custom
export ANTHROPIC_API_KEY=...
export DEEPSEEK_API_KEY=...
export TRANSCODE_MODEL=deepseek

# 或者显式指定 provider:model
export OPENAI_API_KEY=...
export TRANSCODE_MODEL=openai:gpt-4o
```

**2. REPL 交互配置**（`/models`）：**先 key 后模型**——无 key、或已存 key 验证失败（401/超时，典型=坏 key）时先进 key 相位；已存 key 先用它试拉 live 列表，验证通过才出模型清单（选中即切，不再二次问 key）。
- 模型列表**从网关实时拉取**（`GET /v1/models`，标"网关实时列表"），选的就是实际可用的；网关不提供列表时回退内置精选列表 + "自定义模型名…"自由输入
- key 确认后**自动测试连通性**，显示端点**实际调度的模型**（如智谱 Coding 端点会把 `glm-4.6` 映射为套餐当前的 `glm-5.3-flash`，测试会如实亮出）；失败显示 API 原始报错并可重输
- `custom` 支持任意 OpenAI 兼容网关：base URL → key → **从网关实时模型列表中选**（OneAPI/NewAPI/自建中转即插即见），无需盲填模型名
- 自定义网关**可保存多个**：选「Custom」先列出已保存的条目（各带地址），「+ 新建自定义模型…」再加一个。新条目在连通测试通过后才写入（存为 `profiles` 条目，名称默认用模型名），失败的尝试不会覆盖已有配置
- 不再用的条目在列表里移到它上面按 `d`，`y` 确认删除：连同它的 key、上下文预算和指向它的角色路由一并清掉。正在使用的模型不能删，要先切换到别的模型
- 地址只填网关根地址（如 `http://host:3000`）也行：自动探测并改用 `/v1` 路径；网关返回的不是模型响应时给出明确提示
- 模型很多时（网关列出几百个）在选择页直接输入字符即可模糊筛选：不分大小写、按字符顺序匹配，可用空格分隔多个词；`Esc` 先清空搜索，再按一次才退出

**3. 档案 + 角色路由**（`~/.transcode.json`，任务级模型分派）：

```jsonc
{
  "apiKeys": { "glm": "…", "deepseek": "…" },
  "profiles": {
    "glm-coding": { "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4", "model": "glm-4.6", "keyId": "glm" },
    "glm-vision": { "baseUrl": "https://open.bigmodel.cn/api/paas/v4", "model": "glm-4.6v", "keyId": "glm" }
  },
  "routing": { "default": "glm-coding", "analysis": "glm-coding", "vision": "glm-vision" }
}
```

- **Profile**：命名档案 = 地址 + 模型名 + keyId（智谱普通端点 / CodePlan 端点各一个档案，共用一把 key；同名覆盖内置注册表）
- **Role**：任意命名的角色 → 档案，`/route analysis glmc` 设置、`/route` 查看、`/route design -` 删除
- ACP `session/set_model` 直接收档案名，宿主可按任务指派不同模型

> **GLM Coding Plan 用户**：套餐只在 Coding 专用端点生效，请用 `glmc` 档案（`https://open.bigmodel.cn/api/coding/paas/v4`）；普通 `glm` 端点会报"429 余额不足"。

### 复用 Anthropic 兼容网关的既有配置

如果你已经有一个 Anthropic 兼容网关（例如 DeepSeek 的 `/anthropic` 端点），可以直接沿用 `ANTHROPIC_*` 系列环境变量，不需要改 `TRANSCODE_MODEL`：

```bash
export ANTHROPIC_AUTH_TOKEN=sk-...
export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
export ANTHROPIC_DEFAULT_FABLE_MODEL='deepseek-v4-pro[1M]'
export ANTHROPIC_DEFAULT_FABLE_MODEL_NAME=deepseek-v4-pro

transcode acp
```

transcode 会：

- 优先使用 `ANTHROPIC_DEFAULT_FABLE_MODEL_NAME`（去掉 `[1M]` 这类上下文后缀），其次 `ANTHROPIC_DEFAULT_FABLE_MODEL`，再其次 `ANTHROPIC_MODEL`
- 用 `ANTHROPIC_BASE_URL` 作为 Anthropic base URL
- 用 `ANTHROPIC_AUTH_TOKEN` 作为 bearer token（当 `ANTHROPIC_API_KEY` 未设置时）
- 自动丢弃 `top_k` / `top_p` 默认值，避免严格网关返回 `top_p` 越界错误

验证：

```bash
bun run model:check          # 直接问模型一句话
bun run test:acp:real        # 完整 ACP + 工具调用（会创建临时 workspace）
```

常用变量：

| 变量 | 说明 |
| --- | --- |
| `TRANSCODE_MODEL` | 默认模型。注册表 id、档案名、`provider:model`，或裸模型名 |
| `TRANSCODE_DEFAULT_PROVIDER` | 裸模型名走哪个 provider，默认 `openai` |
| `TRANSCODE_PERMISSION_MODE` | `auto`（默认） / `ask` / `plan`；REPL 与 ACP 统一默认 `auto`——除 `deny` 外不询问，危险操作也会直接执行；需要确认请设 `ask`。`run` 非交互、无问人通道，走 `--mode` 旗标、默认 `plan`。旧的 `readonly` 输入兼容映射到 `plan`。REPL 里可用 `/mode` 或 Shift+Tab 运行时切换（循环顺序 auto → ask → plan），当前模式常驻显示在输入框左下角（`mode: auto · (shift+tab to cycle) · esc to cancel`） |
| `TRANSCODE_ALLOW_OUTSIDE_CWD` | 设为 `1` 才允许读写工作区之外的路径 |
| `TRANSCODE_BASE_URL` | 覆盖当前模型的 base URL（所有 provider） |
| `TRANSCODE_MAX_TOKENS` | 单次回复的 `max_tokens`，默认 `8192` |
| `TRANSCODE_MAX_TURNS` | Agent 工具回合上限，默认 `200`；触顶会明确提示并写入对话 |
| `TRANSCODE_SUBAGENT_MAX_TURNS` | 子 Agent 回合上限，默认 `25` |
| `TRANSCODE_SKIP_MODEL_CHECK` | 设为 `1` 跳过 /models 的连通性测试 |
| `TRANSCODE_SHELL` | 指定 bash 工具使用的 shell；Windows 上不填则自动探测 Git Bash / PowerShell |
| `TRANSCODE_COMPACT_TOKENS` | 自动压缩的上下文预算（token），低于 `autoCompact.byModel`、高于全局配置；旧变量 `TRANSCODE_COMPACT_CHARS` 按 `/4` 折算 |
| `TRANSCODE_CONFIG_PATH` | 配置文件路径，默认 `~/.transcode.json` |
| `TRANSCODE_USER_DIR` | 用户目录，默认 `~/.transcode`（全局指令 `TRANS.md` 与 `memory/`） |
| `TRANSCODE_PROJECTS_DIR` | 项目级状态根目录，默认 `~/.transcode/projects`（各项目的 `memory/` 按规范化路径分目录存放） |
| `TRANSCODE_SESSIONS_DIR` | 会话保存目录，默认 `~/.transcode/sessions` |
| `TRANSCODE_STATS_DIR` | 会话统计目录，默认 `~/.transcode/stats`（`transcode stats` 报表的数据源） |
| `TRANSCODE_SKIP_UPDATE` | 设为 `1` 关闭启动时的自动更新 |
| `TRANSCODE_UPDATE_INTERVAL_HOURS` | 自动更新的检查间隔（小时），默认 0（每次启动都查） |
| `TRANSCODE_MOCK` | 设为 `1` 使用本地 mock 模型（仅用于协议测试） |

`provider:model` 支持的前缀：`openai`、`anthropic`、`deepseek`、`glm`、`glmc`、`minimax`、`kimi`、`moonshot`、`custom`。
裸模型名会使用 `TRANSCODE_DEFAULT_PROVIDER`；`openai` 前缀和裸模型名可以用 `OPENAI_BASE_URL` 指向兼容网关，`TRANSCODE_BASE_URL` 则可以覆盖任意 provider。

## 本地运行

```bash
# ACP 服务（给 transonce / multica 等 ACP 客户端用）
bun bin/transcode.ts acp

# 交互式 REPL
bun run start

# 非交互执行（脚本 / 计划任务 / CI，见下文「非交互执行」）
bun bin/transcode.ts run "提示词"

# 检查
bun run typecheck
bun test                  # 单元测试与 REPL 集成测试
bun run test:acp          # ACP 协议 + 工具事件（mock 模型）
bun run test:acp:openai   # 真实 LangChain 流式 + 工具循环（本地假 OpenAI 服务）
bun run test:acp:real     # 真实模型 + 真实工具调用（无 key 时自动跳过）
```

## 升级与自动更新

只对 npm 全局安装生效。仓库检出、`bun link` 这类开发安装不会被改动，执行 `transcode upgrade` 时会给出指引。

```bash
transcode upgrade            # 升级到 registry 最新版
transcode upgrade 0.12.9     # 安装指定版本
```

REPL 启动时会在后台顺带检查一次更新（默认每次启动都查，不阻塞启动）：有新版本就静默安装，并在对话区提示一行 `⟳ 已自动更新 0.12.8 → 0.12.9，重启 transcode 生效`。当前会话继续运行旧版本，重启后才是新版；检查失败不出声，下次启动再试。想恢复节流可设 `TRANSCODE_UPDATE_INTERVAL_HOURS`（如 `24`）。

在 `~/.transcode.json` 里控制：

- `"autoUpdate": false` 关闭（默认开启）
- `"autoUpdate": { "target": "0.12.9" }` 钉住该版本，启动时发现版本不一致就装回它；`target` 缺省是 `"latest"`
- `"autoUpdate": { "registry": "http://nexus.example:8081/repository/npm-group" }` 显式指定更新源（内网 Nexus 等），检查与安装全部改走该源；也可用环境变量 `TRANSCODE_NPM_REGISTRY` 覆盖。配置即替换——不会再落回官方源，源的同步与正确性由你负责；装到的版本与目标不符会如实报失败、下次启动重试，不会被“升级”成旧版。
- `"notifications": { "enabled": true, "minSeconds": 10 }` 回合完成/出错与权限等待时的终端铃通知（OSC 9 系统通知 + BEL 兜底，写 stderr，不污染 `run --format json` 的 stdout）。短于 `minSeconds` 秒的轮不响，`0` 每轮响；Esc 取消与用户中断不响。`"notifications": false` 一键关。ACP 不发铃——宿主经 `stopReason` 自建通知。
- `"notifications": { "voice": { "enabled": true } }` 同样时机追加**语音播报**（macOS `say` / Windows 系统语音 / Linux `spd-say`→`espeak`，均为系统自带、无需安装）：权限等待念「需要您确认一下，…」，回合结束念「任务完成」加一句简短的小结（小模型生成，失败退回复复首行；简短由提示词约束，仅失控超长才在 200 字符处兜底截断），出错念「任务出错」。语音与铃同门控、**默认关**——只在铃响时发声，短轮与取消照旧静默；`"speaker": "Tingting"` 可指定嗓音名（Windows 如 `Huihui`，缺省用系统默认）。
- `"monitor": { "intervalSeconds": 300 }` 后台任务监控（`monitor` 工具）的兜底轮询间隔，秒，取值 1–3600，默认 180（3 分钟）。退出检测本身是瞬时的（spawn 的 close 钩子），轮询只在句柄丢失的极端情况下兜底，调大不损失灵敏度、只是兜底更迟。
- `"agent": { "exploreStallThreshold": 60 }` 探索停滞提醒阈值：一轮里连续多少次只读工具调用（无任何改动）后提醒模型停止探索、开始交付，取值 10–500，默认 30。提醒只在紧接着的一次模型请求中临时附加，不显示在终端，也不保存到会话历史；再过至少 15 次仍无改动则在该批工具执行完后停止（`stalled`），不将内部停止说明作为助手回复显示或写入历史。模型探索风格保守（常先大量读再动手）时可调大。

这几个字段也可以用命令改（免手改 JSON）：

```bash
transcode config set autoUpdate.registry http://nexus.example:8081/repository/npm-group
transcode config set autoUpdate.target 0.25.3
transcode config set autoUpdate.enabled false
transcode config set agent.exploreStallThreshold 60
transcode config get autoUpdate.registry     # 未设置时显示默认值
transcode config unset autoUpdate.registry   # 删除字段,恢复默认
transcode config list                        # 全部配置一览(密钥脱敏)
```

`set` 只开放 `autoUpdate.*` / `autoCompact.*` / `notifications.*` / `monitor.*` / `agent.*` 的标量字段（校验后写入，坏值当场拒绝）；`model`、`routing`、`webSearch`、`mcpServers` 等各有专属入口（`/models`、`/route`、`/search`、`transcode mcp`），`apiKeys` 只脱敏查看、不可命令行设置。详见 `transcode config --help`。

不配置时检查和安装都走官方 registry（`registry.npmjs.org`）。镜像的元数据和包是分开同步的，刚发布的版本可能查得到却装不到——这正是默认钉官方源、配置源必须通过"装到版本 === 目标"校验的原因。

## 非交互执行

`transcode run "提示词"` 不进 REPL，一次性执行完任务把结果打到 stdout——给内网脚本、Windows 计划任务、CI 与管道用，与 REPL（人）、ACP（宿主程序）共用同一个 agent 内核：

```bash
transcode run "提示词" [--format text|json] [--mode plan|auto] [--model <spec>]
```

- **默认 plan**：只读探索，提问照常回答；需要改动时先给出实施方案，不执行变更。要直接执行变更，请显式指定 `--mode auto`。该模式不询问，危险操作和命中 `ask` 的调用也会执行，`deny` 仍会拒绝。
- **stdout 保持纯净**：text 模式只输出最终回复全文；`--format json` 输出单个 JSON 对象（`ok`、`stopReason`、`reply`、`sessionId`、`usage`、`toolCalls`、`model`、`mode`、`cwd`，失败时另有 `error` 给出 stderr 引导/错误原文）。`ok` 是脚本判断成败的字段（等价于退出码 0/1）。每个工具调用一行 `⚙ <工具> <对象> ✓/✗`、引导与报错都走 stderr，重定向不会混入诊断
- **结束铃**：跑完（或跑挂）时终端响一声（同 REPL 的回合完成通知，stderr）——挂计划任务夜里跑、人在旁边干别的，结束了会被叫回来；被中断的运行不响。阈值与开关同 `notifications` 配置；开启 `notifications.voice` 后，run 结束还会用系统语音念一句简短的小结（输出打印完再念，不挡 stdout，小结失败不影响运行结果）
- **退出码**：0 = 正常结束（含模型答复“做不到”——那是回复，不是失败）；1 = 用法错误 / 运行错误（模型连接失败重试耗尽、轮次停滞或达到上限、被中断）/ 权限拦截无果而终，CI 直接据此判成败
- **会话与统计照常落盘**：`--model` 缺省取配置里保存的模型，同 REPL（否则 `opus`），工作目录取当前目录；json 里的 `sessionId` 可在 REPL 里 `/resume <id>` 接着聊
- v1 的 run 不接 MCP：配置了 MCP 服务器时忽略，stderr 提示一行

```bash
# 脚本管道：回复追加进日志，工具行与提示留在终端（stderr）
transcode run "总结这个仓库的登录逻辑" >> report.log

# Windows 计划任务：每晚代码体检，报告落盘。Task Scheduler 不解释 `>`（且 npm 全局装的是 cmd shim），
# 要用 cmd /c 包一层，重定向才轮得到它做
schtasks /create /tn NightlyCheck /tr "cmd /c transcode run \"检查 TODO 与过期依赖，汇总成报告\" --format json > C:\reports\nightly.json" /sc daily /st 23:00

# CI：--mode auto 放开改动，json 供脚本解析，退出码驱动流水线
transcode run "修复 lint 错误" --mode auto --format json
```

## 效率报表

```bash
transcode stats [--days N]
```

聚合 `~/.transcode/stats/` 里的会话统计（REPL、ACP 与 `run` 的每轮使用都会落盘），默认最近 7 天、按项目分组，只读不写盘。版面五节：会话/轮次/用时、tokens 与未归因调用占比、工具调用与错误率（前 10）、权限确认与**反复问信号**（同一工具同一对象被问 ≥2 次的列出来，提示可以沉淀成 allow 规则）、压缩频率与按模型 token。辅助调用（手工 `/compact`、轮内自动压缩、标题生成、视觉转述）的 token 同入账；网关未报用量如实缺省、不造零。`--days` 必须带值；统计目录可用 `TRANSCODE_STATS_DIR` 覆盖。

## REPL 命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出全部命令 |
| `/models` | 先 key 后模型：key 验证通过出 live 模型列表，选中即切换（见「配置模型」） |
| `/mode [模式]` | 查看或切换权限模式：`auto`（REPL/ACP 开机默认） / `ask` / `plan`，Shift+Tab 循环切换。输入 `/mode ` 时下方实时弹出模式候选（每行一句说明、当前模式标 `current`），↑↓ 选择、Tab/Enter 补全，打全唯一候选自动收起、Enter 直接执行，Esc 关闭——不依赖修饰键，Termux 触屏键盘（打不出 Shift+Tab）也能完整切换 |
| `/permissions [clear]` | 查看权限模式、配置里的权限规则和本会话记下的规则；`/permissions clear` 清空本会话记下的 |
| `/route [角色 档案]` | 查看或设置角色 → 模型档案的路由；`/route 角色 -` 删除角色 |
| `/compact [N]` | 无参查看上下文预算；`/compact <N>` 把旧轮提炼成前情提要，保留最近 N 轮（默认 1） |
| `/new` | 开始新对话 |
| `/cd [路径]` | 已连接 SSH 时切换远程主目标的工作目录（见下文）。本地模式下，在 A 目录完成分析后 `/cd B` 接着干活。对话与分析结论保留（模型收到切换通告，相对路径全部基于新目录）；系统提示的项目地图、横幅、文件工具与 bash 全部随新目录接管；`~` 与相对路径可用，无参数显示当前目录。路径片段带目录补全弹窗（↑↓ 选择、Tab/Enter 补全、Esc 关闭，与 `@` 文件补全同款；候选超出一页时 ←→ 翻页、页码显示在提示行，打完的完整路径自动收起，Enter 直接执行）。会话与统计仍归属启动时所在的项目；`/undo` 恢复的是各轮实际所在目录（轮次快照记录轮根）。轮进行中输入会排队到轮结束执行 |
| `/undo [confirm]` | 回滚最近一个有文件改动的轮次（连续使用逐轮回退）：恢复被改文件、删除本轮新建文件；bash/MCP 动过的干净已跟踪文件（含被删）从 git HEAD 写回。轮结束后被手工改过的文件先列出待确认，`/undo confirm` 才覆盖。bash/MCP 对 gitignored 文件的改动不在保证范围 |
| `/sessions [关键词]` | 列出或搜索历史对话（见「会话」） |
| `/resume [序号\|id\|标题片段] [N]` | 恢复历史对话（见「会话」） |
| `/init` | 让 Agent 分析项目并生成 `TRANS.md` |
| `/memory` | 查看用户与项目两级记忆（全局指令 + 两份记忆索引） |
| `/remember <text>` | 手动保存一条全局记忆 |
| `/forget <name>` | 删除一条记忆（先用户级、后项目级） |
| `/search` | 配置联网搜索商与 key |
| `/mcp` | 列出 MCP 服务器的来源、状态、工具数与错误(见「MCP 服务器」) |
| `/skills` | 列出可用技能(名称/来源/描述;`/<技能名>` 直接调用);`/skills install <src> [--project]` 安装外部技能(见「技能」) |
| `/commands` | 列出自定义命令(名称/来源/遮蔽关系;`/<命令名>` 直接调用,见「自定义命令与子 Agent」) |
| `/remote [子命令]` | 通过 SSH 管理远程服务器，查看[完整命令与示例](#远程服务器) |
| `/clear` | 清屏：屏幕清空，重新显示启动横幅；之前的输出进入终端的滚动记录，向上滚动还能看。对话本身继续，模型仍然记得之前的内容 |
| `/exit` | 退出 |

## 远程服务器

在本地启动 `transcode`，在 REPL 中输入 `/remote` 命令。Transcode 通过 SSH 直连服务器，远端无需安装 Transcode、配置模型 API Key 或额外开放端口。

### 第一次连接

输入 `/remote` 后按**空格**，即可逐步选择子命令、服务器、选项和参数值。输入前几个字母可筛选，`↑↓` 选择，`←→` 翻页，`Tab` 或 `Enter` 填入候选，`Esc` 收起菜单。补全不会执行命令，确认整行后再按 `Enter`。

例如输入 `/remote co`，按 `Tab` 补成 `/remote connect `，从列表选中服务器，再按 `Tab` 填入名称、`Enter` 连接。`connect`、`edit`、`remove` 列出已保存的服务器，`switch` 和 `disconnect` 只列出已连接的服务器。

第一次使用时，把下面的用户名和主机名换成自己的，逐行输入。**新服务器默认使用密码**，执行 `connect` 时在隐藏输入框里输入密码即可，不需要先配置 SSH Agent：

```text
/remote add dev deploy@dev.example.com --env development --permission read-only
/remote connect dev
/remote status
/cd
用 glob 列出当前目录下的 Markdown 文件。
/remote disconnect
```

`add` 只保存配置，`connect` 才建立连接。断开后配置仍在，下次直接用 `/remote connect dev`。

### /remote 命令速查

`<…>` 表示要替换的参数，`[…]` 表示可选部分。`id` 是自己取的唯一名称，例如 `dev`。

| 命令 | 作用 |
| --- | --- |
| `/remote` 或 `/remote help` | 显示内置帮助 |
| `/remote list` | 列出所有已保存的服务器，包括未连接的服务器；显示地址、环境、认证方式和权限 |
| `/remote add <id> [user@]host[:port] [选项]` | 新增配置，不覆盖同名条目。端口默认 `22`；省略用户名时取本地 `USER`，未设置则用 `root`，建议显式填写 |
| `/remote connect <id> [--cwd <目录>] [认证选项]` | 连接并设为主目标，保留其他连接。默认沿用已保存的认证方式；指定目录或认证选项只对本次连接生效 |
| `/remote status` | 查看当前是 `LOCAL` 还是 `REMOTE`，以及每台已连接服务器的环境、权限和当前目录；`●` 标记主目标 |
| `/remote switch <id>` | 在已连接的服务器之间切换主目标，不重新登录 |
| `/remote disconnect [id]` | 断开指定服务器；省略 `id` 只断开主目标，不删除配置 |
| `/remote edit <id> <字段> [值]` | 修改已保存的配置。保存成功会断开该服务器，需要重新连接；只有 `cwd` 可以省略值 |
| `/remote remove <id>` | 断开该服务器并删除本地配置，不删除远程文件 |

忘了 `id` 时，输入 `/remote connect` 查看可选配置，或输入 `/remote switch` 查看已连接的服务器和主目标。

### 添加服务器与认证

`/remote add` 在地址后按空格查看选项，`/remote connect` 在服务器名称后按空格查看本次可用的选项。认证方式按**密码 → 私钥 → SSH Agent** 排列，三选一，不会自动轮流尝试。已有配置保持不变。

| 选项 | 说明 |
| --- | --- |
| `--password` 或 `--auth password` | 密码认证（新增时默认，可省略）。只保存认证方式，不保存密码 |
| `--key <私钥路径>` | 使用本地私钥文件，建议填写绝对路径。也可写 `--auth key --key <私钥路径>` |
| `--agent` 或 `--auth agent` | 使用 SSH Agent，先在本地用 `ssh-add` 加载密钥 |
| `--cwd <目录>` | 设置默认远程工作目录，未指定时从远程用户主目录开始 |
| `--env <环境>` | `development`、`staging` 或 `production`。生产环境显示红色 `⚠` 警示，不会自动改为只读 |
| `--permission <策略>` | `read-only`、`confirm-write`（默认）或 `auto`，每台服务器独立设置 |

例如，分别用密码、私钥和 SSH Agent 添加服务器：

```text
/remote add lab user@lab.example.com
/remote add staging deploy@staging.example.com:2222 --key /home/me/.ssh/id_ed25519 --cwd /srv/app --env staging
/remote add build deploy@build.example.com --agent
```

如果只想这次改用密码登录并从指定目录开始，用 `/remote connect staging --password --cwd /srv/app`。**`--password` 后不填密码**，连接时在隐藏输入框中输入。非交互场景可通过 `TRANSCODE_SSH_PASSWORD` 临时提供密码。

### 修改配置与权限

| 字段 | 示例 | 效果 |
| --- | --- | --- |
| `cwd` | `/remote edit dev cwd /srv/app` | 设置以后连接的默认目录；用 `/remote edit dev cwd` 清除设置 |
| `permission` | `/remote edit dev permission confirm-write` | 设置该服务器的工具权限，取值见下方 |
| `environment` | `/remote edit dev environment staging` | 设置环境标签，取值与 `--env` 相同 |
| `keyPath` | `/remote edit dev keyPath /home/me/.ssh/id_ed25519` | 设置本地私钥路径，同时切换到 `key` 认证 |
| `auth` | `/remote edit dev auth password` | 在 `password`、`key`、`agent` 之间切换。未设置私钥时，在补全菜单里选择 `key` 会引导填写 `keyPath` |

修改后用 `/remote connect dev` 重连。`edit` 不支持修改用户名、主机或端口；要沿用同一 `id`，先 `/remote remove dev`，再用新地址和所需选项重新 `add`。

- **`read-only`**：允许 `read_file`、`glob`、`grep`，拒绝 `write_file`、`edit_file` 和所有 `bash` 调用，包括只读的 Shell 命令。
- **`confirm-write`**（默认）：写入和执行命令遵循当前会话的权限模式。REPL 默认是 `auto`，不保证每次写入都询问；需要确认时用 `/mode ask`。
- **`auto`**：远程工具不额外拦截，仍受会话权限模式和规则约束。

### 多台服务器与工作目录

假设已添加上面的 `dev` 和 `staging`，从本地开始：

```text
/remote connect dev
/remote connect staging
/remote status
/remote switch dev
/cd /srv/app
对比 dev 和 staging 上的 /srv/app/package.json，只列出依赖版本差异。
/remote disconnect staging
/remote disconnect
/remote status
```

- **确认执行位置**：最后连接的服务器成为主目标。`bash`、`read_file`、`write_file`、`edit_file`、`glob`、`grep` 默认在主目标执行。跨服务器时直接在对话中点名，模型通过工具参数 `target` 指定已连接的 `id`。状态栏的 `remote:` 显示主目标，工具标题 `remote[<id>]` 显示实际目标。远程 `bash` 同步执行，不支持本地后台任务模式。
- **临时切换目录**：`/cd` 查看主目标的当前目录，`/cd /srv/app`、`/cd ..`、`/cd ~` 分别进入指定目录、上级目录、远程用户主目录。支持 Tab 补全，无需调用模型或重连。每台服务器独立记住本次连接的目录，切换失败时原目录不变，也不会改写默认配置。
- **回到本地**：断开主目标后，剩余连接中最早建立的一台会成为主目标。**只有最后一个连接断开后，工具和 `/cd` 才恢复本地操作**。用 `/remote status` 确认显示 `LOCAL`。

服务器配置默认保存在本地 `~/.transcode/remotes.json`，可用 `TRANSCODE_REMOTES_PATH` 指定其他文件。仓库内的验证脚本：`bun scripts/remote-smoke.ts <host> <user>`（连通性）和 `bun scripts/remote-e2e.ts <host> <user>`（端到端，无需模型 API Key）。

## 接入 multica

multica daemon 支持“自定义 runtime profile”：选择一个已支持的协议家族，但用你自己的可执行文件启动。transcode 实现的是 **ACP** 协议，因此用 `hermes` 家族接入。multica 会用 `<command> acp` 启动它。

### 1. 让 `transcode` 出现在 PATH

二选一：

```bash
# 方式 A：bun link（会把当前包链接到全局 bin）
cd /Users/lindaw/Documents/transcode
bun link

# 方式 B：直接使用绝对路径，后面用 runtime profile set-path 指定
chmod +x bin/transcode.ts
```

确认：

```bash
transcode --version
```

### 2. 创建 runtime profile

```bash
multica runtime profile create \
  --runtime-type hermes \
  --command-name transcode \
  --display-name "Transcode"
```

如果 `transcode` 不在 daemon 的 PATH 上，给它固定一个绝对路径：

```bash
multica runtime profile list
multica runtime profile set-path <profile-id> --path /Users/lindaw/Documents/transcode/bin/transcode.ts
```

### 3. 重启 daemon 并确认注册

```bash
multica daemon restart
multica daemon logs -n 200 | grep -i transcode
```

然后在 multica 里为 Agent 选择 `Transcode` runtime，并开始任务。

### 4. 模型与权限

multica 任务会通过 `session/new` / `session/set_model` 传模型名；环境变量作为默认值：

```bash
export TRANSCODE_MODEL=deepseek
export DEEPSEEK_API_KEY=...
multica daemon restart
```

ACP 默认权限模式是 `auto`（与 REPL 一致）：不发送 `session/request_permission`，仅 `deny` 规则会阻止调用。需要宿主请求授权请设 `TRANSCODE_PERMISSION_MODE=ask`（见 [ACP 权限流程](docs/ACP.md#权限流程)）。设为 `plan` 则只读，并让 Agent 以实施方案（`PLAN READY`）收尾。

## 工具

| 工具 | 说明 | 是否需要授权 |
| --- | --- | --- |
| `read_file` | 文本文件（带行号、offset/limit、超长行截断）；PNG/JPG/GIF/WebP 以多模态图片返回 | 否 |
| `write_file` | 创建/覆盖文件（已存在的文件需先 read 过；返回新文件/变更 diff） | 是 |
| `edit_file` | 精确替换，支持单次多处编辑（`edits[]` 原子应用）；弯/直引号自动归一化 | 是 |
| `glob` | 按 glob 查文件（git 仓库内遵循 `.gitignore`） | 否 |
| `grep` | 正则搜索：上下文行（`context`）、跨行匹配（`multiline`）、`.gitignore` 感知 | 否 |
| `bash` | 用户 shell 执行；**cd 跨调用持久**、登录环境快照、进程组 kill、头尾截断；`run_in_background` 后台运行 | 是（只读命令免确认） |
| `bash_output` | 读取后台任务输出（`task_id` 可选，`wait: true` 等待最多 5s；无 id 时列出全部任务） | 否 |
| `monitor` | 后台任务监控：注册退出通知（仅显示，不自动发起对话）（`interval_seconds` 兜底轮询，默认 3 分钟；默认值可经 `monitor.intervalSeconds` 配置，见「后台任务监控」）；`wait: true` 阻塞至退出（上限 10 分钟）；`cancel: true` 撤注册——结果已另有来路时用，见「后台任务监控」 | 否 |
| `todo_write` | 任务清单（`[x]/[~]/[ ]`），多步任务防漂移；清单由输入框上方的常驻面板实时展示，回执只报一行计数（见「渲染与交互」） | 否 |
| `ask_model` | 单次问答式分派：把子问题发给某角色的模型，答案回入对话 | 否 |
| `dispatch_agent` | 派发子 Agent：独立模型 + 工具白名单 + 自己的回合循环，只回传最终报告 | 是 |
| `web_fetch` | 抓取 URL 返回可读文本（见「联网工具」） | 否 |
| `web_search` | 联网搜索，配置了搜索商之后才对模型可见（见「联网工具」） | 否 |
| `memory_save` | 保存或更新一条记忆：一次一条，跨会话生效；带 `scope` 选用户级/项目级，同名保存即整条重写（见「用户记忆」） | 是 |
| `memory_delete` | 按名称删除一条记忆，先用户级后项目级，可限定 `scope` | 是 |

**`ask` 模式下的 bash 免确认规则**：`ls`/`cat`/`grep`/`git status` 等只读命令（含管道、`2>/dev/null` 等无害重定向）自动放行并在结果行标注 `(read-only)`；写入重定向、命令替换、危险参数（`find -delete`、`sed -i`…）照常逐次确认。连续重复调用（含 A-B-A-B 振荡）会被熔断并引导换路子。

所有路径默认限制在任务 workspace（`cwd`）内；`..` 越界会被拒绝，除非显式设置 `TRANSCODE_ALLOW_OUTSIDE_CWD=1`。

**后台任务监控**：`run_in_background` 起的后台任务退出时不再无人知晓——终端铃（`notifications.enabled` 门控，秒级退出的任务也响）报一声"完成/出错 + 退出码"；调用 `monitor(task_id)` 注册后，REPL 额外显示一行 `🔔 bg-N 已退出 (exit N)`。这条通知不进入输入框、排队列表或模型上下文，也不会自动开始新一轮。忙时等当前轮结束再显示；如果已经通过 `wait: true` 或 `bash_output` 拿到退出结果，就不重复显示。需要模型在当前轮继续处理结果时，使用 `monitor(task_id, wait: true)`。`interval_seconds` 只管兜底轮询（退出通常由 spawn 的 close 钩子瞬时检测，兜底轮询的默认间隔为 3 分钟，可用 `transcode config set monitor.intervalSeconds <秒>` 调整，1–3600）；`wait: true` 阻塞至退出（上限 10 分钟、可被取消），是 ACP 宿主下的 turn 内接棒形态——ACP 无自主开轮通道，空闲退出改发 `notice` 更新（宿主须在 initialize 声明 `clientCapabilities.session.notices`，未声明不发）。退出结局（退出码、时长、成败）一并记入会话统计，`transcode stats` 报告多一行"后台任务: N 个 · 失败 M% · 平均 X 分钟"——只有会话存活期观测到的退出才计数（后台任务可能比 CLI 进程活得久）。

**`cancel: true` 撤注册**：`monitor(task_id, cancel: true)` 取消监控并清除尚未显示的退出通知，不会停止后台任务，也不影响终端铃和统计。任务仍在运行时可以重新注册。

上表“是否需要授权”指 `ask` 模式下未配置规则时的行为。默认 `auto` 不询问，危险操作也会直接执行，除非命中 `deny`。

## MCP 服务器

transcode 可以连接 MCP（Model Context Protocol）服务器，把它们的工具带进会话：stdio 本地进程和 streamable HTTP 两种传输。

配置有三处，同名时 **ACP > 项目 > 用户**（按服务器整名覆盖）：

```jsonc
// ~/.transcode.json（用户级）
"mcpServers": {
  "fetcher": { "command": "npx", "args": ["-y", "mcp-server-fetch"], "env": { "KEY": "..." }, "timeout": 60000 },
  "internal": { "url": "http://intranet:8080/mcp", "headers": { "Authorization": "Bearer x" } }
}
```

```jsonc
// .transcode/mcp.json（项目级；cwd 向上找到 git 根，深目录优先），格式同上
{
  "fetcher": { "command": "uvx", "args": ["mcp-server-fetch"] }
}
```

- ACP 宿主在 `session/new` / `session/load` 里传的 `mcpServers` 数组同样生效（stdio：`{name, command, args?, env?}`；HTTP：`{name, url, headers?}`）。
- 工具以 `mcp__<server>__<tool>` 命名暴露给模型，受权限规则约束（见下节）。服务端声明 `readOnlyHint` 的工具按只读放行，其余默认按“会改动”处理，ask 模式会确认。
- stdio 进程的环境变量**继承当前进程**，配置里的 `env` 覆盖同名变量；`env`/`headers` 只支持字符串值。
- 调用超时默认 60 秒，`timeout`（毫秒）按服务器覆盖；连接超时 REPL 10 秒、ACP 5 秒。
- 连不上的服务器跳过并提示，不影响会话其余功能；中途断连的工具留在工具表里，调用返回明确的错误文本。重连靠重启会话。
- 工具输出超长按统一预算截断；REPL 里 `/mcp` 列出每个服务器的来源、状态、工具数与错误。

管理命令（不必手改 JSON）：

```bash
transcode mcp add codegraph -- codegraph serve --mcp    # stdio；-- 之后的 token 原样
transcode mcp add internal --url http://intranet:8080/mcp --header "Authorization=Bearer x"
transcode mcp add name --scope project --env K=V -- <命令>：加到项目 .transcode/mcp.json
transcode mcp remove name [--scope user|project]
transcode mcp list
```

## 权限规则

`deny` 在三种模式下都生效。`auto` 不询问，`ask` 模式可用规则指定哪些调用免问、哪些必问。规则写在 `~/.transcode.json`：

```jsonc
"permissions": {
  "allow": ["bash(npm test*)", "bash(git diff*)"],
  "ask":   ["bash(git push*)"],
  "deny":  ["read_file(**/.env*)", "edit_file(.transcode/**)", "bash(rm -rf *)"]
}
```

一条规则是 `工具名` 或 `工具名(对象)`，对象按工具分三种：

- **命令**（`bash`）：按词比较。结尾的 `*` 表示“以这些词开头的命令”，没有 `*` 就是整段命令完全相同。`bash(npm test*)` 匹配 `npm test -- --watch`，不匹配 `npm tests`。`a && b` 这类复合命令，allow 要求每一段都被放行，deny 和 ask 只要有一段命中就算。
- **路径**（`read_file`、`write_file`、`edit_file`、`glob`、`grep`）：相对工作区根目录。不含 `/` 的模式按文件名匹配任意深度，`.env*` 连 `config/.env.local` 一起管住；`*` 不跨目录，`**` 跨目录；可以用 `~/`、`/`、`**/` 开头。
- **其它**：`web_fetch(主机名)`、`dispatch_agent(角色)`、`ask_model(角色)`、`memory_save(名称)`、`memory_delete(名称)`；`web_search`、`todo_write`、`bash_output` 只能写工具名。
- **MCP 工具**：`mcp__<server>__<tool>` 管一个工具，`mcp__<server>*` 通配该服务器全部工具。MCP 规则不接受对象；拼错的 server 名不报错，只是永远匹配不到。

每次工具调用按这个顺序判定：

1. `plan` 模式下，变更类工具直接拒绝。模式高于规则。
2. 命中 deny：拒绝，不询问。`auto` 模式下也生效。
3. `auto` 直接放行，包括危险操作和命中 `ask` 的调用。子 Agent 和后台命令同样适用。
4. 危险操作：`ask` 必须单次批准，配置和会话的 allow 均不能跳过；`plan` 拒绝。
5. 命中 ask：`ask` 模式下询问，`plan` 模式下拒绝。只读命令也可能命中。
6. 只读命令和非变更类工具：放行。
7. 命中 allow：放行，结果行标注 `(allowed: 规则)`；否则询问。

**`ask` 模式的危险操作确认**：终端显示风险原因、当前目录及命令或操作对象。按 `y` 仅批准本次，`n` 拒绝，Esc 取消本轮；回车和 `a` 不批准。子 Agent、后台命令也在执行前检查。删除文件或 Docker 卷、Git 强推或丢弃改动、数据库命令、提权、发布、工作区外文件写入、安装技能、删除记忆、变更型 MCP 工具等都需确认。Shell 会逐段判断，解释器脚本、写入重定向、命令替换和不认识的命令保守询问。常用的 `npm install`、`npm run build`、`bun test` 和项目内文件编辑可通过 `allow` 规则免问。

这是工具调用级检查，不是系统沙箱。它无法验证项目构建脚本、依赖安装钩子、别名或远程工具内部的行为；请仅在可信项目和宿主上使用 `auto`。

写错的规则不生效，`/permissions` 里会标出原因，启动时提示一行。改完配置，下一次工具调用就生效。

**本会话的“总是允许”**：授权提示里按 `a`，同类调用在本会话内不再问。记住的范围就是提示里显示的那条规则：

| 这次调用 | 记住的规则 |
| --- | --- |
| `bash`，单段命令 | 前两个词加 `*`，如 `bash(npm test*)` |
| `bash`，其余情况 | 命令原文，如 `bash(bun --version)`（不含危险操作） |
| 文件读写，文件在子目录下 | 所在目录：`edit_file(src/agent/**)` |
| 文件读写，文件在工作区根目录 | 该文件本身：`edit_file(README.md)` |
| `glob`、`grep` | 对象原文；没有对象就是工具名 |
| `web_fetch` | `web_fetch(主机名)` |
| `dispatch_agent`、`ask_model` | `工具(角色)`；没有角色就是工具名 |
| 其它（`web_search`、记忆、待办、后台任务输出） | 工具名 |

三点说明：

- bash 命令的第二个词是选项（如 `rm -rf build`），或命令以 `sh`、`python`、`node` 这类解释器开头，或有好几段，都只记命令原文。
- deny 的路径规则还会检查 bash 命令里以字面量出现的路径参数，所以 `cat .env`、`grep x config/.env` 也拦得住。这只是尽力而为：参数经过变量展开，或者文件由程序自己打开，就管不到。
- 因为配置里的 ask 规则弹出的提示没有 `a`：记住的规则压不过配置里的 ask。

`/permissions` 列出权限模式、配置里的规则、写错的规则和本会话记下的规则；`/permissions clear` 清空本会话记下的规则，不动配置文件。

## 子任务分派

主 Agent 可以把工作派给不同角色的模型（角色经 `/route` 配置，见上文档案与路由）：

- **`ask_model`**：单次专家问答（分析、设计取舍、审查、看图），无工具、一次调用
- **`dispatch_agent`**：多步研究型子任务 —— 子 Agent 用角色档案的模型 + 工具白名单（默认只读三件套）跑自己的循环。上下文契约是**任务进、报告出**：子 Agent 看不到主对话，任务描述必须自包含；只有最终报告回入主对话。派发本身需用户 y/n 授权，子 Agent 禁止递归派发，回合上限 25
- **图片自动代理**：配置了 `routing.vision` 时，工具产生的图片自动经视觉模型转文字描述，主模型无需多模态能力

主对话有防护栏：探索停滞（30 次零写入）自动催促、无视则强制终止（`stalled`）；交付后长尾钻探会被收尾提醒；上下文接近预算自动摘要压缩（预算按 token,CJK 校准估算）。

**上下文预算**（1M 窗口模型如 GLM-5.3、DeepSeek V4 Pro 建议显式设置）：

- `/models` 流程在连通测试后选档：默认(100k)/128k/256k/512k/1M/自定义——按所选模型写入 `autoCompact.byModel`
- `/compact` 无参查看当前生效配置（模型、token 预算、来源层、keepTurns）；`/compact <N>` 仍为手动压缩
- 手改 `~/.transcode.json`：`autoCompact: { contextTokens, byModel: { "glmc:glm-5.3": 1000000 } }`;优先级 byModel > 环境变量（`TRANSCODE_COMPACT_TOKENS`，旧 `TRANSCODE_COMPACT_CHARS` 自动 /4 折算）> 全局 > 默认 100k;`enabled: false` 一键关闭全部自动压缩,值 0 为按层暗门
- 按模型设置的档位同时作为 banner 里模型名后的上下文标注（`[1M]`/`[200K]`，key 为完整 spec）；没设置或设为 0 的模型不显示标注

## 方案先行

`plan` 是一个权限模式：`/mode plan` 或按 Shift+Tab 切过去（循环顺序 auto → ask → plan，`plan` 的下一站回到 `auto`）。该模式下变更类工具全部被拒，Agent 被引导先只读探索、再产出**编号实施方案**（以 `PLAN READY` 结束）；提问照常回答，模式一直保留到你切走为止。方案出来后会提示下一步：按 Shift+Tab 切到 `auto`，或输入 `/mode ask` 保留逐次确认，然后回复“执行” —— 探索和动手分离，防止一上来就改错。

## 上下文

每次 turn 按优先级加载 workspace 下的 `TRANS.md`、`AGENTS.md`、`CLAUDE.md`、`TRANSCODE.md`、`.transcode/AGENTS.md`（存在时）注入系统提示。REPL 里 `/init` 可让 Agent 自行探索仓库并生成 `TRANS.md`（项目背景 / 命令 / 架构 / 约定）。

## 用户记忆

跨会话记住你的偏好、对 Agent 的纠正与各项目的持久事实，分两级存放在 `~/.transcode/`：

- **全局指令** `~/.transcode/TRANS.md`——手写一次、所有项目生效（"所有项目用 bun"、"commit 用中文"）
- **用户级记忆** `~/.transcode/memory/`——跨项目通用的偏好与习惯，一条事实一个文件，`MEMORY.md` 是索引
- **项目级记忆** `~/.transcode/projects/<项目路径>/memory/`——只随本工作区生效的项目事实与仓库惯例（测试、发布流程、踩过的坑），与用户级各自独立一份索引

Agent 有 `memory_save` / `memory_delete` 工具（`ask` 模式下每次写入或删除都会先问你）：`memory_save` 带 `scope` 参数选作用域，不传时按类型路由（`project` 类条目默认落项目级，其余默认用户级）。无需提醒也会自动沉淀：你确认过的习惯、对它的纠正、以及上一个会话里踩过又出现的坑，都会主动记下；动手保存前会先查重，更新既有条目而不是新建重复。**更新语义**：同名保存即删除加重写（不留历史），回复会带出旧内容首行；每条记忆带 `modified` 时间戳，注入时标注日期，提示 Agent"记忆是时点快照，依赖前先验证现状"。也可以直接 `/remember <text>` 手动存（用户级）、`/forget <name>` 删（先用户级后项目级）、`/memory` 查看两级索引。

两级各 12k 字符注入预算，超预算整条省略最低优先级（user > feedback > project > reference）并在提示中注明。记忆目录文件是事实源，`MEMORY.md` 删除后会自动重建。测试与隔离用环境变量 `TRANSCODE_USER_DIR` / `TRANSCODE_PROJECTS_DIR` 覆盖根目录。

## 会话

对话会自动保存，关掉终端之后可以接着聊。

- **自动保存**：每轮结束后写入 `~/.transcode/sessions/<项目目录>/<会话 id>.json`，按项目目录分区（`/a/b` → `-a-b`，`C:\Users\x` → `C--Users-x`）。标题由模型根据首轮对话生成
- **`/new`**：开始新对话。**`/sessions [关键词]`**：按时间倒序列出历史对话（最多 20 条），关键词匹配标题和消息内容
- **`/resume`**：不带参数时弹出**本项目**的会话选择器（↑↓ 选择 · Enter 恢复 · Esc 取消）；`/resume <序号|id|标题片段>` 按最近一次 `/sessions` 列表里的序号、会话 id 或标题片段恢复
- **恢复即压缩**：只保留最近 N 轮原文（`/resume … N` 指定，默认 1），更早的轮次由模型提炼成「前情提要」，聊天区以提要块加最近几轮的形式展示；提炼失败则原样恢复完整对话。负责提炼的模型可以用 `/route compact <档案>` 单独指定

## 渲染与交互

- **静态历史架构**：历史每条只打印一次（Ink `<Static>`），流式输出与输入在底部活动区小面积重绘——打字、生成、长会话都不闪烁；回合进行中活动区只显示流式输出的**尾部窗口**（超出部分顶部注明 `… +N lines`），回合结束完整内容落入历史
- **`Ctrl+X` 快速切换模型**：空闲时每按一次直接切到下一个已配置模型并保存为默认值。只循环已保存的网关和明确选过的模型，不展开厂商目录，不弹窗、不联网、保留草稿和对话。新增或配置模型仍用 `/models`。
- **`ctrl+o` 展开明细**：多工具回合折叠为一行摘要（`… +N lines (ctrl+o 展开明细)`）。按 ctrl+o 在输入框上方展开最近一个折叠回合的工具明细，再按收起；展开时 `↑` / `↓` 切换到更早或更近的折叠回合，`Esc` 收起。明细放不下时只显示尾部，顶上注明还有多少行。对话记录里不会多出内容，同一个回合可以反复展开；Agent 生成中按 ctrl+o 没有反应，新一轮对话开始时自动收起
- **`/clear` 语义**：只清屏，不重置对话。屏幕上的内容先被推进终端的滚动记录（向上滚动还能看到），然后清屏、重新显示启动横幅；模型仍然记得之前的内容。要开始新对话用 `/new`（在下面接着，不清屏）
- **`/cd` 与退出目录**：子进程改不了你 shell 的工作目录——退出 transcode 后终端仍停在启动时的目录。用 `/cd` 切换过本地目录的会话在退出时把最后所在的本地目录写入 `~/.transcode/last-cwd`（未切换不写），想让终端跟过去可以包一个函数：

  ```bash
  # zsh / bash,放进 rc 文件;用 t 代替 transcode 启动
  t() { transcode "$@"; cd "$(cat ~/.transcode/last-cwd 2>/dev/null || .)" }
  ```

  目录已被删除等读不到的情况回退原目录（`|| .`）
- **切换模型后的头部**：启动横幅只打印一次、无法原地改写——`/models` 切换成功后在切换行下方重印一份头部，`Model:` 为当前模型
- **输入排队**：Agent 工作时照常打字、回车，内容排进队列（显示在输入框上方，每条以 `⏎` 开头）；回合自然结束后自动发送下一条。Esc 取消或回合报错后队列冻结，空回车续发，Esc 清空
- **任务清单面板**：`todo_write` 建的清单不再一次次全文刷进转录——输入框上方一个常驻活面板实时显示进度：表头 `▸ 任务 已完成/总数`，≤4 项逐条展示（`[x]`/`[~]`/`[ ]`，进行中项高亮），超过 4 项折叠为「当前步 + 计数行」（当前步永远可见），全部完成收成一行 `✓ 任务 n/n 全部完成` 停到下一轮开始。`/new` 开新对话清空，`/resume` 从历史最后一次 `todo_write` 防御式重建（畸形数据不炸）；长文案按终端列宽裁剪、换行/制表符折叠为空格，面板行数有上限
- **`@` 引用文件**：输入 `@` 加路径片段会弹出文件列表（先按子串、再按字符顺序匹配），↑↓ 选择，Tab / Enter 补全路径；候选超出一页时 ←→ 翻页（页码在提示行），@ 的匹配也不再截断——subsequence 段全量可达
- **`/` 命令补全**：弹出前缀匹配的命令，↑↓ 选择，Tab / Enter 补全，Esc 关闭
- **↑ / ↓**：翻出之前输入过的内容
- **Esc**：先关掉打开的弹窗或选择器；生成中则取消当前回合；队列非空则清空队列；都没有时退出程序
- **回合完成通知**：长任务跑完、出错、或权限确认在等你时，终端收到一声铃（OSC 9 系统通知 + BEL 兜底，写 stderr）——切走窗口也会被叫回来。默认 10 秒内短轮不响，Esc 取消不响；`~/.transcode.json` 的 `notifications` 段可调（见「升级与自动更新」节的配置说明）。开启 `notifications.voice` 后这些时机同时**语音播报**——权限等待念确认提示、跑完念简短小结、出错念任务出错，三平台用系统自带 TTS
- **授权提示**：危险操作仅 `y` 允许一次；普通提示 `y` 或回车允许这一次，提供 `a` 时可在本会话总是允许同类调用（提示里写明将记住的规则），`n` 拒绝。详见「权限规则」

## 联网工具

- **`web_fetch`**：零配置开箱即用。抓 URL 返回可读文本（HTML 剥离为文本 + 标题，text/json 原样，二进制给类型/大小提示）；支持 gbk/gb2312 页面解码，512KB / 20k 字符上限，15s 超时
- **`web_search`**：搜索商由你配置，transcode 只提供实现（厂商无关，GLM/DeepSeek 路由下同样可用）。支持 Tavily 与 Brave，配置两条路：
  - **`/search` 交互**：选搜索商 → 输 key → 发真实测试查询验证 → 自动写入配置
  - **手改 JSON**：`~/.transcode.json` 的 `webSearch: { provider: "tavily" | "brave", apiKey: "…" }`，改完下一轮生效

未配置时 `web_search` 对模型不可见（不浪费轮次）；配置存在但无效会在启动时提示一行。请求使用诚实 UA（`Mozilla/5.0 (compatible; transcode/<version>)`），部分强防护站点可能 403。用 Bun 运行时（如 `bun link` 之后直接跑）联网请求会自动识别 `HTTP(S)_PROXY`；npm 全局安装走 Node，暂不支持代理。

## ACP 协议

支持的方法、事件格式、权限流程和调试方式见 [docs/ACP.md](docs/ACP.md)。

## 目录

```
bin/transcode.ts   可执行入口
src/
  acp/             ACP JSON-RPC 传输、server、session
  agent/           Agent 循环、权限模式、系统提示、用户记忆
    tools/         工具实现（读写、搜索、bash、子任务分派、联网、记忆）
  provider/        多模型注册、自定义网关、角色路由、联网搜索
  mcp/             MCP 服务器连接与管理
  skills/          技能发现与安装
  custom/          自定义命令与文件定义子 Agent
  snapshots/       轮次快照（/undo 恢复）
  screens/         Ink REPL 与渲染辅助
  sessions/        会话存储与压缩
  tui/             键盘输入拆分
  commands.ts      REPL 命令
  config.ts        ~/.transcode.json 读写
  config-cli.ts    transcode config 命令行管理
  upgrade.ts       transcode upgrade 与自动更新
  run.ts           transcode run 非交互执行
  stats-report.ts  transcode stats 效率报表
  cli.ts           命令行入口分发
  main.tsx         REPL 入口
docs/              ACP.md、迭代路线 roadmap.md、开发准则与 friction/Windows 清单
scripts/           构建、版本同步与 ACP 冒烟脚本
```

## 技能(Skills)

目录式技能(`<name>/SKILL.md`),渐进加载:系统提示只列名称+描述,模型判断任务匹配后经 `skill` 工具按需载入正文;也可 `/<技能名> 参数` 直接调用(与工具同一展开路径)。发现顺序:内置 > `~/.transcode/skills` > `.transcode/skills`(向上至 git 根)> 兼容 `.claude/skills`、`.agents/skills`;同名先到先得。frontmatter 支持 `name`/`description`/`when_to_use`/`argument-hint`/`user-invocable`/`disable-model-invocation`,未知键忽略;正文可 `${SKILL_DIR}`、`$ARGUMENTS`、`$1..$N` 占位。

**安装外部技能**:`/skills install <目录|SKILL.md 路径|git URL> [--project]`——自动识别来源内按任意常见布局(Claude 布局/`skills/*`/根目录)的技能并拷入共享的 `~/.agents/skills/`(其他 agent 装的也能直接用,反之亦然);会话里说「把 X 装成技能」同样生效(skill_install 工具,受权限确认)。

## 自定义命令与子 Agent

与技能同一套「一个 `.md` 文件即一个扩展」的思路,不改代码:

**自定义命令**:`~/.transcode/commands/<名>.md`(用户级,所有项目可用)或 `.transcode/commands/<名>.md`(项目级,cwd 向上找到 git 根;两级都兼容 `.claude/commands`)。文件名去掉 `.md` 就是命令名,`/<名> 参数` 调用,展开成一条用户消息发给模型;frontmatter 支持 `description`、`argument-hint`,正文支持 `$ARGUMENTS`(全部参数原文)与 `$1`..`$N` 占位。同名先到先得:内置命令 > 原生目录(用户 → 项目就近)> 兼容目录;`/commands` 列出全部条目、来源与遮蔽关系,斜杠补全弹窗同样会列出。

**文件定义子 Agent**:`~/.transcode/agents/<名>.md`(用户级)或 `.transcode/agents/<名>.md`(项目级),注册为 `dispatch_agent` 的一个角色——正文即子 Agent 的系统提示,frontmatter:

| 字段 | 说明 |
| --- | --- |
| `name` / `description` | 调用名(缺省用文件名)与给主模型的派发指引 |
| `model` | 档案 spec,取值同 `/route`(如 `glmc`、`openai:gpt-4o`);缺省用会话当前模型 |
| `tools` | 工具白名单。写死即作者契约:调用方不可放宽也不可收窄(显式传 `tools` 参数会报错);缺省为派发默认的只读三件套(`read_file`、`glob`、`grep`) |

系统提示会把可用子 Agent 列给主模型,按 `dispatch_agent(role)` 派发;`/route` 显式配置的同名角色优先于文件。派发仍需授权,子 Agent 照旧禁止递归派发。
