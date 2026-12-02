# Changelog

从 0.18.0 起记录每个用户可见的变更,更早版本见 git log。遵循语义化版本;行为变化以 **变更** 标注。

## [0.22.0] - 2026-12-02

### 新增

- `/undo` 文件快照与撤销:每轮首个变更动作前快照将被改文件的原状态到 `~/.transcode/snapshots/`(声明式写工具改前钩 + git 仓库内脏区预快照),`/undo` 恢复最近一个有改动的轮次,连续使用逐轮回退;轮内新建的文件一并删除,bash/MCP 动过的干净已跟踪文件(含被删与被改)从 git HEAD 写回(只读 git,不动仓库)。轮结束后被手工改过的文件先列出,`/undo confirm` 才覆盖。回滚后向对话注入系统通告,模型基于当前磁盘状态继续。快照 30 天 / 每会话 50 轮自动回收,单文件 10 MiB / 单轮 100 MiB 上限。仅 REPL;ACP 与 `transcode run` 行为不变。如实报告的盲区:bash/MCP 对 gitignored 文件的改动、超限文件、基线时已删除/重命名的路径。

## [0.21.0] - 2026-12-01

### 变更

- 依赖迁移至 @langchain 1.x + openai 7 + zod 4:根除每次启动的 Node `punycode` DEP0040 弃用告警(来自 openai 4 的 node-fetch 兜底链)。GLM 两个网关修复(assistant 历史 tool_calls 参数字符串出站、无 role SSE 流注入)经真实网关两阶段冒烟验证存活。
- **Node 下限 20 → 22**(openai 7 的 engines 要求;Node 20 已于 2026-04 EOL)。
- MCP 工具 schema 的出站 JSON Schema 形状随 LangChain 1.x 原生转换器修正:可选参数不再被标为必填,可空以 `["type","null"]` 表达,并附 `additionalProperties: false`。

## [0.20.0] - 2026-12-01

### 新增

- transcode run 非交互执行(默认 readonly,`--mode auto` 放开;`--format json` 含 `ok`、用量、工具清单与会话 id,供脚本与 CI 使用)。失败(连接重试耗尽、轮次停滞/上限、中断)退出码 1 且 `ok:false`;非交互没有问人通道,`ask` 判定一律按拒绝处理。

### 变更

- 自动更新默认改为**每次启动都查** registry(原为 24h 节流——一天连发多版会被节流拦下,只能手动升级);`TRANSCODE_UPDATE_INTERVAL_HOURS` 可恢复节流窗口。

## [0.19.2] - 2026-12-01

### 变更

- 每轮 token 行补充单位:`Σ in 12.3k · out 456 tokens`;网关未返回数字时显示 `Σ ? tokens`。

## [0.19.1] - 2026-12-01

### 新增

- token 用量显示(消费 0.19.0 的会话统计):每轮回复尾部显示 `Σ in/out` 一行;输入框下方 mode 行旁显示上下文占用百分比(`ctx 42%`),≥85% 转黄提示接近压缩阈值;`/new` 复位、`/resume` 即时刷新。

### 变更

- banner 的 `Dir:` 标签由红色改为黄色:红色读作报错;蓝/青系在 Windows PowerShell 蓝色背景下不可读。

## [0.19.0] - 2026-12-01

### 新增

- **会话统计**(本地可观测性,非遥测):token 用量、工具调用(含对象归类)、权限问答(含"总是允许"极性)、slash 命令、轮次耗时、压缩次数,随会话记录每轮原子落盘;会话结束(REPL 退出 / ACP `session/close`)折叠写入 `~/.transcode/stats/<项目>/<会话id>.json`。
  - 隐私红线:bash 对象只记命令前两个词并复用权限规则的赋值剥离(密钥不入档);不记文件内容与消息正文;纯本地,不联网上报。
  - 子 agent(`dispatch_agent`)的 token 与工具调用并入父会话;`TRANSCODE_STATS_DIR` 可覆盖统计目录。

## [0.18.0] - 2026-12-01

### 变更

- 模型上下文窗口的后缀显示(如 `[1M]`)改从 `autoCompact.byModel` 配置读取,不再依赖内置模型表——新模型无需发版即可配置。
