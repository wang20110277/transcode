# bash 长任务实时进度(方案 A:滚动尾随)— 设计

日期:2026-11-30 · 状态:设计已确认 · 基线:transcode 0.15.1

> 【裁定 2026-11-30·builder 审查轮】① `\r` 归一按终端语义:完整行取最后 `\r` 之后的段;**未闭合的尾行**(尚无 `\n`)若以 `\r` 结尾,先剥掉这个尾随 `\r` 再取段——curl/brew 进度条运行中尾行不为空;② 布局以渲染节为准并修正矛盾句:尾随块在活动工具行下方、busy 块内部,即文本 tail **之下**(工具行今天就在文本 tail 下方,"之上"一句系笔误);③ 尾随块总高 ≤6 屏行**含**"(前 N 行已折叠)"头行:有折叠时内容窗口 5 行,文本 tail 预算恒减 6,总帧高严格不变。

## 意图

bash 前台长任务(brew install、npm install、测试套件)执行期间,REPL 只有 spinner 与工具行,用户不知道进展、只能干等。让执行中的输出**滚动尾随**显示在活动工具行下方:内容直接可见,回答"到哪了",不只是"卡没卡"。

## 现状与通道(都是现成的)

- bash 工具 spawn 后把 stdout/stderr 攒进字符串(`bash.ts:469-473`,上限 MAX_BASH_OUTPUT*3),结束才随 tool_result 返回。
- 工具运行中可经 `ctx.emit` 发事件(dispatch_agent 已用此通道转发标题)。
- REPL live 区有防闪烁尾随窗口(`sliceLiveTail`,按折叠屏行预算)与活动工具行(`setLiveTool`,REPL.tsx:840)。
- **约束**:ACP `forwardEvent`(`acp/session.ts:344`)末段是无 type 守卫的 tool_call_update 兜底——新事件类型不显式分支会读 `event.output` 崩溃。
- **事实**:工具串行执行(阶段三才做并行),进度事件无需携带 toolCallId,归属"当前 pending 调用"无歧义。

## 事件:tool_progress

`AgentEvent` 新增变体:

```ts
| { type: 'tool_progress'; name: string; tail: string }
```

- `tail`:发送端已组合、已窗口化的**尾部快照**(stdout+stderr 合并后取末 ~2000 字符),REPL 零累积直接渲染。
- 无 toolCallId(串行执行,归属当前 pending 调用);`name` 恒为 bash 工具名,渲染端校验。

## 发送端(bash.ts,仅前台路径)

- 现有 `child.stdout/stderr.on('data')` 累积不动;每 chunk 后更新组合尾部缓冲。
- 节流发射:距上次发射 ≥150ms 才发(trailing:静默期后最后一批也发一次),仅在有新数据时。
- **`\r` 归一(终端语义)**:完整行取最后 `\r` 之后的段;未闭合尾行以 `\r` 结尾时先剥该尾随 `\r` 再取段——运行中的进度条尾行恒有内容。节流计时器在进程 close 时取消,杜绝 tool_result 之后的迟到发射。
- 权限:execute 在授权后才运行,进度自然只在授权后出现;Esc 取消随现有 abort 链,子进程死即静默。
- `run_in_background` 路径**不**发射(自有日志文件模型)。嵌套子代理(dispatch)的 bash 进度不外层转发(dispatch 只转发 tool_call,现状一致)。

## 渲染(REPL)

- `onEvent` 新分支:`tool_progress` → `setLiveToolTail(event.tail)`(仅当 `pendingCalls > 0` 且 `event.name` 与当前活动工具匹配,防串台)。
- live 区在活动工具行(`⚙ terminal: …`)下方、busy 块内部渲染尾随块(即文本 tail 之下、输入框上方——工具行今天就在该位置,布局结构不变):每行加 `│ ` 前缀、暗色。
- **块高与帧预算**:块总高 ≤6 屏行,含折叠头行——无折叠时内容窗口 6 行,hidden>0 时内容 5 行 + `(… 前 N 行已折叠)` 一行;块占用期间文本 tail 预算从 `rows-15` 减 6(总帧高严格不变,维持 Ink 短帧约束——live-view 重work 的红线)。窗口化经 `sliceLiveTail(tail, 内容行数, columns-4)`。
- **清除**:收到任意 `tool_result` 或新 `tool_call` 即清 `liveToolTail`;轮次结束走现有 landLive 复位。完成后内容不重复落 stream——bash 输出仍按现状进折叠明细(ctrl+o 可回看),尾随块只是运行时的镜像。
- 模型文本流(`text` 事件)到达时尾随块保持。

## ACP

`forwardEvent` 顶部加显式分支:`tool_progress` 静默丢弃(v1 无协议对应);同时给末段兜底补 `event.type === 'tool_result'` 守卫,防未来新类型再踩同一坑。

## 非目标(v1)

- 并行工具的进度归属(等阶段三并行落地再补 toolCallId)。
- ACP/宿主侧进度上报(无协议对应;宿主可后续用 tool_call_update in_progress 扩展)。
- 后台任务(bashOutput 模型不变)、非 bash 工具的进度(web_fetch 等)、尾随块的滚轮/翻页交互。
- 运行中把完整输出落盘或入史(现状不变:tool_result 才是记录)。

## 安全

- tail 是发往本机 UI 的镜像,不进模型上下文、不入会话记录,不改变工具结果契约。
- 输出可能含敏感串(API key 回显)——与现有 tool_result 可见性同级,不新增暴露面。

## 验收口径

- `brew install poppler` 运行中:工具行下出现 `│ ` 尾随块,内容随输出滚动、末几行可见,\r 进度条只显示最终段;完成后尾随块消失、轮次摘要照旧。
- `sleep 5 && echo done`:静默任务无尾随块(无数据不发射),不空占帧。
- 60s 高频输出任务(`yes` 类):渲染不闪烁、UI 不卡(节流 + 帧预算生效)。
- ACP 会话跑长 bash 任务:无崩溃、无多余 session/update。
- `run_in_background` 任务:行为与现在完全一致。
