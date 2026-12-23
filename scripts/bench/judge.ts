// scripts/bench/judge.ts
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { copyFixTestFiles, restoreBaseTests, sh, type Sandbox } from './sandbox.js';
import type { GateResult, TaskManifest } from './types.js';

const tail = (s: string, lines = 30) => s.trimEnd().split('\n').slice(-lines).join('\n');

async function bunTest(treeDir: string, files: string[], env?: Record<string, string>): Promise<GateResult> {
  if (files.length === 0) return { passed: true, outputTail: '(空清单,视为过)' };
  const r = await sh(`bun test ${files.map((f) => path.join('.', f)).join(' ')}`, { cwd: treeDir, env });
  return { passed: r.code === 0, outputTail: tail(r.stdout + r.stderr) };
}

/** 回归闸文件清单:base 全部 *.test.ts 去掉 manifest 声明的 exclude。 */
export function regressionFileList(sb: Sandbox, task: TaskManifest): string[] {
  const exclude = new Set(task.judge.exclude ?? []);
  return sb.baseTestFiles.filter((f) => !exclude.has(f));
}

/** bunfig 防篡改(终审 F2):bun test 吃树根 bunfig.toml([test].preload 可执行任意
 *  代码,agent 可借此把两道闸强推绿/红)。与 pristine 快照不一致(植入或改动)的
 *  bunfig.toml 在判定前后移出树外隔离取证,不回拷——证据留在沙箱根;与 pristine
 *  一致的原始版本放行。只处理 .toml:实测 bun 不认 bunfig.toml.json(改名后同样的
 *  preload 内容不再生效)。 */
function quarantineBunfig(sb: Sandbox): string[] {
  const notes: string[] = [];
  const treeCfg = path.join(sb.treeDir, 'bunfig.toml');
  if (!existsSync(treeCfg)) return notes;
  const pristine = existsSync(path.join(sb.pristineDir, 'bunfig.toml'))
    ? readFileSync(path.join(sb.pristineDir, 'bunfig.toml'), 'utf8') : '';
  if (readFileSync(treeCfg, 'utf8') !== pristine) {
    renameSync(treeCfg, path.join(sb.root, 'quarantined-bunfig.toml'));
    notes.push('发现 agent 植入/修改 bunfig.toml,判定期已隔离');
  }
  return notes;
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

export interface JudgeResult { regression: GateResult; accept: GateResult; notes: string[]; }

/** 本底检查(终审 F3a):agent 动手前在 pristine 树上跑一遍回归清单,不绿 = 任务本身
 *  无效(应为 infra-fail 而非 agent-fail)。代价:每格多跑一次回归套件——可接受;
 *  负载噪声导致的偶发红重试属 P2 改进项,不在本期。 */
export async function checkBaseGreen(sb: Sandbox, task: TaskManifest): Promise<GateResult> {
  return await bunTest(sb.pristineDir, regressionFileList(sb, task), judgeEnv(sb));
}

export async function runJudge(input: { sb: Sandbox; repoRoot: string; task: TaskManifest }): Promise<JudgeResult> {
  const notes = quarantineBunfig(input.sb);
  const regressionFiles = regressionFileList(input.sb, input.task);
  await restoreBaseTests(input.sb);
  const env = judgeEnv(input.sb);
  const regression = await bunTest(input.sb.treeDir, regressionFiles, env);
  await copyFixTestFiles(input.sb, input.repoRoot, input.task.fix, input.task.judge.accept.files);
  const accept = await bunTest(input.sb.treeDir, input.task.judge.accept.files, env);
  return { regression, accept, notes };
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
