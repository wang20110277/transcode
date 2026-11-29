# 自定义命令与子 agent 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 平铺 .md 自定义命令(`/名` 直调、兼容 `.claude/commands`)与文件式子 agent(注册进 `dispatch_agent` 角色),复用 skills 基建。

**Architecture:** 新建 `src/custom/` 模块(template.ts 共享参数展开、commands.ts 命令发现、agents.ts agent 发现);dispatch_agent 角色解析并进 `/route` 与文件两来源;系统提示镜像 skills listing 加 `## Sub-agents` 节;会话模型 spec 经 `ToolSession.modelSpec` 供 agent 文件缺省。

**Tech Stack:** TypeScript ESM、zod、bun test。无新依赖。

**Spec:** `docs/superpowers/specs/2026-11-29-custom-commands-agents-design.md`(含 2026-11-29 builder 审查轮五条裁定,随计划同读)

## Global Constraints

- 不新增 npm 依赖;测试名中文;`bun test`;TDD(先失败测试再实现)。
- 相对导入带 `.js` 后缀(仓库 ESM 惯例)。
- 正文上限一律 16K 字符截断标注;标注文案带 `marker` 参数,skills 侧沿用既有 `(skill body truncated)`(skills.test.ts:142 断言)。
- 权限姿态不变:`dispatch_agent` 维持 `kind: 'execute'`、`isMutating: true`,不新增任何免确认路径。
- 调用名规则复用 `isValidSkillName`(src/skills/skills.ts:37);内置命令永远优先于自定义命令与技能。
- 文案与注释不体现逆向来源;兼容 `.claude` 只陈述格式事实。
- 项目层遮蔽方向:**就近优先**(深者优先)——与设计文档一致;Task 1 把 skills 现状修齐。

## Review Focus

1. **三级同名碰撞**(`review` 同时是内置命令/自定义命令/技能):派发链必须内置 > 命令 > 技能。→ Task 7 测试"同名时自定义命令压过技能、内置压过命令"。
2. **modelSpec 双缺**(agent 文件无 `model` 且会话无模型 spec):须报含角色名的清晰错误,不得崩。→ Task 5 测试。
3. **pinned tools 含未知工具名**:派发时报错并列出可用池,不是发现时静默剔除。→ Task 5 测试。
4. **空态**:零命令时 `/commands` 给放置指引;零 agent 时系统提示无 `## Sub-agents` 节。→ Task 6、Task 7 测试。
5. **兼容层子目录命令"丢失"感知**:子树跳过 + stderr 单行,同级平铺命令仍可发现。→ Task 3 测试。

---

### Task 1: skills 项目层遮蔽方向修复

**Files:**
- Modify: `src/skills/skills.ts:203-210`
- Test: `src/skills/skills.test.ts`

**Interfaces:**
- Consumes: `contextAncestors(cwd, gitRoot)`(nearest → root,src/agent/context-files.ts:65)
- Produces: `discoverSkills` 项目层与兼容层变为**就近优先**(现状因 `.reverse()` 是根优先,与设计文档"深者优先"相反——双层 workspace 实证过)

- [ ] **Step 1: 写失败测试**

在 `skills.test.ts` 的 `discoverSkills` describe 内新增(环境变量与 `putSkill` 沿用现有测试的装配方式;workspace 内再造 `a/b` 两级,两层各放同名 `dup`):

```ts
test('项目层就近优先(git 根不遮蔽更近层)', async () => {
  const deep = path.join(workspace, 'a', 'b');
  mkdirSync(path.join(deep, '.transcode', 'skills', 'dup'), { recursive: true });
  putSkill(deep, 'dup', 'description: DEEP');
  const found = await discoverSkills(deep, []);
  const dup = found.filter((e) => e.name === 'dup');
  expect(dup.find((e) => !e.shadowedBy)!.baseDir).toContain(path.join('a', 'b'));
  expect(dup.find((e) => e.source === 'project' && e.baseDir.includes(path.join(workspace, '.transcode')))!.shadowedBy).toBe('dup');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/skills/skills.test.ts -t 就近优先`
Expected: FAIL(胜者是 git 根层)

- [ ] **Step 3: 修 skills.ts:203-210**

删去两处 `[...ancestors].reverse()` 的 `.reverse()`(项目层与兼容层循环都改为按 `ancestors` 自然序——nearest 先扫、先扫者胜)。列表展示顺序随之变为就近→根(越重要越靠前,合理)。

- [ ] **Step 4: 跑全量确认**

Run: `bun test src/skills/`
Expected: PASS(注意 `四级顺序与遮蔽标注` 等既有测试仍绿——它们是单层 workspace,不钉层内方向)

- [ ] **Step 5: Commit**

```bash
git add src/skills/skills.ts src/skills/skills.test.ts
git commit -m "fix: skills project tier shadows nearest-first (design said deepest-first)"
```

