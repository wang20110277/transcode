import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createProgressEmitter, normalizeTail } from './bash-progress.js';
import type { AgentTool } from './types.js';
import { recordBgExit, consumeMonitor, type ToolSession } from './session.js';
import { isReadOnlyCommand } from './read-only.js';
import { fromPosixPath, toPosixPath } from './shell-paths.js';
import { MAX_BASH_OUTPUT, truncateMiddle, TRUNCATE_HEAD, TRUNCATE_TAIL } from './fs-utils.js';

const SNAPSHOT_TIMEOUT_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 120_000;

let cwdFileCounter = 0;

/** Single-quote a value for safe inclusion in a shell command line. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Git Bash probe locations for Windows. */
const GIT_BASH_CANDIDATES = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  `${process.env.LOCALAPPDATA ?? ''}\\Programs\\Git\\bin\\bash.exe`,
].filter((candidate) => candidate.length > 0);

/** PowerShell probe locations (pwsh 7 preferred over Windows PowerShell 5). */
const POWERSHELL_CANDIDATES = [
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\PowerShell\\7\\pwsh.exe`,
];

/** Pure, testable shell resolution: override → SHELL → Git Bash → PowerShell → /bin/bash. */
export function detectShellWith(
  platform: NodeJS.Platform,
  exists: (file: string) => boolean,
  env: { TRANSCODE_SHELL?: string; SHELL?: string },
): string {
  const override = env.TRANSCODE_SHELL?.trim();
  if (override) return override;

  const envShell = env.SHELL?.trim() ?? '';
  if (envShell.includes('bash') || envShell.includes('zsh')) return envShell;

  if (platform === 'win32') {
    const gitBash = GIT_BASH_CANDIDATES.find((candidate) => exists(candidate));
    if (gitBash) return gitBash;
    const pwsh = POWERSHELL_CANDIDATES.find((candidate) => exists(candidate));
    if (pwsh) return pwsh;
    // powershell.exe ships with every Windows and resolves via PATH.
    return 'powershell.exe';
  }
  return '/bin/bash';
}

function detectShell(): string {
  return detectShellWith(process.platform, existsSync, process.env);
}

function isZsh(shell: string): boolean {
  return shell.includes('zsh');
}

export function isPowerShell(shell: string): boolean {
  return /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(shell.trim());
}

/** PowerShell single-quoting: only ' needs doubling. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function rcFileFor(shell: string): string {
  // $HOME first (POSIX convention, also overridable in tests), os.homedir()
  // as the Windows fallback (USERPROFILE), tmpdir as the last resort.
  const home = process.env.HOME?.trim() || homedir() || tmpdir();
  return isZsh(shell) ? path.join(home, '.zshrc') : path.join(home, '.bashrc');
}

/**
 * Builds the script that captures the user's interactive shell state
 * (functions, shell options, aliases) into a re-sourceable snapshot file.
 */
function snapshotScript(shell: string, snapshotPath: string, rcFile: string, rcExists: boolean): string {
  const zsh = isZsh(shell);
  const userContent = rcExists
    ? zsh
      ? `
        echo "# Functions" >> "$SNAPSHOT_FILE"
        typeset -f > /dev/null 2>&1
        typeset +f | grep -vE '^_[^_]' | while read func; do
          typeset -f "$func" >> "$SNAPSHOT_FILE"
        done
        echo "# Shell Options" >> "$SNAPSHOT_FILE"
        setopt | sed 's/^/setopt /' | head -n 1000 >> "$SNAPSHOT_FILE"
      `
      : `
        echo "# Functions" >> "$SNAPSHOT_FILE"
        declare -f > /dev/null 2>&1
        declare -F | cut -d' ' -f3 | grep -vE '^_[^_]' | while read func; do
          declare -f "$func" >> "$SNAPSHOT_FILE"
        done
        echo "# Shell Options" >> "$SNAPSHOT_FILE"
        shopt -p | head -n 1000 >> "$SNAPSHOT_FILE"
        set -o | grep "on" | awk '{print "set -o " $1}' | head -n 1000 >> "$SNAPSHOT_FILE"
        echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"
      `
    : zsh
      ? ''
      : 'echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"';

  return `SNAPSHOT_FILE=${shellQuote(toPosixPath(snapshotPath))}
    ${rcExists ? `source ${shellQuote(toPosixPath(rcFile))} < /dev/null` : '# No user config file to source'}

    echo "# Snapshot file" >| "$SNAPSHOT_FILE"

    # Unset aliases so function definitions do not capture stale ones
    echo "unalias -a 2>/dev/null || true" >> "$SNAPSHOT_FILE"

    ${userContent}

    echo "# Aliases" >> "$SNAPSHOT_FILE"
    alias | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000 >> "$SNAPSHOT_FILE"

    if [ ! -f "$SNAPSHOT_FILE" ]; then
      echo "Error: Snapshot file was not created at $SNAPSHOT_FILE" >&2
      exit 1
    fi`;
}

/**
 * Creates the shell environment snapshot once per session by loading the
 * user's shell configuration. Returns the snapshot path, or undefined when
 * creation fails (callers then fall back to a login shell per command).
 */
async function createSnapshot(shell: string): Promise<string | undefined> {
  const snapshotsDir = path.join(tmpdir(), 'transcode-shell-snapshots');
  const snapshotPath = path.join(
    snapshotsDir,
    `snapshot-${process.pid}-${Date.now().toString(36)}.sh`,
  );

  let rcExists = false;
  const rcFile = rcFileFor(shell);
  try {
    await fs.access(rcFile);
    rcExists = true;
  } catch {
    rcExists = false;
  }

  try {
    await fs.mkdir(snapshotsDir, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        shell,
        ['-l', '-c', snapshotScript(shell, snapshotPath, rcFile, rcExists)],
        {
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, SHELL: shell, GIT_EDITOR: 'true', TRANSCODE: '1' },
        },
      );
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Snapshot creation timed out'));
      }, SNAPSHOT_TIMEOUT_MS);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Snapshot shell exited with code ${code}`));
      });
    });
    const stat = await fs.stat(snapshotPath);
    if (stat.size === 0) return undefined;
    return snapshotPath;
  } catch {
    return undefined;
  }
}

