# 自定义命令与子 agent(阶段二 #5)— 设计

日期:2026-11-29 · 状态:待确认 · 基线:transcode 0.14.3

> 【裁定 2026-11-29·builder 审查轮】① agent 文件声明 `tools` 即固定契约:调用显式传 `tools` 报错;② 无 frontmatter 的纯正文文件照常加载(空字段+缺省回退);③ 扫描顺序按"原生(用户→项目)>兼容(用户→项目)"家族分层,与 skills 的平铺顺序不同,有意;④ 兼容层子目录子树跳过+stderr 提示;⑤ agent 正文 16K 上限。

## 意图

用户可以用文件给自己造两类扩展:**自定义命令**(一段可带参数的提示模板,`/名` 直调)和**文件式子 agent**(声明式角色,注册进 `dispatch_agent`,与 `/route` 并存)。命令侧同时兼容读取 `.claude/commands`(格式与 Claude Code 逐字节兼容),白捡现成生态。复用 skills 轮铺好的基建:frontmatter 解析器、分层发现与遮蔽、`$ARGUMENTS`/`$N` 展开斜杠派发链。

## 一、自定义命令

### 格式(`.md` 平铺文件)

- **文件名 stem = 调用名**(区别于 skills 的目录式;与 Claude Code commands 布局一致,roadmap 口径 `.transcode/commands/*.md`)。
- frontmatter:`description`(缺省回退正文首行截 100 字)、`argument-hint`(补全提示)。**未知键静默忽略**。
- 正文即提示模板:`$ARGUMENTS`、`$1…$N`(单遍替换,`$10` 保持字面;无占位而有参数则尾附 `ARGUMENTS: <args>` 行)——与 `expandSkill` 同一套语义,展开逻辑提为共享 helper,不复制实现。
- 正文上限 16K 字符截断标注(同 skills)。无目录资产,故**无 `${SKILL_DIR}` 类占位**。
- 参数含空白/引号的保真问题归入既延后的 #36(输入队列/引号支持),本轮 $ARGUMENTS 用现有空白拆分重拼,与 skills `/名` 同限制。

### 发现与遮蔽

扫描顺序(先到先得,同名遮蔽;无捆绑层)。**按家族分层,原生整体压过兼容**(与 skills"全部用户层先于项目层"的平铺顺序不同,系有意:原生配置优先于兼容读取):

1. 原生·用户 `~/.transcode/commands`
2. 原生·项目 `.transcode/commands`(cwd 向上至 git 根,深者优先;无 git 仅 cwd)
3. 兼容·用户 `~/.claude/commands`
4. 兼容·项目 `.claude/commands`(同 2 的行走规则)

即:项目级 `.transcode/commands` 压过用户级 `~/.claude/commands`。

名字校验同 `isValidSkillName`;无效名 stderr 跳过。**兼容层子目录命名空间**(`frontend/setup.md` 类)名字规则装不下 `/`,整个子树跳过并 stderr 一行(agent 目录同理)。**无 frontmatter 的纯正文文件照常加载**(字段全空,`description` 回退正文首行)——Claude 生态大量命令是裸正文,这是兼容承诺的一部分;解析器对无 `---` 块返回 null,装载层按空字段处理。**不做** `.agents`/`.codex` 兼容层与符号链接 hub(无人往里写命令,共享收益为零——skills 的 hub 是为跨工具安装,pickers/install 本轮命令侧一律没有)。

### 派发与展示

- **派发顺序:内置命令 > 自定义命令 > 技能**(REPL 派发链 `findCommand` 失败后先查命令再查 `resolveSkillCommand`)。与内置同名:内置赢,该命令视为被遮蔽,列表标注(与 skills 对内置的契约一致)。与技能同名:命令赢,技能侧不受影响。
- 命令展开后作为用户消息直发模型(用户自己写的提示,同信任级别)。**不进系统提示、模型不可调用**(无 `user-invocable` 类开关,本轮命令天然用户专用)。
- **`/commands`** 内置命令:列名称/来源(用户/项目/兼容)/遮蔽/description,镜像 `/skills`。
- 斜杠补全列表并入自定义命令(`argument-hint` 作参数提示),与技能并列。

## 二、文件式子 agent

### 格式(`.md` 平铺文件)

- 目录:用户 `~/.transcode/agents`、项目 `.transcode/agents`(同上行走规则)。**无兼容层**(`.claude/agents` 的工具名是 Bash/Read 体系,不做名映射则名义兼容无实效,明确列为后续项)。
- frontmatter:
  - `name`:调用名,缺省 stem;
  - `description`:给模型看的派发依据,缺省回退正文首行截 100 字;
  - `model`:可选,profile spec(与 `/route` 同值空间:注册 id / `provider:model` / `gw:model`),**缺省用当前会话模型**;
  - `tools`:可选,白名单。解析器只出字符串,故收逗号/空白分隔,容忍 `[a, b]` 括号字面量;缺省 `read_file, glob, grep`(同 dispatch 现默认)。