### Task 2: 共享模板展开 expandTemplate

**Files:**
- Create: `src/custom/template.ts`
- Test: `src/custom/template.test.ts`
- Modify: `src/skills/skills.ts`(expandSkill 委托)

**Interfaces:**
- Produces: `expandTemplate(body: string, args?: string, opts?: { maxChars?: number; truncateMarker?: string }): string` — 占位检测只看正文;单遍替换 `$ARGUMENTS`/`$1..$9`(`$10` 保持字面,插入值不再扫描);无占位而有 args 尾附 `\n\nARGUMENTS: <args>`;超限截断加标注。默认 `maxChars = 16_000`、`truncateMarker = '(body truncated)'`。

- [ ] **Step 1: 写失败测试**

`template.test.ts`,断言(语义从 skills.test.ts:118 起的用例移植):`$ARGUMENTS` 整串替换;`$1..$3` 位置替换;`$10` 字面保留;插入参数含 `$2` 不二次展开;frontmatter 有 `$1` 不算占位(此条留在 skills 侧,template 收 `bodyOnly` 已处理——template 的入参即正文);无占位 + args 尾附 `ARGUMENTS:`;17K 输入截断含自定义 marker;恰好 16K 不截。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/custom/template.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现 template.ts**

把 skills.ts:250-267 的替换/尾附/截断逻辑移入 `expandTemplate`(行为逐行等价,marker 参数化);`expandSkill` 改为:`${SKILL_DIR}` 替换后调 `expandTemplate(content, args, { truncateMarker: '(skill body truncated)' })`,再前置 base-dir 头。skills.ts 顶部加 `export const BODY_MAX_CHARS` 保留导出(若有外部引用)。

- [ ] **Step 4: 双侧跑绿**

Run: `bun test src/custom/template.test.ts src/skills/`
Expected: PASS(既有 skills 展开测试不改动仍绿)

- [ ] **Step 5: Commit**

```bash
git add src/custom/template.ts src/custom/template.test.ts src/skills/skills.ts
git commit -m "refactor: extract shared $ARGUMENTS template expansion"
```

### Task 3: 命令发现与展开

**Files:**
- Create: `src/custom/commands.ts`
- Test: `src/custom/commands.test.ts`

**Interfaces:**
- Consumes: `parseSkillFile`(src/skills/frontmatter.ts:13,无 `---` 块返回 null)、`isValidSkillName`、`contextAncestors`/`gitRootOf`、`expandTemplate`(Task 2)
- Produces:

```ts
export type CommandSource = 'user' | 'project' | 'compat-user' | 'compat-project';
export interface CustomCommandEntry {
  name: string; description: string; argumentHint?: string;
  filePath: string; source: CommandSource; shadowedBy?: string;
}
export function commandsHome(): string;       // TRANSCODE_COMMANDS_HOME ?? ~/.transcode/commands
export function claudeCommandsHome(): string; // TRANSCODE_CLAUDE_COMMANDS_HOME ?? ~/.claude/commands
export async function discoverCustomCommands(cwd: string): Promise<CustomCommandEntry[]>;
export function expandCustomCommand(entry: CustomCommandEntry, args?: string): string; // 每次读盘,parse 后正文过 expandTemplate
export async function resolveCustomCommand(cwd: string, name: string): Promise<CustomCommandEntry | undefined>; // 仅胜者
```

- [ ] **Step 1: 写失败测试**

装配沿用 skills.test 的 env 隔离模式(四个 home env 全指向 tmp)。用例:①四级顺序 user → project → compat-user → compat-project 先到先得、后者标 `shadowedBy`;②**项目 `.transcode/commands` 压过用户 `~/.claude/commands`**(家族分层裁定);③项目层内就近优先(workspace/a/b 深 `.transcode` 胜根层);④裸正文(无 frontmatter)加载且 description 取正文首行(去 `#` 前缀,截 100);⑤子目录(`frontend/setup.md`)整体跳过、同级平铺命令仍发现;⑥非法 stem(如 `a b.md`)跳过;⑦`expandCustomCommand` 的 `$ARGUMENTS`/`$1` 替换与 16K 截断;⑧`resolveCustomCommand` 只回胜者、查无返回 undefined。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/custom/commands.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现 commands.ts**

每层 `readdir(withFileTypes)`,`fs.stat` 判定常规文件(符号链接的 .md 也算,镜像 skills 对 symlink 的容忍);stem 取 `path.basename(name, '.md')`;`parseSkillFile` 返 null 时按 `{fields: {}, body: raw}`;子目录 stderr 单行 `[transcode] skipping namespaced command directory: <dir>`;winners-map 遮蔽同 skills.ts:219-231。行走:`contextAncestors` 自然序(不 reverse,Task 1 后与 skills 一致)。

