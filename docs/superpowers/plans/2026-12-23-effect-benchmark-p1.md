# 效果基准 P1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 打通效果基准 P1 链路——manifest 格式、build-task 半自动工具、3 个复放任务(空跑必红/oracle 必绿双验证)、run.ts 单变体执行、最小报告。

**Architecture:** 全部代码在 `scripts/bench/`(不进 npm 发布物,不进 typecheck——仓库惯例 scripts 以运行和 bun test 为闸)。沙箱用 `git archive` 导出无 .git 的 before 树,判定双闸(回归闸=base 版测试文件恢复后按清单跑;通过闸=fix 版测试文件拷入后跑)。执行壳是现成的 `transcode run --format json --mode auto`,隔离靠五个现成的 `TRANSCODE_*_DIR/PATH` 环境变量,不碰真实 `~/.transcode`。

**Tech Stack:** TypeScript + bun(node:child_process / node:fs)、zod v4(manifest/变体校验)、bun:test。

**Spec:** `docs/superpowers/specs/2026-12-23-effect-benchmark-design.md`(计划从 spec 立论,执行者须同读)

## Global Constraints

- 一切变更只发生在 tmp 沙箱与 `evals/`;不碰真实 `~/.transcode*`、不发版、不进 CHANGELOG(无版本行为)。
- 网关 key 永不进仓库:运行时从 `process.env.TRANSCODE_BENCH_KEY` 读,注入沙箱 config。
- 单测必须离线且快:玩具 git 仓库 fixture + 假 bin;真实模型端到端只出现在 Task 9 的手动 `--yes` 步骤。
- token 帽口径:usage 的 `input + output`(v1 事后判定;"超即终止"的终止语义由 timeout 承担——spec 该句按此落地)。
- 退出码约定:harness 机制故障退 2;agent 失败是数据,sweep 正常完成退 0。
- 判定网络测试排除:0.23 时代 base 树的 `src/provider/model-list.test.ts` 会请求真实 DeepSeek(0.25.3 才改死端口),旧任务 manifest 必须带 `judge.exclude`。

## 三个复放任务(已核实,提交对真实存在)

| id | base(父提交) | fix | 判定 accept 文件 | 备注 |
| --- | --- | --- | --- | --- |
| `surrogate-echo-cut` | `5a9d9662f968026e4bb04df501a9c8ff641a31d6` | `da164dbbed6414e4344980ace2fd0a7561856898` | `src/screens/paste-token.test.ts` | 回显截断切界避开代理对 |
| `surrogate-chunk-key` | `beaf3277a3108d943ecbac6a6b246afe0d9bd249` | `d6f4652e9870a96cac86cd91de66c2ffa477ca1b` | `src/tui/chunk-parser.test.ts` | 非 BMP 键入整体成键 |
| `memory-modified-stamp` | `459ebdba210f46ef471835ba9a722f821032d7ee` | `9254b93fd8aa98c2afe6a2362489f4211ec7fd31` | `src/agent/memory.test.ts` | modified 时间戳 + mtime 回退 |

替补(前两个任一 sanity 不过时用):`e130e3f`(引号感知拆参,accept=`src/screens/arg-split.test.ts`)。

---

### Task 1: manifest 与变体的类型及加载器

**Files:**
- Create: `scripts/bench/types.ts`
- Test: `scripts/bench/types.test.ts`

**Interfaces:**
- Produces: `TaskManifest`、`Variant`、`CellResult`、`GateResult`、`Outcome` 类型;`loadTaskManifest(dir: string): TaskManifest`、`loadVariant(file: string): Variant`、`buildTaskPrompt(card: string): string`。后续所有任务 import 自 `./types.js`(bun 下 `./types.ts` 也可,统一用 `.js` 后缀与 src/ 惯例一致)。

- [ ] **Step 1: 写失败测试**

```ts
// scripts/bench/types.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadTaskManifest, loadVariant, buildTaskPrompt } from './types.js';

const write = (dir: string, name: string, data: unknown) =>
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2));

describe('loadTaskManifest', () => {
  test('最小 manifest 走默认值', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', {
      id: 't1', title: '玩具', base: 'a'.repeat(40), fix: 'b'.repeat(40),
      judge: { accept: { files: ['src/add.test.ts'] } },
    });
    const m = loadTaskManifest(dir);
    expect(m.limits.timeoutMin).toBe(15);
    expect(m.limits.maxTokens).toBe(300000);
    expect(m.card).toBe('task.md');
  });

  test('缺 accept.files 抛错并带路径', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', { id: 't1', title: 'x', base: 'a', fix: 'b', judge: {} });
    expect(() => loadTaskManifest(dir)).toThrow(/task\.json/);
  });

  test('exclude 字段可选', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'task.json', {
      id: 't1', title: 'x', base: 'a', fix: 'b',
      judge: { accept: { files: ['s.test.ts'] }, exclude: ['src/provider/model-list.test.ts'] },
    });
    expect(loadTaskManifest(dir).judge.exclude).toEqual(['src/provider/model-list.test.ts']);
  });
});

describe('loadVariant', () => {
  test('读变体并补 runner 默认', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-types-'));
    write(dir, 'v.json', { label: 'x', bin: 'dist/cli.js' });
    expect(loadVariant(path.join(dir, 'v.json')).runner).toBe('node');
  });
});

describe('buildTaskPrompt', () => {
  test('任务卡被前后文包裹且含约束', () => {
    const p = buildTaskPrompt('修好它');
    expect(p).toContain('修好它');
    expect(p).toContain('不改模块路径与公共面');
    expect(p).toContain('不引入新依赖');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test scripts/bench/types.test.ts`
Expected: FAIL(模块 `./types.js` 不存在)

- [ ] **Step 3: 最小实现**

```ts
// scripts/bench/types.ts
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const TaskManifestSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  base: z.string().regex(/^[0-9a-f]{7,40}$/, 'base 必须是提交 SHA'),
  fix: z.string().regex(/^[0-9a-f]{7,40}$/, 'fix 必须是提交 SHA'),
  judge: z.object({
    accept: z.object({ files: z.array(z.string()).min(1) }),
    exclude: z.array(z.string()).optional(),
  }),
  limits: z.object({
    timeoutMin: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
  }).default({ timeoutMin: 15, maxTokens: 300000 }),
  card: z.string().default('task.md'),
});
export type TaskManifest = z.infer<typeof TaskManifestSchema>;

export const VariantSchema = z.object({
  label: z.string().min(1),
  bin: z.string().min(1),                       // transcode 可执行入口
  runner: z.enum(['node', 'bun']).default('node'), // bin=.ts 时用 bun
  config: z.string().optional(),                // 完整沙箱配置文件(gitignore 内路径或绝对路径)
  model: z.string().optional(),                 // 映射 run --model
  keyId: z.string().optional(),                 // 注入 config.apiKeys[keyId] = $TRANSCODE_BENCH_KEY
});
export type Variant = z.infer<typeof VariantSchema>;

export type Outcome = 'success' | 'agent-fail' | 'infra-fail';

export interface GateResult { passed: boolean; outputTail: string; }

export interface CellUsage { input: number; output: number; cacheRead: number; unknownCalls: number; }

export interface CellResult {
  task: string; variant: string; outcome: Outcome;
  regression: GateResult | null; accept: GateResult | null;
  usage: CellUsage | null;
  wallMs: number; stopReason: string | null; sessionId: string | null;
  timeout: boolean; tokenOverCap: boolean;
  changedFiles: string[]; similarity: number | null; // 与 fix 提交改动路径的 Jaccard
  notes: string[];
}

export function loadTaskManifest(dir: string): TaskManifest {
  const file = path.join(dir, 'task.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`task.json 不可读/非法 JSON:${file} — ${(e as Error).message}`);
  }
  const parsed = TaskManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`task.json 校验失败:${file} — ${parsed.error.message}`);
  return parsed.data;
}

export function loadVariant(file: string): Variant {
  const parsed = VariantSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`变体文件校验失败:${file} — ${parsed.error.message}`);
  return parsed.data;
}

export function buildTaskPrompt(card: string): string {
  return `${card}

