# /skills 交互选择器 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subable-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/skills` 进入翻页选择器:↑↓ 选择、←→ 翻页、Enter 详情、d 删除(带确认)。

**Architecture:** 纯函数分页/导航逻辑抽到 `src/screens/skills-picker.ts`(可测);REPL 加 `skills_select`/`skills_detail` 两相位 + 按键区 + 渲染块,沿用 session_select 模式。

**Tech Stack:** TypeScript(ESM)、bun:test、ink。

**Spec:** `docs/superpowers/specs/2026-11-29-skills-picker-design.md`

## Global Constraints

- 页大小 = min(8, …);↓ 越页尾自动翻页;←→ 显式翻页。
- 删除仅限胜出条目且 source ≠ bundled;确认 `y`/Enter,其他键取消。
- install 子命令文本流不变;空列表显示安装提示。
- 不新增依赖;测试名中文;TDD。

## Review Focus

1. 空列表安装提示 + 任意键退出 — Task 1 测(纯函数)。
2. 光标跨页边界(↓ 页尾翻页并置顶;↑ 页首回上页尾;←→ 半路不丢光标) — Task 1 测。
3. 删除守卫:bundled 拒删、被遮蔽不可删 — Task 2 测。
4. Esc 逐级返回(详情→列表→idle) — Task 2(手动/typecheck 兜底)。
5. 分页大小为 0/1 条技能时不崩 — Task 1 测。

---

### Task 1: 纯函数导航与渲染数据

**Files:**
- Create: `src/screens/skills-picker.ts`、`src/screens/skills-picker.test.ts`
- Docs: spec+plan 随本任务提交

**Interfaces:**
- Produces:
  - `export interface PickerState { cursor: number; page: number }`
  - `export function moveCursor(state: PickerState, delta: -1 | 1, total: number, pageSize: number): PickerState`(跨页边界处理)
  - `export function flipPage(state: PickerState, delta: -1 | 1, total: number, pageSize: number): PickerState`
  - `export function pageSlice(entries: T[], state, pageSize)` 泛型切片
  - `export function detailLines(entry: SkillEntry, bodyPreview: string[]): string[]`

- [ ] **Step 1: 失败测试**:空列表、单条、跨页 ↓/↑、←→ 边界、detailLines 字段行。
- [ ] **Step 2: RED** → **Step 3: 实现** → **Step 4: GREEN** → **Step 5: 提交(含 spec+plan)** `feat: skills picker navigation core`

### Task 2: REPL 相位接线

**Files:**
- Modify: `src/screens/REPL.tsx`(相位类型、拦截 /skills、按键区、渲染块、删除执行)
- Test: `src/screens/skills-picker.test.ts`(删除守卫纯函数)

**Interfaces:**
- Consumes: Task 1 全部;`discoverSkills`、`SkillEntry`。
- Produces: `export function canDeleteSkill(entry: SkillEntry): boolean`(bundled/shadowed 拒);REPL 内部状态 `skillsListRef`(SkillEntry[])、`skillsPicker`(PickerState)、`skillsDetailIndex`、`skillsDeleteArmed`。

- [ ] **Step 1: 失败测试**:`canDeleteSkill` 三态。
- [ ] **Step 2: RED** → **Step 3: 实现**(拦截:cmdName==='skills' 且无 args → 装载 discoverSkills 快照 + setPhase('skills_select');按键:up/down/left/right/return/d/escape;删除:确认后 rmSync recursive + 重新 discover + 回列表;详情:读 SKILL.md 前 20 行)→ **Step 4: GREEN + typecheck + bun test 全量** → **Step 5: 提交** `feat: interactive /skills picker with pagination and delete`