- [ ] **Step 4: 跑绿**

Run: `bun test src/custom/commands.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/custom/commands.ts src/custom/commands.test.ts
git commit -m "feat: custom command discovery with .claude/commands compat"
```

### Task 4: agent 文件发现

**Files:**
- Create: `src/custom/agents.ts`
- Test: `src/custom/agents.test.ts`

**Interfaces:**
- Consumes: 同 Task 3 的基础件
- Produces:

```ts
export type AgentSource = 'user' | 'project';
export interface AgentFileEntry {
  name: string;          // frontmatter name || stem
  description: string;   // frontmatter 或正文首行截 100
  modelSpec?: string;    // frontmatter model(与 /route 同值空间)
  tools?: string[];      // 解析后的白名单
  filePath: string; source: AgentSource; shadowedBy?: string;
}
export function agentFilesHome(): string;   // TRANSCODE_AGENT_FILES_HOME ?? ~/.transcode/agents(注意:TRANSCODE_AGENTS_HOME 已被 ~/.agents/skills hub 占用)
export async function discoverAgentFiles(cwd: string): Promise<AgentFileEntry[]>;
export function parseToolsField(raw: string): string[]; // 剥 [] 后按 /[,，\s]+/ 拆、去空
```

- [ ] **Step 1: 写失败测试**

用例:①user 压过 project、遮蔽标注;②项目层就近优先;③frontmatter `name` 覆盖 stem 作调用名、缺省 stem;④`model`/`tools` 进字段,`tools: "read_file, grep"` 与 `tools: "[read_file  grep]"` 两种写法等价解析;⑤裸正文文件加载(全缺省);⑥子目录跳过 + stderr;⑦非法名(frontmatter name 含 `/`)跳过。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/custom/agents.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 agents.ts**

结构镜像 Task 3(两级:agentFilesHome() → 项目 `.transcode/agents` 自然序),无兼容层。有效性校验对**生效名**(frontmatter name || stem)。

- [ ] **Step 4: 跑绿**

Run: `bun test src/custom/agents.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/custom/agents.ts src/custom/agents.test.ts
git commit -m "feat: agent file discovery (.transcode/agents + user level)"
```

### Task 5: dispatch 集成 + modelSpec 穿线

**Files:**
- Modify: `src/agent/tools/session.ts`(ToolSession 加字段)
- Modify: `src/agent/loop.ts:75` 起(AgentLoopOptions 加字段;`loop.ts:358` toolSession 解析后落戳)
- Modify: `src/agent/tools/dispatch.ts`
- Modify: `src/screens/REPL.tsx:798`(runAgentLoop 调用加参)
- Modify: `src/acp/session.ts:285`(同上)
- Test: `src/agent/tools/dispatch.test.ts`

**Interfaces:**
- Consumes: `discoverAgentFiles`(Task 4)
- Produces: `ToolSession.modelSpec?: string`(会话当前模型 spec,供 agent 文件缺省);`AgentLoopOptions.modelSpec?: string`(loop 开跑时 `toolSession.modelSpec ??= options.modelSpec`,不覆写已切换值);dispatch 角色解析顺序 `/route` → agent 文件。

- [ ] **Step 1: 写失败测试**

dispatch.test.ts 新增(routing 装配沿用该文件现有 setup;agent 文件经 `TRANSCODE_AGENT_FILES_HOME` 指向 tmp;`deps.runLoop` 桩捕获 options,`deps.model` 函数桩捕获 profile):①角色命中文件:systemPrompt 含正文 + 报告契约尾段,`deps.model` 收到 frontmatter model;②`/route` 同名赢(文件不读正文);③文件 pinned tools + 调用显式传 tools → 报错含固定白名单;④pinned tools 含池外名 → 报错列可用工具;⑤文件无 model + `ctx.session.modelSpec = 'glmc'` → 缺省会话模型;⑥双缺 → 报错含角色名;⑦17K 正文截断后契约段仍在。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/tools/dispatch.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`SUBAGENT_SYSTEM_PROMPT` 更名 `SUBAGENT_REPORT_CONTRACT`(文本不动);`/route` 分支照旧单用;文件分支:`systemPrompt = 截断正文 + '\n\n' + SUBAGENT_REPORT_CONTRACT`。spec = `entry.modelSpec ?? ctx.session.modelSpec`,双缺 throw。pinned tools:显式 `input.tools` 非空即 throw 列白名单;pinned 对池校验缺失报错(沿用现有错误格式);未 pinned 走现有 explicit/默认逻辑。未知角色报错列两来源。嵌套 runLoop 传 `modelSpec: spec`。REPL:798 加 `modelSpec: ctx.modelId`;ACP session:285 加 `modelSpec: this.modelSpec`。

- [ ] **Step 4: 跑绿 + 类型**

Run: `bun test src/agent/tools/dispatch.test.ts && bun run typecheck`
Expected: PASS / 0 error

