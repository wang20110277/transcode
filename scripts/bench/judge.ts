// scripts/bench/judge.ts
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { copyFixTestFiles, restoreBaseTests, sh, type Sandbox } from './sandbox.js';
import type { GateResult, TaskManifest } from './types.js';

const tail = (s: string, lines = 30) => s.trimEnd().split('\n').slice(-lines).join('\n');

async function bunTest(treeDir: string, files: string[], env?: Record<string, string>): Promise<GateResult> {
  if (files.length === 0) return { passed: true, outputTail: '(空清单,视为过)' };
  const r = await sh(`bun test ${files.map((f) => path.join('.', f)).join(' ')}`, { cwd: treeDir, env });
  return { passed: r.code === 0, outputTail: tail(r.stdout + r.stderr) };
}

/** 判定进程环境:五个 TRANSCODE_* 指向沙箱根下的子目录。base 提交早于
 * 0.25.2 套件隔离加固的旧测试会按默认路径写 ~/.transcode 的 sessions/
 * stats(Task 9 真实轮实测渗漏),判定必须与 agent 同样隔离。不复用
 * runner.ts 的 sandboxEnv:judge 无变体配置,且反向 import 会成环。 */
function judgeEnv(sb: Sandbox): Record<string, string> {
  for (const dir of ['user', 'projects', 'sessions', 'stats'])
    mkdirSync(path.join(sb.root, dir), { recursive: true });
  return {
    TRANSCODE_CONFIG_PATH: path.join(sb.root, 'judge-config.json'), // 不存在 → 读默认 {}
    TRANSCODE_USER_DIR: path.join(sb.root, 'user'),
    TRANSCODE_PROJECTS_DIR: path.join(sb.root, 'projects'),
    TRANSCODE_SESSIONS_DIR: path.join(sb.root, 'sessions'),
    TRANSCODE_STATS_DIR: path.join(sb.root, 'stats'),
  };
}

export interface JudgeResult { regression: GateResult; accept: GateResult; }

export async function runJudge(input: { sb: Sandbox; repoRoot: string; task: TaskManifest }): Promise<JudgeResult> {
  const exclude = new Set(input.task.judge.exclude ?? []);
  const regressionFiles = input.sb.baseTestFiles.filter((f) => !exclude.has(f));
  await restoreBaseTests(input.sb);
  const env = judgeEnv(input.sb);
  const regression = await bunTest(input.sb.treeDir, regressionFiles, env);
  await copyFixTestFiles(input.sb, input.repoRoot, input.task.fix, input.task.judge.accept.files);
  const accept = await bunTest(input.sb.treeDir, input.task.judge.accept.files, env);
  return { regression, accept };
}

/** oracle:把 fix 提交触及的每个文件物化为 fix 版本(含删除)。 */
export async function applyOracle(sb: Sandbox, repoRoot: string, fix: string, changedInFix: string[]): Promise<void> {
  for (const file of changedInFix) {
    const out = await sh(`git -C '${repoRoot.replaceAll("'", `'\\''`)}' show '${fix}:${file}'`);
    const to = path.join(sb.treeDir, file);
    if (out.code !== 0) {
      mkdirSync(path.dirname(to), { recursive: true });
      rmSync(to, { force: true });   // fix 删除了该文件
      continue;
    }
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, out.stdout);
  }
}
