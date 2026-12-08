# 回合完成通知 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** REPL 轮末/权限等待、`transcode run` 结束时向 stderr 发 OSC 9 + BEL 终端通知,10s 阈值、config 可关。

**Architecture:** 新 `src/notify.ts` 拥有发射器与三条门控(轮末阈值/权限等待免阈值/run 停因分类);config 增 `notifications` 段(normalize 惯例同 autoUpdate);REPL 两个挂钩点(handleSubmit 的 finally、askInTerminal 交互分支)、cli.ts run 一个挂钩点;config CLI 白名单收两个标量字段。

**Tech Stack:** TypeScript ESM(`.js` 后缀导入)、bun test、ink(REPL)。

**Spec:** `docs/superpowers/specs/2026-12-08-turn-notification-design.md`

## Global Constraints

- 用户可见文案中文;消息 copy 由 spec 钉死(见 Task 2)。
- 零新依赖;测试零出网(子进程测试全走 `TRANSCODE_MOCK=1`)。
- ACP 通道字节零变化:任何通知写入不得进入 `src/acp/` 路径的 stdio。
- 通知一律写 **stderr**;`run --format json` 的 stdout 不得出现任何控制字节。
- commit message 末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 测试命令:`bun test <file>`(如 `bun test src/notify.test.ts`)。

## Review Focus

1. `run --format json` stdout 混入 BEL/OSC 字节会让 `JSON.parse` 崩 → Task 4 子进程测试断言 stdout 无 `\x07`、无 `\x1b]9` 且 JSON.parse 成功。
2. elapsed 恰等于 minSeconds 的边界——「≥ 才响」语义写反成 `>` 就漏 → Task 2 单测钉 `elapsed === minSeconds` 响。
3. 权限 auto/readonly 模式秒答(根本没有等待)不应响 → 铃挂在 askInTerminal 的交互 Promise 分支内(早退之后),Task 3 集成测试断言默认模式只读工具轮无 `等待权限确认` 字节。
4. 手改 config 坏值(负数/NaN/字符串/数组)不得破坏启动或通知路径 → Task 1 单测逐形态钉回默认。
5. `enabled: false` 必须把权限等待也静默(不只轮末)→ Task 2 单测钉 `notifyPermissionWait` 关闭态零写入。

---

### Task 1: config `notifications` 段与 normalize

**Files:**
- Modify: `src/config.ts`(TranscodeConfig + 新 normalizer,紧挨 autoCompact 惯例)
- Test: `src/config.test.ts`

**Interfaces:**
- Produces(Task 2/3/4/5 依赖):
  - `interface NotificationsConfig { enabled?: boolean; minSeconds?: number }`
  - `interface NormalizedNotifications { enabled: boolean; minSeconds: number }`
  - `normalizeNotifications(raw: unknown): NormalizedNotifications`
  - `TranscodeConfig.notifications?: boolean | NotificationsConfig`

- [ ] **Step 1: 写失败测试**(仿既有 normalizeAutoUpdate 用例风格)

```ts
describe('normalizeNotifications', () => {
  test('缺省 → 默认开、10s', () => {
    expect(normalizeNotifications(undefined)).toEqual({ enabled: true, minSeconds: 10 });
  });
  test('false 简写 → 关、minSeconds 仍默认', () => {
    expect(normalizeNotifications(false)).toEqual({ enabled: false, minSeconds: 10 });
  });
  test('合法对象透传(含 minSeconds: 0)', () => {
    expect(normalizeNotifications({ enabled: false, minSeconds: 0 }))
      .toEqual({ enabled: false, minSeconds: 0 });
  });
  test('坏值逐字段回默认:非布尔、负数、NaN、Infinity、字符串', () => {
    expect(normalizeNotifications({ enabled: 'yes', minSeconds: -1 }))
      .toEqual({ enabled: true, minSeconds: 10 });
    expect(normalizeNotifications({ minSeconds: Number.NaN })).toEqual({ enabled: true, minSeconds: 10 });
    expect(normalizeNotifications({ minSeconds: Number.POSITIVE_INFINITY })).toEqual({ enabled: true, minSeconds: 10 });
    expect(normalizeNotifications({ minSeconds: '10' })).toEqual({ enabled: true, minSeconds: 10 });
  });
  test('垃圾形态(null/数组/字符串)整体回默认', () => {
    expect(normalizeNotifications(null)).toEqual({ enabled: true, minSeconds: 10 });
    expect(normalizeNotifications([1])).toEqual({ enabled: true, minSeconds: 10 });
    expect(normalizeNotifications('on')).toEqual({ enabled: true, minSeconds: 10 });
  });
});
```

