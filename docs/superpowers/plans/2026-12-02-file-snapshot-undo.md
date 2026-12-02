# 文件快照与撤销 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每轮文件改动前快照原状态到 `~/.transcode/snapshots/`,REPL `/undo` 多层逐轮回退,不动用户仓库的 git 历史。

**Architecture:** 独立快照引擎 `src/snapshots/`(store 管磁盘布局与 meta,engine 管轮生命周期与撤销);声明式写工具改前钩 + git 脏区预快照(延迟到本轮首个变更动作);`ToolContext.snapshot` 贯穿 loop/dispatch;REPL 拦截 `/undo`。

**Tech Stack:** TypeScript + bun(test),仅 node: 内置模块(`fs`/`path`/`crypto`/`child_process`),无新依赖。

**Spec:** `docs/superpowers/specs/2026-12-02-file-snapshot-undo-design.md`(裁定与盲区清单以 spec 为准)

## Global Constraints

- Node >= 22(`package.json` engines 已声明);bun:test;零新依赖。
- 快照只写 `TRANSCODE_SNAPSHOTS_DIR ?? ~/.transcode/snapshots/`,绝不写用户仓库(含 `.git`);从 git 只读(`status`/`show`),不写。
- 上限:单文件 10 MiB(`DEFAULT_MAX_FILE_BYTES`)、单轮累计 100 MiB(`DEFAULT_MAX_TURN_BYTES`);超限进未覆盖清单,不静默。
- GC:30 天 / 每会话留 50 轮。
- 用户可见文案中文,与现有 REPL 风格一致;测试名可中文(现有惯例)。
- ACP 与 `transcode run` 零行为变化:只有 REPL 构造 TurnSnapshot 并传参;loop/dispatch 仅透传(透传本身对未传者无副作用)。

## Review Focus

1. **porcelain 路径含空格/CJK**:`-z` NUL 分隔不引用,解析不得按空格切;测试用带空格文件名。(Task 3)
2. **基线时已删除(D)/重命名(R)条目**:无可拷原内容,不崩溃,进未覆盖清单。(Task 3)
3. **轮中途 Esc 中止**:finally 里的 seal 仍落盘部分快照,`/undo` 可恢复已发生的改动。(Task 4、7)
4. **`/undo` 在 busy / 空会话 / 无可撤销轮**:给出中文提示,不崩溃、不消费栈。(Task 7)
5. **超限大文件**:跳过拷贝、列入未覆盖、轮继续不阻塞。(Task 2)

---

### Task 1: 快照存储层 `src/snapshots/store.ts`

**Files:**
- Create: `src/snapshots/store.ts`
- Test: `src/snapshots/store.test.ts`

**Interfaces:**
- Produces(Task 2-5、7 消费):

```ts
export interface TurnMeta {
  files: Record<string, string>;        // encodedName -> 工作区相对路径(正斜杠)
  created: string[];                    // 本轮新建的相对路径
  uncovered: string[];                  // 如实报告不可恢复的相对路径(D/R/超限)
  gitRestore: string[];                 // 本轮被删的干净已跟踪文件,undo 时从 HEAD 恢复
  touchedAfter: Record<string, string>; // seal 时哈希:存在=sha256 hex,缺失=''
  toolsSeen: { bash: boolean; mcp: string[] };
}
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_TURN_BYTES = 100 * 1024 * 1024;
export function snapshotsRoot(): string; // process.env.TRANSCODE_SNAPSHOTS_DIR ?? join(homedir(),'.transcode','snapshots')
export function encodeRelPath(rel: string): string;   // rel.split(sep).join('/') 后 encodeURIComponent
export function decodeRelPath(encoded: string): string;
export function turnDir(sessionId: string, turnNo: number): string; // snapshotsRoot()/sessionId/turnNo
export function readTurnMeta(sessionId: string, turnNo: number): TurnMeta | null;
export function writeTurnMeta(sessionId: string, turnNo: number, meta: TurnMeta): void; // tmp+rename 原子
export function deleteTurn(sessionId: string, turnNo: number): void;
export function latestTurnNo(sessionId: string): number;  // 目录内最大数字名;无则 0
export function sessionIds(): string[];
```

