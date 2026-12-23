// scripts/bench/runner.ts
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runJudge, applyOracle, checkBaseGreen } from './judge.js';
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

/** 沙箱环境:五个 TRANSCODE_* 后门 + 关自动更新,其余最小透传。
 *  HOME 指向沙箱根下 home/(终审 F4):agent 及其子进程对 ~ 的读写(如 shell 配置、
 *  工具缓存)不再渗入真实用户主目录。代理类 env 的透传是 P2 项,本期不做。 */
export function sandboxEnv(sb: Sandbox, configPath: string): Record<string, string> {
  const home = path.join(sb.root, 'home');
  mkdirSync(home, { recursive: true });
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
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
    // 坏 bin 前置(终审 F3b):node/bun 对缺失脚本只 exit 1,与"agent 真跑了但挂了"
    // 无法区分;绝对路径缺失在此归一为 code:null(= 启动失败面),由 runCell 分类 infra-fail。
    // 相对路径 bin(相对 treeDir 解析)不在此列,维持原行为。
    if (path.isAbsolute(variant.bin) && !existsSync(variant.bin))
      return { code: null, stdout: '', stderr: `bin 不存在:${variant.bin}`, timedOut: false };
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
    // 本底检查(终审 F3a):agent 动手前先证明 base 自身是绿的——base 就红说明任务/环境
    // 本身无效,归 infra-fail 而非 agent-fail。代价是每格多跑一次回归套件,可接受。
    const base = await checkBaseGreen(sb, opts.task);
    if (!base.passed) {
      notes.push('base 本底不绿,任务无效(负载噪声见改进项)');
      notes.push(`本底输出尾:\n${base.outputTail}`);
      return result({});
    }
    const agent = opts.agent ?? 'real';
    let usage: CellUsage | null = null;
    let stopReason: string | null = null;
    let sessionId: string | null = null;
    let timedOut = false;

    if (agent === 'real') {
      // keyId 必须落在 config 里(终审 F7):声明了 keyId 却没有 config,静默跑成无 key
      // 沙箱会把配置错误伪装成 agent 失败——直接抛,走 infra-fail catch 路径
      if (opts.variant.keyId && !opts.variant.config) throw new Error('变体声明 keyId 但未提供 config');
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
      // 启动失败分类(终审 F3b):exitCode null 且未超时 = 进程根本没跑起来(坏 bin、
      // env 缺失、cwd 不存在等 spawn error 面),归 infra-fail,不落闸门
      if (r.code === null && !timedOut) {
        notes.push(`agent 启动失败(exitCode null 且未超时,疑似坏 bin/环境问题);stderr 尾:${r.stderr.trimEnd().split('\n').slice(-5).join('\n')}`);
        return result({});
      }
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

    // 取证先于判定(终审 F1):diff/changedFiles/similarity/patch 必须取 agent 改动后的树。
    // runJudge 会回拷 base 测试并复制 fix 通过测试文件,若在其后取证,空跑也会被记成
    // changedFiles=[测试文件]、patch 里混入判定写入。闸门仍跑判定后的树,只动取证顺序。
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
    // agent diff 留痕
    mkdirSync(opts.resultsRoot, { recursive: true });
    const patch = await sh('git diff --no-index pristine tree', { cwd: sb.root });
    writeFileSync(path.join(opts.resultsRoot, `${opts.task.id}.patch`), patch.stdout);

    const judged = await runJudge({ sb, repoRoot: opts.repoRoot, task: opts.task });
    notes.push(...judged.notes);
    const tokenOverCap = usage ? usage.input + usage.output > opts.task.limits.maxTokens : false;
    const success = judged.regression.passed && judged.accept.passed && !tokenOverCap && !timedOut;
    return result({ outcome: success ? 'success' : 'agent-fail', regression: judged.regression,
      accept: judged.accept, usage,
      stopReason, sessionId, timeout: timedOut, tokenOverCap, changedFiles, similarity });
  } catch (e) {
    notes.push(`infra 错误:${(e as Error).message}`);
    return result({});
  } finally {
    if (sb && !opts.keepSandbox) await cleanupSandbox(sb);
  }
}
