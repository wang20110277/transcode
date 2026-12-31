import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type StdioOptions,
} from 'node:child_process';

/**
 * How to invoke npm on this platform. On unix npm is a real executable;
 * on Windows it is npm.cmd, and Node (CVE-2024-27980 hardening) refuses
 * to spawn .cmd/.bat without a shell — plain spawn('npm') dies with
 * ENOENT, so every upgrade / auto-update check silently no-ops on
 * Windows. With a shell npm gets ONE command line (startNpm), never an
 * args array.
 */
export function npmSpawnSpec(
  platform: NodeJS.Platform = process.platform,
): { command: 'npm' | 'npm.cmd'; shell: boolean } {
  return platform === 'win32'
    ? { command: 'npm.cmd', shell: true }
    : { command: 'npm', shell: false };
}

/** Characters a bare word is made of: versions, tags, package names, flags and URLs. */
const BARE_WORD = /^[\w@./:=+-]+$/;

/**
 * The one command line a shell runs npm with. Node deprecates an args array
 * together with `shell: true` (DEP0190), because the shell would get the
 * arguments concatenated without escaping. So the line is built here, and
 * only from bare words — no whitespace, quotes or shell metacharacters.
 * Anything else is refused (null), never escaped: an upgrade target comes
 * from the command line or the config, and must not be able to chain a
 * second command on Windows.
 */
export function npmCommandLine(command: string, args: readonly string[]): string | null {
  return args.every((arg) => BARE_WORD.test(arg)) ? [command, ...args].join(' ') : null;
}

/**
 * Starts npm for the sh* helpers. Without a shell the arguments are passed as
 * they are; with one npm gets a single command line, and nothing is started
 * at all when an argument is not a bare word (null).
 */
export function startNpm(
  args: string[],
  stdio: ['ignore', 'pipe', 'pipe'] | ['ignore', 'pipe', 'inherit'],
  spec?: { command: string; shell: boolean },
): ChildProcessWithoutNullStreams | null;
export function startNpm(
  args: string[],
  stdio: 'inherit',
  spec?: { command: string; shell: boolean },
): ChildProcess | null;
export function startNpm(
  args: string[],
  stdio: StdioOptions,
  spec: { command: string; shell: boolean } = npmSpawnSpec(),
): ChildProcess | null {
  if (!spec.shell) return spawn(spec.command, args, { stdio, shell: false });
  const line = npmCommandLine(spec.command, args);
  return line === null ? null : spawn(line, { stdio, shell: true });
}
import { realpathSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, normalizeAutoUpdate, saveConfig } from './config.js';
import { VERSION } from './version.js';

const PKG = '@trans-ai/trans-code';
// The default registry is the official one: mirrors (npmmirror & co)
// sync metadata and tarballs independently, so a just-released version
// can be visible to `view` but not installable, silently "upgrading"
// to the stale version. An explicitly configured source accepts that
// trade-off; the version===target check after install guards it.
const OFFICIAL = 'https://registry.npmjs.org';

export type ResolvedUpdateRegistry =
  | { ok: true; registry: string; origin: 'env' | 'config' | 'official' }
  | { ok: false; origin: 'env' | 'config'; value: string };

/**
 * Which npm registry the updater talks to. Explicit replacement, never a
 * silent fallback: the chosen source (env over config over OFFICIAL) is the
 * only registry used — an intranet machine that configures Nexus must not
 * quietly keep hammering npmjs.org. An invalid value fails loudly instead
 * of falling through: a mistyped source that silently reverted to the
 * official registry is exactly the failure this config exists to fix.
 * BARE_WORD is the Windows shell boundary — a value that fails it is
 * refused, never escaped.
 */
export function resolveUpdateRegistry(
  env: string | undefined,
  configured: string | undefined,
): ResolvedUpdateRegistry {
  const envSet = env !== undefined && env.trim() !== '' ? env : undefined;
  // A physically-typed config value never silently vanishes: only an
  // absent or EMPTY field means "not configured" — whitespace-only is a
  // loud failure (#69), unlike the env side where blank means unset.
  const configSet = configured !== undefined && configured !== '' ? configured : undefined;
  if (envSet !== undefined) {
    return BARE_WORD.test(envSet)
      ? { ok: true, registry: envSet, origin: 'env' }
      : { ok: false, origin: 'env', value: envSet };
  }
  if (configSet !== undefined) {
    return BARE_WORD.test(configSet)
      ? { ok: true, registry: configSet, origin: 'config' }
      : { ok: false, origin: 'config', value: configSet };
  }
  return { ok: true, registry: OFFICIAL, origin: 'official' };
}

