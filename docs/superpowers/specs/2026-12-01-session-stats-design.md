# 会话统计(session stats)— 设计

日期:2026-12-01 · 状态:设计已确认 · 基线:transcode 0.18.0

> 【裁定 2026-12-01·计划阶段】① permission 事件在 `requestPermission` **实现处**(REPL `askInTerminal` / ACP `askPermission`)发出,不在 loop——loop 的 `RequestPermission` 只回 boolean,拿不到 "always";规则/模式的机械 deny 不属人问,由 `toolCall.error` 覆盖。② decision 枚举拆为 `allowed` / `denied` / `alwaysAllowed` / `alwaysDenied`(ACP 的 `reject_always` 有极性);`ask` = 四者之和。③ usage 事件**始终发**(token 字段可缺省),`unknownCalls` 因此可数;原"没给就不记"语义作废。④ 对象归类:glob/grep 记 pattern(非路径);web_search 记 query 前两词(无域名);web_fetch 记 hostname。⑤ roundEnd 以一次 `runAgentLoop` 调用为一轮;子 agent 的 roundEnd 并入父回合时丢弃(父轮已计墙钟),usage/toolCall 保留。

## 意图

每个会话结束后,把本次对话的观测数据落盘到 `~/.transcode/stats/`:token 消耗、调了哪些工具(含对象)、权限问答、slash 命令与 skill、轮次耗时、压缩次数。作为后续纠正与调优的依据,也是用量显示(roadmap 第 7 项)的数据层。

核心判断:**会话文件里已经存了每轮完整的 `tool_calls`(名字+参数)和工具结果,缺的只有 token 与"不可从消息推导"的行为事件**(权限问答、slash 调用、耗时)。所以不做并行记账系统,而是:

1. `SessionRecord` 增加**事件数组**,随现有每轮落盘走(崩溃安全,ACP 免费获得,resume/分叉天然携带);
2. 会话结束时用一个**纯函数折叠**出统计,写入 stats 目录;文件丢了可随时重生成(幂等)。

## 一、事件与记录结构

- `src/sessions/stats.ts` 定义判别联合 `SessionEvent`:

```ts
type SessionEvent =
  | { type: 'usage'; model: string; inputTokens?: number; outputTokens?: number;
      cacheReadTokens?: number; ts: number }
  | { type: 'toolCall'; name: string; object?: string; error: boolean; durationMs: number; ts: number }
  | { type: 'permission'; name: string; decision: 'allowed' | 'denied' | 'always'; ts: number }
  | { type: 'slash'; name: string; ts: number }
  | { type: 'roundEnd'; durationMs: number; ts: number }
  | { type: 'compaction'; keptTurns?: number; ts: number };
```

- `SessionRecord` 增加可选 `events?: SessionEvent[]`;`serialize` 原样存 JSON,旧会话文件无此字段,读取时按 `[]` 处理(store 兼容)。
- 事件累积:loop 每轮返回值增加 `events: SessionEvent[]`(本轮内发生的事件),调用方(REPL / ACP `session.ts`)把返回的 events 并进自己的累积数组,`buildSessionRecord` 时随 record 落盘。`SessionRecordInput` 增加 `events?: SessionEvent[] | null`,为空不写字段。

## 二、事件产生点(接线)

- **usage**(`loop.ts`):流式结束的 final chunk 读 `usage_metadata`(LangChain 统一字段),记模型 id(实际执行本轮的)、input/output/cacheRead。网关没给 → 不记该次 token,由折叠阶段计为 `unknownCalls`。**不估算、不二次请求补账**。子 agent(`dispatch_agent`)内部走同一 `runAgentTurn`,返回的 events 由父回合并入——子 agent 的 token 与工具调用一并入账。标题生成(`generateTitle`)不是任务路径,不计。
- **toolCall**(`loop.ts` 工具执行处,现有 `totalToolCalls` 旁):name + 对象归类 + `error`(工具结果为错误时 true)+ 耗时。对象归类复用权限规则的同款逻辑:bash 记前两个词,read/write/edit/glob/grep 记路径(目录级:read 记目录,write/edit 记具体文件),web_fetch/web_search 记域名,其余工具省略 object。
- **permission**(`loop.ts` 的 `requestPermission` 调用点):decision 取 allowed / denied / always("总是允许"单独算,它是规则沉淀的信号)。
- **slash**(REPL 命令派发链 `commands.ts` / skills 调用点):命中的内置命令 / 自定义命令 / skill 名。
- **roundEnd**(`loop.ts` 返回前):本轮耗时。
- **compaction**(压缩执行处,`compact.ts` 的调用方):自动压缩与 `/compact` 都算。
- REPL 与 ACP 走同一 loop,以上事件两条路径自动同源;只有 slash 是 REPL 独有。

