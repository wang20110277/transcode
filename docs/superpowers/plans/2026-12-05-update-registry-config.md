# 内网自动更新显式配置源 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 内网机器可显式配置更新源(`autoUpdate.registry` / env `TRANSCODE_NPM_REGISTRY`),后台与交互式两条更新路径直连该源;install 后守卫"版本 === 目标"防 mirror 假升级;非法配置值响亮失败。

**Architecture:** 全部改动落在 `src/config.ts`(字段透传)与 `src/upgrade.ts`(解析纯函数 + 三处 `--registry` 接线 + 守卫)。E2E 沿用 `upgrade.test.ts` 既有的 PATH-shim 假 npm + spawned runner 接缝:假 npm 记录 argv、按指令伪造 view 结果与安装产物,直接驱动 `startAutoUpdate` / `runUpgrade` 全流程。

**Tech Stack:** TypeScript + bun(test/typecheck),零新依赖。

**Spec:** `docs/superpowers/specs/2026-12-05-update-registry-config-design.md`

## Global Constraints

- 未配置(env 与 config 都无)时行为与 0.23.6 逐字节一致:所有 npm 子进程 `--registry=https://registry.npmjs.org`(`OFFICIAL`)。
- 优先级:env `TRANSCODE_NPM_REGISTRY` > config `autoUpdate.registry` > `OFFICIAL`。env 显式设了非法值**不回退** config——响亮失败。
- 合法性判据 = 既有 `BARE_WORD`(`/^[\w@./:=+-]+$/`)+ 非空。**不得为 registry 值加宽或转义**(Windows shell 安全面);空串/纯空白 env 视同未设置。
- 守卫语义:install 后 `verifyInstallUnder` 返回非空且 **=== 目标版本**才算成功;版本不符是本轮终态(不触发第二次安装重试)、不写 lastCheck、不发成功消息。
- 精确文案:
  - 后台非法值:`⟳ 自动更新未执行：更新源配置无效（${value}）`
  - 后台版本不符:`⟳ 自动更新 v${to} 未完成：更新源装到的是 v${got}（源可能未同步），下次启动会自动重试`
  - CLI 非法值:`[transcode] invalid update registry (${origin === 'env' ? 'TRANSCODE_NPM_REGISTRY' : 'autoUpdate.registry'}): ${value}`
  - CLI 版本不符:`[transcode] the update registry served v${got}, expected v${to} — it may not be synced yet; retry later.`
- 测试风格 bun:test;每个任务 RED→GREEN;提交信息中文、`feat(upgrade)`/`test(upgrade)`/`docs:` 前缀,尾行 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 每任务收尾跑 `bun run typecheck`。

## Review Focus

- env 设为空串/纯空白时应视同未设置、落回 config(静默掉到 OFFICIAL 会把内网机器打回手动升级)→ Task 2 单测钉住。
- config 值带尾随空格(如 `" http://x"`)过不了 BARE_WORD → 必须响亮失败,不是静默忽略 → Task 3 E2E 断言消息 + 零 npm 子进程。
- 后台版本不符若误写 lastCheck,下次启动被节流跳过,假升级永不再试 → Task 4 E2E 断言 lastCheck 未写。
- 后台版本不符若仍发"已自动更新"即说谎 → Task 4 E2E 断言无成功消息。
- 未配置路径回归:任何一处 `--registry` 漏改都会把配置用户之外的全体用户指向意外源 → Task 3 E2E 无配置变体断言 view argv 含官方源。

---

### Task 1: config 层 registry 透传

**Files:**
- Modify: `src/config.ts:37-74`(AutoUpdateConfig / NormalizedAutoUpdate / normalizeAutoUpdate)
- Test: `src/config.test.ts`(normalizeAutoUpdate 既有 describe 内追加)

**Interfaces:**
- Produces: `AutoUpdateConfig.registry?: string`;`NormalizedAutoUpdate.registry: string | undefined`(非空字符串或 undefined,不做合法性校验——校验在使用点,坏 config 不许破坏启动的既有约定不变)。

- [ ] **Step 1: RED — 追加测试**

```ts
test('registry passes through as a non-empty string', () => {
  expect(normalizeAutoUpdate({ registry: 'http://nexus.internal:8081/repository/npm-group' }).registry)
    .toBe('http://nexus.internal:8081/repository/npm-group');
});
test('registry drops when missing, empty, or not a string', () => {
  expect(normalizeAutoUpdate({}).registry).toBeUndefined();
  expect(normalizeAutoUpdate({ registry: '' }).registry).toBeUndefined();
  expect(normalizeAutoUpdate({ registry: 42 }).registry).toBeUndefined();
  expect(normalizeAutoUpdate(false).registry).toBeUndefined();
});
```