/**
 * Default 0 = check the registry on every launch (a dist-tags query is a few
 * hundred ms, silent, and only runs when a REPL starts). 24h until 2026-12-01:
 * four releases landed inside one window that day and every launch skipped
 * the check by throttle. A throttle window is opt-in via
 * TRANSCODE_UPDATE_INTERVAL_HOURS.
 */
const DEFAULT_INTERVAL_HOURS = 0;

export type AutoUpdatePlan =
  | { action: 'skip'; reason: 'env-skip' | 'disabled' | 'throttled' | 'up-to-date' | 'unknown-latest' }
  | { action: 'install'; spec: string; from: string; to: string };

import { gt, valid } from 'semver';

function isNewer(candidate: string, current: string): boolean {
  return !!valid(candidate) && !!valid(current) && gt(candidate, current);
}

/**
 * Pure decision for the background auto-update: whether to skip (and why)
 * or which package spec to install. Order matters — envSkip and the
 * enabled flag short-circuit before the throttle check so a disabled
 * updater never hits the registry.
 */
export function planAutoUpdate(input: {
  current: string;
  /** Latest version from the registry; null when it could not be reached. */
  latest: string | null;
  /** 'latest' or a pinned version string. */
  target: string;
  enabled: boolean;
  lastCheck: number;
  now: number;
  intervalHours?: number;
  envSkip?: boolean;
}): AutoUpdatePlan {
  if (input.envSkip) return { action: 'skip', reason: 'env-skip' };
  if (!input.enabled) return { action: 'skip', reason: 'disabled' };
  const interval =
    (input.intervalHours ?? DEFAULT_INTERVAL_HOURS) * 3_600_000;
  if (input.now - input.lastCheck < interval) {
    return { action: 'skip', reason: 'throttled' };
  }
  if (input.target === 'latest') {
    if (input.latest === null) return { action: 'skip', reason: 'unknown-latest' };
    if (!isNewer(input.latest, input.current)) return { action: 'skip', reason: 'up-to-date' };
    return { action: 'install', spec: `${PKG}@${input.latest}`, from: input.current, to: input.latest };
  }
  // Pinned target: stay at it exactly, downgrades included.
  if (input.target === input.current) return { action: 'skip', reason: 'up-to-date' };
  return { action: 'install', spec: `${PKG}@${input.target}`, from: input.current, to: input.target };
}

/**
 * True when the running entry file lives outside the npm global root
 * (repo checkout, bun link) — nothing to auto-upgrade there. Both sides
 * are realpath-normalized so macOS aliases (/tmp vs /private/tmp) and
 * symlinked roots compare correctly.
 */
export function isDevInstall(entryPath: string, npmRoot: string): boolean {
  if (!npmRoot) return true;
  try {
    const entryReal = realpathSync(entryPath);
    const rootReal = realpathSync(npmRoot);
    return !entryReal.startsWith(rootReal);
  } catch {
    return true;
  }
}

/**
 * Like sh(), but fully silent AND detached: background updates must never
 * write into the TUI, and must never keep the event loop (and thereby a
 * quitting REPL) alive until npm finishes. A kill timer bounds a hung npm —
 * SIGTERM, never SIGKILL: a hard kill mid-reify leaves a half-written
 * global install behind, and a SIGKILLed npm cannot even try to clean up.
 * 300s because a cold-cache install against registry.npmjs.org is slow
 * (one tarball fetch was observed at 15s).
 */