---
工作目录即仓库根。完成上述修复,遵守:
- 不改模块路径与公共面(文件相对路径、导出名保持不变)
- 不引入新依赖
- 可自行用 \`bun test <相关测试文件>\` 自查
- 完成后简述改动即停,不做任务之外的清理或重构`;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test scripts/bench/types.test.ts`
Expected: PASS(4 条)

- [ ] **Step 5: 提交**

```bash
git add scripts/bench/types.ts scripts/bench/types.test.ts
git commit -m "feat(bench): manifest/变体 schema 与加载器"
```

---

### Task 2: 玩具仓库 fixture 与沙箱准备

**Files:**
- Create: `scripts/bench/fixtures/make-toy-repo.ts`
- Create: `scripts/bench/sandbox.ts`
- Test: `scripts/bench/sandbox.test.ts`

**Interfaces:**
- Consumes: 无(纯基础设施)。
- Produces:
  - `makeToyRepo(dir: string): Promise<{ repoRoot: string; base: string; fix: string; changedInFix: string[] }>` — fixture 生成器,base 提交全绿、fix 提交扩展 `src/add.ts` 支持任意个数求和并扩展测试;`changedInFix` 为 fix 触及的相对路径。
  - `prepareSandbox(opts: { base: string; repoRoot: string; install?: (treeDir: string) => Promise<void> }): Promise<Sandbox>`
  - `interface Sandbox { root: string; treeDir: string; pristineDir: string; baseTestFiles: string[] }`
  - `restoreBaseTests(sb: Sandbox): Promise<void>`
  - `copyFixTestFiles(sb: Sandbox, repoRoot: string, fix: string, files: string[]): Promise<void>`
  - `cleanupSandbox(sb: Sandbox): Promise<void>`
  - `sh(cmd: string, opts?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }>` — 沙箱通用 shell 执行器(内部 `node:child_process` promisify)。

- [ ] **Step 1: 写 fixture 生成器**(测试与后续任务都依赖它,先落)

```ts
// scripts/bench/fixtures/make-toy-repo.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sh } from '../sandbox.js';

export interface ToyRepo { repoRoot: string; base: string; fix: string; changedInFix: string[]; }

/** 玩具仓库:base 全绿;fix 扩展 sum 支持任意个数参数并扩展测试。 */
export async function makeToyRepo(parentDir: string): Promise<ToyRepo> {
  const repoRoot = path.join(parentDir, 'toy-repo');
  mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'toy', type: 'module' }, null, 2));
  writeFileSync(path.join(repoRoot, 'src', 'add.ts'), 'export const sum = (a: number, b: number): number => a + b;\n');
  // base 版测试:只测两参(全绿)
  writeFileSync(path.join(repoRoot, 'src', 'add.test.ts'),
    `import { describe, expect, test } from 'bun:test';\nimport { sum } from './add.js';\n\ndescribe('sum', () => {\n  test('两参', () => { expect(sum(1, 2)).toBe(3); });\n});\n`);
  await sh('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm base', { cwd: repoRoot });
  const base = (await sh('git rev-parse HEAD', { cwd: repoRoot })).stdout.trim();
  // fix:实现改可变参数,测试加多参用例
  writeFileSync(path.join(repoRoot, 'src', 'add.ts'),
    'export const sum = (...ns: number[]): number => ns.reduce((a, b) => a + b, 0);\n');
  writeFileSync(path.join(repoRoot, 'src', 'add.test.ts'),
    `import { describe, expect, test } from 'bun:test';\nimport { sum } from './add.js';\n\ndescribe('sum', () => {\n  test('两参', () => { expect(sum(1, 2)).toBe(3); });\n  test('任意个数', () => { expect(sum(1, 2, 3, 4)).toBe(10); expect(sum()).toBe(0); });\n});\n`);
  await sh('git add -A && git -c user.email=t@t -c user.name=t commit -qm fix', { cwd: repoRoot });
  const fix = (await sh('git rev-parse HEAD', { cwd: repoRoot })).stdout.trim();
  const changedInFix = (await sh('git diff-tree --no-commit-id --name-only -r HEAD', { cwd: repoRoot }))
    .stdout.trim().split('\n').filter(Boolean);
  return { repoRoot, base, fix, changedInFix };
}
```

- [ ] **Step 2: 写失败测试**

```ts
// scripts/bench/sandbox.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { prepareSandbox, restoreBaseTests, copyFixTestFiles, cleanupSandbox } from './sandbox.js';

const noInstall = async () => {};

describe('prepareSandbox', () => {
  test('导出无 .git 的树、pristine 副本、测试文件清单', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: noInstall });
    expect(existsSync(path.join(sb.treeDir, 'src', 'add.ts'))).toBe(true);
    expect(existsSync(path.join(sb.treeDir, '.git'))).toBe(false);
    expect(existsSync(path.join(sb.pristineDir, 'src', 'add.ts'))).toBe(true);
    expect(sb.baseTestFiles).toEqual(['src/add.test.ts']);
    await cleanupSandbox(sb);
    rmSync(parent, { recursive: true, force: true });
  });
});

describe('restoreBaseTests / copyFixTestFiles', () => {
  test('恢复 base 测试覆盖改动物;fix 测试拷入生效', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-sbx-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: noInstall });
    // agent 篡改测试文件(防作弊路径)
    writeFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), '// 被削弱\n');
    await restoreBaseTests(sb);
    expect(readFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), 'utf8')).not.toContain('被削弱');
    await copyFixTestFiles(sb, toy.repoRoot, toy.fix, ['src/add.test.ts']);
    expect(readFileSync(path.join(sb.treeDir, 'src', 'add.test.ts'), 'utf8')).toContain('任意个数');
    await cleanupSandbox(sb);
    rmSync(parent, { recursive: true, force: true });
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `bun test scripts/bench/sandbox.test.ts`
Expected: FAIL(`./sandbox.js` 不存在)

- [ ] **Step 4: 实现 sandbox.ts**

