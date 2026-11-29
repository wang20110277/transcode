# Skills 架构(阶段二 #1)— 设计

日期:2026-11-29 · 状态:设计已确认(参考 claude-js 逆向实现的四层机制)

> 【决策变更 2026-11-29】原「内置 ppt-master」取消:不随 npm 包捆绑任何技能,一律用户主动安装(/skills install 与 skill_install 工具);捆绑层机制保留但注册表为空。

## 意图

transcode 获得 Claude Code 风格的技能系统:SKILL.md 目录式技能、渐进加载(模型先判断再载正文)、`/名称` 直调、`/skills` 管理;npm 包内置 ppt-master 技能(配合 pip 的 `ppm` CLI),验证整套架构端到端可用。

## 格式(SKILL.md)

- 目录式 `<skill-name>/SKILL.md`;**目录名 = 调用名**;frontmatter `name` 仅显示用。
- 真 YAML frontmatter:支持普通标量与 `>`/`|` 块标量(ppt 的 400 字折叠 description 即此);无新依赖,扩展解析器实现。
- v1 字段:`name`、`description`(缺省回退正文首行,截 100 字)、`when_to_use`(拼入列表)、`argument-hint`(补全提示)、`user-invocable`(默认 true,false 不进斜杠表)、`disable-model-invocation`(默认 false,true 对模型隐藏)。**未知键静默忽略**;`allowed-tools`/`hooks`/`context`/`paths`/`model` 明确列为 v1 不支持(解析到则忽略)。
- 名字规则:目录名须过 `sanitizeMemoryName` 式校验(非空、无空白、无路径分隔、非保留字 `skills`)。

## 发现与遮蔽

扫描顺序(先到先得,同名遮蔽):
1. **捆绑**(程序注册,npm 包内 `skills/<name>/`)
2. 用户 `~/.transcode/skills`
3. 项目 `.transcode/skills`(cwd 向上至 git 根,深者优先;无 git 则仅 cwd)
4. 兼容 `.claude/skills`、`.agents/skills`(同 3 的行走规则)

同目录内仅认 `<name>/SKILL.md`;松散 .md 忽略。

## 渐进加载与显式展示

- **列表注入**:系统提示新增 `## Skills` 节,每行 `- <名>: <description>[ - <when_to_use>]`;预算:单条 250 字符截断、总量 8K 字符(超出从列表尾部截并标注)、**捆绑技能不截断**。无技能则无此节。ACP 与 REPL 同源。
- **判断在模型**:工具描述写明"任务匹配技能时是**阻塞要求**:先调 skill 工具,再产出任何其他响应;本会话已加载的技能勿重复调用(需要时直接 Read 其文件)"。
- **`skill` 工具**(AGENT_TOOLS 新成员,只读类):入参 `{skill: string, args?: string}`;展开 = `Base directory for this skill: <绝对目录>\n\n` + 正文(替换 `${SKILL_DIR}`→绝对目录、`$ARGUMENTS`、`$1..$N`;无占位而有 args 则尾附 `ARGUMENTS: <args>`);正文上限 16K 字符截断标注。返回即工具结果(不搞 meta 消息注入)。
- **显式展示**:REPL 以一等工具行渲染 `⚙ skill: <名> ✓`;ACP 走现成 tool_call/tool_call_update 事件。
- 不做 `` !`cmd` `` shell 注入、不做技能间嵌套遥测(调用另一技能=再调工具,守卫已防环)。

## 调用面

- **`/skills`**:列出 名称/来源(捆绑/用户/项目/兼容)/description/可调用性;后续可扩展管理。
- **`/<名> args`**:与 skill 工具同一展开函数;挂进斜杠表与 Tab 补全(用 argument-hint)。
- 与内置命令同名时内置命令优先(技能不可遮蔽内置命令,提示一行)。

## 捆绑 ppt-master

- 打包内容:`SKILL.md + references/ + workflows/ + templates/{layouts,charts,icons/chunk,design_spec_reference.md}` ≈ 5.9MB(总 tarball ~6.3MB);**tabler 两套图标(24MB)不入包**,description 注明"全量图标:克隆 ppt-master-skill 并设 PPM_SKILL_DIR"。
- 捆绑副本补丁(仅此副本,不改上游):两处硬编码 `.claude/skills/ppt-master/...` 改为 `${SKILL_DIR}` 相对;开头增补一段"运行 ppm 前先 `export PPM_SKILL_DIR=${SKILL_DIR}`";`ppm image --analyze` 过时引用改为正文已自带的 python 回退写法。
- 依赖声明:description 载明需 `pip install ppt-master-cli`;`ppm` 缺失时技能仍可见,首用报错由 agent 转述。

## 安全

- 目录行走上限与 symlink 规范沿用 context-files 的 realpath 惯例;技能目录外不读。
- `${SKILL_DIR}` 替换只在正文,不进 frontmatter;无 shell 注入通道。

## 非目标(v1)

插件/命名空间、`allowed-tools`/hooks/fork/paths/model 字段、技能市场、技能间调用遥测、动态子目录发现(Read 触发式)。

## 验收口径

- 放一个含折叠 description 的技能到 `~/.transcode/skills/t/SKILL.md` → 系统提示含其列表行;`/skills` 可见来源。
- 会话消息命中触发词 → 模型先调 `skill` 工具 → REPL 显示 `⚙ skill: t ✓` → 工具结果含 base-directory 头与替换后的正文。
- `/t hello` 直调同展开;`$ARGUMENTS` 替换正确。
- 捆绑 ppt-master:开箱 `/skills` 可见(来源=捆绑);skill 工具加载后正文引用相对路径可 Read,`${SKILL_DIR}` 为包内绝对路径;PPM_SKILL_DIR 指引在文中。
- 同名遮蔽:项目级与用户级同名 → 用户级生效并在 `/skills` 标注遮蔽。