- [ ] **Step 2: 跑测确认失败**

Run: `bun test src/config.test.ts`
Expected: FAIL(normalizeNotifications 未定义)

- [ ] **Step 3: 实现**

在 `src/config.ts` 按 normalizeAutoUpdate 同型实现:`DEFAULT_NOTIFICATIONS = { enabled: true, minSeconds: 10 }`;`raw === false` → 关;非对象回默认;逐字段 `typeof obj.enabled === 'boolean'` 否则 true,`typeof obj.minSeconds === 'number' && Number.isFinite && >= 0` 否则 10。`TranscodeConfig` 加 `notifications?: boolean | NotificationsConfig;` 带一行注释(回合完成/权限等待终端铃;坏值回默认不破坏启动)。

- [ ] **Step 4: 跑测通过**

Run: `bun test src/config.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/config.test.ts
git commit -m "feat(config): notifications 段——回合通知开关与阈值(minSeconds,默认 10s)"
```

---

### Task 2: `src/notify.ts` 发射器与三条门控

**Files:**
- Create: `src/notify.ts`
- Test: `src/notify.test.ts`

**Interfaces:**
- Consumes: `normalizeNotifications`、`NormalizedNotifications`(Task 1);`formatElapsed`(`src/screens/elapsed.ts`)。
- Produces(Task 3/4 依赖):

```ts
export type BellWriter = (s: string) => void;
const writeStderr: BellWriter = (s) => { process.stderr.write(s); };

/** OSC 9(带消息,iTerm2/WezTerm 出系统通知;不识别的终端静默吞)+ 裸 BEL 兜底。 */
export function emitBell(message: string, write: BellWriter = writeStderr): void;

/** REPL 轮末/run 结束。subject: ''=REPL 轮,'run'=transcode run。返回是否真的发了。 */
export function notifyTurnEnd(kind: 'done' | 'error', elapsedSeconds: number,
  settings: NormalizedNotifications, subject = '', write?: BellWriter): boolean;

/** 权限确认弹出即响,不受 minSeconds 约束。 */
export function notifyPermissionWait(title: string,
  settings: NormalizedNotifications, write?: BellWriter): boolean;

/** run 停因分类:cancelled/refusal=用户或宿主中断→skip;失败族→error;其余→done。 */
export function runStopKind(stopReason: string): 'done' | 'error' | 'skip';
```

消息 copy(spec 钉死,单测逐条断言):
- `('', 'done', 184)` → `完成 · 耗时 3m 4s`
- `('', 'error', 5)` → `出错 · 耗时 5s`
- `('run', 'done', 12)` → `run 完成 · 耗时 12s`
- `('run', 'error', 90)` → `run 失败 · 耗时 1m 30s`
- `notifyPermissionWait('write: /tmp/x')` → `等待权限确认 · write: /tmp/x`

字节形状:`\x1b]9;{message}\x07` 然后 `\x07`(两条独立 write)。

- [ ] **Step 1: 写失败测试**(注入捕获 writer:`const cap: string[] = []; const w = (s) => { cap.push(s); }`)