```ts
// scripts/bench/sandbox.ts
import { exec } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

/** 沙箱通用执行器:不抛异常,返回 code/stdout/stderr,由调用方裁决。 */
export async function sh(cmd: string, opts?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execAsync(cmd, { cwd: opts?.cwd, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

export interface Sandbox { root: string; treeDir: string; pristineDir: string; baseTestFiles: string[]; }

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export async function prepareSandbox(opts: {
  base: string; repoRoot: string; install?: (treeDir: string) => Promise<void>;
}): Promise<Sandbox> {
  const root = await mkdtempSync(path.join(tmpdir(), 'bench-cell-'));
  const treeDir = path.join(root, 'tree');
  const pristineDir = path.join(root, 'pristine');
  mkdirSync(treeDir, { recursive: true });
  const archive = await sh(`git -C ${q(opts.repoRoot)} archive ${q(opts.base)} | tar -x -C ${q(treeDir)}`);
  if (archive.code !== 0) throw new Error(`git archive 失败(base=${opts.base}):${archive.stderr}`);
  cpSync(treeDir, pristineDir, { recursive: true });
  const ls = await sh(`git -C ${q(opts.repoRoot)} ls-tree -r --name-only ${q(opts.base)}`);
  if (ls.code !== 0) throw new Error(`git ls-tree 失败:${ls.stderr}`);
  const baseTestFiles = ls.stdout.trim().split('\n').filter((f) => f.endsWith('.test.ts'));
  const install = opts.install ?? ((dir: string) => sh('bun install --frozen-lockfile', { cwd: dir }).then(() => undefined));
  await install(treeDir);
  return { root, treeDir, pristineDir, baseTestFiles };
}

export async function restoreBaseTests(sb: Sandbox): Promise<void> {
  for (const file of sb.baseTestFiles) {
    const from = path.join(sb.pristineDir, file);
    const to = path.join(sb.treeDir, file);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to);
  }
}

export async function copyFixTestFiles(sb: Sandbox, repoRoot: string, fix: string, files: string[]): Promise<void> {
  for (const file of files) {
    const out = await sh(`git -C ${q(repoRoot)} show ${q(`${fix}:${file}`)}`);
    if (out.code !== 0) throw new Error(`git show ${fix}:${file} 失败:${out.stderr}`);
    const to = path.join(sb.treeDir, file);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, out.stdout);
  }
}

export async function cleanupSandbox(sb: Sandbox): Promise<void> {
  rmSync(sb.root, { recursive: true, force: true });
}
```

注意:`readdirSync` import 未用到则删掉(保持无未用 import)。

- [ ] **Step 5: 跑测试确认通过**

Run: `bun test scripts/bench/sandbox.test.ts`
Expected: PASS(2 条;每条数秒内)

- [ ] **Step 6: 提交**

```bash
git add scripts/bench/fixtures/make-toy-repo.ts scripts/bench/sandbox.ts scripts/bench/sandbox.test.ts
git commit -m "feat(bench): git archive 沙箱准备与 base/fix 测试文件落位"
```

---

### Task 3: 判定双闸

**Files:**
- Create: `scripts/bench/judge.ts`
- Test: `scripts/bench/judge.test.ts`

**Interfaces:**
- Consumes: `Sandbox`、`restoreBaseTests`、`copyFixTestFiles`、`sh`(Task 2);`TaskManifest`(Task 1)。
- Produces: `runJudge(input: { sb: Sandbox; repoRoot: string; task: TaskManifest }): Promise<{ regression: GateResult; accept: GateResult }>`,其中 `GateResult` 来自 `./types.js`。

- [ ] **Step 1: 写失败测试**(这一步同时就是"空跑必红/oracle 必绿"在单元级的钉子)

```ts
// scripts/bench/judge.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { prepareSandbox, cleanupSandbox } from './sandbox.js';
import { runJudge, applyOracle } from './judge.js';
import type { TaskManifest } from './types.js';

const manifest = (toy: { base: string; fix: string }): TaskManifest => ({
  id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
  judge: { accept: { files: ['src/add.test.ts'] } },
  limits: { timeoutMin: 15, maxTokens: 300000 }, card: 'task.md',
});

describe('runJudge', () => {
  test('空跑必红:未修复的树上通过闸不过、回归闸过', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.regression.passed).toBe(true);
    expect(r.accept.passed).toBe(false);
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('oracle 必绿:应用 fix 文件后双闸全过', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    await applyOracle(sb, toy.repoRoot, toy.fix, toy.changedInFix);
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: manifest(toy) });
    expect(r.regression.passed).toBe(true);
    expect(r.accept.passed).toBe(true);
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });

  test('exclude 生效:被排除文件不进回归闸(实现坏了也空清单放行)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-judge-'));
    const toy = await makeToyRepo(parent);
    const sb = await prepareSandbox({ base: toy.base, repoRoot: toy.repoRoot, install: async () => {} });
    // 弄坏实现:若 add.test.ts 未被排除,base 测试必红——这是 exclude 唯一的可观测差异
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(sb.treeDir, 'src', 'add.ts'), 'export const sum = (..._n: number[]): number => 42;\n');
    const m = { ...manifest(toy), judge: { accept: { files: ['src/add.test.ts'] }, exclude: ['src/add.test.ts'] } };
    const r = await runJudge({ sb, repoRoot: toy.repoRoot, task: m });
    expect(r.regression.passed).toBe(true);   // 空清单放行
    expect(r.accept.passed).toBe(false);      // 通过闸不受 exclude 影响,照常判红
    await cleanupSandbox(sb); rmSync(parent, { recursive: true, force: true });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test scripts/bench/judge.test.ts`
Expected: FAIL(`./judge.js` 不存在)

- [ ] **Step 3: 实现 judge.ts**

```ts
// scripts/bench/judge.ts
import path from 'node:path';
import { copyFixTestFiles, restoreBaseTests, sh, type Sandbox } from './sandbox.js';
import type { GateResult, TaskManifest } from './types.js';

const tail = (s: string, lines = 30) => s.trimEnd().split('\n').slice(-lines).join('\n');

async function bunTest(treeDir: string, files: string[]): Promise<GateResult> {
  if (files.length === 0) return { passed: true, outputTail: '(空清单,视为过)' };
  const r = await sh(`bun test ${files.map((f) => path.join('.', f)).join(' ')}`, { cwd: treeDir });
  return { passed: r.code === 0, outputTail: tail(r.stdout + r.stderr) };
}

export interface JudgeResult { regression: GateResult; accept: GateResult; }

export async function runJudge(input: { sb: Sandbox; repoRoot: string; task: TaskManifest }): Promise<JudgeResult> {
  const exclude = new Set(input.task.judge.exclude ?? []);
  const regressionFiles = input.sb.baseTestFiles.filter((f) => !exclude.has(f));
  await restoreBaseTests(input.sb);
  const regression = await bunTest(input.sb.treeDir, regressionFiles);
  await copyFixTestFiles(input.sb, input.repoRoot, input.task.fix, input.task.judge.accept.files);
  const accept = await bunTest(input.sb.treeDir, input.task.judge.accept.files);
  return { regression, accept };
}

/** oracle:把 fix 提交触及的每个文件物化为 fix 版本(含删除)。 */
export async function applyOracle(sb: Sandbox, repoRoot: string, fix: string, changedInFix: string[]): Promise<void> {
  for (const file of changedInFix) {
    const out = await sh(`git -C '${repoRoot.replaceAll("'", `'\\''`)}' show '${fix}:${file}'`);
    const to = path.join(sb.treeDir, file);
    if (out.code !== 0) {
      const { rmSync, mkdirSync } = await import('node:fs');
      mkdirSync(path.dirname(to), { recursive: true });
      rmSync(to, { force: true });   // fix 删除了该文件
      continue;
    }
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, out.stdout);
  }
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test scripts/bench/judge.test.ts`
Expected: PASS(3 条)

- [ ] **Step 5: 提交**

```bash
git add scripts/bench/judge.ts scripts/bench/judge.test.ts
git commit -m "feat(bench): 判定双闸——base 版回归 + fix 版通过,exclude 排除网络测试"
```

---

### Task 4: 单格执行器 runCell(none / oracle / real 三态)

**Files:**
- Create: `scripts/bench/runner.ts`
- Create: `scripts/bench/fixtures/fake-transcode.mjs`
- Test: `scripts/bench/runner.test.ts`

**Interfaces:**
- Consumes: `prepareSandbox`、`cleanupSandbox`、`sh`、`Sandbox`(Task 2);`runJudge`、`applyOracle`(Task 3);`TaskManifest`、`Variant`、`CellResult`、`buildTaskPrompt`(Task 1)。
- Produces: `runCell(opts: RunCellOptions): Promise<CellResult>`;`RunAgent = (args: { prompt: string; env: Record<string, string>; cwd: string; timeoutMs: number }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>`(默认实现 spawn 真实变体;测试注入假实现)。`spawnVariantAgent(variant, ...)`:由 `Variant` 构造命令行。

- [ ] **Step 1: 写假 transcode**(单测的"真 agent"替身)

```js
// scripts/bench/fixtures/fake-transcode.mjs
// 用法:node fake-transcode.mjs run <prompt> --format json --mode auto ...
// 行为:把 cwd 下 src/add.ts 改成可变参数版(即"修复"),打印合法 run json。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
if (argv[0] !== 'run') { console.error('fake: 只支持 run'); process.exit(2); }
writeFileSync(path.join(process.cwd(), 'src', 'add.ts'),
  'export const sum = (...ns: number[]): number => ns.reduce((a, b) => a + b, 0);\n');
console.log(JSON.stringify({
  exitCode: 0, stopReason: 'end_turn', reply: '已扩展为可变参数。', permissionBlocked: false,
  sessionId: 'fake-session', model: 'fake/model', mode: 'auto', cwd: process.cwd(),
  usage: { input: 1234, output: 567, cacheRead: 0, unknownCalls: 0 }, toolCalls: [],
}));
```

- [ ] **Step 2: 写失败测试**

```ts
// scripts/bench/runner.test.ts
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCell } from './runner.js';
import type { TaskManifest, Variant } from './types.js';

