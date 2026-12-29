# Windows 手测清单

约定:每次发版前在真实 Windows 终端过一遍。至少覆盖 **PowerShell 5.x(默认蓝底)+ Windows Terminal** 两种宿主;cmd 有余力再过。历史教训:banner 边框错位、盘符路径、npm spawn 这类问题自动化测试抓不住,只有手测能抓住。

## 1. 启动与 banner

- [ ] banner 边框四角闭合、不错位(标题是 ASCII;曾因非 ASCII 字符错位)
- [ ] `Dir:` 标签为黄色,路径显示盘符形式(`C:\Users\...`)正常、反斜杠不被转义渲染
- [ ] 中文目录名/用户名显示不劈断

## 2. 配色可读性(PowerShell 蓝底)

friction 待决策项:蓝/青系前景在蓝底看不清。逐个核对,核完把换色结论写回 `friction.md`。

2026-12-11 真机核验:三项均可读,结论不换色(已写回 friction.md)。

- [ ] plan 模式指示(品红)、ask 模式指示(绿)
- [ ] auto 模式指示(红,蓝底上偏弱)
- [ ] 选择列表高亮(青)、ctrl+o 面板标题(青)

## 3. REPL 交互面

- [ ] 每轮 token 行 `Σ in/out ... tokens`;输入框下方 mode 行旁 `ctx NN%`,≥85% 转黄
- [ ] `/new` 复位、`/resume` 选择器、`/clear`
- [ ] ctrl+o 面板展开/收起
- [ ] 弹窗补全(/cd、@、/mode)候选分页:↑↓ 跨页自动翻页、←→ 翻页保页内偏移、提示行页码正确(0.32.0 起;2026-12-11 /cd、@ 双宿主 + /mode 均过验)
- [ ] `/` 指令弹窗分页(0.34.0 起):↑↓/←→/页码提示同上;技能不再混入候选(清单归 `/skills`),`/技能名` 整名直调仍执行,同名遮蔽提示不回归
- [ ] 中文输入与粘贴不乱码
- [ ] 粘贴 4+ 行文本 → 框内只显示 `[Pasted text #N +M lines]`,回车后模型收到全文(会话文件抽查);2 行小段粘贴仍原样进框(0.33.1 起 conhost 无标记终端走裸粘贴启发式,PS5 需复验)
- [ ] 窄窗口(≤21 行)下滚动输出不溢屏

## 4. bash 工具

- [ ] 有 Git Bash:命令执行、实时滚动输出、退出码正确
- [ ] 无 Git Bash:回退 PowerShell 可用

## 5. 会话、统计与 skills

- [ ] 会话保存/加载、`session/list`、`/resume`(曾出过 Windows 路径问题)
- [ ] 统计落盘 `%USERPROFILE%\.transcode\stats\`
- [ ] skills 安装与 `/名称` 直调(目录路径含空格)

## 6. /undo(最重文件系统的新特性,0.22.0 起)

快照与回滚都在真实 NTFS 上过;盘符、反斜杠 rel 路径、copyFile 权限位是自动化测不到的盲区。(2026-12-11 全节过验)

- [ ] 一轮含新建/修改/删除文件的对话后 `/undo`:恢复/删除计数与实际一致;git 仓库内且 git 可用时 `自 git HEAD 恢复` 通道工作
- [ ] 回滚后文件内容逐字节还原、权限位不丢;被回滚轮次新建的文件确实消失
- [ ] 轮后手工改过的文件 → `/undo` 拒绝并列出改动清单;`/undo confirm` 覆盖后与快照一致
- [ ] 含 bash/MCP 调用的轮次回滚,`⚠ gitignored 文件的改动不在保证范围` 提示出现
- [ ] 快照目录落在 `%USERPROFILE%\.transcode\snapshots\`(可被 `TRANSCODE_SNAPSHOTS_DIR` 覆盖),绝不落进用户仓库;中文/含空格 cwd 的 rel 反斜杠路径正常入库与还原
- [ ] 无 git 或 git 不可用的目录:回滚静默走快照通道,不报错不残留

## 7. 升级

- [ ] `transcode update` 正常执行(npm.cmd + shell;无 DEP0190 告警)
- [ ] 内网机(官方源不通):启动不报错、静默跳过检查;升级经 Nexus 缓存,最长延迟 24h 后版本生效
- [ ] friction 待定项:自动更新是否支持配置回退源(暂只记录行为)

## 8. ACP 稳定车道冒烟(内网测试机)

- [ ] multica / transonce 经 ACP 跑一轮:会话持久化 + `mcp__` 工具调用正常

---

维护:新抓到的 Windows 问题修掉后在对应条目下补一行 Commit 简述;清单本身随 feature 面扩大而增补。
