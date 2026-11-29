# bash 长任务实时进度(滚动尾随)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** bash 前台长任务执行期间,REPL 活动工具行下方滚动显示输出尾随块(方案 A)。

**Architecture:** 新事件 `tool_progress {name, tail}` 由 bash 工具节流发射(发送端归一 \r、窗口化快照,REPL 零累积);REPL busy 块内渲染 ≤6 屏行的尾随窗,占用期间文本 tail 预算减 6(总帧高不变);ACP 显式丢弃并给 forwardEvent 兜底补 type 守卫。

**Tech Stack:** TypeScript ESM、React-ink、bun test。无新依赖。

**Spec:** `docs/superpowers/specs/2026-11-30-bash-live-progress-design.md`(含 2026-11-30 builder 审查轮三条裁定,随计划同读)

## Global Constraints

- 不新增 npm 依赖;测试名中文;`bun test`;TDD(先失败测试再实现)。
- 常量(spec 钉死):节流 `150ms`(trailing);tail 快照 `2000` 字符;尾随块总高 ≤6 屏行**含**折叠头行(有折叠时内容 5 行);文本 tail 预算占用期间由 `rows-15` 减 6。
- Ink 短帧红线:尾随块存在时**总帧高严格不变**;所有行预算用 `Math.max(…, 1)` 钳底。
- tool_progress 只进本机 UI,不进模型上下文、不入会话记录、不改 tool_result 契约。
- `run_in_background` 路径、嵌套子代理(dispatch)不发射;bash 工具为单例对象、无 deps 注入(测试用真实命令时序)。

## Review Focus

1. **\r 未闭合尾行**(brew/curl 主场景):行尾 `\r` 无 `\n` 时按终端语义先剥尾随 `\r` 再取段,尾行不为空。→ Task 1 测试"未闭合尾行剥尾随 \r 再取段"。
2. **tool_result 后的迟到发射**:close 时取消节流计时器,事件先于结果返回。→ Task 1 测试"cancel 后不再发射"、Task 2 测试"事件序列止于 close 前"。
3. **高频输出(yes 类)**:150ms 内多次 push 只发一次 + trailing 一次。→ Task 1 测试"密集 push 合并"。
4. **极小终端**(rows ≤ 21):文本预算 `rows-15-6` 为负时钳底,帧不塌。→ Task 3 测试"预算钳底"。
5. **静默任务**(sleep):无输出零发射、空 tail 不渲染空块。→ Task 2 测试"无输出不发射"、Task 3 测试"空 tail 不渲染"。

---

### Task 1: bash-progress 纯件(归一 + 节流)

**Files:**
- Create: `src/agent/tools/bash-progress.ts`
- Test: `src/agent/tools/bash-progress.test.ts`

**Interfaces:**
- Produces:

```ts
/** \r 终端语义归一:完整行取最后 \r 之后的段;未闭合尾行先剥尾随 \r 再取段。 */
export function normalizeTail(raw: string): string;
export interface ProgressEmitter {
  push(tail: string): void;   // 节流发射(leading 满足间隔即发;不满则排 trailing 一次)
  cancel(): void;             // 清掉 trailing 计时器,此后不再发射
}
/** intervalMs 生产恒 150;参数化供测试。 */
export function createProgressEmitter(
  emit: (tail: string) => void,
  intervalMs = 150,
): ProgressEmitter;
```

- [ ] **Step 1: 写失败测试**

用例:①`"abc\rdef"`(完整行)→ `"def"`;②`"## 45%\r"`(未闭合尾行)→ `"## 45%"`;③`"A\rB\r"` → `"B"`;④`"l1\nl2"` 原样;⑤`"l1\nX\rY"` → `"l1\nY"`;⑥节流:interval 50ms,连 push 三次不同值,t0+50~t0+120 间只收到首末两个值(trailing 兜底);⑦cancel 后 push 不再发射;⑧静默 150ms 后无 trailing 重复(同值不重发由调用侧保证,此处只钉 cancel 语义)。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/tools/bash-progress.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现**

`normalizeTail`:`split('\n')`,末段若为原串的未闭合尾行(`raw` 不以 `\n` 结尾)且以 `\r` 结尾则先剥一个 `\r`;每行取 `line.slice(line.lastIndexOf('\r') + 1)`。`createProgressEmitter`:记录 `last` 时间戳与 pending trailing `setTimeout`,push 时满间隔即发、否则(重)排 trailing;`cancel` 清计时器并置死。

- [ ] **Step 4: 跑绿**

Run: `bun test src/agent/tools/bash-progress.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/agent/tools/bash-progress.ts src/agent/tools/bash-progress.test.ts
git commit -m "feat: tail normalization and throttled progress emitter"
```

### Task 2: tool_progress 事件全链(bash 发射 + 类型 + ACP 守卫)

**Files:**
- Modify: `src/agent/loop.ts:30`(AgentEvent 加变体)
- Modify: `src/agent/tools/types.ts:33`(emit 签名加宽)
- Modify: `src/agent/tools/bash.ts:469` 起与 close/error 分支
- Modify: `src/acp/session.ts:344`(forwardEvent 显式分支 + 兜底守卫)
- Test: `src/agent/tools/bash.test.ts`、`src/acp/session.test.ts`

