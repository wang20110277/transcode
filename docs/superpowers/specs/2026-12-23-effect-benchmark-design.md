# 效果基准(effectiveness benchmark)设计

日期:2026-12-23 · 状态:设计定稿(讨论通过) · 关联:`docs/roadmap.md` "stats 评价与自我迭代"三段递进的第二段

## 背景与决策记录

本项是 2026-12-03 定档的三段递进中此前未做的第二段:**效果基准**——给 transcode 的使用效果补上"结果维度"(现有 stats 只记过程成本,不记成败)。立项讨论(2026-12-23)锁定三个决策:

1. **只立基准单项**。"自进化往用法层(提示词/规则/记忆/偏好)还是工程层(工具/功能/代码)长"的方向之争挂起:两条路的共同前缀都是本基准,等横比真数据出来再定(P3 分叉,见附录 B)。
2. **runner 轴无关**。变体 = { bin, config, model } 一份调用方式,构建轴(不同产物)、配置轴(不同 prompt/路由/autoCompact)、模型轴(不同网关/模型)同构支持。模型轴与"模型自由"卖点直接相关。
3. **任务来源 = 复放本仓历史**。从 git 历史挑真实修复重建 before 状态,判定器 = 随修复发版的测试。任务形态天然 transcode 味,零命题成本,地面真值机械成立。

## 目标与非目标

**目标**

- P1:manifest 格式 + build-task 半自动工具 + 手挑 3 个修复建任务 + 单变体跑通全链路 + 最小报告。
- P2:任务扩到 10–15 个;sweep 多变体编排;跑第一次真实横比(如两模型/两配置)。

**非目标(明确不做)**

- 自动迭代闭环(用法层自适应或工程层 RSI)——P3 分叉后另行立项。
- 产品化命令(如 `transcode bench`)——runner 留在 `scripts/`,不进 npm 发布物;产品化等 friction 信号。
- 多数票降噪、遥测、跨用户聚合。

## 架构

```
evals/
  tasks/<task-id>/
    task.json    # manifest(附录 A)
    task.md      # 任务卡:症状 + 验收 + 约束,不含解法
  results/       # gitignored:<时间戳>-<label>/{report.md, raw.json}
scripts/bench/
  build-task.ts  # (base, fix) 提交对 → 半自动生成任务目录
  run.ts         # 单任务 × 单变体:沙箱准备 → transcode run → 判定 → 记录
  sweep.ts       # 多任务 × 多变体编排 + 报告汇总
  prompt.ts      # 任务卡的固定前后文(harness 资产,agent 改不到)
```

一次单格执行的数据流:

```
git archive base → tmp 树(无 .git)
  → bun install(锁定 base 版 bun.lock)
  → sanity:base 全量测试本底绿(不绿 = 任务无效,infra-fail)
  → transcode run(bin/config/model 由变体指定;cwd=tmp 树;HOME=沙箱)
  → 判定双闸(见下)→ 记录 → 清理 tmp
```

## 任务构造(复放机制)

**选点标准**(硬条件):