function shQuiet(cmd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    const child = startNpm(args, ['ignore', 'pipe', 'pipe']);
    if (!child) return resolve({ code: 1, stdout: '' });
    let settled = false;
    const settle = (code: number, stdout: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    const timer = setTimeout(() => child.kill('SIGTERM'), 300_000);
    timer.unref?.();
    // Detach: a REPL that quits mid-check exits promptly; an orphaned npm
    // that still completes is benign (the next startup self-corrects).
    child.unref?.();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.on('error', () => settle(1, stdout));
    child.on('close', code => settle(code ?? 1, stdout));
  });
}

// --- update messages -------------------------------------------------------
// The background update is invisible by design (its npm output is piped
// away), which once cost a user their install: seeing no sign of an update,
// they ran `transcode upgrade` while the silent one was mid-install, and the
// two concurrent `npm i -g` processes destroyed each other's tree. Every
// state change therefore also becomes a message here, which the REPL renders
// as it arrives.

const updateMessages: string[] = [];
const updateListeners = new Set<(message: string) => void>();

/** All messages emitted so far (newest last; capped). */
export function autoUpdateMessages(): string[] {
  return [...updateMessages];
}

/** Test hook: start a case from a clean message buffer. */
export function resetAutoUpdateMessages(): void {
  updateMessages.length = 0;
}

/**
 * Subscribe to background-update messages; buffered messages are replayed
 * first (the REPL mounts after startAutoUpdate() has begun). Returns an
 * unsubscribe function.
 */
export function onAutoUpdateMessage(cb: (message: string) => void): () => void {
  updateListeners.add(cb);
  for (const message of [...updateMessages]) cb(message);
  return () => {
    updateListeners.delete(cb);
  };
}

function emitUpdateMessage(message: string): void {
  updateMessages.push(message);
  if (updateMessages.length > 8) updateMessages.shift();
  for (const cb of updateListeners) cb(message);
}

// --- update lock ------------------------------------------------------------
// npm's global reify is not concurrency-safe: two `npm i -g` processes on
// one prefix race each other's extraction/removal (a wall of tar ENOENT
// warnings in one, ENOTEMPTY in the other) and can leave the package
// directory deleted with npm still exiting 0. Every install this module
// spawns — background or interactive — therefore holds this lock.

function updateLockPath(): string {
  return process.env.TRANSCODE_UPDATE_LOCK_PATH ?? `${homedir()}/.transcode/update.lock`;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: exists, but belongs to another user. ESRCH: not running.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * One acquire attempt: creates the lock with O_EXCL semantics ('wx'). A
 * pre-existing lock is broken only when its holder is provably dead (crashed
 * process); a live holder — including our own pid, which is alive by
 * definition — always wins.
 */
export function tryAcquireUpdateLock(): boolean {
  const lockPath = updateLockPath();
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    // Best-effort; the open below reports what matters.
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      try {
        const holder = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (typeof holder.pid === 'number' && isPidAlive(holder.pid)) return false;
      } catch {
        // Unreadable lock: treat as stale and try to break it below.
      }
      try {
        unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Releases the lock, but only if it is still ours on disk. */
export function releaseUpdateLock(): void {
  const lockPath = updateLockPath();
  try {
    const holder = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (holder.pid !== process.pid) return;
  } catch {
    return;
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

/**
 * Acquire, waiting out a live holder. onWait fires once when the first
 * attempt finds the lock busy. Resolves false at the timeout (default 3
 * minutes — a cold install easily takes one).
 */
export async function acquireUpdateLock(
  opts: { waitMs?: number; pollMs?: number; onWait?: () => void } = {},
): Promise<boolean> {
  const waitMs = opts.waitMs ?? 180_000;
  const pollMs = opts.pollMs ?? 1_000;
  const deadline = Date.now() + waitMs;
  let notified = false;
  for (;;) {
    if (tryAcquireUpdateLock()) return true;
    if (!notified) {
      notified = true;
      opts.onWait?.();
    }
    if (Date.now() >= deadline) return false;
    await new Promise(resolve =>
      setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))),
    );
  }
}

/** The installed version, but only when the install is actually runnable:
 * a readable package.json AND the bin entry (dist/cli.js) on disk. npm can
 * exit 0 over a gutted tree, so the exit code alone proves nothing. */
export function verifyInstallUnder(root: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(`${root}/${PKG}/package.json`, 'utf8'));
    if (typeof pkg.version !== 'string') return null;
    if (!existsSync(`${root}/${PKG}/dist/cli.js`)) return null;
    return pkg.version;
  } catch {
    return null;
  }
}