覆盖:emitBell 字节形状;notifyTurnEnd 关闭态零写返回 false;`elapsed < minSeconds` 零写;`elapsed === minSeconds` 响(边界);`minSeconds: 0, elapsed: 0` 响;四种消息 copy 逐条;notifyPermissionWait 关闭态零写(Review Focus #5)、开启态消息 copy;runStopKind 六停因(end_turn→done、stalled/max_turn_requests/stream_error→error、cancelled/refusal→skip、未知值→done)。

- [ ] **Step 2: 跑测确认失败**

Run: `bun test src/notify.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现**

门控顺序:enabled → 阈值(elapsed < minSeconds 才拦,相等放行)→ emitBell。runStopKind 用 Failure_HINTs 同款字面量族(`cancelled`/`refusal`/`stalled`/`max_turn_requests`/`stream_error`),与 `src/run.ts:41` 的键保持一致(注释互链,改停因时两处同改)。

- [ ] **Step 4: 跑测通过**

Run: `bun test src/notify.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/notify.ts src/notify.test.ts
git commit -m "feat: notify 模块——OSC 9+BEL 发射、轮末阈值门控、权限等待与 run 停因分类"
```

---

### Task 3: REPL 接线(轮末 finally + askInTerminal 交互分支)

**Files:**
- Modify: `src/screens/REPL.tsx`(finally 块 `~1345-1368`;askInTerminal `~966-996`)
- Test: `src/screens/repl.integration.test.ts`

**Interfaces:**
- Consumes: `notifyTurnEnd`、`notifyPermissionWait`(Task 2);`normalizeNotifications`、`loadConfig`(REPL 已 import loadConfig,见 `~1008`)。

- [ ] **Step 1: 写失败集成测试**(新 describe「回合完成通知」,沿用现有 harness:TRANSCODE_CONFIG_PATH 临时 config、scripted model、stderr spy)

stderr spy 形态(spy `process.stderr.write`,finally 里还原):

```ts
const cap: string[] = [];
const orig = process.stderr.write.bind(process.stderr);
process.stderr.write = ((s: string) => { cap.push(s); return true; }) as typeof process.stderr.write;
try { /* …测试体… */ } finally { process.stderr.write = orig; }
```

四条用例:
1. **轮末响**:config `{"notifications":{"minSeconds":0}}`,普通提交一轮(现有 scripted model 的 glob/read_file 轮即可),等轮落地帧;断言 cap 中出现 `\x1b]9;完成 · 耗时 ` 与 `\x07`。
2. **短轮静默**:config `{}`(默认 minSeconds 10,mock 轮毫秒级),同一轮跑完;断言 cap 中无 `\x07`(其它 stderr 噪音不滤,只看铃字节)。
3. **Esc 取消不响**:config `{"notifications":{"minSeconds":0}}`(阈值 0 也不响才钉得住「取消永不响」),SLOW-MARK 慢流提交,出现 generating 帧后 `instance.stdin.write('\x1b')`,等 `(cancelled)` 帧;断言无 `\x07`。
4. **权限等待响**(Review Focus #3 同时覆盖):scripted model 加 PERM-MARK 分支——prompt 含 `PERM-MARK` 时第 1 轮发 `write_file` tool_call chunk(args `{"path":"/tmp/transcode-repl-it-perm.txt","content":"x"}`,路径在 /tmp 不碰仓库;回答 n 拒绝,无写发生),第 2 轮收尾文本。config minSeconds 0 + `/mode ask`(`pressEnter(instance, '/mode ask')`)后提交;等权限问题帧;断言 cap 含 `等待权限确认 · write`;`pressEnter(instance, 'n')` 收尾轮。
5. **出错轮响且标错**(spec 验收口径):scripted model 加 ERR-MARK 分支——prompt 含 `ERR-MARK` 时 stream 抛 `new Error('模拟失败')`;config minSeconds 0 提交;等 `⚠ 模拟失败` 帧;断言 cap 含 `\x1b]9;出错 · 耗时 `。

- [ ] **Step 2: 跑测确认失败**

Run: `bun test src/screens/repl.integration.test.ts`
Expected: FAIL(无铃字节)

- [ ] **Step 3: 实现两个挂钩点**

- `askInTerminal`(`REPL.tsx:971` 的 `return new Promise` 体内,`setPhase('permission')` 前):`notifyPermissionWait(request.title, normalizeNotifications(loadConfig().notifications));`——auto/readonly 早退之后,只在实际弹问题时响。
- `handleSubmit` finally(landLive 之后、队列续发之前):

```ts
const bellKind = controller.signal.aborted ? 'skip' : endedNaturally ? 'done' : 'error';
if (bellKind !== 'skip') {
  notifyTurnEnd(bellKind, Math.floor((Date.now() - turnStartedAt) / 1000),
    normalizeNotifications(loadConfig().notifications));
}
```

elapsed 在 finally 现取(错误路径走不到 try 里的 turnEndedAt)。

- [ ] **Step 4: 跑测通过 + 心跳/token 行回归**

Run: `bun test src/screens/repl.integration.test.ts`
Expected: PASS(含既有心跳、token 行、queue 用例)

- [ ] **Step 5: Commit**

```bash
git add src/screens/REPL.tsx src/screens/repl.integration.test.ts
git commit -m "feat(repl): 轮末与权限等待终端铃——取消不响,阈值内短轮不响"
```

---

### Task 4: `transcode run` 结束铃

**Files:**
- Modify: `src/cli.ts`(run 分支 `~139-148`)
- Test: `src/run.cli.test.ts`

**Interfaces:**
- Consumes: `notifyTurnEnd`、`runStopKind`(Task 2);`normalizeNotifications`、`loadConfig`(Task 1/config.ts)。

- [ ] **Step 1: 写失败子进程测试**(沿用 spawnRun helper;config 经 TRANSCODE_CONFIG_PATH 注入)

三条:
1. config `{"notifications":{"minSeconds":0}}` + `run 你好` → `proc.stderr` 含 `run 完成 · 耗时 ` 与 `\x07`;stdout 仍恰为 `[mock] 你好`。
2. 同 config + `--format json` → `JSON.parse(proc.stdout)` 成功且 `stdout` 不含 `\x07` 也不含 `\x1b]9`(Review Focus #1:铃必须在 stderr,stdout 机读纯净)。
3. config `{}`(默认 10s,mock 轮瞬间完成)→ `proc.stderr` 不含 `\x07`。

(cancelled/refusal 静默由 runStopKind 单测钉,Task 2;子进程无法确定性制造用户中断。)

- [ ] **Step 2: 跑测确认失败**

Run: `bun test src/run.cli.test.ts`
Expected: FAIL(无铃)

- [ ] **Step 3: 实现**

cli.ts run 分支:`executeRun` 前取 `startedAt = Date.now()`,返回后:

```ts
const kind = runStopKind(result.stopReason);
if (kind !== 'skip') {
  notifyTurnEnd(kind, Math.floor((Date.now() - startedAt) / 1000),
    normalizeNotifications(loadConfig().notifications), 'run');
}
```

放在结果打印之前(先响铃再出文本)。

- [ ] **Step 4: 跑测通过 + run 单测回归**

Run: `bun test src/run.cli.test.ts src/run.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts src/run.cli.test.ts
git commit -m "feat(run): transcode run 结束终端铃——用户中断不响,json stdout 零污染"
```

---

### Task 5: config CLI 白名单与展示

**Files:**
- Modify: `src/config-cli.ts`(SETTABLE `~78`、sectionObject/leafExplicitlySet/readLeaf 联合类型 `~147-172`、TranscodeRaw `~205`、新增 notificationsLines、list 组装处、CONFIG_USAGE 示例)
- Test: `src/config-cli.test.ts`

**Interfaces:**
- Consumes: `NotificationsConfig`、`normalizeNotifications`(Task 1)。

- [ ] **Step 1: 写失败测试**

- `set notifications.enabled false` → 退出 0;get 显 `notifications.enabled = false`(无「(默认)」标)。
- `set notifications.minSeconds 30` → 退出 0;get 显 30。
- `set notifications.minSeconds -1` → 拒参退出 1(`需要 >=0 的整数`)。
- `set notifications.minSeconds abc` → 拒参退出 1。
- 未设置时 `get notifications.minSeconds` → `10(默认)`。
- `list` 输出含 `notifications.enabled` 与 `notifications.minSeconds` 两行。
- `unset notifications.enabled` → 移除后再 get 显默认。

- [ ] **Step 2: 跑测确认失败**

Run: `bun test src/config-cli.test.ts`
Expected: FAIL(未知字段)

- [ ] **Step 3: 实现**

- SETTABLE 加 `'notifications.enabled'`(boolean)、`'notifications.minSeconds'`(nonnegInt);`SettableField.section` 联合加 `'notifications'`。
- `sectionObject`/`leafExplicitlySet`/`readLeaf` 的参数联合加 `| NotificationsConfig`;TranscodeRaw 加 `notifications?: boolean | NotificationsConfig`。
- `notificationsLines(raw)` 仿 autoCompactLines:normalize 后两行 + leafExplicitlySet 决定「(默认)」标;接到 list 的 autoCompactLines 之后。
- CONFIG_USAGE 示例块补 `transcode config set notifications.enabled false` 一行。

- [ ] **Step 4: 跑测通过**

Run: `bun test src/config-cli.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/config-cli.ts src/config-cli.test.ts
git commit -m "feat(cli): transcode config 收 notifications.enabled/minSeconds 进白名单与 list"
```

---

### Task 6: README 与 CHANGELOG

**Files:**
- Modify: `README.md`(config 说明块 `~161-176`)
- Modify: `CHANGELOG.md`(顶部新版本段)

- [ ] **Step 1: README**

- config 字段说明(autoUpdate 条目旁)加:`"notifications": { "enabled": true, "minSeconds": 10 }`——回合完成/出错与权限等待时的终端铃通知(OSC 9 + BEL,写 stderr);10 秒内短轮不响,`minSeconds: 0` 每轮响,`"notifications": false` 一键关。
- 「set 只开放 `autoUpdate.*` / `autoCompact.*`」行扩为含 `notifications.*`。

- [ ] **Step 2: CHANGELOG**

顶部加 `[0.27.0] - 2026-12-XX` 段(日期发版时定):新增——回合完成通知(REPL 轮末/权限等待/run 结束;OSC 9+BEL 写 stderr、10s 阈值、config notifications 可调;Esc 取消与用户中断不响;ACP 不动,宿主经 stopReason 自理)。

- [ ] **Step 3: 全量回归**

Run: `bun test`
Expected: 全绿

- [ ] **Step 4: Commit**

```bash
git add README.md CHANGELOG.md
git commit -m "docs: README/CHANGELOG — 回合完成通知"
```