function getSnapshot(session: ToolSession, shell: string): Promise<string | undefined> {
  if (!session.shellSnapshot) {
    session.shellSnapshot = createSnapshot(shell).catch(() => undefined);
  }
  return session.shellSnapshot;
}

/**
 * Resolves the directory to spawn in, recovering to the workspace root when
 * the persisted cwd no longer exists (e.g. deleted by a previous command).
 */
async function resolveSpawnCwd(session: ToolSession): Promise<string> {
  try {
    await fs.realpath(session.cwd);
    return session.cwd;
  } catch {
    try {
      await fs.realpath(session.rootCwd);
      session.cwd = session.rootCwd;
      return session.rootCwd;
    } catch {
      throw new Error(
        `Working directory "${session.cwd}" no longer exists. Restart transcode from an existing directory.`,
      );
    }
  }
}

/**
 * Wraps the user command so the snapshot is sourced, extended globs are
 * disabled (security), and the physical cwd is captured even when the
 * command fails. PowerShell runs an analogous wrapper: Invoke-Expression
 * instead of eval, Out-File instead of pwd -P >|, no snapshot (NoProfile).
 */
export function buildWrappedCommand(
  command: string,
  shell: string,
  snapshotPath: string | undefined,
  cwdFilePath: string,
): string {
  if (isPowerShell(shell)) {
    return [
      `Invoke-Expression ${psQuote(command)}`,
      '$__transcode_rc = if ($?) { 0 } else { 1 }',
      `try { (Get-Location).ProviderPath | Out-File -FilePath ${psQuote(cwdFilePath)} -Encoding ascii } catch {}`,
      'exit $__transcode_rc',
    ].join('\n');
  }

  const parts: string[] = [];
  if (snapshotPath) {
    parts.push(`source ${shellQuote(toPosixPath(snapshotPath))} 2>/dev/null || true`);
  }
  parts.push(
    isZsh(shell)
      ? 'setopt NO_EXTENDED_GLOB 2>/dev/null || true'
      : 'shopt -u extglob 2>/dev/null || true',
  );
  parts.push(`eval ${shellQuote(command)}`);
  parts.push('__transcode_rc=$?');
  parts.push(`pwd -P >| ${shellQuote(toPosixPath(cwdFilePath))}`);
  parts.push('exit $__transcode_rc');
  return parts.join('\n');
}

/** Windows kills the tree via taskkill; POSIX uses the process-group kill. */
export function killTreeCommand(
  pid: number,
  platform: NodeJS.Platform,
): { file: string; args: string[] } | null {
  if (platform !== 'win32') return null;
  return { file: 'taskkill', args: ['/pid', String(pid), '/T', '/F'] };
}

