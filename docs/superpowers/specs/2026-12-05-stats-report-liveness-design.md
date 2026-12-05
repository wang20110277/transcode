# 会话统计补账 · 效率报表 · 工作状态心跳 — 设计

日期:2026-12-05 · 状态:设计已批准(brainstorming 当轮:三件一分支,报表默认 7 天 + 按项目分组,心跳 1Hz 单行)

## 意图

friction 三条:①(2026-12-01)会话统计遗留——辅助模型调用的 token 未入账、`/resume` 切走旧对话不写其 stats、bash 对象归类多段回退首词可能带前导赋值;②(2026-12-05)工作时不知道是否在运行;③roadmap stats 三段递进第 1 段——效率报表,消费补账后的干净数据层。

## 设计

### 1. 会话统计补账

- **辅助调用 token 入账(四处位点)**:压缩蒸馏(compact.ts:194 的流)、标题生成(store.ts:228)、视觉描述(provider 的 askRole,经 loop 的 vision 代理包装层穿入——不改每个调用方)、**loop 内 auto-compact(compactMessages)**——四处模型调用把末块 `usage_metadata` 记为 `usage` SessionEvent(模型名按实际路由 spec),汇入所在会话事件流随既有 fold 落盘;共享位点覆盖 REPL/ACP/run 三通道,无按通道工作。网关不报用量如实缺省。标题后台调用与 flush 的竞态按尽力而为:事件入流,下次 flush 折入。
- **foldRecord 扩 per-model token**:`models` 从"每模型事件数"扩为 `{count, input, output, cacheRead}`(schema 1→2);报表兼容读 v1 文件(仅计数)。
- **permission 事件加可选 `object` 字段**(发射时按 classifyToolObject 归类),支撑报表的"反复问"沉淀信号;旧文件无此字段降级为无信号。
- **`/resume` 切走写旧会话 stats**:`/resume <id>` 与选择器(applyResume)两条路径切换前都先 `flushSessionStats`(与 /new、退出同一函数);coverage 显式覆盖为 `partial`。
- **bash 归类前导赋值**:unsafe/多段回退路径(permission-rules.ts 的 collapse 前)剥行首 `KEY=value` 串。

### 2. 效率报表(stats 三段第 1 段)

- **入口**:CLI 子命令 `transcode stats [--days N]`,默认 7 天;stdout 人读文本,退出码 0;无数据时如实说"最近 N 天无会话记录"。只读,不写任何文件。
- **数据源**:`~/.transcode/stats/` 既有 per-session 折叠文件(按项目目录落盘,尊重 `TRANSCODE_STATS_DIR`),滚动窗口 = `now - days×24h` 按 `endedAt` 过滤,免费获得**按项目分组**(显示名取记录的 `cwd`,非 slug 目录名)。
- **版面**(每项目一节,全局兜底节汇总):
  - 概览:会话数、轮次、总时长、tokens(in/out/cacheRead/unknownCalls 占比);
  - 工具表:按调用数排前 10(名称、次数、错误数、错误率);
  - 权限:ask/allowed/denied/always 计数 + **沉淀信号**——同一 `(tool, object)` 被问 ≥2 次列出,提示可配 always 规则(stats spec 预留的钩子;依赖补账的 object 字段);
  - 压缩:compaction 次数与发生压缩的会话占比;
  - 模型:per-model in/out/cacheRead(schema 2 数据;v1 文件仅显示调用数)。
- **非目标**:费用估算、跨机聚合、JSON 输出(要机读时再加 `--format json`)。

### 3. 工作状态心跳

- REPL 的 generating 行(`REPL.tsx:2849`)从静态文本改为**每秒跳的耗时**:`… generating 47s (Esc to cancel)`。1Hz、单行、dimColor 不变;忙时起跳,轮末清零;工具行(⚙ call N)与 bash 尾滚维持现状。
- 重画成本是显式设计约束:1Hz 只改耗时数字,经 Ink 常规 setState;不得为此引入新定时器树或整屏重画放大(参考 #58 的裁定文化)。ESC 取消、队列等行为零变化。
- **非目标**:`transcode run`(非交互本就一次性输出)、ACP(ping 已是宿主侧进度通道)、spinner 动画帧(耗时数字已是心跳)。

## 验收口径

- 补账:压缩/标题/视觉调用后,会话 stats 的 tokens 与 models 分列含辅助调用的量(网关报用量时);`/resume` 切走后旧会话 stats 文件存在且 coverage `partial`;`FOO=bar cmd` 的 bash 归类记 `cmd`。
- 报表:`transcode stats` 默认 7 天、按项目分组、五节齐;`--days 1` 窗口过滤正确;空数据如实提示;不写盘。
- 心跳:忙时耗时每秒 +1、轮末消失;无 schema/无忙行为零变化;Esc 取消照常。
- 全量回归绿;REPL/ACP/run 三通道中仅 REPL 心跳可见。