## 三、折叠与统计格式

- 纯函数 `foldRecord(record: SessionRecord): SessionStats`,表驱动测试的主对象。输出:

```jsonc
{
  "schema": 1,
  "sessionId": "…", "cwd": "…", "title": "…",
  "startedAt": 0, "endedAt": 0, "durationMs": 0, "rounds": 12,
  "coverage": "full",            // full=事件覆盖全部轮次;partial=中途恢复的旧会话,恢复前无事件
  "tokens": { "input": 0, "output": 0, "cacheRead": 0, "unknownCalls": 2 },
  "models": { "glm-5.3": 8 },    // 模型 id → 调用次数(路由分布)
  "tools": { "read_file": { "count": 20, "errors": 1, "objects": ["src/…"] } },
  "permissions": { "ask": 3, "allowed": 2, "denied": 0, "always": 1, "byTool": { "bash": 3 } },
  "skills": { "doc-release": 2 }, // slash 调用名 → 次数
  "compactions": 1
}
```

- `coverage: 'partial'` 判定:record 无初始 events 但 messages 数明显多于事件覆盖的轮次时,如实标注——旧会话恢复后继续用的场景,恢复前的轮次不补事件、不计 token(诚实缺失)。
- `objects` 每工具最多记前 50 个去重对象,防长会话膨胀;计数不截断。

## 四、落盘

- 目录:`~/.transcode/stats/<projectSlugDir(cwd)>/<sessionId>.json`,镜像 sessions 目录布局;环境变量 `TRANSCODE_STATS_DIR` 整体替换根目录(测试隔离,与 `TRANSCODE_SESSIONS_DIR` 同约定)。
- 写入复用 store 的 tmp + rename 原子写模式。
- 时机:REPL 退出路径(`useApp().exit` 之前)与 ACP `session/close` 各折叠写一次;写失败只 stderr 警告一行,**不影响会话本身**(事件已在会话记录里,无损)。
- 不做的补救路径:SIGKILL 丢的只是"折叠产物",事件无损,下次从 record 重生成即可。

## 五、隐私红线(机械保证)

- 不记 API key、不记文件内容、不记消息正文;
- bash 只记前两个词(与权限规则归纳同逻辑,`curl -H "Authorization: …"` 不会全文入档);文件只记路径;网页只记域名;
- stats 目录固定在用户目录(`~/.transcode/`),不进用户仓库,不受工作区路径限制约束;
- 会话记录本身已有完整消息,本设计不新增任何更细粒度的内容记录。

## 六、测试

- `stats.ts` 纯函数表驱动:各类事件折叠、unknown 计数、objects 截断、partial coverage、空事件(旧会话)。
- store 兼容:旧格式(无 events)读取与再保存;events 往返一致。
- 接线:REPL 集成测试(隔离 `TRANSCODE_STATS_DIR` + `TRANSCODE_SESSIONS_DIR`)跑两轮后退出,断言 stats 文件存在且 token/tool 计数正确;ACP 走现有 smoke 脚本加一项 close 后的文件断言。
- 权限事件:ask 被拒后 stats 的 denied 计数(复用权限测试的隔离约定)。

## 方案取舍

- **A(本设计)**:事件随会话记录 + 纯函数折叠。单一事实源,崩溃安全,ACP/resume 免接线,统计可再生。代价:SessionRecord 结构扩展 + 各落盘点穿线 events(改动面大但每处都是一行级)。
- B:独立 live recorder 对象在 loop 里边跑边攒 —— 否。并行状态要跟 resume / ACP 多会话 / 崩溃对账,维护成本高于收益。
- C:不记事件,统计全部从 messages 推导 —— 否。token 与权限问答、耗时不可推导,观测面只剩一半;tool 对象归类还得重做一遍解析。

## 非目标(v1)

- UI 显示(roadmap 第 7 项)、按天聚合 rollup、`/stats` 命令、自动分析与上报(遥测仍然不做)、旧会话补事件、子 agent 单独归档(其事件并入父会话)。