- 判断密集、可无头复放:解析/配置/记账/规则匹配类(候选:键序整块解析 0.23.2、引号拆参、stats 双计去重 #83、代理对边界等)。
- 避开:ink 渲染帧、TTS、Windows 特有、npm 升级机制、需真实外网行为的修复。
- base 提交上测试全绿;fix 提交是"改 src 逻辑 + 增/改测试"形态,不搬移模块(判定测试要能落到 agent 树上)。

**before 树**:`git archive <base>` 导出,**无 .git**——agent 看不到任何历史,砍掉"翻到未来修复"的自作弊面。

**判定双闸(机械地面真值,防测试篡改)**:

1. **回归闸**:harness 从 base 存档里取**原始版**全部 `**/*.test.ts` 文件,恢复到 agent 树上(覆盖 agent 可能改过的同名文件;agent 新增的测试文件不参与),按显式文件清单跑 `bun test`——仍绿才算过。防连带破坏、防削弱测试。
2. **通过闸**:fix 版的测试文件(fix 提交 diff 中触及的测试文件)拷进树(覆盖),`bun test <这些文件>` 转绿才算过。

两闸皆绿 = success;通过闸不绿 = agent-fail;harness 自身故障(沙箱起不来、网关不通、base 本底不绿)= infra-fail,不计入成功率、单独列报。

**任务卡**:从 commit message/CHANGELOG 蒸馏为症状 + 验收,人工过一遍确保不泄解法;附固定约束:"不改模块路径与公共面"(判定测试按 import 路径落盘)。前后文由 `prompt.ts` 统一包装(工作目录即仓库根、做完即停、验收以测试为准)。

## 变体

```jsonc
// variants/<label>.jsonc
{
  "label": "glm-5.3-default",
  "bin": "dist/cli.js",              // 构建轴:dist 产物 / bun bin/transcode.ts / npm 全局路径
  "config": "variants/cfg-a.json",   // 配置轴:整文件替换沙箱 HOME 的 ~/.transcode.json(显式、可 diff)
  "model": "deepseek/deepseek-chat"  // 模型轴:映射 run 的 --model;省略则用 config 默认
}
```

**隔离**:每任务 × 每变体独立 tmp cwd + 独立沙箱 HOME。网关 key 运行时从环境变量或真实 `~/.transcode.json` 读入沙箱 config,**不进仓库**。真实 `~/.transcode` 与 `~/.transcode/stats` 零污染(复用 REPL 测试三目录隔离经验)。bench 工作根目录自身不得含说明文件(上下文层级查找向上走,父目录必须干净)。

## 指标与报告

**格级**(任务 × 变体):outcome(success / agent-fail / infra-fail)、双闸各自结果、usage(token,run json 现成)、墙钟、stopReason、sessionId、agent diff 落盘位置。

**汇总**:成功率、Σtoken、Σ时长、per-task 明细表;infra-fail 单列。

**上游复刻检测**(报告元数据):harness 机械对比 agent diff 与上游 fix 提交的相似度,近逐字相同时标注"疑似复刻上游"——仓库公开在 GitHub,理论可 fetch 未来修复,此为数据侧的诚实标记。

**输出**:`evals/results/<时间戳>-<sweep-label>/report.md + raw.json`。

## 预算与护栏

- 每任务默认超时 15 min、token 帽 300k(in/out 合计,manifest 可覆盖);超即终止、记 agent-fail。
- sweep 启动前 dry-run 打印"任务数 × 变体数 = N 次 run + 预估成本",`--yes` 确认才跑。
- 一切发生在 tmp;`scripts/` 与 `evals/` 整目录不进 npm 发布物(package.json files 白名单只含 bin/src/dist/docs,本就不含这两处)。
- 退出码约定:harness 机制性故障退 2;agent 失败是数据不是错误,sweep 正常完成退 0。

## harness 自身的测试

- **判定器灵敏度机械验证**(每个任务入库时必跑):空跑必红(不做任何修改,双闸必须不过)、oracle 必绿(直接 `git cherry-pick` fix 提交,双闸必须全过)。这两条把"判定器本身有效"变成机械事实。
- run.ts / sweep.ts 单测:假网关(acp-smoke 的 fake OpenAI 慢流式先例)+ 玩具必成/必败任务。
- E2E:一个 trivial 复放任务全链路。

## 分期

- **P1 打通链路**:manifest + build-task + 3 个任务(过空跑/oracle 双验证)+ run.ts 单变体 + 真实模型跑一轮 + 最小报告。
- **P2 成规模**:任务 10–15 个;sweep 多变体;第一次真实横比。
- **P3 方向分叉(挂起)**:数据在手后决定——用法层(消费配置轴:agent 读 stats 提议配置变更,人审放行)或工程层 RSI(消费构建轴 + 附录 B 骨架)。

## 风险与接受的限制

1. **公开仓库自作弊**:agent 理论上可从 GitHub fetch 到未来修复。v1 接受;以"上游复刻检测"标记,数据中实际出现再处理。
2. **单遍噪声**:v1 每格单次运行,不做多数票;结果显示需要时再加。
3. **判定适配失败**:agent 改了模块面导致 fix 版测试落不上 → 按失败计,诚实记录(任务卡已约束)。
4. **网关波动**:infra-fail 与 agent-fail 严格分离,前者重试/剔除、不污染成功率。
5. **每格 bun install 开销**:bun 全局缓存后可接受。
6. **成本**:P2 规模 ≈ 15 任务 × 3 变体 ≈ 45 次 run,dry-run 预估先行。

## 附录 A:task.json 草案

```jsonc
{
  "id": "quote-split-args",
  "title": "引号拆参",
  "base": "<sha>",           // before 状态提交
  "fix": "<sha>",            // 修复提交(判定测试来源)
  "judge": {
    "accept": { "files": ["src/commands.test.ts"] }   // fix diff 触及的测试文件
    // 回归闸文件清单不入 manifest:harness 从 base 存档机械推导
  },
  "limits": { "timeoutMin": 15, "maxTokens": 300000 },
  "card": "task.md"
}
```

## 附录 B:冠军制 RSI 骨架(P3 备忘,本次不实施)

2026-12-23 讨论描出、尚未立项:循环由"当前基准分最高的已验证版本"驱动(冠军制)——出队(人审过的任务)→ git worktree → 冠军产物跑 `transcode run --mode auto`(注入 deny:git push / npm publish)→ 机械门禁(typecheck + 全量测试 + build)→ 基准对比(本基准的构建轴)→ 分数 ≥ 冠军分 − ε 且门禁全绿 → 分支 + 报告留痕 → 人审合并 → 从 main build 入冠军库;失败删 worktree,冠军原地不动。任务队列混合来源(手喂 + agent 自提),人审是唯一入口。护栏:每轮预算、连续 K 轮无晋升熔断、harness/判定器在信任边界外(`scripts/`,不随包分发)。