- [ ] **Step 1: 写失败测试** — `snapshotsRoot` 尊重 `TRANSCODE_SNAPSHOTS_DIR`;`encodeRelPath('a b/中文.ts')` 往返;`writeTurnMeta`→`readTurnMeta` 往返;`latestTurnNo` 在 `['3','17','meta 垃圾文件']` 目录下返回 17;`deleteTurn` 删目录。
- [ ] **Step 2: 跑测试确认失败** — Run: `bun test src/snapshots/store.test.ts` · Expected: FAIL(模块不存在)。
- [ ] **Step 3: 实现** — 纯 fs/path,无 git。meta 读写 JSON.parse 兜底 null。
- [ ] **Step 4: 跑测试确认通过** — Run: `bun test src/snapshots/store.test.ts` · Expected: PASS。
- [ ] **Step 5: Commit** — `git add src/snapshots/store.ts src/snapshots/store.test.ts && git commit -m "feat(snapshots): turn storage layout, meta IO, path encoding"`

### Task 2: TurnSnapshot 核心 — 声明式改前钩(无 git)

**Files:**
- Create: `src/snapshots/engine.ts`
- Test: `src/snapshots/engine.test.ts`

**Interfaces:**
- Consumes: Task 1 全部。
- Produces(Task 3-4、6-7 消费):

```ts
export class TurnSnapshot {
  constructor(options: { sessionId: string; turnNo: number; root: string;
    maxFileBytes?: number; maxTurnBytes?: number });  // 默认 DEFAULT_*
  ensureOriginal(absPath: string): Promise<void>; // 首触:存在→拷原内容+记 files;不存在→记 created;超限→uncovered
  noteExternal(tool: string): void;               // 'bash' | 'mcp__…',记 toolsSeen
  seal(): Promise<void>;                          // Task 3 扩展;本任务先做:无可恢复状态→删轮目录,否则写 meta
}
```

内存态 + 每次 `ensureOriginal` 后即 `writeTurnMeta`(崩溃安全,非只在 seal 落盘)。拷贝用 `fs.copyFile`(保留权限位,二进制安全);单轮累计字节超 `maxTurnBytes` 后停止拷贝,后续路径进 `uncovered`。

- [ ] **Step 1: 写失败测试** — mkdtemp 工作区 + `TRANSCODE_SNAPSHOTS_DIR` 指向临时目录:(a) 改前钩拷原内容,改后磁盘已变但快照文件是原字节;(b) 不存在的路径记入 `created`;(c) 超 `maxFileBytes` 的文件跳过并进 `uncovered`,轮继续;(d) 同路径二次 `ensureOriginal` 不重复拷;(e) 无任何状态时 `seal()` 删掉轮目录。
- [ ] **Step 2: 跑测试确认失败** — Run: `bun test src/snapshots/engine.test.ts` · Expected: FAIL。
- [ ] **Step 3: 实现** — git 相关字段(`gitRestore`/`touchedAfter`/`toolsSeen`)本任务只初始化空值。
- [ ] **Step 4: 跑测试确认通过** — Run: `bun test src/snapshots/engine.test.ts` · Expected: PASS。
- [ ] **Step 5: Commit** — `git add src/snapshots/engine.ts src/snapshots/engine.test.ts && git commit -m "feat(snapshots): per-turn first-touch snapshot engine"`

### Task 3: git 层 — 脏区基线与 seal

**Files:**
- Modify: `src/snapshots/engine.ts`
- Test: `src/snapshots/engine.test.ts`(追加)

**Interfaces:**
- Consumes: Task 1-2。
- Produces:

```ts
export interface GitOps {
  status(root: string): Promise<string | null>;  // `git status --porcelain -z -uall` 原始输出;非 git 目录 null
  show(root: string, rel: string): Promise<string | null>; // `git show HEAD:rel` 内容;无则 null
}
export const realGitOps: GitOps; // spawn git(用 src/agent/tools/index.ts 的 gitRootOf 定根)
// TurnSnapshot 构造参数追加:git?: GitOps(默认 realGitOps;测试注入假实现)
// TurnSnapshot 追加:readonly inGitRepo: boolean
// TurnSnapshot 追加:ensureGitBaseline(): Promise<void> — 幂等,一次
// 关键次序:ensureOriginal 内部先 await this.ensureGitBaseline()——首个声明式写也是"本轮首个变更动作",
// 基线必须先于本轮任何写跑完,否则"先写后 bash"的轮基线会拷到轮中状态而非轮前状态(bash.ts 的钩同理由幂等保证不重复)
```

- [ ] **Step 1: 写失败测试(注入假 GitOps)** — (a) 非仓库(`status→null`)时 `ensureGitBaseline` 无操作、`inGitRepo===false`;(b) dirty+untracked 各一文件被拷原内容;(c) `D` 条目与 `R` 条目(新路径拷、旧路径记 uncovered)不崩溃;(d) NUL 分隔且路径含空格/CJK 解析正确;(e) `seal()`:基线后新建的未跟踪文件(post-status 出现、baseline 时不在)进 `created`;基线时干净、seal 时变 `D` 的已跟踪文件进 `gitRestore`;`files`+`created` 全部记 `touchedAfter`(存在=sha256,缺失='')。
- [ ] **Step 2: 跑测试确认失败** — Run: `bun test src/snapshots/engine.test.ts` · Expected: 新用例 FAIL。
- [ ] **Step 3: 实现** — porcelain `-z` 解析:按 `\0` 切;每条前 2 字符为 XY,其余为路径;**rename 条目 `XY` 以 `R` 开头时后跟第二个 NUL 字段为旧路径**。基线未跟踪集合留内存供建 diff;`seal` 末尾:无可恢复状态(`files`/`created`/`gitRestore` 全空)→ `deleteTurn`。
- [ ] **Step 4: 真仓库集成测试** — mkdtemp + `git init` + commit 干净文件 + 制造 dirty/untracked,走 `ensureGitBaseline`→改文件→`seal`,断言快照字节与轮前一致。Run: `bun test src/snapshots/engine.test.ts` · Expected: PASS。
- [ ] **Step 5: Commit** — `git commit -m "feat(snapshots): git dirty-area baseline, bash-created diff, HEAD restore list"`

### Task 4: applyUndo — 恢复、分歧、消费

**Files:**
- Modify: `src/snapshots/engine.ts`
- Test: `src/snapshots/engine.test.ts`(追加)

**Interfaces:**
- Consumes: Task 1-3。
- Produces(Task 7 消费):

```ts
export interface UndoReport {
  turnNo: number | null;              // null=栈空
  restored: string[]; deleted: string[]; gitRestored: string[]; uncovered: string[];
  diverged: string[];                 // 当前内容与 touchedAfter 不符(或 gitRestore 目标已存在)
}
export async function applyUndo(sessionId: string, root: string,
  opts: { git?: GitOps; overwriteDiverged: boolean }): Promise<UndoReport & { applied: boolean }>;
```

语义:取 `latestTurnNo` 有 meta 的轮;`diverged` 非空且 `!overwriteDiverged` → `{applied:false,...报告}`;否则恢复 `files`(拷回+权限位)、删 `created`、`gitRestore` 用 `git.show` 写回,成功后 `deleteTurn` 消费该轮;栈空 → `applied:false, turnNo:null`。

