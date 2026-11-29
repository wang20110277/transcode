# 技能安装(/skills install + skill_install 工具)— 设计

日期:2026-11-29 · 状态:设计已确认(三轮对齐:斜杠+会话双通道、SKILL.md 文件形态、安装目标复用 .agents/skills)

## 意图

外部技能一键安装:自动识别来源里的技能(ppt-master-skill 这类仓库、Claude Code 布局仓库、单个 SKILL.md),拷贝到**跨工具共享**的 `.agents/skills/`——与检索复用同一目录,已为其他 agent 装过的技能无需重装,新装的对其他工具也立即可用。

## 设计

### 1. 安装内核 `installSkill(source, opts)`

`src/skills/install.ts` 导出,斜杠命令与工具共用(同 expandSkill 的共用模式)。

- **来源识别**(按序探测 SKILL.md,找到几个装几个,逐个报告):
  1. 来源是文件且名为 `SKILL.md` → 其父目录即技能目录;
  2. 来源是目录 → 根目录自身;一层子目录;`skills/*/`;`.claude/skills/*/`;`.agents/skills/*/`;
  3. 来源是 git URL(`https://…` / `git@…`)→ `git clone --depth 1` 至临时目录后按 2 识别,结束清理临时目录。
- **落位**:目标根默认 `~/.agents/skills/`(`TRANSCODE_AGENTS_HOME` 可覆写,与检索同源);`--project` → `<cwd>/.agents/skills/`。目标目录名 = 技能目录名过 `isValidSkillName`;整个技能目录(含 references/templates)拷贝。
- **冲突**:目标已存在 → 该项拒绝并提示先删 `rm -rf <路径>`;不静默覆盖。其余项继续。
- **返回**:逐项 `{name, from, to, ok, message}` 汇总。

### 2. 调用面

- **`/skills install <来源> [--project]`**:人敲;`/skills` 尾部提示此用法。
- **`skill_install` 工具**(`kind: 'edit'`、`isMutating: true`):模型在会话里听到"把 X 装成技能"时调用;ask 模式走现有权限确认。描述写明识别规则与目标目录。
- 两入口同构输出:装了哪些、落在哪、`/skills` 即可见。

### 3. 与检索的闭环

- 用户级 `~/.agents/skills/`(已实现,`66b525b`)与项目级 `.agents/skills/` 均在检索层 → 装完即见,其他 agent 的存量直接可检索。
- `~/.transcode/skills/` 保留为兼容检索位,不再是安装目标。

## 非目标

卸载命令(v1 手工 rm,拒绝信息给全路径)、覆盖更新、npm/压缩包来源、校验技能内容质量。

## 验收口径

- `bun` 仓库 fixture(根含 SKILL.md)→ 装到 `~/.agents/skills/<名>/`,`/skills` 可见且来源 user。
- Claude 布局 fixture(`.claude/skills/a` + `skills/b` + 根 `c`)→ 三项全装,逐项报告。
- 直接给 `SKILL.md` 文件路径 → 取父目录安装。
- git URL:本地 `git init` fixture 经 `file://` clone 安装成功,临时目录清理。
- 目标已存在 → 拒绝该提示路径,`--project` 落 `<cwd>/.agents/skills/`。
- 会话通道:`skill_install` 工具 isMutating,ask 模式触发权限确认。
