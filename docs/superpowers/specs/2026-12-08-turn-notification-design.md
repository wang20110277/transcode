# 回合完成通知 — 设计

日期:2026-12-08 · 状态:设计已批准(brainstorming 当轮:BEL+OSC 9 双发写 stderr、10s 阈值、权限等待也响、ACP 不动)

## 意图

roadmap「之后」盘点七项之一(2026-12-06):REPL 长任务「跑完了不知道」——0.25.0 心跳解决了「活着吗」,这块解决「结束了/需要你回来」。`run` 同样受益(进程结束同响);ACP 宿主经 `stopReason` 自行通知,本设计不动 ACP。

## 设计

### 发射器

- 新模块 `src/notify.ts`:`notify(message: string)` 向 **stderr** 写 `\x1b]9;{message}\x07`(OSC 9)+ `\a`(裸 BEL)。iTerm2/WezTerm 出系统通知(走开也看得见),不识别 OSC 9 的终端静默吞掉序列,裸 BEL 兜底响铃——同一发字节覆盖两档终端能力。
- 消息中文、复用 `formatElapsed` 同源格式:`完成 · 耗时 3m 4s`、`出错 · 耗时 …`、`等待权限确认 · {工具标题}`、`run 完成 · …`、`run 失败 · …`。

### 触发点(三处)

1. **REPL 轮末**(`REPL.tsx` handleSubmit 的 finally):非 abort(自然结束或出错)且 `elapsed ≥ minSeconds` → 响;Esc 取消不响(人就在键盘前)。abort/自然/出错三分支在 finally 处已可判(`endedNaturally` + `controller.signal.aborted`)。
2. **REPL 权限确认**(askInTerminal 入口):弹出即响,**不受 minSeconds 约束**——「需要你」不是「跑完了」,第 2 秒弹的权限同样要把人叫回来。一轮多次 ask 就多次响:被第一声叫回的人看得见后续,且多数终端前台静音/仅视觉铃,可接受。消息带工具标题。
3. **run 结束**(cli.ts,executeRun 返回后):非用户中断(stopReason ∉ {cancelled, refusal})且 `elapsed ≥ minSeconds` → 响;elapsed 由 cli 层包 Date.now() 差。失败 stopReason(stalled/max_turn_requests/stream_error)响 `run 失败`。

### 配置

- config 增 `notifications: { enabled?: boolean; minSeconds?: number }`;normalize 同 autoUpdate 惯例:缺省 `enabled: true`、`minSeconds: 10`,不可识别值安静回默认。`minSeconds: 0` 合法 = 每轮都响。
- 进 `transcode config set/get/unset` 白名单:`notifications.enabled`(boolean)、`notifications.minSeconds`(nonnegInt),list 如实展示。

### 非目标(取舍记录)

- **ACP 零变化**:stdio 是 JSON-RPC,写字节污染协议;stderr 归宿主日志通道。宿主已有 stopReason,通知是宿主 UX(Zed/multica 自理)。
- **stdout 不写**:`run --format json` 的 stdout 保持机读纯净(`JSON.parse` 不容忍前导控制字节);REPL 里 ink 拥有 stdout,stderr 同样到终端。
- **焦点检测(DEC 1004)不做**:要动 stdin 解析器且 tmux 默认不转发 focus 事件;阈值 + 终端自身铃声配置已控噪。
- **OSC 777/99(kitty)不发**:目标终端面 BEL+OSC 9 已覆盖,少发一个是一个。
- **focus-then-notify、通知聚合、自定义消息模板**不做。

## 验收口径

- 10s+ 轮自然结束后 stderr 出现 OSC 9 + 裸 BEL,消息含耗时(formatElapsed 同源);<10s 轮零输出;Esc 取消零输出;出错轮响且消息标错。
- 权限确认出现即响(不受阈值约束),消息带工具标题。
- `transcode run` 成功完成(≥阈值)响;cancelled/refusal 静默;`--format json` stdout 无任何控制字节。
- `transcode config set notifications.enabled false` 后三处全静默;`notifications.minSeconds 0` 每轮响;get/list 如实。
- ACP 通道字节零变化;全量回归绿。