- [ ] **Step 1: 写失败测试** — (a) 正常恢复+消费,二次 `/undo` 落到更早一轮;(b) 分歧文件(undo 前手工改)在 `overwriteDiverged:false` 下不 applied 且列入 `diverged`,`:true` 下覆盖;(c) `created` 删除;(d) `gitRestore` 从假 `show` 恢复、目标已存在时算 diverged;(e) 空栈报告 `turnNo:null`。
- [ ] **Step 2: 跑测试确认失败** — Run: `bun test src/snapshots/engine.test.ts` · Expected: 新用例 FAIL。
- [ ] **Step 3: 实现** — 哈希比对用 Task 3 同款 sha256;'' 哨兵(轮末即缺失)与当前缺失视为一致。
- [ ] **Step 4: 跑测试确认通过** — Run: `bun test src/snapshots/engine.test.ts` · Expected: PASS。
- [ ] **Step 5: Commit** — `git commit -m "feat(snapshots): multi-level undo with divergence check"`

### Task 5: GC

**Files:**
- Modify: `src/snapshots/store.ts`
- Test: `src/snapshots/store.test.ts`(追加)

**Interfaces:**
- Produces(Task 7 消费):`export async function gcSnapshots(opts?: { maxAgeDays?: number; keepPerSession?: number }): Promise<void>`(默认 30/50;按目录 mtime 判龄;每会话保留最大轮号的 50 个)。

- [ ] **Step 1: 写失败测试** — 造 3 个会话:超龄目录被删、每会话只留最新 50 轮、新数据不动。
- [ ] **Step 2: 确认失败** — Run: `bun test src/snapshots/store.test.ts` · Expected: FAIL。
- [ ] **Step 3: 实现 + 通过** — Run: `bun test src/snapshots/store.test.ts` · Expected: PASS。
- [ ] **Step 4: Commit** — `git commit -m "feat(snapshots): age+depth GC"`

### Task 6: 工具面接线 — types / loop / files / bash / dispatch

**Files:**
- Modify: `src/agent/tools/types.ts`(ToolContext 加 `snapshot?: import('../../snapshots/engine.js').TurnSnapshot`)
- Modify: `src/agent/loop.ts`(AgentLoopOptions 加 `snapshot?`;两处 `invokeTool` 的 ctx(约 :256 与 :643)透传;真实调用点:mutating 且 `name.startsWith('mcp__')` 时 `options.snapshot?.noteExternal(tool.name)`)
- Modify: `src/agent/tools/files.ts`(`writeFileTool`/`editFileTool` 的 execute 里,resolve+requireRead 之后、写之前:`await ctx.snapshot?.ensureOriginal(absolute)`)
- Modify: `src/agent/tools/bash.ts`(execute 里 spawn 之前:`if (!isReadOnlyCommand(command)) { await ctx.snapshot?.ensureGitBaseline(); ctx.snapshot?.noteExternal('bash'); }`)
- Modify: `src/agent/tools/dispatch.ts`(嵌套 runAgentLoop options(约 :203 一带)加 `snapshot: ctx.snapshot`,子 agent 写入并轮)
- Test: `src/agent/tools/files.test.ts`、`src/agent/tools/bash.test.ts`、`src/agent/tools/dispatch.test.ts`(各追加)

**Interfaces:**
- Consumes: Task 2-3 的 `TurnSnapshot`。
- Produces: `AgentLoopOptions.snapshot?: TurnSnapshot`;`ToolContext.snapshot?: TurnSnapshot`。

- [ ] **Step 1: 写失败测试** — files:带 snapshot 的 write/edit 触发 `ensureOriginal`(假 TurnSnapshot 记录调用与路径);bash:非只读命令触发 `ensureGitBaseline`+`noteExternal('bash')`,只读命令不触发;dispatch:嵌套循环收到父 `snapshot`;loop:透传到 invokeTool 的 ctx、MCP mutating 工具被 `noteExternal`。
- [ ] **Step 2: 确认失败** — Run: `bun test src/agent/tools/files.test.ts src/agent/tools/bash.test.ts src/agent/tools/dispatch.test.ts src/agent/loop.test.ts` · Expected: 新用例 FAIL。
- [ ] **Step 3: 实现**(全部为 1-3 行的透传/钩子)。
- [ ] **Step 4: 全量回归** — Run: `bun test` · Expected: 全 PASS(现有套件零回归;ACP/run 未传 snapshot,行为不变)。
- [ ] **Step 5: Commit** — `git commit -m "feat(snapshots): wire first-touch hooks through tools, loop, dispatch"`

