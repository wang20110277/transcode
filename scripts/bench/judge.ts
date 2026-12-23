// scripts/bench/judge.ts
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
      mkdirSync(path.dirname(to), { recursive: true });
      rmSync(to, { force: true });   // fix 删除了该文件
      continue;
    }
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, out.stdout);
  }
}