/** Spawn argv for the configured shell (testable). */
export function shellSpawnArgs(
  shell: string,
  snapshotPath: string | undefined,
  wrapped: string,
): string[] {
  if (isPowerShell(shell)) {
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrapped];
  }
  return snapshotPath ? ['-c', wrapped] : ['-l', '-c', wrapped];
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  const tree = killTreeCommand(pid, process.platform);
  if (tree) {
    spawn(tree.file, tree.args, { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Process (group) already gone.
  }
}

export function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const bashOutputTool: AgentTool = {
  name: 'bash_output',
  description:
    'Read output of background bash tasks (started with bash run_in_background). ' +
    'Without task_id, lists all background tasks with running/exited status. ' +
    'With wait=true, blocks up to 5s for the task to finish first.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    task_id: z.string().nullable().optional().describe('Background task id (bg-N)'),
    wait: z.boolean().nullable().optional().describe('Wait up to 5s for the task to exit'),
  }),
  title: (input) => `bg output: ${String(input.task_id ?? 'list')}`,
  async execute(input, ctx) {
    const tasks = ctx.session.bgTasks;

    if (!input.task_id) {
      if (tasks.size === 0) return 'No background tasks.';
      return [...tasks.values()]
        .map(
          (task) =>
            `${task.id} ${processAlive(task.pid) ? 'running' : 'exited'} — ${task.command.slice(0, 80)}`,
        )
        .join('\n');
    }

    const id = String(input.task_id);
    const task = tasks.get(id);
    if (!task) {
      throw new Error(`Unknown task_id ${id}. Known: ${[...tasks.keys()].join(', ') || '(none)'}`);
    }

    if (input.wait === true) {
      const deadline = Date.now() + 5_000;
      while (processAlive(task.pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    const log = await fs.readFile(task.logPath, 'utf8').catch(() => '');
    const lines = log.split('\n');
    const tail = lines.slice(-200).join('\n');
    const exited = !processAlive(task.pid);
    if (exited) {
      // The exit summary is being handed to the model IN this turn: a
      // pending monitor registration's wake injection would only echo a
      // result the model just read — consume it. The exit record itself
      // is NOT written here (bash_output is a read path; the close hook
      // or the monitor tick owns the first-and-only fire).
      consumeMonitor(ctx.session, id);
    }
    return `${exited ? 'exited' : 'running'} ${task.id} (pid ${task.pid})\n${tail || '(no output yet)'}`;
  },
};

export const bashTool: AgentTool = {
  name: 'bash',
  description:
    'Run a shell command in the workspace using the user shell. The working directory persists ' +
    'between calls. Returns stdout, stderr and the exit code.\n' +
    'IMPORTANT: Avoid using this tool for `find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk` or ' +
    '`echo` unless explicitly instructed or you have verified a dedicated tool cannot do it:\n' +
    '- Find files: Use glob (NOT find or ls)\n' +
    '- Search content: Use the grep tool (NOT bash grep/rg)\n' +
    '- Read files: Use read_file (NOT cat/head/tail); it caps lines and paginates with offset/limit\n' +
    '- Edit files: Use edit_file (NOT sed/awk)\n' +
    '- Write files: Use write_file (NOT echo > or cat <<EOF)\n' +
    'Dedicated tools are capped, paginated and easier to review.\n' +
    '- Never repeat an identical command; if the result was not useful, refine it or switch tools.\n' +
    '- Independent commands: make separate bash calls in one message instead of one long && chain.\n' +
    '- Prefer absolute paths over cd; keep one working directory per task.',
  kind: 'execute',
  isMutating: true,
  isReadOnly: (input) => isReadOnlyCommand(String(input.command ?? '')),
  schema: z.object({
    command: z.string().describe('Shell command to run'),
    timeout_ms: z.number().int().min(1000).max(600_000).nullable().optional().describe('Timeout in ms'),
    description: z.string().nullable().optional().describe('Short description of what the command does'),
    run_in_background: z
      .boolean()
      .nullable()
      .optional()
      .describe('Run detached; returns a task id immediately. Read output later via bash_output'),
  }),
  title: (input) => {
    const command = String(input.command ?? '');
    return `terminal: ${command.length > 80 ? `${command.slice(0, 80)}...` : command}`;
  },
  async execute(input, ctx) {
    const command = String(input.command);
    const timeoutMs = Number(input.timeout_ms ?? DEFAULT_TIMEOUT_MS);
    if (ctx.signal?.aborted) return 'Command cancelled before it started.';

    // A non-read-only command may mutate files it never declares: run the
    // git dirty-area baseline first (the turn's first mutating action).
    if (!isReadOnlyCommand(command)) {
      await ctx.snapshot?.ensureGitBaseline();
      ctx.snapshot?.noteExternal('bash');
    }

    const session = ctx.session;
    const shell = detectShell();
    const snapshotPath = isPowerShell(shell)
      ? undefined
      : await getSnapshot(session, shell);
    const cwd = await resolveSpawnCwd(session);
    const cwdFilePath = path.join(
      tmpdir(),
      `transcode-${process.pid}-${cwdFileCounter++}-cwd`,
    );
    const wrapped = buildWrappedCommand(command, shell, snapshotPath, cwdFilePath);

    // Background mode: spawn detached with output to a log file, return now.
    if (input.run_in_background === true) {
      const id = `bg-${session.bgTasks.size + 1}`;
      const logPath = path.join(
        tmpdir(),
        `transcode-bg-${process.pid}-${session.bgTasks.size + 1}.log`,
      );
      const log = await fs.open(logPath, 'w');
      const child = spawn(shell, shellSpawnArgs(shell, snapshotPath, wrapped), {
        cwd,
        env: { ...process.env, SHELL: shell, GIT_EDITOR: 'true', TRANSCODE: '1' },
        stdio: ['ignore', log.fd, log.fd],
        detached: true,
        windowsHide: true,
      });
      session.bgTasks.set(id, {
        id,
        pid: child.pid ?? -1,
        logPath,
        command,
        startedAt: Date.now(),
      });
      child.on('close', (code) => {
        void fs.appendFile(logPath, `\n[exit] code=${code ?? 'null'}\n`).catch(() => {});
        // The monitor's event source: dedup-guarded, so the close hook and
        // the monitor tool's poll backstop can both fire safely (Task
        // bg-monitor: one fire per task — see recordBgExit).
        recordBgExit(session, id, code ?? null);
        try {
          const newCwd = fromPosixPath(readFileSync(cwdFilePath, 'utf8').trim());
          if (newCwd) session.cwd = newCwd;
          unlinkSync(cwdFilePath);
        } catch {
          // best effort
        }
        void log.close().catch(() => {});
      });
      child.unref();
      return (
        `Background task ${id} started (pid ${child.pid}). ` +
        `Read its output with bash_output using task_id "${id}" (wait: true to block briefly).`
      );
    }

    return await new Promise<string>((resolve) => {
      const child = spawn(shell, shellSpawnArgs(shell, snapshotPath, wrapped), {
        cwd,
        env: { ...process.env, SHELL: shell, GIT_EDITOR: 'true', TRANSCODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let killedForTimeout = false;

      // Live progress (UI mirror only): combined arrival-order tail,
      // normalized to terminal \r semantics, throttled to 150ms; the
      // emitter dies on close so no event lands after the result.
      let combined = '';
      const progress = ctx.emit
        ? createProgressEmitter((tail) => ctx.emit!({ type: 'tool_progress', name: 'bash', tail }))
        : undefined;
      const pushProgress = (chunk: Buffer) => {
        if (!progress) return;
        combined = (combined + chunk.toString('utf8')).slice(-2000);
        progress.push(normalizeTail(combined));
      };

      const killTimer = setTimeout(() => {
        killedForTimeout = true;
        killProcessGroup(child.pid, 'SIGTERM');
        setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 2000).unref();
      }, timeoutMs);

      const onAbort = () => {
        killProcessGroup(child.pid, 'SIGTERM');
        setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 2000).unref();
      };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_BASH_OUTPUT * 3) stdout += chunk.toString('utf8');
        pushProgress(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_BASH_OUTPUT * 3) stderr += chunk.toString('utf8');
        pushProgress(chunk);
      });

      child.on('error', (error) => {
        progress?.cancel();
        clearTimeout(killTimer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve(`Failed to start command: ${error.message}`);
      });

      child.on('close', (code, signal) => {
        progress?.cancel();
        clearTimeout(killTimer);
        ctx.signal?.removeEventListener('abort', onAbort);

        // Sync read so callers awaiting execute() see the updated cwd immediately.
        try {
          const newCwd = fromPosixPath(readFileSync(cwdFilePath, 'utf8').trim());
          if (newCwd) session.cwd = newCwd;
        } catch {
          // Command exited before pwd ran (e.g. `exit`); keep the previous cwd.
        }
        try {
          unlinkSync(cwdFilePath);
        } catch {
          // Best effort cleanup only.
        }

        const parts: string[] = [];
        if (stdout.trim()) parts.push(truncateMiddle(stdout.trimEnd()));
        if (stderr.trim()) parts.push(`[stderr]\n${truncateMiddle(stderr.trimEnd())}`);
        parts.push(
          killedForTimeout
            ? `[exit] timed out after ${timeoutMs}ms`
            : `[exit] code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}`,
        );
        resolve(parts.join('\n\n'));
      });
    });
  },
};
