// scripts/bench/runner.ts
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/** 变体执行器底层:进程组终止 + 自管缓冲。
 *  detached 使 /bin/sh 成为进程组长(macOS 上 pid===pgid),超时对 -pgid 发 SIGTERM(5s 后升级 SIGKILL),
 *  继承了 stdio 管道的孙进程一并收尾,'close' 不被拖住;缓冲由 'data' 事件自行拼接(无 maxBuffer 自动击杀,
 *  timedOut 只由真实超时置位,不会误标);close 时清理两个定时器(KILL 兜底不空跑)。 */
export function shTimeout(cmd: string, o: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd], { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, settled = false;
    // setEncoding:'data' 事件直接给已解码字符串(StringDecoder 跨块拼半字符),否则 Buffer 逐块独立解码会把跨块多字节字符拆成 U+FFFD
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    let termTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code: child.exitCode, stdout, stderr, timedOut });
    };
    termTimer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000);
    }, o.timeoutMs);
    child.on('close', finish);
    child.on('error', finish);   // spawn 失败(如 cwd 不存在)也要落定,不能悬置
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
      const cardPath = path.join(taskDir, opts.task.card);
      // 卡片解析:显式 taskDir 却缺卡片 = 配置错误,抛;默认路径缺卡片(如玩具仓库)退化为任务标题,留痕可查
      let card: string;
      if (existsSync(cardPath)) card = readFileSync(cardPath, 'utf8');
      else if (opts.taskDir) throw new Error(`task 卡片不存在:${cardPath}`);
      else { card = opts.task.title; notes.push(`卡片缺失(${cardPath}),提示词退化为任务标题`); }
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
    // cwd=沙箱根 + 相对目录。实测(git 2.54.0):--name-only 对删除文件只打 /dev/null(路径丢失),
    // --name-status 形如 M\tpristine/src/x、A\ttree/new、D\tpristine/old——取第 2 列再剥前缀,删除路径得以保留
    const diffOut = await sh('git diff --no-index --name-status pristine tree', { cwd: sb.root });
    const changedFiles = diffOut.stdout.trim().split('\n').filter(Boolean)
      .map((l) => l.split('\t')[1] ?? '')
      .map((p) => p.replace(/^(pristine|tree)\//, ''))
      .filter(Boolean);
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