**Interfaces:**
- Consumes: `normalizeTail`/`createProgressEmitter`(Task 1)
- Produces: `AgentEvent` 变体 `{ type: 'tool_progress'; name: string; tail: string }`;`ToolContext.emit` 收 `{ type: 'tool_call' | 'tool_progress'; … }`。

- [ ] **Step 1: 写失败测试**

bash.test.ts(沿用现有 fake ctx 装配,`emit` 收集事件):①`echo a; sleep 0.25; echo b` → 至少两个 tool_progress,首尾 tail 分别含 `a`/`b`,且每个 tail 经 normalizeTail(`printf 'x\rY\n'` 类命令验证 \r 已归一);②`sleep 0.3` 零 tool_progress;③事件全部先于 execute 的 resolve(收集数组末尾无 close 后追加)。session.test.ts(沿用现有 host mock 装配):④构造 `forwardEvent({type:'tool_progress', name:'bash', tail:'x'} as never)` → 无 sendUpdate、不抛;⑤伪未知类型事件同样不抛(兜底守卫生效)。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/tools/bash.test.ts src/acp/session.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

loop.ts 变体;types.ts 加宽;bash.ts 前台路径:维护 `let combined = ''`,两个 data handler 里 `combined = (combined + chunk).slice(-2000)` 后 `emitter.push(normalizeTail(combined))`;emitter 在 spawn 前创建、`child.on('close'/'error')` 首行 `emitter.cancel()`。ACP:forwardEvent 顶部 `if (event.type === 'tool_progress') return;`,并把末段兜底包进 `if (event.type === 'tool_result')`。

- [ ] **Step 4: 跑绿 + 类型**

Run: `bun test src/agent/tools/bash.test.ts src/acp/session.test.ts && bun run typecheck`
Expected: PASS / 0 error

- [ ] **Step 5: Commit**

```bash
git add src/agent/loop.ts src/agent/tools/types.ts src/agent/tools/bash.ts src/acp/session.ts src/agent/tools/bash.test.ts src/acp/session.test.ts
git commit -m "feat: bash emits throttled tool_progress; ACP drops it safely"
```

### Task 3: REPL 尾随块渲染

**Files:**
- Create: `src/screens/tool-tail.ts`
- Test: `src/screens/tool-tail.test.ts`
- Modify: `src/screens/REPL.tsx`(onEvent 分支、liveTool 加 name、busy 块 2330-2341、liveTail 预算 2179、清除时机)

**Interfaces:**
- Consumes: `tool_progress` 事件(Task 2)、`sliceLiveTail`(src/screens/live-view.ts)
- Produces:

```ts
export interface ToolTailView { header?: string; visible: string; hidden: number; frameRows: number; }
/** 总高 ≤6 含头行(裁定③):先按 6 窗口,hidden>0 时内容重算 5;frameRows = 内容行 + 头行。 */
export function renderToolTail(tail: string, columns: number): ToolTailView;
/** 尾随块占用时文本 tail 的行预算。rows ≤ 21 时钳底 1。 */
export function textTailBudget(rows: number, toolTailActive: boolean): number;
```

- [ ] **Step 1: 写失败测试**

tool-tail.test.ts:①短 tail(≤6 行)原样、无 header、frameRows=行数;②长 tail(12 行)→ visible 为末 5 行 + header `(… 前 7 行已折叠)`、frameRows=6;③单行超宽按屏行折算;④`textTailBudget(24, true) === 3`、`(21, true) === 1`、`(24, false) === 9`;⑤空 tail → `{header: undefined, visible: '', hidden: 0, frameRows: 0}`。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/screens/tool-tail.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

tool-tail.ts 按签名;REPL:`liveTool` state 加 `name`,并新建 `liveToolRef` 作镜像(`setLiveTool` 处同步赋值——onEvent 闭包读 state 会陈旧,上轮 Minor 39 同型坑);onEvent 加分支——`tool_progress` 且 `pendingCalls > 0` 且 `liveToolRef.current?.name === event.name` 时 `setLiveToolTail(event.tail)`;`tool_call`/`tool_result` 分支首行 `setLiveToolTail('')`;busy 块 liveTool 行下渲染 `renderToolTail` 结果(`│ ` 前缀、dimColor、header 单独行);`liveTail` 的 maxLines 改 `textTailBudget(stdout?.rows ?? 24, toolTail非空)`;liveTool 复位处(setLiveTool(null))同步清 tail。

- [ ] **Step 4: 全量验证**

Run: `bun test && bun run typecheck`
Expected: 0 fail / 0 error

- [ ] **Step 5: Commit**

```bash
git add src/screens/tool-tail.ts src/screens/tool-tail.test.ts src/screens/REPL.tsx
git commit -m "feat: REPL renders scrolling bash tail under the active tool row"
```

---

## 收尾

全分支 fresh reviewer(按 [[feature-workflow-and-review-gate]])→ 修复 → 手工验收(spec 五条:`brew install poppler` 滚动可见、sleep 无空块、高频不闪、ACP 无崩、后台任务不变)→ `npm version patch`(0.15.2)→ push → `npm publish`。
