# /skills 交互选择器 — 设计

日期:2026-11-29 · 状态:设计已确认

## 意图

`/skills` 从纯文本列表升级为交互选择器:翻页浏览、选择、看详情、删除——与 /sessions、模型选择的操作家族一致。

## 设计

1. **进入**:`/skills` 无参 → REPL 拦截进 `skills_select` 相位(install 子命令仍走文本流);数据 = `discoverSkills(cwd)` 全量(含被遮蔽,列表标注)。
2. **列表**:↑↓ 移动;←→ 翻页(页大小 = min(8, 可用行),显示 `页 x/y`);↓ 越页尾自动翻页;Enter → 详情;`d` → 删除确认;Esc → 回 idle。行格式 `❯ <名> (<来源>[→遮蔽])  <description 截断>`。
3. **详情 `skills_detail`**:Esc 返回;展示 name/displayName/来源/可调用性/user-invocable/argument-hint/when_to_use/baseDir + SKILL.md 正文前 20 行预览。
4. **删除**:`d` → 确认态(`y`/Enter 执行,其他键取消);删胜出条目的 baseDir(rm -rf);bundled 拒删;删后刷新列表回列表相位;确认文案提示"目录可能被其他 agent 共享"。
5. 空列表:显示安装提示行(与文本版一致),任意键退出。

## 非目标

安装/启停开关、跨页多选、详情内滚动。

## 验收口径

- 两个技能 + 小页面 → ←→ 翻页、↑↓ 循环、Enter 详情含正文预览、Esc 逐级返回。
- `d` + `y` 删除用户级技能后列表即时刷新且文件消失;bundled 条目 `d` 提示拒删。
- `/skills install …` 文本流不受影响。
