# transcode run(非交互执行)— 设计

日期:2026-12-01 · 状态:设计已确认(权限默认经用户拍板) · 基线:transcode 0.19.2

## 意图

`transcode run "提示词"` 一条命令非交互执行一次 agent 任务:不进 Ink REPL,结果打到 stdout,给内网脚本、Windows 计划任务、CI 与管道用。这是 REPL(人)、ACP(宿主程序)之外的第三种壳,复用同一个 agent 内核与全部基础设施(会话、统计、上下文层级、压缩、权限规则)。

## 一、CLI 形态

```
transcode run "提示词" [--format text|json] [--mode readonly|auto|plan] [--model <spec>]
```

- 子命令挂在 `src/cli.ts`(现有 version / help / models / acp / mcp / upgrade 旁);提示词是唯一位置参数,缺省报用法退出码 1。
- `--format`:text(默认,人读)/ json(机器读)。
- `--mode`:**默认 readonly**;`auto` 放开变更类工具;`plan` 同 REPL 的 plan 模式。非交互没有问人通道,`requestPermission` 不接线——机械判定(规则/模式)照常生效,配置的 ask 类交互在 run 里等价于拒绝。
- `--model`:模型 spec;缺省用与 REPL 相同的默认解析(preferredModel / TRANSCODE_MODEL / 配置,plan 时核对具体函数)。
- 工作目录 = process.cwd(),与 REPL 一致(会话 slug、上下文层级、路径限制都随 cwd)。

## 二、执行路径(src/run.ts)

- 新模块 `src/run.ts` 导出 `executeRun(options)` 纯编排层:解析模型 → `buildSystemPrompt(loadProjectContext(cwd))`(上下文层级照常)→ `runAgentLoop`(单轮,tools = `AGENT_TOOLS`)→ 会话落盘 + 统计落盘 → 返回 `{ exitCode, stdoutText, json? }`。cli 层只做参数解析与打印。
- **v1 不接 MCP**:一次性进程里管理 stdio 子进程收益低,内置工具覆盖首批场景(见非目标;配置存在时忽略并 stderr 一行提示)。
- 上下文预算与自动压缩沿用 `resolveContextTokens`(spec 解析,autoCompact 配置生效)。
- 事件照常产生(usage / toolCall / roundEnd),run 结束:会话记录存 `~/.transcode/sessions/`(新会话 id),统计经 `foldRecord + writeStatsFile` 落 `~/.transcode/stats/`——与 REPL/ACP 同一套,`sessionId` 进 json 输出供后续 `/resume`。
- **权限拦截的引导**:mode 非 auto 且本轮存在被权限拒绝的工具调用时,stderr 追加一行:`提示:任务需要变更类操作,加 --mode auto 放开(当前 <mode>)`。检测信号用事件里 `toolCall.error`(loop 的拒绝结果 ok=false),plan 时核对文案区分度,不区分则按此宽松判定。

## 三、输出格式

- **text**:stdout 只放最终 AI 回复全文(管道安全);每个工具调用在 stderr 打一行 `⚙ <name> <object> ✓/✗`(诊断可见、不污染 stdout)。
- **json**:执行完成后 stdout 打单个 JSON 对象(非流式):

```jsonc
{
  "ok": true,                 // stopReason === 'end_turn'
  "stopReason": "end_turn",
  "reply": "…最终回复…",
  "sessionId": "…",           // 可用于 /resume 继续
  "model": "glm-5.3",
  "mode": "readonly",
  "cwd": "/path",
  "usage": { "input": 0, "output": 0, "cacheRead": 0, "unknownCalls": 0 },
  "toolCalls": [{ "name": "read_file", "object": "src", "error": false, "durationMs": 4 }]
}
```

  - usage 与 toolCalls 直接由本轮 events 折叠(与 REPL 的 Σ 行同一口径;`unknownCalls` 诚实缺失)。
- 两种格式下,模型/运行错误:stderr 一行错误原文,退出码 1;json 模式额外在 stdout 打 `{ok:false, stopReason:"refusal", error:"…"}`。

## 四、退出码

- 0:任务正常结束(含模型答复"做不到"——那是回复,不是失败)。
- 1:用法错误 / 模型或运行错误 / 权限拦截导致无果而终(配合 §二 的 stderr 引导)。

## 五、测试

- `src/run.test.ts`:`TRANSCODE_MOCK=1` + mock model 注入——readonly 下 mutating 工具被拒且 stderr 引导出现;`--mode auto` 下 mock bash 工具执行;json 结构完整(usage/toolCalls/sessionId);会话与 stats 文件真实落盘(隔离 env,复用现有约定);退出码矩阵。
- 子进程集成:`node dist` 不可用则 `bun bin/transcode.ts run …` 冒烟,text 模式 stdout 恰为回复。
- README「REPL 命令」外补一段 run 用法;CHANGELOG 未发布段补一行。

## 方案取舍

- **A(本设计)**:独立 `run.ts` 编排层,cli 只解析打印。可测(mock 注入)、REPL/ACP/run 三壳并列清晰。
- B:逻辑塞进 cli.ts —— 否。参数解析与执行耦合,子进程测试才测得到核心。
- C:复用 ACP session 的 prompt() —— 否。ACP 带宿主回写、MCP、标题升级等会话态,run 是一次性进程,只需其 1/3 的路径。

## 非目标(v1)

- MCP 工具接入、`--resume`/`--continue` 续会话、stdin 并入提示词、流式输出、并行多任务、超时参数(`timeout` 命令可包)、费用计算。
