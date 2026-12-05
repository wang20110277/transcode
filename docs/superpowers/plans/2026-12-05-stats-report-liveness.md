# 统计补账 · 效率报表 · 工作状态心跳 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 辅助调用 token 入账与 stats schema v2、`transcode stats [--days N]` 效率报表(7 天默认、按项目分组)、REPL generating 行 1Hz 耗时心跳。

**Architecture:** 数据层先扩(`sessions/stats.ts` schema 2 + permission.object),四处辅助位点位(repl 内手工压缩/loop 自动压缩/标题/视觉)经共享位点入账,REPL 与 ACP 零按通道工作;报表是新的纯函数模块(`src/stats-report.ts`,读盘 + 聚合 + 渲染)+ cli.ts 一个分支;心跳是 REPL.tsx 单行状态 + 1Hz interval。

**Tech Stack:** TypeScript + bun(test/typecheck),零新依赖。

**Spec:** `docs/superpowers/specs/2026-12-05-stats-report-liveness-design.md`

## Global Constraints

- 网关不报用量的调用如实缺省——不造 0 值污染(与主循环口径一致)。
- v1 stats 文件必须可读:models 退化为仅计数,permission 无 object → 无沉淀信号;读取侧归一,不改历史文件。
- 报表只读,不写任何文件;默认 `--days 7`,窗口 = `now - days×24h` 按 `endedAt`;尊重 `TRANSCODE_STATS_DIR`;项目显示名取记录 `cwd`。
- 标题竞态尽力而为:晚于 flush 的 usage 事件留在事件流,下次 flush 折入,不加锁。
- 心跳:1Hz、单行、`… generating Ns (Esc to cancel)` 形态,dimColor 不变;轮末消失;不得引入额外定时器树或整屏重画放大;ESC/队列行为零变化。
- `--days` 非正整数 → stderr 一行提示 + exit 1(沿 CLI 拒参惯例)。
- 测试 bun:test,每任务 RED→GREEN;提交中文 + `feat(stats)`/`feat(cli)`/`fix(repl)`/`docs:` 前缀,尾行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`;每任务收尾 `bun run typecheck`。

## Review Focus

- v1 旧文件混入窗口 → 报表不崩、models 只显计数、无沉淀信号 → T4 合成 v1 夹具钉。
- 网关不报用量的辅助调用 → 无 0 值污染(models 的 input/output 保持缺省 0 不新增计数外噪声,事件不造)→ T2 mock 无 usage_metadata 断言零事件。
- 切走时旧会话 eventsRef 为空 → 不写空 stats 文件(flushSessionStats 既有 `length===0` 守卫)→ T3 断言无新文件。
- `--days 0`/负数/非数字 → stderr + exit 1,不落报表 → T4。
- 心跳 interval 在轮末后必须停(不泄漏 tick)→ 集成测试轮结束后观察 ≥1.2s 无新帧 → T5。

---

### Task 1: stats schema v2(per-model token + permission.object + v1 兼容读)

**Files:**
- Modify: `src/sessions/stats.ts`(SessionEvent.permission、SessionStats.models、foldRecord、新增读侧归一)
- Test: `src/session-stats.integration.test.ts` 或新 `src/sessions/stats.test.ts`(foldRecord 纯函数即可)

**Interfaces:**
- Produces(T2/T4 依赖):
  - `SessionEvent` 的 permission 变体增 `object?: string`;
  - `SessionStats.models: Record<string, { count: number; input: number; output: number; cacheRead: number }>`、`schema: 2`;
  - `export function coerceStats(raw: unknown): SessionStats | null` —— 读侧归一:v1(number 值 models、无 permission.object)升格为 v2 形状(count=原值,tokens 0),非法返回 null。

- [ ] **Step 1: RED** — foldRecord:两个模型的 usage 事件 → 各自 `{count,input,output,cacheRead}`;permission 事件带 object → 折入后 permission 分计不受影响(object 只进事件,沉淀信号在 T4 消费);coerceStats:v1 形状(数字 models)→ count 保持、token 0;null/数组/schema 未知 → null;v2 原样往返。
- [ ] **Step 2:** `bun test` 该文件 · FAIL
- [ ] **Step 3: 实现** — foldRecord 累加处改对象合并;coerceStats 按 schema 字段分派
- [ ] **Step 4:** GREEN + typecheck(修受影响的既有断言——它们钉的是数字形态,按新形状更新,属契约更新非放松)
- [ ] **Step 5: Commit** — `feat(stats): schema 2——per-model token 与 permission object;v1 兼容读`

### Task 2: 四处辅助调用 usage 入账

**Files:**
- Modify: `src/sessions/compact.ts`(CompactModel chunk 增 `usage_metadata?`;蒸馏消费末块;compressSession/compactMessages 返回增 `usage?: { input?: number; output?: number }`)
- Modify: `src/sessions/store.ts:228`(generateTitle 返回 `{ title: string; usage?: { input?: number; output?: number } }`;model 参数类型响应体增 `usage_metadata?`)
- Modify: `src/provider/provider.ts`(askRole 增 `opts?: { onUsage?: (u: { model: string; input?: number; output?: number }) => void }`)
- Modify: `src/agent/loop.ts`(自动压缩处与 vision 默认 describer 包装层各推一条 usage 事件进 `events`,模型名分别取 `options.modelSpec ?? modelIdOf(options.model)` 与回调携带的 model)
- Modify: `src/screens/REPL.tsx`(手工 /compact 与标题 IIFE 处 eventsRef.push usage 事件;标题模型名用 ctx.modelId)
- Modify: `src/acp/session.ts:275`(标题后台升级处 this.events.push)
- Test: `src/sessions/compact.test.ts`(或就近)、`src/sessions/store.test.ts`、loop/REPL 侧用既有 harness 的 mock 模型补断言

**Interfaces:**
- Consumes: T1 的 usage 事件形状(既有 `SessionEvent` usage 变体)。
- Produces: 上述三个签名扩展;事件 `model` 字段由调用侧提供真实路由 spec。

- [ ] **Step 1: RED** — 各位点:mock 模型在响应/末块带 `usage_metadata` → 断言产生 usage 事件(压缩两条路径、标题、vision describer);mock 不带 → 断言零 usage 事件(Review Focus #2)
- [ ] **Step 2:** FAIL 确认
- [ ] **Step 3: 实现** — 末块捕获沿主循环既有写法;askRole 回调在 invoke 完成处调用;标题/压缩返回值经调用侧入 eventsRef/this.events
- [ ] **Step 4:** GREEN + typecheck + 全量(`bun test`)
- [ ] **Step 5: Commit** — `feat(stats): 压缩/标题/视觉辅助调用 token 入账(共享位点覆盖三通道)`

### Task 3: /resume 切走 flush + bash 剥前导赋值

**Files:**
- Modify: `src/screens/REPL.tsx`(resumeWith 顶部:`flushSessionStats()` 后清 eventsRef——沿 /new 惯例但不清 slash 事件,见裁定)
- Modify: `src/agent/permission-rules.ts:438` 一带(unsafe/多段回退 collapse 前剥行首 `KEY=value` 串)
- Test: `src/screens/REPL.test.ts` / `src/agent/permission-rules.test.ts` 就近

**Interfaces:** 无新导出。

- [ ] **Step 1: RED** — resume 后旧会话 stats 文件存在且 coverage `partial`(foldRecord 的 coverage 派生规则不变,切换路径自然 partial:轮中切走事件不全;若派生为 full 则显式 `{...foldRecord(r), coverage: 'partial'}`);`FOO=bar rm -rf x` 多段回退归类记 `rm` 而非 `FOO=bar`;eventsRef 空时切走不写文件
- [ ] **Step 2:** FAIL 确认
- [ ] **Step 3: 实现** — flush 复用 `flushSessionStats`(REPL.tsx:492);剥赋值复用 stats.ts 注释声明的既有语义(实现处对照 permission-rules.ts 内已有的 strip 助手,若有则接上,没有则补一个模块内小函数)
- [ ] **Step 4:** GREEN + typecheck
- [ ] **Step 5: Commit** — `fix(repl/stats): /resume 切走前落旧会话统计;bash 归类剥前导赋值`

### Task 4: transcode stats 报表 CLI

**Files:**
- Create: `src/stats-report.ts`
- Create: `src/stats-report.test.ts`
- Modify: `src/cli.ts`(models 分支后加 stats 分支,先于未知命令守卫;帮助文本补一行)

**Interfaces:**
- Consumes: T1 `coerceStats`;stats 目录布局 `projectSlugDir/<session>.json`。
- Produces:
  - `export function renderStatsReport(files: Array<{ path: string; raw: unknown }>, now: number, days: number): string`(纯函数:过滤 + 分组 + 渲染,不读盘——读盘在 cli 侧);
  - `export function parseDaysFlag(value: string | undefined): number | null`(null = 非法);
  - cli 分支:枚举 `TRANSCODE_STATS_DIR ?? ~/.transcode/stats` 下全部 JSON,调上面两函数,stdout 写渲染结果。

- [ ] **Step 1: RED** — 纯函数:合成 v2 夹具(两项目、多会话、permission object 重复两次、压缩、两模型)→ 输出含五节(概览/工具前 10/权限+沉淀信号/压缩/模型);窗口过滤(边界 endedAt 恰在窗外);v1 夹具混入 → 不崩、models 仅计数、无沉淀信号;空集 → "最近 N 天无会话记录";parseDaysFlag:7 默认/'1' ok/'0'、'x'、'-3' → null。cli:`--days 0` → stderr 行 + exitCode 1;正常路径渲染进 stdout
- [ ] **Step 2:** FAIL 确认
- [ ] **Step 3: 实现** — 聚合按 coerceStats 后的 SessionStats;沉淀信号 = permission(ask 且同 `(name, object)` 计数 ≥2;object 缺省跳过);渲染纯文本对齐列(参考 windows 兼容:只用 ASCII 与既有符号 ✓✗)
- [ ] **Step 4:** GREEN + typecheck + 全量
- [ ] **Step 5: Commit** — `feat(cli): transcode stats——7 天默认按项目分组的效率报表`

### Task 5: REPL generating 心跳

**Files:**
- Modify: `src/screens/REPL.tsx:2847-2850`(elapsed state + 1Hz interval;渲染 `… generating {elapsed}s (Esc to cancel)`)
- Test: `src/repl.integration.test.ts`(既有慢流 harness)

**Interfaces:** 无新导出。

- [ ] **Step 1: RED** — 集成:慢流标记驱动一轮 ≥1.6s → 观察到含 `generating 1s` 的帧(0s → 1s 递增);轮结束 → 后续帧无 generating 行;观察 ≥1.2s 无新 tick 帧(Review Focus #5,可结合 ink-testing-library 的最后帧静止断言)
- [ ] **Step 2:** FAIL 确认(现状静态行无秒数)
- [ ] **Step 3: 实现** — `busy && phase==='idle'` 时 useEffect 起 `setInterval(1000)` 累加 elapsed,依赖数组收窄到 busy;轮末/卸载清理;不改 ⚙ 行与 bash 尾滚
- [ ] **Step 4:** GREEN + typecheck + 全量
- [ ] **Step 5: Commit** — `fix(repl): generating 行每秒耗时心跳——静默段可辨活着`

---

## Self-Review 记录

1. **Spec 覆盖**:补账四处位点+schema v2+双切换路径+bash 剥赋值 → T1/T2/T3;报表入口/窗口/分组/五节/只读/v1 兼容 → T4;心跳形态/成本约束/非目标 → T5。CHANGELOG 随发版。无缺口。
2. **步进扫描**:签名与锚点逐字钉;渲染版面细节留排版自由度(内容项已钉)。
3. **类型一致**:`coerceStats`/`renderStatsReport(files, now, days)`/`parseDaysFlag` 在 T1/T4 间一致;usage 返回形状三处统一 `{input?: number; output?: number}`。
4. **Review Focus 五条**回钉 T2/T3/T4/T5。
5. **比例**:spec ~50 行,plan 5 任务;接口块为主。