- [ ] **Step 5: Commit**

```bash
git add src/agent/tools/session.ts src/agent/loop.ts src/agent/tools/dispatch.ts src/screens/REPL.tsx src/acp/session.ts src/agent/tools/dispatch.test.ts
git commit -m "feat: dispatch_agent resolves file-defined roles (/route wins, pinned tools fixed)"
```

### Task 6: 系统提示 Sub-agents 节

**Files:**
- Modify: `src/agent/system-prompt.ts`
- Test: `src/agent/system-prompt.test.ts`

**Interfaces:**
- Consumes: `discoverAgentFiles`(Task 4)
- Produces: `ProjectContext.subagents?: Array<{ name: string; description: string; shadowedBy?: string }>`

- [ ] **Step 1: 写失败测试**

①有胜者条目 → `## Sub-agents` 节含 `- <名>: <描述>`;②描述截 200;③总量 4K 超限尾部省略 + `(N sub-agents omitted)`;④空或全遮蔽 → 无节;⑤`loadProjectContext` 返回 subagents(经 env 指向 tmp 断言)。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/agent/system-prompt.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

常量 `AGENT_LISTING_BUDGET = 4_000`、`AGENT_ENTRY_MAX = 200`;`agentLines()` 镜像 `skillLines`(无捆绑豁免);`loadProjectContext` 的 `Promise.all` 加 `discoverAgentFiles(cwd)`;`buildSystemPrompt` 在 Skills 节后追加:

```
## Sub-agents
File-defined sub-agents, dispatchable via dispatch_agent({role: "<name>", task}) —
the sub-agent runs its own tool loop and returns a final report.
```

dispatch.ts 的工具 `description` 末尾补一句:`Roles come from /route or agent files (~/.transcode/agents, .transcode/agents).`

- [ ] **Step 4: 跑绿**

Run: `bun test src/agent/system-prompt.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/agent/system-prompt.ts src/agent/system-prompt.test.ts src/agent/tools/dispatch.ts
git commit -m "feat: system prompt lists file-defined sub-agents"
```

### Task 7: REPL 派发链 + /commands + 收尾

**Files:**
- Modify: `src/screens/REPL.tsx`(415-462 补全源、1476-1499 派发链)
- Modify: `src/commands.ts`(新增 `/commands`)
- Modify: `docs/roadmap.md`(条目 5 标已实现)
- Test: `src/commands.test.ts`

**Interfaces:**
- Consumes: `discoverCustomCommands`/`resolveCustomCommand`/`expandCustomCommand`(Task 3)
- Produces: 派发顺序 内置 > 自定义命令 > 技能;补全列表同序;`/commands` 内置命令。

- [ ] **Step 1: 写失败测试**

commands.test.ts:①`/commands` 列表含名称/来源(用户/项目/兼容·用户/兼容·项目)/遮蔽标注/description 截 80;②零命令 → 含放置路径指引的空态文案;③同名碰撞:`review` 同为自定义命令与技能时 `resolveCustomCommand` 与 `resolveSkillCommand` 各自返回条目(派发链先查命令即命令赢,由 Step 3 的插入顺序钉死),且 `findCommand('review')` 命中时内置优先的遮蔽提示路径存在(customCmds 含同名 → 提示文案)。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test src/commands.test.ts -t commands`
Expected: FAIL(命令不存在)

- [ ] **Step 3: 实现**

commands.ts 仿 `/skills`(commands.ts:135-179)注册 `/commands`。REPL.tsx:`customCmds` state + 弹窗开启时刷新(镜像 421-454 的 skillCmds 块,**无** compat hub 同步);`slashCandidates` 改 `[...getCommands(), ...customCmds, ...skillCmds]`;派发链 `if (!cmd)` 内、`resolveSkillCommand` **之前**插 `resolveCustomCommand`,命中即 `runChat(expandCustomCommand(custom, args.join(' ')), trimmed)`(与技能直调同形,commitInput/setHistoryIndex/setSavedInput 三件套照抄);内置命中且 `customCmds` 有同名 → 遮蔽提示一行(镜像 1495-1499)。

- [ ] **Step 4: 全量验证**

Run: `bun test && bun run typecheck`
Expected: 0 fail / 0 error

- [ ] **Step 5: Commit**

```bash
git add src/screens/REPL.tsx src/commands.ts src/commands.test.ts docs/roadmap.md
git commit -m "feat: /commands builtin + slash dispatch chain (builtin > command > skill)"
```

---

## 收尾(发版另走既有流程)

审查门禁按 [[feature-workflow-and-review-gate]]:全分支 fresh reviewer → 修复 → 版本号 0.15.0(新功能,minor)→ 发布。`docs/marketing/` 两篇微信稿与 skills spec 的措辞修正随本轮任意提交带入。