- [ ] **Step 2: 跑测确认失败** — Run: `bun test src/config.test.ts` · Expected: FAIL(registry 属性不存在,undefined 与 toBe 冲突的第一条)
- [ ] **Step 3: 实现** — 两个接口各加一行字段;`normalizeAutoUpdate` 返回对象加 `registry: typeof obj.registry === 'string' && obj.registry ? obj.registry : undefined`
- [ ] **Step 4: GREEN + typecheck** — Run: `bun test src/config.test.ts && bun run typecheck` · Expected: PASS
- [ ] **Step 5: Commit** — `git add src/config.ts src/config.test.ts && git commit -m "feat(config): autoUpdate.registry 字段透传"`

---

### Task 2: resolveUpdateRegistry 纯函数

**Files:**
- Modify: `src/upgrade.ts`(OFFICIAL 常量之后新增导出)
- Test: `src/upgrade.test.ts`(新 describe)

**Interfaces:**
- Consumes: `BARE_WORD`(模块内既有)。
- Produces(Task 3 依赖):

```ts
export type ResolvedUpdateRegistry =
  | { ok: true; registry: string; origin: 'env' | 'config' | 'official' }
  | { ok: false; origin: 'env' | 'config'; value: string };
export function resolveUpdateRegistry(
  env: string | undefined,
  configured: string | undefined,
): ResolvedUpdateRegistry;
```

- [ ] **Step 1: RED — 测试**(逐条:env 胜 config;无 env 用 config;都无用 official 且 registry === OFFICIAL;env 空串/纯空白视同未设置落 config;env 非法且 config 合法 → `{ok:false, origin:'env'}` 不回退;config 非法无 env → `{ok:false, origin:'config'}`;`https://nexus.internal:8081/repository/npm-group` 与 `http://127.0.0.1:1` 合法;含空格/`?`/`&` 的值非法)
- [ ] **Step 2: 跑测确认失败** — Run: `bun test src/upgrade.test.ts` · Expected: FAIL(导出不存在)
- [ ] **Step 3: 实现** — 判定顺序:env trim 后非空则取 env,否则 config 非空取 config,否则返回 official;取到的值再过 `BARE_WORD.test()`(official 恒合法)。附三行注释:显式替换非回退、为何 env 非法不落 config、BARE_WORD 即 Windows shell 边界
- [ ] **Step 4: GREEN + typecheck**
- [ ] **Step 5: Commit** — `git commit -m "feat(upgrade): 更新源解析纯函数(env > config > 官方)"`

---

### Task 3: 两条更新路径接线 + 非法值响亮失败

**Files:**
- Modify: `src/upgrade.ts`:`latestVersion`(签名加 registry 首参)、`installInteractiveVerified`(暂只加 registry 参数,守卫在 Task 4)、`startAutoUpdate`、`runUpgrade`
- Test: `src/upgrade.test.ts`(新 describe,复用 background-silence 的 PATH-shim + runner 接缝)

**Interfaces:**
- Consumes: Task 2 的 `resolveUpdateRegistry`;Task 1 的 `NormalizedAutoUpdate.registry`。
- Produces: `latestVersion(registry: string, quiet?: boolean)`;`installInteractiveVerified(root: string, spec: string, registry: string)`(Task 4 再加 `to` 参数)。

- [ ] **Step 1: RED — E2E 三变体**(共用假 npm:argv 逐行追加写 `$ARGV_LOG`;`root` → echo 一个临时 ROOT_DIR;`view` → echo `$VIEW_VERSION`;`i` → 在 ROOT_DIR 下建 `@trans-ai/trans-code/package.json`(含 version)+ `dist/cli.js`;runner.ts:设 env/config 后 `startAutoUpdate()`,await `autoUpdateDone()`,stdout 打印 `JSON.stringify({ messages: autoUpdateMessages(), lastCheck: <重读 config 的 lastCheck> } )`)
  1. **配置走配置源**:config registry = nexus 地址、view 返回当前 VERSION(测试文件从 `./version.js` 导入插值进假脚本)→ up-to-date 路径;断言 argv 含 view 行 `--registry=<nexus>`、lastCheck 已写、无报错消息。
  2. **未配置回归**:无 registry 配置 → 断言 argv view 行含 `--registry=https://registry.npmjs.org`。
  3. **非法值响亮失败**:config registry = `"bad value"`(带空格)→ 断言 messages 含 `⟳ 自动更新未执行：更新源配置无效（bad value）`、`$ARGV_LOG` 不存在(零子进程)、lastCheck 未写。
  4. **CLI 非法值**:runner 改为 `await runUpgrade()` 后打印 `process.exitCode`;断言 stderr 含 `[transcode] invalid update registry (autoUpdate.registry): bad value`、exitCode === 1、argv log 不存在。
