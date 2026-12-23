// scripts/bench/run.ts
import path from 'node:path';
import { runCell } from './runner.js';
import { writeReport } from './report.js';
import { sh } from './sandbox.js';
import { loadTaskManifest, loadVariant } from './types.js';

export async function runCli(argv: string[], dirs?: { repoRoot?: string; tasksRoot?: string; resultsRoot?: string }): Promise<number> {
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const taskId = arg('task'); const variantFile = arg('variant');
  const agentArg = arg('agent');
  const agent = (agentArg ?? 'real') as 'real' | 'none' | 'oracle';
  const yes = argv.includes('--yes');
  if (!taskId || !variantFile) {
    console.error('用法:bun scripts/bench/run.ts --task <id> --variant <file> [--agent real|none|oracle] [--yes] [--out <dir>]');
    return 2;
  }
  // 枚举校验(终审 F6):非法 --agent 值此前被 as 强转静默吞掉,按 real 跑
  if (agentArg !== undefined && !['real', 'none', 'oracle'].includes(agentArg)) {
    console.error(`--agent 取值非法:${agentArg}(合法值:real|none|oracle)`);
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