let updateDone: Promise<void> = Promise.resolve();

/** Resolves when the running background update flow has settled. */
export function autoUpdateDone(): Promise<void> {
  return updateDone;
}

/**
 * Kick off the background auto-update (REPL startup only). Never throws
 * and never blocks: every failure path just settles the flow, npm output
 * stays invisible unless TRANSCODE_DEBUG_UPGRADE=1, and progress reaches
 * the REPL as messages (see onAutoUpdateMessage).
 *
 * lastCheck is written only when the check reached a definitive state
 * (up-to-date, or install succeeded) — on failure the next startup retries.
 */
export function startAutoUpdate(): void {
  updateDone = (async (): Promise<void> => {
    const debug = process.env.TRANSCODE_DEBUG_UPGRADE === '1';
    try {
      const auto = normalizeAutoUpdate(loadConfig().autoUpdate);
      const envSkip = process.env.TRANSCODE_SKIP_UPDATE === '1';
      const intervalHours = Number(process.env.TRANSCODE_UPDATE_INTERVAL_HOURS) || undefined;

      // Cheap gates first — no subprocess before we know we might install.
      const early = planAutoUpdate({
        current: VERSION,
        latest: null, // Registry has not been queried yet.
        target: auto.target,
        enabled: auto.enabled,
        lastCheck: auto.lastCheck,
        now: Date.now(),
        intervalHours,
        envSkip,
      });
      if (early.action === 'skip' && early.reason !== 'unknown-latest') {
        if (early.reason === 'up-to-date' && auto.target !== 'latest') return; // pin satisfied
        return;
      }

      // An explicit registry (env > config) replaces the official one; an
      // invalid value stops here — loudly for a config its user set on
      // purpose, and before any subprocess is spent.
      const registryRes = resolveUpdateRegistry(
        process.env.TRANSCODE_NPM_REGISTRY,
        auto.registry,
      );
      if (!registryRes.ok) {
        // Names the source (#71): with both env and config set, the user
        // must not guess which one to fix. The value is JSON-quoted (#84):
        // a whitespace-only value must stay visible after the colon.
        emitUpdateMessage(
          `⟳ 自动更新未执行：更新源配置无效（${registryRes.origin === 'env' ? 'TRANSCODE_NPM_REGISTRY' : 'autoUpdate.registry'}: ${JSON.stringify(registryRes.value)}）`,
        );
        if (debug) {
          process.stderr.write(
            `[transcode] auto-update: invalid update registry (${registryRes.origin}): ${JSON.stringify(registryRes.value)}\n`,
          );
        }
        return;
      }
      const registry = registryRes.registry;

      const root = (await shQuiet('npm', ['root', '-g'])).stdout.trim();
      const entry = realpathSync(fileURLToPath(import.meta.url));
      if (isDevInstall(entry, root)) {
        if (debug) process.stderr.write('[transcode] auto-update: dev install, skipped\n');
        return;
      }

      const latest = auto.target === 'latest' ? await latestVersion(registry, true) : auto.target;
      const plan = planAutoUpdate({
        current: VERSION,
        latest,
        target: auto.target,
        enabled: auto.enabled,
        lastCheck: auto.lastCheck,
        now: Date.now(),
        intervalHours,
        envSkip,
      });
      if (plan.action === 'skip') {
        // Up-to-date is a definitive outcome — record it so the next
        // startup is throttled. Unknown-latest stays unwritten to retry.
        if (plan.reason === 'up-to-date') writeLastCheck();
        return;
      }

      // Never install alongside another update (an interactive upgrade in a
      // second terminal, or another REPL's background updater): concurrent
      // global installs corrupt each other. Skip quietly — the next startup
      // retries (lastCheck stays unwritten).
      if (!tryAcquireUpdateLock()) {
        if (debug) process.stderr.write('[transcode] auto-update: lock busy, skipped\n');
        return;
      }
      try {
        const existing = verifyInstallUnder(root);
        if (auto.target === 'latest' && existing && !isNewer(plan.to, existing)) return;
        emitUpdateMessage(`⟳ 正在后台更新 v${VERSION} → v${plan.to}…（期间请勿手动升级）`);
        // Install, verify, and — because npm can exit 0 over a broken tree
        // (or lose a race against a foreign npm -g) — repair once. A
        // configured registry adds the mirror hazard: `view` metadata and
        // the tarball it serves can disagree, so a runnable install whose
        // version is NOT the target is a mismatch — reported honestly,
        // retried next startup, never "upgraded" to.
        let installed: string | null = null;
        let mismatch: string | null = null;
        for (let attempt = 0; attempt < 2 && !installed && !mismatch; attempt++) {
          const install = await shQuiet('npm', ['i', '-g', plan.spec, `--registry=${registry}`]);
          if (install.code === 0) {
            const verified = verifyInstallUnder(root);
            if (verified !== null && verified !== plan.to) mismatch = verified;
            else installed = verified;
          }
        }
        if (mismatch !== null) {
          emitUpdateMessage(
            `⟳ 自动更新 v${plan.to} 未完成：更新源装到的是 v${mismatch}（源可能未同步），下次启动会自动重试`,
          );
          return;
        }
        if (!installed) {
          if (debug) process.stderr.write('[transcode] auto-update: install unverifiable\n');
          emitUpdateMessage(`⟳ 自动更新 v${plan.to} 未完成，下次启动会自动重试`);
          return;
        }
        writeLastCheck();
        emitUpdateMessage(`⟳ 已自动更新 v${VERSION} → v${installed}，重启 transcode 生效`);
      } finally {
        releaseUpdateLock();
      }
    } catch (error) {
      if (debug) process.stderr.write(`[transcode] auto-update error: ${String(error)}\n`);
    }
  })();
}