- [ ] **Step 2: 跑测确认失败** — Run: `bun test src/upgrade.test.ts` · Expected: 四条新测试 FAIL(现状钉死 OFFICIAL、无消息)
- [ ] **Step 3: 实现** — `startAutoUpdate`:便宜门(env-skip/disabled/throttled)之后、`npm root` spawn 之前 resolve;`!ok` → `emitUpdateMessage`(全局约束文案)+ debug stderr + return。`runUpgrade`:函数入口第一步 resolve(resolve 在 banner 打印前),`!ok` → stderr 文案 + `process.exitCode = 1` + return。两函数把 registry 传入 `latestVersion`/install 的 `--registry=${registry}`(共三处调用点:view、后台 install、CLI install)
- [ ] **Step 4: GREEN + typecheck + 全量** — Run: `bun test && bun run typecheck` · Expected: 全 PASS
- [ ] **Step 5: Commit** — `git commit -m "feat(upgrade): 更新源显式配置接线两条路径;非法值响亮失败"`

---

### Task 4: 假升级守卫(版本 === 目标)

**Files:**
- Modify: `src/upgrade.ts`:`installInteractiveVerified` 签名加 `to: string`(调用点 runUpgrade 传入)、`startAutoUpdate` install 段
- Test: `src/upgrade.test.ts`(Task 3 的 E2E 假 npm 扩展两变体)

**Interfaces:**
- Consumes: Task 3 的接线;`plan.to` / `runUpgrade` 的 `to`。
- Produces: 无对外新接口(行为变更)。

- [ ] **Step 1: RED — 两变体**
  1. **后台假升级**:view 返回 `9.9.9`、install 写 version `0.23.6` → 断言 messages 含 `⟳ 自动更新 v9.9.9 未完成：更新源装到的是 v0.23.6（源可能未同步），下次启动会自动重试`、**不含** `已自动更新`、lastCheck 未写、argv install 行含 `--registry=<nexus>`、install 恰执行一次(假升级不重试)。
  2. **CLI 假升级**:runner 调 `await runUpgrade()` → 断言 stderr 含 `[transcode] the update registry served v0.23.6, expected v9.9.9`、exitCode === 1、stdout **不含** `Upgraded to`。
- [ ] **Step 2: 跑测确认失败** — Expected: FAIL(现状 verify 只判能跑,假升级报成功)
- [ ] **Step 3: 实现** — 后台 install 循环:`verifyInstallUnder` 非空后与 `plan.to` 比对,不等 → 记 mismatch、跳出循环(不再重试)、发全局约束文案、return 于 `writeLastCheck` 之前;CLI `installInteractiveVerified`:verified ≠ to → stderr 文案 + `process.exitCode = 1`,不进第二次修复安装
- [ ] **Step 4: GREEN + typecheck + 全量** — Run: `bun test && bun run typecheck` · Expected: 全 PASS
- [ ] **Step 5: Commit** — `git commit -m "fix(upgrade): 假升级守卫——装到版本必须等于目标,否则如实失败"`

---

### Task 5: README 文档

**Files:**
- Modify: `README.md:161-162`(autoUpdate 配置说明处)

**Interfaces:** 无。

- [ ] **Step 1: 追加一行配置示例** — `"autoUpdate": { "registry": "http://nexus.example:8081/repository/npm-group" }`:显式替换官方源(内网 Nexus 等);也可用环境变量 `TRANSCODE_NPM_REGISTRY` 覆盖;配置后 view/install 全走该源,**源的同步与正确性由你负责**;装到版本与目标不符会如实报失败
- [ ] **Step 2: 校对** — 与 spec 验收口径逐条对照,行为无出入
- [ ] **Step 3: Commit** — `git commit -m "docs: README 记 autoUpdate.registry 配置"`

---

## Self-Review 记录

1. **Spec 覆盖**:配置/优先级 → T1+T2;显式替换接线 → T3;守卫 → T4;响亮失败 → T3;README → T5;CHANGELOG 按惯例随发版补(spec 意图由 README+行为承载)。无缺口。
2. **步进扫描**:各步只留一个合理实现;假 npm/runner 只给行为约定,实现沿既有 silence 测试骨架。
3. **类型一致**:`resolveUpdateRegistry(env, configured)` 参数序在 T2/T3 一致;`latestVersion(registry, quiet?)`、`installInteractiveVerified(root, spec, registry[, to])` 签名演进在 T3/T4 Interfaces 里显式声明。
4. **Review Focus 五条**均已回钉到 T2/T3/T4 的具体断言。
5. **比例**:spec 33 行,plan 5 任务,无函数体转写。
