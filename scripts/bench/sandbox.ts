// scripts/bench/sandbox.ts
import { exec } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

/** 沙箱通用执行器:不抛异常,返回 code/stdout/stderr,由调用方裁决。
 * opts.env 整体替换子进程环境(child_process 语义):PATH/HOME 从当前进程
 * 补底后再叠加注入项;不传 env 则与既往完全一致(继承父环境)。 */
export async function sh(cmd: string, opts?: { cwd?: string; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execAsync(cmd, {
      cwd: opts?.cwd,
      maxBuffer: 32 * 1024 * 1024,
      ...(opts?.env
        ? { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...opts.env } }
        : {}),
    });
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
  const root = mkdtempSync(path.join(tmpdir(), 'bench-cell-'));
  const treeDir = path.join(root, 'tree');
  const pristineDir = path.join(root, 'pristine');
  mkdirSync(treeDir, { recursive: true });
  const tarPath = path.join(root, 'base.tar');
  const archive = await sh(`git -C ${q(opts.repoRoot)} archive --format=tar --output=${q(tarPath)} ${q(opts.base)}`);
  if (archive.code !== 0) throw new Error(`git archive 失败(base=${opts.base}):${archive.stderr}`);
  const extract = await sh(`tar -x -f ${q(tarPath)} -C ${q(treeDir)}`);
  if (extract.code !== 0) throw new Error(`tar 解包失败:${extract.stderr}`);
  rmSync(tarPath, { force: true });
  const ls = await sh(`git -C ${q(opts.repoRoot)} ls-tree -r --name-only ${q(opts.base)}`);
  if (ls.code !== 0) throw new Error(`git ls-tree 失败:${ls.stderr}`);
  const baseTestFiles = ls.stdout.trim().split('\n').filter((f) => f.endsWith('.test.ts'));
  const install = opts.install ?? (async (dir: string) => {
    const r = await sh('bun install --frozen-lockfile', { cwd: dir });
    if (r.code !== 0) throw new Error(`bun install 失败(${dir}):${r.stderr}`);
  });
  await install(treeDir);
  // pristine 快照取 install 之后:diff/patch/similarity 基线不含 node_modules(两侧同有即相消);
  // restoreBaseTests 只回拷 *.test.ts,install 不会触碰,顺序无碍
  cpSync(treeDir, pristineDir, { recursive: true });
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
