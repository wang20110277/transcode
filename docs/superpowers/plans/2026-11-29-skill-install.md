# 技能安装 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `installSkill` 内核 + `/skills install` 斜杠 + `skill_install` 工具,来源自动识别,落位共享 `.agents/skills/`。

**Architecture:** 新 `src/skills/install.ts`(识别/拷贝/冲突,纯函数化可测);commands.ts 挂子命令;tools 挂变更类工具;两入口同构输出。

**Tech Stack:** TypeScript(ESM)、bun:test、`git clone --depth 1`(file:// 可测)。

**Spec:** `docs/superpowers/specs/2026-11-29-skill-install-design.md`

## Global Constraints

- 目标根:`~/.agents/skills/`(`TRANSCODE_AGENTS_HOME` 同源覆写);`--project` → `<cwd>/.agents/skills/`。
- 目标已存在 → 拒绝该提示,不覆盖;其余项继续。
- 名字过 `isValidSkillName`;来源探测顺序:SKILL.md 文件 → 根 → 一层子目录 → `skills/*` → `.claude/skills/*` → `.agents/skills/*`。
- `skill_install` 工具 `kind:'edit'`、`isMutating:true`。
- 不新增依赖;测试名中文;`bun test`;TDD。

## Review Focus

1. git URL 临时目录清理(成功与失败路径) — Task 1 测。
2. 同名冲突的提示给出完整可执行删除路径 — Task 1 测。
3. 多技能来源逐项报告(部分失败不中断其余) — Task 1 测。
4. `--project` 落点与检索闭环(装完 discoverSkills 可见) — Task 2 测。
5. 工具权限语义(isMutating → ask 模式确认) — Task 3 测(kind/flag 断言)。

---

### Task 1: `installSkill` 内核

**Files:**
- Create: `src/skills/install.ts`
- Test: `src/skills/install.ts` 同目录 `install.test.ts`

**Interfaces:**
- Produces:
  - `export interface InstallOutcome { name: string; from: string; to: string; ok: boolean; message: string }`
  - `export async function installSkill(source: string, opts?: { project?: boolean; cwd?: string }): Promise<InstallOutcome[]>`
  - `export async function cloneToTemp(url: string): Promise<{ dir: string; cleanup: () => Promise<void> }>`
- Consumes: `isValidSkillName`(skills.ts)。

- [ ] **Step 1: 失败测试**(fixtures 全 tmpdir,`TRANSCODE_AGENTS_HOME` 钉住):
  - `根含 SKILL.md 的目录安装`;`SKILL.md 文件路径取父目录`;
  - `Claude 布局多技能逐项报告`(3 项全 ok);
  - `同名冲突拒绝且提示 rm -rf 路径,其余继续`(2 项:1 拒 1 成);
  - `git file:// clone 安装且临时目录清理`;
  - `--project 落 cwd/.agents/skills 且 discoverSkills 立即可见`;
  - `零技能来源报错`。
- [ ] **Step 2: RED** → **Step 3: 实现**(探测序按约束;copy 用 `cp -R` 等价的递归 fs.cp;clone 经 `execFile` git,finally 清理)→ **Step 4: GREEN** → **Step 5: 提交(含 spec+plan)** `feat: installSkill core with source recognition`

### Task 2: `/skills install` 子命令

**Files:**
- Modify: `src/commands.ts`(/skills 子命令分发 + 尾部用法提示)
- Test: `src/commands.test.ts`

**Interfaces:**
- Consumes: Task 1 `installSkill`。
- Produces: `/skills install <src> [--project]` 输出逐项结果;`/skills` 尾行用法提示。

- [ ] **Step 1: 失败测试**:`/skills install <fixture> 输出安装项与路径`;`/skills 尾部含 install 用法`;`/skills install 缺参给用法`
- [ ] **Step 2: RED** → **Step 3: 实现** → **Step 4: GREEN** → **Step 5: 提交** `feat: /skills install subcommand`

### Task 3: `skill_install` 工具 + 全量

**Files:**
- Create: `src/agent/tools/skill-install.ts`;Modify: `src/agent/tools/index.ts`
- Test: `src/agent/tools/skill-install.test.ts`

**Interfaces:**
- Produces: `skillInstallTool: AgentTool`(name `skill_install`,schema `{source: string, project?: boolean}`,kind `'edit'`,isMutating `true`,title `install skill: <来源截 30>`);结果文本 = 逐项安装报告。

- [ ] **Step 1: 失败测试**:`isMutating true` + `kind 'edit'`;execute 对 fixture 安装成功且报告含路径;系统提示技能节文案不变(不重复宣传)
- [ ] **Step 2: RED** → **Step 3: 实现** → **Step 4: GREEN** → **Step 5: 全量 `bun test` + typecheck + 冒烟 + ACP.md/README 一行 → 提交 `feat: skill_install tool for conversational installs`
