# 内网自动更新显式配置源 — 设计

日期:2026-12-05 · 状态:设计已批准(brainstorming 当轮拍板)

## 意图

内网机器不通 registry.npmjs.org:后台自动更新查版本必失败(静默跳过、不写 lastCheck,每次启动重试),交互式 `transcode upgrade` 也死在版本检查一步;实际只能手动 `npm i -g` 绕过 transcode。给内网一条**显式配置的更新源**(如 Nexus),让后台与交互式两条更新路径都能直连内网源工作。friction 对应项:2026-12-01"内网 Windows 测试机:自动更新固定查官方源……要不要支持配置回退源,待定"。

方案取舍:显式替换(拍板)vs 自动回退(否——内网每次启动先白等一次官方源超时)vs 不做(否——手动升级是持续摩擦)。

## 设计

- **配置**:`~/.transcode.json` 的 `autoUpdate.registry`(字符串,如 `http://nexus.internal:8081/repository/npm-group`);env `TRANSCODE_NPM_REGISTRY` 覆盖之;两者都未设置 → 行为与今天完全一致(`npm view`/`npm i -g` 照旧钉官方源 `OFFICIAL`)。
- **语义:显式替换,非回退**。配置后,后台自动更新与交互式 upgrade 的全部 npm 子进程都带 `--registry=<配置源>`;官方源不再出场。
- **假升级守卫(本轮必做)**:mirror 的元数据与 tarball 独立同步,`npm view` 见到新版而 install 装回旧版是真窗口(这正是当年钉死官方源的注释理由)。install 后的 verify 从"能跑"升级为"能跑**且版本 === 目标**"——现状缺口:`upgrade.ts` 的 `verifyInstallUnder` 只验 runnable,`installed` 从未与目标比对:
  - 后台路径:不等 → 不发"已更新"消息、不写 lastCheck,下次启动重试;
  - 交互式路径:不等 → stderr 如实报"装到 vX ≠ 目标 vY(配置源可能未同步)",退出码 1。
- **非法配置值响亮失败**:registry 值不是 bare word(带空格/引号/`?`/`&` 等——Windows shell 安全面由现有 `npmCommandLine` 白名单覆盖,典型 URL 形态 `://` `.` `/` `:` 天然通过)→ 交互式报错退出 1;后台发一条"配置源不可用"消息后跳过本次。不静默忽略——静默跳过正是这条 friction 的病根。
- **文档**:README 配置节与 CHANGELOG 记行为变化;写明"配置源即用户负责其正确性与新鲜度"。

## 非目标

- 自动回退(官方源失败落回配置源)——已否。
- mirror 同步探测或等待重试策略:装到旧版就如实报,不猜源何时同步好。
- 读取机器级 `npm config` 的 registry:transcode 只认自己的配置链(env > config 字段 > 官方默认)。

## 验收口径

- 未配置:行为与 0.23.6 逐字节一致——view/install 命令行仍含 `--registry=https://registry.npmjs.org`。
- 配置后:两路径全部子进程 `--registry=<配置源>`;env 覆盖 config。
- 假升级(view 得 0.24.0、install 装回 0.23.6):后台不发成功消息、lastCheck 不写;交互式退出码 1、stderr 指明版本不符。
- registry 值非法:交互式退出码 1;后台有可见消息,不静默。
- 测试:registry 解析优先级纯函数;守卫断言(installed ≠ target 一律按失败处理);未配置路径回归钉住。