function writeLastCheck(): void {
  try {
    const cfg = loadConfig();
    const auto = normalizeAutoUpdate(cfg.autoUpdate);
    cfg.autoUpdate = { ...auto, lastCheck: Date.now() };
    saveConfig(cfg);
  } catch {
    // The throttle cache is best-effort.
  }
}

const REFUSED = (cmd: string): string =>
  `[transcode] did not run ${cmd}: an argument has spaces or characters a shell would take apart.\n`;

function sh(cmd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    const child = startNpm(args, ['ignore', 'pipe', 'inherit']);
    if (!child) {
      process.stderr.write(REFUSED(cmd));
      return resolve({ code: 1, stdout: '' });
    }
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.on('error', err => {
      process.stderr.write(`[transcode] failed to run ${cmd}: ${err.message}\n`);
      resolve({ code: 1, stdout });
    });
    child.on('close', code => resolve({ code: code ?? 1, stdout }));
  });
}

function shInherit(cmd: string, args: string[]): Promise<number> {
  return new Promise(resolve => {
    const child = startNpm(args, 'inherit');
    if (!child) {
      process.stderr.write(REFUSED(cmd));
      resolve(1);
      return;
    }
    child.on('error', err => {
      process.stderr.write(`[transcode] failed to run ${cmd}: ${err.message}\n`);
      resolve(1);
    });
    child.on('close', code => resolve(code ?? 1));
  });
}

async function npmRoot(): Promise<string> {
  const r = await sh('npm', ['root', '-g']);
  return r.stdout.trim();
}

async function latestVersion(registry: string, quiet = false): Promise<string | null> {
  const run = quiet
    ? shQuiet('npm', ['view', `${PKG}@latest`, 'version', `--registry=${registry}`])
    : sh('npm', ['view', `${PKG}@latest`, 'version', `--registry=${registry}`]);
  const r = await run;
  if (r.code !== 0) return null;
  const v = r.stdout.trim();
  return v || null;
}

/**
 * Install `spec`, verify, and repair once — shared by the interactive
 * upgrade paths. Reports honestly: prints the verified version on success,
 * or sets exitCode 1 with a manual repair hint (or with the mirror
 * mismatch: a runnable install whose version is not `to`). The caller must
 * hold the update lock.
 */