### Task 7: REPL 接线 — /undo、轮生命周期、GC、文档

**Files:**
- Modify: `src/screens/REPL.tsx`
- Test: `src/screens/clear-command.test.ts`(追加,复用其 runTurn harness)

**Interfaces:**
- Consumes: Task 1-5 全部(`TurnSnapshot`、`applyUndo`、`gcSnapshots`、`latestTurnNo`)。

改动点(REPL.tsx):
1. `const turnNoRef = useRef(0);`
2. `runChat`:busy 守卫后、`autoCompactIfNeeded` 前,**上移**新会话铸造块(`if (!conversationRef.current){eventsRef.current=[]; conversationRef.current={id:newSessionId(),…}; conversationTitleRef.current=…}`),原 1036-1048 的重复块删除、只留 `eventsRef.current.push(...result.events)`;随后 `const turnNo = ++turnNoRef.current; const snapshot = new TurnSnapshot({sessionId: conversationRef.current!.id, turnNo, root: process.cwd()});` 定义在 try 之前,`runAgentLoop` 传 `snapshot`;`finally` 里 `await snapshot.seal().catch(() => {})`。
3. `handleSubmit` 内 `/new` 拦截块之后加 `undo` 拦截:busy 时提示"轮进行中,结束后再试";否则 `const report = await applyUndo(id, process.cwd(), {overwriteDiverged: args[0]==='confirm'})`;未 applied 且有 `diverged` → 列文件 + 提示"输入 /undo confirm 覆盖这些改动";applied → addHistory 报告:恢复/删除/git 恢复/未覆盖各一行,且当该轮 `meta.toolsSeen.bash || .mcp.length` 时追加一行"⚠ 本轮含 bash/MCP 调用,gitignored 文件的改动不在保证范围";`turnNo` 为空提示"无可撤销";并向 `messagesRef.current` 推 `new HumanMessage('[系统通告] /undo 已回滚第 K 轮的文件改动(恢复 N、删除 M);后续请基于当前磁盘状态作答。')`;对恢复+删除的绝对路径 `toolSessionRef.current.readFileState.delete(abs)`。
4. `applyResume`(~:432)加 `turnNoRef.current = latestTurnNo(record.id);`;`startNewConversation`(~:1362)加 `turnNoRef.current = 0;`。
5. 挂载 useEffect:`void gcSnapshots().catch(() => {})`。

- [ ] **Step 1: 写失败测试(runTurn harness)** — (a) 一轮含 write_file 的对话后执行 `/undo`,磁盘回到轮前、transcript 出现 `[系统通告]`;(b) busy 中 `/undo` 不消费栈;(c) 空会话 `/undo` 输出"无可撤销";(d) 分歧文件:先 `/undo` 出确认提示、再 `/undo confirm` 覆盖。
- [ ] **Step 2: 确认失败** — Run: `bun test src/screens/clear-command.test.ts` · Expected: 新用例 FAIL。
- [ ] **Step 3: 实现上述 5 点。**
- [ ] **Step 4: 全量回归** — Run: `bun test` · Expected: 全 PASS。
- [ ] **Step 5: 文档** — README 命令清单加 `/undo` 一行;`CHANGELOG.md` 顶部加 `## [未发布]` 新增条目(快照与撤销、盲区如实列出)。
- [ ] **Step 6: Commit** — `git commit -m "feat: /undo — per-turn file snapshots with multi-level rollback (REPL)"`