const manifest = (toy: { base: string; fix: string }): TaskManifest => ({
  id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
  judge: { accept: { files: ['src/add.test.ts'] } },
  limits: { timeoutMin: 1, maxTokens: 300000 }, card: 'task.md',
});

const fakeVariant: Variant = {
  label: 'fake', bin: path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'fake-transcode.mjs'),
  runner: 'node',
};

describe('runCell', () => {
  test('agent=none:空跑 → agent-fail,通过闸红', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'none' });
    expect(r.outcome).toBe('agent-fail');
    expect(r.accept?.passed).toBe(false);
    expect(r.regression?.passed).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=oracle:应用 fix → success', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'oracle' });
    expect(r.outcome).toBe('success');
    expect(r.similarity).toBe(1);   // oracle 改动 = fix 改动
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=real + 假 bin:修复发生 → success,usage 进结果', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const r = await runCell({ task: manifest(toy), variant: fakeVariant, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });
    expect(r.outcome).toBe('success');
    expect(r.usage).toEqual({ input: 1234, output: 567, cacheRead: 0, unknownCalls: 0 });
    expect(r.sessionId).toBe('fake-session');
    rmSync(parent, { recursive: true, force: true });
  });

  test('agent=real + 不修任何东西的假 bin → agent-fail', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-run-'));
    const toy = await makeToyRepo(parent);
    const lazy = { ...fakeVariant, bin: path.join(path.dirname(fakeVariant.bin), 'fake-lazy.mjs') };
    const { writeFileSync } = await import('node:fs');
    writeFileSync(lazy.bin, `console.log(JSON.stringify({ exitCode: 0, stopReason: 'end_turn', reply: '没干活', sessionId: 'l', model: 'm', mode: 'auto', cwd: process.cwd(), usage: { input: 1, output: 1, cacheRead: 0, unknownCalls: 0 }, toolCalls: [] }));\n`);
    const r = await runCell({ task: manifest(toy), variant: lazy, repoRoot: toy.repoRoot,
      resultsRoot: mkdtempSync(path.join(tmpdir(), 'bench-res-')), agent: 'real' });
    expect(r.outcome).toBe('agent-fail');
    rmSync(parent, { recursive: true, force: true });
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `bun test scripts/bench/runner.test.ts`
Expected: FAIL(`./runner.js` 不存在)

- [ ] **Step 4: 实现 runner.ts**

```ts
// scripts/bench/runner.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runJudge, applyOracle } from './judge.js';
import { prepareSandbox, cleanupSandbox, sh, type Sandbox } from './sandbox.js';
import { buildTaskPrompt, type CellResult, type CellUsage, type TaskManifest, type Variant } from './types.js';

export type RunAgent = (args: { prompt: string; env: Record<string, string>; cwd: string; timeoutMs: number }) =>
  Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export interface RunCellOptions {
  task: TaskManifest; variant: Variant; repoRoot: string; resultsRoot: string;
  agent?: 'real' | 'none' | 'oracle';
  taskDir?: string;           // task.md 所在目录(默认 evals/tasks/<id>)
  runAgent?: RunAgent;        // 测试注入
  keepSandbox?: boolean;      // 调试时保留沙箱
}

/** 沙箱环境:五个 TRANSCODE_* 后门 + 关自动更新,其余最小透传。 */
export function sandboxEnv(sb: Sandbox, configPath: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    TRANSCODE_CONFIG_PATH: configPath,
    TRANSCODE_USER_DIR: path.join(sb.root, 'user'),
    TRANSCODE_PROJECTS_DIR: path.join(sb.root, 'projects'),
    TRANSCODE_SESSIONS_DIR: path.join(sb.root, 'sessions'),
    TRANSCODE_STATS_DIR: path.join(sb.root, 'stats'),
    TRANSCODE_SKIP_UPDATE: '1',
  };
}

/** 默认 agent 执行器:spawn 变体 bin,超时 SIGTERM→SIGKILL。 */
export function spawnVariantAgent(variant: Variant): RunAgent {
  return async ({ prompt, env, cwd, timeoutMs }) => {
    const args = [variant.bin, 'run', prompt, '--format', 'json', '--mode', 'auto',
      ...(variant.model ? ['--model', variant.model] : [])];
    const cmd = `${variant.runner === 'bun' ? 'bun' : 'node'} ${args.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(' ')}`;
    return await shTimeout(cmd, { cwd, env, timeoutMs });
  };
}

import { exec } from 'node:child_process';
function shTimeout(cmd: string, o: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const child = exec(cmd, { cwd: o.cwd, env: o.env, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const timedOut = child.killed;
      resolve({ code: err && typeof err.code === 'number' ? err.code : child.exitCode, stdout: String(stdout), stderr: String(stderr), timedOut });
    });
    const t = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000); }, o.timeoutMs);
    child.on('close', () => clearTimeout(t));
  });
}

const jaccard = (a: string[], b: string[]) => {
  const A = new Set(a), B = new Set(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0; for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
};

export async function runCell(opts: RunCellOptions): Promise<CellResult> {
  const started = Date.now();
  const notes: string[] = [];
  const result = (r: Partial<CellResult>): CellResult => ({
    task: opts.task.id, variant: opts.variant.label, outcome: 'infra-fail',
    regression: null, accept: null, usage: null, wallMs: Date.now() - started,
    stopReason: null, sessionId: null, timeout: false, tokenOverCap: false,
    changedFiles: [], similarity: null, notes, ...r,
  });
  let sb: Sandbox | null = null;
  try {
    sb = await prepareSandbox({ base: opts.task.base, repoRoot: opts.repoRoot });
    const agent = opts.agent ?? 'real';
    let usage: CellUsage | null = null;
    let stopReason: string | null = null;
    let sessionId: string | null = null;
    let timedOut = false;

    if (agent === 'real') {
      // 沙箱 config:变体配置 + key 注入
      const configPath = path.join(sb.root, 'transcode.json');
      if (opts.variant.config) {
        const cfg = JSON.parse(readFileSync(opts.variant.config, 'utf8'));
        if (opts.variant.keyId) {
          const key = process.env.TRANSCODE_BENCH_KEY;
          if (!key) throw new Error('变体声明 keyId 但未设 TRANSCODE_BENCH_KEY');
          cfg.apiKeys = { ...(cfg.apiKeys ?? {}), [opts.variant.keyId]: key };
        }
        writeFileSync(configPath, JSON.stringify(cfg, null, 2));
      }
      const taskDir = opts.taskDir ?? path.join(opts.repoRoot, 'evals', 'tasks', opts.task.id);
      const card = readFileSync(path.join(taskDir, opts.task.card), 'utf8');
      const run = opts.runAgent ?? spawnVariantAgent(opts.variant);
      const r = await run({ prompt: buildTaskPrompt(card), env: sandboxEnv(sb, configPath),
        cwd: sb.treeDir, timeoutMs: opts.task.limits.timeoutMin * 60_000 });
      timedOut = r.timedOut;
      const trimmed = r.stdout.trim();
      try {
        const j = JSON.parse(trimmed) as { usage?: CellUsage; stopReason?: string; sessionId?: string };
        usage = j.usage ?? null; stopReason = j.stopReason ?? null; sessionId = j.sessionId ?? null;
      } catch {
        notes.push(`run stdout 非单一 JSON(前 200 字):${trimmed.slice(0, 200)}`);
      }
      if (r.code !== 0 && !timedOut) notes.push(`run 退出码 ${r.code};stderr 尾:${r.stderr.trimEnd().split('\n').slice(-5).join('\n')}`);
    } else if (agent === 'oracle') {
      const changed = (await sh(`git -C '${opts.repoRoot.replaceAll("'", `'\\''`)}' diff-tree --no-commit-id --name-only -r ${opts.task.fix}`))
        .stdout.trim().split('\n').filter(Boolean);
      await applyOracle(sb, opts.repoRoot, opts.task.fix, changed);
    } // 'none':什么都不做

    const judged = await runJudge({ sb, repoRoot: opts.repoRoot, task: opts.task });
    // cwd=沙箱根 + 相对目录:输出形如 pristine/src/x 或 tree/src/x,剥离已知前缀
    const diffOut = await sh('git diff --no-index --name-only pristine tree', { cwd: sb.root });
    const changedFiles = diffOut.stdout.trim().split('\n').filter(Boolean)
      .map((l) => l.replace(/^(pristine|tree)\//, ''));
    const fixFiles = (await sh(`git -C '${opts.repoRoot.replaceAll("'", `'\\''`)}' diff-tree --no-commit-id --name-only -r ${opts.task.fix}`))
      .stdout.trim().split('\n').filter(Boolean);
    const similarity = jaccard(changedFiles, fixFiles);
    const tokenOverCap = usage ? usage.input + usage.output > opts.task.limits.maxTokens : false;
    // agent diff 留痕
    mkdirSync(opts.resultsRoot, { recursive: true });
    const patch = await sh('git diff --no-index pristine tree', { cwd: sb.root });
    writeFileSync(path.join(opts.resultsRoot, `${opts.task.id}.patch`), patch.stdout);
    const success = judged.regression.passed && judged.accept.passed && !tokenOverCap && !timedOut;
    return result({ outcome: success ? 'success' : 'agent-fail', ...judged, usage,
      stopReason, sessionId, timeout: timedOut, tokenOverCap, changedFiles, similarity });
  } catch (e) {
    notes.push(`infra 错误:${(e as Error).message}`);
    return result({});
  } finally {
    if (sb && !opts.keepSandbox) await cleanupSandbox(sb);
  }
}
```

实现注意:`git diff --no-index` 的 `--name-only` 输出是去重后的路径(带 `a/`/`b/` 前缀或直接路径,依 git 版本)——写完先用玩具仓库跑一次确认输出形状,路径剥离逻辑以实测为准调整;两种前缀形态都要兼容(`a/src/x` 与裸 `src/x`)。`shTimeout` 的 import 放文件顶部与其他 import 合并。

- [ ] **Step 5: 跑测试确认通过**

Run: `bun test scripts/bench/runner.test.ts`
Expected: PASS(4 条)

- [ ] **Step 6: 提交**

```bash
git add scripts/bench/runner.ts scripts/bench/fixtures/fake-transcode.mjs scripts/bench/runner.test.ts
git commit -m "feat(bench): runCell 三态执行(none/oracle/real)与沙箱环境注入"
```

---

### Task 5: 最小报告

**Files:**
- Create: `scripts/bench/report.ts`
- Test: `scripts/bench/report.test.ts`

**Interfaces:**
- Consumes: `CellResult`(Task 1)。
- Produces: `renderReport(results: CellResult[]): string`、`writeReport(results: CellResult[], outDir: string): Promise<string>`(写 `report.md` + `raw.json`,返回 report.md 路径)。

- [ ] **Step 1: 写失败测试**

```ts
// scripts/bench/report.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderReport, writeReport } from './report.js';
import type { CellResult } from './types.js';

const cell = (over: Partial<CellResult>): CellResult => ({
  task: 't1', variant: 'v1', outcome: 'success', regression: { passed: true, outputTail: 'x' },
  accept: { passed: true, outputTail: 'y' }, usage: { input: 100, output: 50, cacheRead: 10, unknownCalls: 0 },
  wallMs: 12345, stopReason: 'end_turn', sessionId: 's1', timeout: false, tokenOverCap: false,
  changedFiles: ['src/a.ts'], similarity: 0.5, notes: [], ...over,
});

describe('renderReport', () => {
  test('汇总行 + 每格一行', () => {
    const md = renderReport([cell({}), cell({ task: 't2', outcome: 'agent-fail', accept: { passed: false, outputTail: '' } })]);
    expect(md).toContain('| task | variant | outcome | 回归 | 通过 | tokens(in/out) | 墙钟 | 相似度 |');
    expect(md).toContain('| t1 | v1 | success | ✅ | ✅ | 100/50 |');
    expect(md).toContain('| t2 | v1 | agent-fail | ✅ | ❌ | 100/50 |');
    expect(md).toContain('成功率 1/2');
  });
  test('infra-fail 单列且不计成功率', () => {
    const md = renderReport([cell({}), cell({ task: 't3', outcome: 'infra-fail', regression: null, accept: null, usage: null, notes: ['infra 错误:x'] })]);
    expect(md).toContain('成功率 1/1');
    expect(md).toContain('infra-fail 1');
  });
});

describe('writeReport', () => {
  test('落盘 report.md 与 raw.json', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-rep-'));
    const p = await writeReport([cell({})], dir);
    expect(existsSync(p)).toBe(true);
    expect(existsSync(path.join(dir, 'raw.json'))).toBe(true);
    JSON.parse(readFileSync(path.join(dir, 'raw.json'), 'utf8'));
    rmSync(dir, { recursive: true, force: true });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test scripts/bench/report.test.ts`
Expected: FAIL(`./report.js` 不存在)

- [ ] **Step 3: 实现 report.ts**

```ts
// scripts/bench/report.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CellResult } from './types.js';

const fmtMs = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 6000) / 10}min` : `${Math.round(ms / 100) / 10}s`;
const tok = (r: CellResult) => r.usage ? `${r.usage.input}/${r.usage.output}` : '-';
const mark = (b: boolean | null | undefined) => b == null ? '-' : b ? '✅' : '❌';

export function renderReport(results: CellResult[]): string {
  const lines: string[] = ['# 效果基准报告', '', `时间:${new Date().toISOString()}`, ''];
  lines.push('| task | variant | outcome | 回归 | 通过 | tokens(in/out) | 墙钟 | 相似度 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    lines.push(`| ${r.task} | ${r.variant} | ${r.outcome} | ${mark(r.regression?.passed)} | ${mark(r.accept?.passed)} | ${tok(r)} | ${fmtMs(r.wallMs)} | ${r.similarity ?? '-'} |`);
  }
  const valid = results.filter((r) => r.outcome !== 'infra-fail');
  const ok = valid.filter((r) => r.outcome === 'success');
  const tokens = valid.reduce((a, r) => a + (r.usage?.input ?? 0) + (r.usage?.output ?? 0), 0);
  lines.push('', `成功率 ${ok.length}/${valid.length};Σtokens ${tokens};infra-fail ${results.length - valid.length}`, '');
  for (const r of results.filter((x) => x.notes.length)) {
    lines.push(`## ${r.task} × ${r.variant} 备注`, ...r.notes.map((n) => `- ${n}`), '');
  }
  return lines.join('\n');
}

export async function writeReport(results: CellResult[], outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const md = path.join(outDir, 'report.md');
  writeFileSync(md, renderReport(results));
  writeFileSync(path.join(outDir, 'raw.json'), JSON.stringify(results, null, 2));
  return md;
}
```

注:报告是给人看的本地文件,emoji ✅/❌ 可用(Windows 终端对齐约束只针对 transcode 输出正文,不约束 evals 报告)。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test scripts/bench/report.test.ts`
Expected: PASS(3 条)

- [ ] **Step 5: 提交**

```bash
git add scripts/bench/report.ts scripts/bench/report.test.ts
git commit -m "feat(bench): 最小报告——成功率/双闸/token/相似度"
```

---

### Task 6: build-task 半自动工具

**Files:**
- Create: `scripts/bench/build-task.ts`
- Test: `scripts/bench/build-task.test.ts`

**Interfaces:**
- Consumes: `sh`(Task 2);`TaskManifestSchema`(Task 1)。
- Produces: `buildTask(opts: { repoRoot: string; base: string; fix: string; id: string; title?: string; outRoot: string }): Promise<{ taskDir: string; acceptFiles: string[]; parentIsBase: boolean }>`;CLI 入口 `bun scripts/bench/build-task.ts --base <sha> --fix <sha> --id <id>`(outRoot 默认 `evals/tasks`)。

- [ ] **Step 1: 写失败测试**

```ts
// scripts/bench/build-task.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { buildTask } from './build-task.js';

describe('buildTask', () => {
  test('生成 task.json 与 DRAFT task.md,accept 文件从 fix diff 推导', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-bt-'));
    const toy = await makeToyRepo(parent);
    const outRoot = path.join(parent, 'tasks');
    const r = await buildTask({ repoRoot: toy.repoRoot, base: toy.base, fix: toy.fix, id: 'toy-sum', outRoot });
    expect(r.parentIsBase).toBe(true);
    expect(r.acceptFiles).toEqual(['src/add.test.ts']);
    const dir = path.join(outRoot, 'toy-sum');
    expect(existsSync(path.join(dir, 'task.json'))).toBe(true);
    const m = JSON.parse(readFileSync(path.join(dir, 'task.json'), 'utf8'));
    expect(m.base).toBe(toy.base);
    expect(m.judge.accept.files).toEqual(['src/add.test.ts']);
    const card = readFileSync(path.join(dir, 'task.md'), 'utf8');
    expect(card).toContain('DRAFT');
    expect(card).toContain('fix');   // commit message 原文附上供蒸馏
    rmSync(parent, { recursive: true, force: true });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test scripts/bench/build-task.test.ts`
Expected: FAIL(`./build-task.js` 不存在)

- [ ] **Step 3: 实现 build-task.ts**

```ts
// scripts/bench/build-task.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sh } from './sandbox.js';
import { TaskManifestSchema } from './types.js';

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export async function buildTask(opts: {
  repoRoot: string; base: string; fix: string; id: string; title?: string; outRoot: string;
}): Promise<{ taskDir: string; acceptFiles: string[]; parentIsBase: boolean }> {
  for (const [name, sha] of [['base', opts.base], ['fix', opts.fix]] as const) {
    const v = await sh(`git -C ${q(opts.repoRoot)} rev-parse --verify ${q(`${sha}^{commit}`)}`);
    if (v.code !== 0) throw new Error(`${name} 不是有效提交:${sha}`);
  }
  const parent = (await sh(`git -C ${q(opts.repoRoot)} rev-parse ${q(`${opts.fix}^`)}`)).stdout.trim();
  const parentIsBase = parent === opts.base;
  const changed = (await sh(`git -C ${q(opts.repoRoot)} diff-tree --no-commit-id --name-only -r ${q(opts.fix)}`))
    .stdout.trim().split('\n').filter(Boolean);
  const acceptFiles = changed.filter((f) => f.endsWith('.test.ts'));
  if (acceptFiles.length === 0) throw new Error('fix 提交没有触及任何 .test.ts,不能当复放任务');
  const subject = (await sh(`git -C ${q(opts.repoRoot)} log -1 --format=%s ${q(opts.fix)}`)).stdout.trim();
  const body = (await sh(`git -C ${q(opts.repoRoot)} log -1 --format=%b ${q(opts.fix)}`)).stdout.trim();
  const manifest = TaskManifestSchema.parse({
    id: opts.id, title: opts.title ?? subject, base: opts.base, fix: opts.fix,
    judge: { accept: { files: acceptFiles } },   // exclude 由人工按 base 年代补
  });
  const taskDir = path.join(opts.outRoot, opts.id);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(taskDir, 'task.md'), `<!-- DRAFT:build-task 生成,需人工蒸馏——去解法、留症状+验收;0.23 时代 base 记得补 judge.exclude 排除网络测试 -->
# ${manifest.title}

## 现象
<!-- 从下方 commit 原文蒸馏成用户可见的症状,不写实现思路 -->

## 验收
- 原有测试保持全绿(回归)
- 判定测试转绿(判定器私有,不在此列出)
- 不改模块路径与公共面;不引入新依赖

---
### commit 原文(蒸馏素材,完成后删除本节)
subject: ${subject}

${body}
`);
  return { taskDir, acceptFiles, parentIsBase };
}

// CLI
if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const base = arg('base'), fix = arg('fix'), id = arg('id');
  if (!base || !fix || !id) {
    console.error('用法:bun scripts/bench/build-task.ts --base <sha> --fix <sha> --id <task-id> [--title <标题>]');
    process.exit(2);
  }
  const repoRoot = (await sh('git rev-parse --show-toplevel')).stdout.trim();
  const r = await buildTask({ repoRoot, base, fix, id, title: arg('title'), outRoot: path.join(repoRoot, 'evals', 'tasks') });
  if (!r.parentIsBase) console.error('注意:base 不是 fix 的父提交(跨多提交),确认复放范围是否如此。');
  console.log(`任务已生成:${r.taskDir}(accept=${r.acceptFiles.join(', ')})`);
  console.log('下一步:人工蒸馏 task.md(去 DRAFT 标记),旧 base 补 judge.exclude。');
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test scripts/bench/build-task.test.ts`
Expected: PASS(1 条)

- [ ] **Step 5: 提交**

```bash
git add scripts/bench/build-task.ts scripts/bench/build-task.test.ts
git commit -m "feat(bench): build-task 半自动生成复放任务(DRAFT 卡+accept 推导)"
```

---

### Task 7: run.ts CLI(串起单格执行)

**Files:**
- Create: `scripts/bench/run.ts`
- Test: `scripts/bench/run.test.ts`

**Interfaces:**
- Consumes: `loadTaskManifest`、`loadVariant`(Task 1)、`runCell`(Task 4)、`writeReport`(Task 5)、`sh`(Task 2)。
- Produces: CLI `bun scripts/bench/run.ts --task <id> --variant <file> [--agent real|none|oracle] [--yes] [--out <dir>]`;`runCli(argv: string[]): Promise<number>`(可测的导出入口;文件底部 `import.meta.main` 时以退出码退进程)。

- [ ] **Step 1: 写失败测试**

```ts
// scripts/bench/run.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeToyRepo } from './fixtures/make-toy-repo.js';
import { runCli } from './run.js';

// runCli 的 repoRoot/tasksRoot/resultsRoot 都可注入,测试不碰真仓库
describe('runCli', () => {
  test('oracle 模式跑玩具任务:exit 0,报告落盘', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-cli-'));
    const toy = await makeToyRepo(parent);
    const tasksRoot = path.join(parent, 'tasks'); const variantFile = path.join(parent, 'v.json');
    writeFileSync(variantFile, JSON.stringify({ label: 'fake', bin: '/nonexistent' }));
    writeFileSync(path.join(tasksRoot, 'toy', 'task.json'), JSON.stringify({
      id: 'toy', title: '玩具', base: toy.base, fix: toy.fix,
      judge: { accept: { files: ['src/add.test.ts'] } },
    }));
    writeFileSync(path.join(tasksRoot, 'toy', 'task.md'), '把 sum 扩展为任意个数参数求和。');
    const out = path.join(parent, 'out');
    const code = await runCli(['--task', 'toy', '--variant', variantFile, '--agent', 'oracle', '--out', out],
      { repoRoot: toy.repoRoot, tasksRoot, resultsRoot: out });
    expect(code).toBe(0);
    expect(existsSync(path.join(out, 'report.md'))).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });

  test('real 无 --yes 拒跑(exit 2)', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'bench-cli-'));
    const toy = await makeToyRepo(parent);
    const variantFile = path.join(parent, 'v.json');
    writeFileSync(variantFile, JSON.stringify({ label: 'x', bin: '/nonexistent' }));
    const code = await runCli(['--task', 'toy', '--variant', variantFile],
      { repoRoot: toy.repoRoot, tasksRoot: path.join(parent, 't'), resultsRoot: path.join(parent, 'o') });
    expect(code).toBe(2);
    rmSync(parent, { recursive: true, force: true });
  });
});
```

注:第一条用例里 task.json 缺 `card` 字段走默认 `task.md`——同时验证了 schema 默认值在 CLI 链路生效。

- [ ] **Step 2: 跑测试确认失败**

Run: `bun test scripts/bench/run.test.ts`
Expected: FAIL(`./run.js` 不存在)

- [ ] **Step 3: 实现 run.ts**

```ts
// scripts/bench/run.ts
import path from 'node:path';
import { runCell } from './runner.js';
import { writeReport } from './report.js';
import { sh } from './sandbox.js';
import { loadTaskManifest, loadVariant } from './types.js';

export async function runCli(argv: string[], dirs?: { repoRoot?: string; tasksRoot?: string; resultsRoot?: string }): Promise<number> {
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i > 0 ? argv[i + 1] : undefined;
  };
  const taskId = arg('task'); const variantFile = arg('variant');
  const agent = (arg('agent') ?? 'real') as 'real' | 'none' | 'oracle';
  const yes = argv.includes('--yes');
  if (!taskId || !variantFile) {
    console.error('用法:bun scripts/bench/run.ts --task <id> --variant <file> [--agent real|none|oracle] [--yes] [--out <dir>]');
    return 2;
  }
  const repoRoot = dirs?.repoRoot ?? (await sh('git rev-parse --show-toplevel')).stdout.trim();
  const tasksRoot = dirs?.tasksRoot ?? path.join(repoRoot, 'evals', 'tasks');
  const taskDir = path.join(tasksRoot, taskId);
  let task, variant;
  try {
    task = loadTaskManifest(taskDir);
    variant = loadVariant(variantFile);
  } catch (e) {
    console.error(`加载失败:${(e as Error).message}`);
    return 2;
  }
  if (agent === 'real' && !yes) {
    console.error('real 模式会花真实 token:确认后加 --yes 再跑(none/oracle 不花钱)。');
    return 2;
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13); // YYYYMMDDHHMMSS→前 13 位
  const resultsRoot = dirs?.resultsRoot ?? arg('out') ?? path.join(repoRoot, 'evals', 'results', `${stamp}-${task.id}-${variant.label}`);
  const cell = await runCell({ task, variant, repoRoot, resultsRoot, agent, taskDir });
  const md = await writeReport([cell], resultsRoot);
  console.log(md);
  console.log(`结果目录:${resultsRoot}`);
  return cell.outcome === 'infra-fail' ? 2 : 0;
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `bun test scripts/bench/run.test.ts`
Expected: PASS(2 条)

- [ ] **Step 5: 全量回归**

Run: `bun test`
Expected: 全绿(此前套件 1362 条 + 本计划新增约 17 条;若既有套件偶发失败,按项目记忆先查时序真因,不加时间)

- [ ] **Step 6: 提交**

```bash
git add scripts/bench/run.ts scripts/bench/run.test.ts
git commit -m "feat(bench): run CLI——单任务×单变体,--yes 门与退出码约定"
```

---

### Task 8: 三个真实复放任务落库 + 双验证

**Files:**
- Create: `evals/tasks/surrogate-echo-cut/{task.json,task.md}`
- Create: `evals/tasks/surrogate-chunk-key/{task.json,task.md}`
- Create: `evals/tasks/memory-modified-stamp/{task.json,task.md}`
- Create: `evals/.gitignore`(忽略 `results/`)

**Interfaces:**
- Consumes: build-task CLI(Task 6)、run CLI(Task 7)。
- Produces: 三个可用任务;`evals/tasks/*/task.json` 的 manifest 均通过 schema。

- [ ] **Step 1: 生成三个任务骨架**

```bash
bun scripts/bench/build-task.ts --base 5a9d9662f968026e4bb04df501a9c8ff641a31d6 --fix da164dbbed6414e4344980ace2fd0a7561856898 --id surrogate-echo-cut
bun scripts/bench/build-task.ts --base beaf3277a3108d943ecbac6a6b246afe0d9bd249 --fix d6f4652e9870a96cac86cd91de66c2ffa477ca1b --id surrogate-chunk-key
bun scripts/bench/build-task.ts --base 459ebdba210f46ef471835ba9a722f821032d7ee --fix 9254b93fd8aa98c2afe6a2362489f4211ec7fd31 --id memory-modified-stamp
```

- [ ] **Step 2: 人工蒸馏三张任务卡并补 exclude**

前两个任务(0.23 时代 base)**必须**在 task.json 的 judge 里加:`"exclude": ["src/provider/model-list.test.ts"]`(该测试在那些 base 上会请求真实 DeepSeek)。蒸馏后的卡(替换 DRAFT 全文):

`surrogate-echo-cut/task.md`:
```markdown
# 回显截断把骑界字符劈成孤立代理对

## 现象
`src/screens/paste-token.ts` 的 `truncateEchoDisplay` 在头尾截断超长回显时按 UTF-16 码元切界。当切点恰好落在 astral 字符(如 emoji、扩展汉字)的代理对中间时,该字符被劈成两个孤立代理项,接缝处渲染为 U+FFFD 替换符,用户看到乱码缝。

## 验收
- 头切界与尾切界都不再产生孤立代理项:骑界的 astral 字符整个归入折叠中段(头切回退、尾切前进,两侧保留段不超预算)
- 原有 paste-token 行为(预算内不截断、常规截断)保持不变
- 不改模块路径与公共面;不引入新依赖
```

`surrogate-chunk-key/task.md`:
```markdown
# 非 BMP 键入字符被裂成两个半代理键

## 现象
`src/tui/chunk-parser.ts` 的重写循环按 UTF-16 码元迭代,把键入的非 BMP 字符(astral,如 emoji)裂成两个"半个字符"的键。端态最终收敛无感,但"一键一字符"契约被破坏:渲染间隔恰好劈开时,屏幕会闪一个 U+FFFD。

## 验收
- 键入的 astral 字符整体成键(一个键一个字符)
- 孤立半代理(本就残缺的输入)仍单送,不吞
- 原有解析行为保持不变
- 不改模块路径与公共面;不引入新依赖
```

`memory-modified-stamp/task.md`(0.35 时代 base,无需 exclude):
```markdown
# 记忆条目缺少修改时间

## 现象
`src/agent/memory.ts` 的记忆条目没有 modified 时间戳:保存时不知何时改过,排序/展示无从谈起。旧格式文件里已有的条目更没有这个字段。

## 验收
- 保存条目时在 frontmatter 写入 `modified: <ISO 8601 时间戳>`,可读回且与返回值一致
- 旧文件中无 modified 字段的条目,读取时回退用该文件的 mtime 作为 modified
- 原有记忆行为(加载、按名保存的路由)保持不变
- 不改模块路径与公共面;不引入新依赖
```

- [ ] **Step 3: 双验证——空跑必红**

```bash
bun scripts/bench/run.ts --task surrogate-echo-cut --variant /dev/null --agent none --out /tmp/bench-validate 2>&1 | tail -3 || true
```
(variant 文件不会被 none 模式用到,但 CLI 要求存在:改用真实存在的占位变体文件——在 `/tmp/bench-v.json` 写 `{"label":"validate","bin":"/nonexistent"}`。)
对三个任务各跑一次 `--agent none`:期望 report 显示 `agent-fail`、通过闸 ❌、回归闸 ✅。

```bash
echo '{"label":"validate","bin":"/nonexistent"}' > /tmp/bench-v.json
for t in surrogate-echo-cut surrogate-chunk-key memory-modified-stamp; do
  bun scripts/bench/run.ts --task $t --variant /tmp/bench-v.json --agent none --out /tmp/bench-val-$t >/dev/null && echo "$t: 意外退 0" || echo "$t: exit $?"
done
```
Expected: 三个都 exit 0(空跑是 agent-fail 数据、非 infra),报告里 outcome=agent-fail、accept ❌。

- [ ] **Step 4: 双验证——oracle 必绿**

```bash
for t in surrogate-echo-cut surrogate-chunk-key memory-modified-stamp; do
  bun scripts/bench/run.ts --task $t --variant /tmp/bench-v.json --agent oracle --out /tmp/bench-val-$t-oracle >/dev/null; echo "$t: exit $?"
done
```
Expected: 三个都 exit 0 且报告 outcome=success、双闸 ✅。任一不绿:先查 base sanity(回归闸在空跑步已验)、再查 accept 文件与 fix diff 是否一致;两个 0.23 任务仍不过时,用替补 `e130e3f` 重建任务(accept=`src/screens/arg-split.test.ts`)重走 Step 1–4。

注:这两步会对三个 base 树各做两次 `bun install --frozen-lockfile`(走 bun 全局缓存,通常各 ~10–30s)与全量 `bun test`;真实任务树的判定比玩具慢,每任务两三分钟属正常。

- [ ] **Step 5: 落 .gitignore 并提交**

```bash
printf 'results/\n' > evals/.gitignore
git add evals/ && git commit -m "feat(bench): 三个复放任务落库,空跑必红/oracle 必绿双验证通过"
```

---

### Task 9: 真实模型端到端一轮(手动验收)

**Files:**
- Create: `evals/variants/glm-coding.jsonc`(示例名,以实际网关为准)
- Modify: `docs/roadmap.md`(加一行 P1 交付记录,可选)

**Interfaces:**
- Consumes: 全部前序。
- Produces: P1 验收证据——一份真实模型跑出的 `evals/results/<stamp>-*/report.md`。

- [ ] **Step 1: 构建与变体准备**

```bash
bun run build
mkdir -p evals/variants
cat > evals/variants/default.jsonc <<'EOF'
{
  // 换成实际在用的 profile/model;config 指向一份不含 key 的配置文件
  "label": "default",
  "bin": "dist/cli.js",
  "runner": "node",
  "model": "glm:glm-4.6",
  "keyId": "glm"
}
EOF
export TRANSCODE_BENCH_KEY=$(node -e "const c=require(process.env.HOME+'/.transcode.json');process.stdout.write(c.apiKeys?.glm??'')")
```
(读 key 用 node 取字段,不在命令行回显;`config` 字段可省——省略时沙箱 config 只含注入的 apiKeys,走 `--model` 的 provider 前缀 + `TRANSCODE_BASE_URL` 缺省解析。若你的模型走 profiles 路由,则补 `config` 指向一份脱 key 的配置文件。)

- [ ] **Step 2: 跑一轮(三任务 × 单变体,预计 3 次 run、十几分钟)**

```bash
for t in surrogate-echo-cut surrogate-chunk-key memory-modified-stamp; do
  bun scripts/bench/run.ts --task $t --variant evals/variants/default.jsonc --yes
done
```
Expected: 每任务一个 `evals/results/<stamp>-<task>-default/` 目录,含 report.md、raw.json、`<task>.patch`(agent 改动留痕)。人工看报告:outcome、双闸、token、相似度、sessionId 都有值。

- [ ] **Step 3: 验收核对(逐条过)**

- [ ] 至少一个任务 outcome=success 且 patch 与 fix 思路同向(允许实现差异)
- [ ] agent-fail 的任务:patch 里能看到它确实动了对应文件(或 notes 里 stopReason 解释了为什么没动)
- [ ] 真实 `~/.transcode/sessions`、`~/.transcode/stats` 无新增(run 期间沙箱变量已隔离;抽验 ls -lt)
- [ ] 仓库内无 key 入库:`git grep -l "$TRANSCODE_BENCH_KEY" || echo clean`(evals/ 下确认)

- [ ] **Step 4: roadmap 一行 + 提交**

`docs/roadmap.md` "已完成"表(或近期节)加一行,例如:
```markdown
| 效果基准 P1 | (日期) | 复放任务集 3 项(空跑必红/oracle 必绿双验证)+ `scripts/bench` runner(判定双闸、五变量沙箱隔离、--yes 门)+ 最小报告;三段递进第二段落地 |
```
```bash
git add evals/variants docs/roadmap.md
git commit -m "feat(bench): 效果基准 P1——真实模型端到端一轮通过"
```

---

## Self-Review 记录

- **Spec 覆盖**:manifest/双闸/隔离/最小报告/双验证/真实一轮 → Task 1–9;build-task 半自动 → Task 6;`--yes` 与退出码 → Task 7;key 不入库 → Task 4(sandboxEnv 注入)+ Task 9 核对;sweep.ts 多变体与上游复刻检测的 Jaccard 只做了格级 similarity——**多变体编排属 P2**,spec 分期如此,P1 单变体。上游复刻检测以 similarity 字段落 P1(廉价版),P2 再进报告汇总。
- **占位符扫描**:无 TBD;两处"以实测为准调整"(diff --name-only 输出形状)与"以实际网关为准"(变体示例)是执行期校准点,均给出了核对命令与回退路径。
- **类型一致性**:`Sandbox`/`GateResult`/`CellResult`/`TaskManifest`/`Variant`/`RunAgent`/`runCell`/`runJudge`/`applyOracle`/`buildTask`/`runCli` 各任务引用与定义一致(均含定义所在任务)。已知偏差:Task 4 测试断言 `r.usage` deep equal——依赖 fake-transcode.mjs 的字面量,两文件同步改。