async function installInteractiveVerified(
  root: string,
  spec: string,
  registry: string,
  to: string,
): Promise<void> {
  let installed: string | null = null;
  let mismatch: string | null = null;
  for (let attempt = 0; attempt < 2 && !installed && !mismatch; attempt++) {
    const code = await shInherit('npm', ['i', '-g', spec, `--registry=${registry}`]);
    if (code === 0) {
      const verified = verifyInstallUnder(root);
      if (verified !== null && verified !== to) mismatch = verified;
      else installed = verified;
    }
  }
  if (mismatch !== null) {
    process.stderr.write(
      `[transcode] the update registry served v${mismatch}, expected v${to} — it may not be synced yet; retry later.\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (installed) {
    process.stdout.write(`Upgraded to v${installed}. Restart transcode if it is running.\n`);
    return;
  }
  process.stderr.write(
    [
      '[transcode] upgrade could not be verified — the install may be broken.',
      '[transcode] repair it with: npm i -g @trans-ai/trans-code',
    ].join('\n') + '\n',
  );
  process.exitCode = 1;
}

export async function runUpgrade(target?: string): Promise<void> {
  // Before anything else — a bad registry source must refuse loudly with
  // zero subprocesses spent, not banner first and die at the check.
  const registryRes = resolveUpdateRegistry(
    process.env.TRANSCODE_NPM_REGISTRY,
    normalizeAutoUpdate(loadConfig().autoUpdate).registry,
  );
  if (!registryRes.ok) {
    process.stderr.write(
      `[transcode] invalid update registry (${registryRes.origin === 'env' ? 'TRANSCODE_NPM_REGISTRY' : 'autoUpdate.registry'}): ${JSON.stringify(registryRes.value)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const registry = registryRes.registry;

  if (target === 'latest') target = undefined;
  if (target) {
    process.stdout.write(`transcode v${VERSION} — upgrading to ${target}…\n`);
  } else {
    process.stdout.write(`transcode v${VERSION} — checking for upgrades…\n`);
  }

  const entry = realpathSync(fileURLToPath(import.meta.url));
  const root = await npmRoot();
  if (process.env.TRANSCODE_DEBUG_UPGRADE === '1') {
    process.stdout.write(`[debug] entry=${entry}\n[debug] root=${root}\n`);
  }

  if (isDevInstall(entry, root)) {
    process.stdout.write(
      [
        'This looks like a development install (bun link / repo checkout),',
        'not an npm global install — nothing to auto-upgrade.',
        '',
        'Options:',
        '  · pull the latest repo:   git pull && bun install',
        '  · switch to npm install:  npm i -g @trans-ai/trans-code',
      ].join('\n') + '\n',
    );
    return;
  }

  let to: string;
  if (target) {
    to = target;
  } else {
    const latest = await latestVersion(registry);
    if (!latest) {
      process.stderr.write(
        '[transcode] could not reach the npm registry to check the latest version.\n',
      );
      process.exitCode = 1;
      return;
    }
    if (!isNewer(latest, VERSION)) {
      process.stdout.write(`Already up to date (v${VERSION}).\n`);
      return;
    }
    to = latest;
  }

  process.stdout.write(`Upgrading ${VERSION} → ${to}…\n`);

  // Wait out any in-flight update — the running REPL's background
  // auto-update, or an upgrade in another terminal. Two `npm i -g` on one
  // global prefix corrupt the install (this exact race once deleted the
  // package with npm exiting 0).
  const lock = await acquireUpdateLock({
    waitMs: Number(process.env.TRANSCODE_UPGRADE_WAIT_MS) || 180_000,
    onWait: () => process.stdout.write('后台更新正在进行，等待其完成…\n'),
  });
  if (!lock) {
    process.stderr.write('[transcode] another update is still running — try again shortly.\n');
    process.exitCode = 1;
    return;
  }
  try {
    // The update we waited out may have finished the job already.
    const already = verifyInstallUnder(root);
    if (already === to) {
      process.stdout.write(`Upgraded to v${already}. Restart transcode if it is running.\n`);
      return;
    }
    if (!target && already && !isNewer(to, already)) {
      process.stdout.write(`Already up to date (v${already}).\n`);
      return;
    }
    await installInteractiveVerified(root, `${PKG}@${to}`, registry, to);
  } finally {
    releaseUpdateLock();
  }
}