- 正文 = 子 agent 系统提示主体,上限 16K 字符截断标注(与命令/技能一致);报告契约段附于截断之后。无 frontmatter 的纯正文文件同命令侧照常加载(`name` 缺省 stem、`model` 缺省会话模型、`tools` 缺省只读集)。

### dispatch_agent 集成

- 角色解析顺序:**`/route` 配置优先(已定),否则查 agent 文件名**。两处都无才报"未知角色",报错信息同时列出两来源。
- agent 文件命中时:
  - 系统提示 = 文件正文,**末尾自动附加报告契约段**(自包含报告、附 file:line 证据、不反问)——正文可整换,但 dispatch 的上下文契约(任务进/报告出)不因自定义提示被破坏;
  - model = frontmatter `model`,缺省当前会话模型(注:与 `/route` 路径不同,那里 profile 必须已配置);
  - tools = frontmatter 白名单,照旧对池校验、缺失报错(现有行为);**文件声明了白名单即为固定契约:调用显式传 `tools` 直接报错**,错误信息列出该角色的固定白名单,模型去掉参数重试。文件未声明时维持现状(显式传参或默认只读集);`/route` 角色路径完全不变。
- 发现为惰性校验:发现时不解析 model 是否有效(配置随时会变),派发时解析失败即抛错给模型。
- **`ask_model` 不读 agent 文件**(roadmap 口径:注册进 dispatch_agent,一刀切进 ask_model 会混淆"单发问答"与"带工具循环"两个契约)。

### 模型可见性

- 系统提示新增 `## Sub-agents` 节,镜像 `skillLines`:每行 `- <名>: <description>`,单条 200 字符截断、总量 4K(超出截尾标注),只列胜者。无文件则无此节。ACP 与 REPL 同源。
- `dispatch_agent` 工具描述补一句:角色可来自 `/route` 或 `.transcode/agents` 文件。

## 方案取舍

- **A(本设计)**:命令 = 平铺 .md + 镜像 skills 的分层发现;agent = 并入 dispatch 角色解析。复用面最大,新增面最小。
- B:命令也走 `<名>/SKILL.md` 目录式 —— 否。生态事实(Claude Code commands)是平铺 .md,目录式要求用户白造一层目录。
- C:agents 独立新工具(如 `subagent_run`)—— 否。roadmap 明说"不另起一套机制",且 dispatch 的任务进/报告出契约正合适。

## 非目标(v1)

- 命令的 install/picker/删除(skills 已有那套,命令发现即用);`!`cmd`` shell 注入;`${COMMAND_DIR}` 类占位;模型调用命令。
- `.claude/agents` / `.codex/prompts` 兼容(后者格式不同,前者需工具名映射,均等实际需要)。
- agents 进 ask_model;agent 文件的嵌套 frontmatter(YAML 列表/对象)。
- ACP 新增面(命令是 REPL 用户面;agent 经 dispatch_agent 已天然可达 ACP)。

## 安全

- 目录行走上限与 symlink 规范沿用 context-files 惯例;文件外不读。
- 命令正文走用户消息通道、agent 正文走系统提示通道——各自与用户手打提示/配置 `/route` 同信任级,无新注入面。占位替换仅正文,不进 frontmatter。

## 验收口径

- `~/.transcode/commands/review.md` 带 `argument-hint` → 补全可见、`/commands` 列出来源、`/review fix the parser` 展开后正文含 `fix the parser` 且模型收到的是展开文本。
- `.claude/commands/dep.md`(项目级)被 `.transcode/commands/dep.md` 遮蔽,列表标注。
- `/review` 与内置命令同名 → 内置赢,列表标注遮蔽;与技能同名 → 命令赢。
- `.transcode/agents/auditor.md`(model: `glmc`,tools: `read_file, grep`)→ 系统提示 `## Sub-agents` 有其行;模型 `dispatch_agent(role: "auditor")` 走 glmc、白名单生效、报告契约段在系统提示末尾。
- `/route auditor deepseek` 后再派发 → 走 /route(deepseek),agent 文件被压过。
- agent 缺 model → 用当前会话模型;model 写错 → 派发时报错且信息含角色名。
- 声明了 `tools: read_file, grep` 的 agent + 模型显式传 `tools: ["bash"]` → 报错并列出固定白名单;去掉参数重试 → 只走 `read_file, grep`。
- 无 frontmatter 的裸正文 `~/.claude/commands/foo.md` → `/commands` 可见,description 取正文首行。
