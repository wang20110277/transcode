/**
 * Remote tool routing (V1.5: multi-server Remote SSH).
 *
 * When remote sessions are active, these implementations replace the local
 * execution of the core tools: bash, bash_output, read_file, write_file,
 * edit_file, glob, grep. The model keeps the same tool names and schemas —
 * only the execution environment changes.
 *
 * Multi-server: every tool accepts an optional `target` (a connected server
 * id). Without it, the call executes on the PRIMARY session. The manager
 * throws a model-readable error for unknown targets, so the model can
 * self-correct (it sees the connected ids in the system prompt).
 *
 * Permission policy per server (enforced HERE, not by prompt):
 * - read-only:     mutating tools are refused outright on that server
 * - confirm-write: mutating tools fall through to the normal permission gate
 * - auto:          no extra gate beyond the session's own permission mode
 *
 * Remote path semantics: relative paths resolve against that session's
 * working directory (movable via remote `cd` — same UX as the local shell).
 */
import path from 'node:path';
import { z } from 'zod';
import type { AgentTool, ToolContext } from '../agent/tools/types.js';
import { lineDiff } from '../agent/tools/diff.js';
import {
  MAX_GLOB_FILES,
  MAX_GREP_MATCHES,
  MAX_LINE_LENGTH,
  MAX_READ_BYTES,
  truncate,
  truncateMiddle,
} from '../agent/tools/fs-utils.js';
import { getRemoteManager } from './manager.js';
import { sshQuote, type SshConnection } from './ssh.js';

/** The optional multi-server target field, shared by every remote tool schema. */
const targetField = z
  .string()
  .nullable()
  .optional()
  .describe(
    'Connected remote server id to run on (see Environment for connected ids). ' +
      'Omit for the primary session.',
  );

/** Resolves a remote path against the session cwd (no workspace-escape guard:
 * the remote server IS the workspace). */
function resolveRemotePath(conn: SshConnection, inputPath: string): string {
  const raw = String(inputPath || '.');
  if (raw.startsWith('~')) {
    // ~ and ~/... resolve against the remote HOME (cached at connect).
    const home = conn.workingDirectory && conn.workingDirectory !== '.'
      ? conn.workingDirectory
      : undefined;
    if (raw === '~') return home ?? '.';
    return home ? `${home}${raw.slice(1)}` : raw;
  }
  if (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return raw;
  const base = conn.workingDirectory ?? '.';
  return base === '.' ? path.posix.normalize(raw) : path.posix.join(base, raw);
}

/** Per-session read-state key: the same path on two servers is two files. */
function readKey(conn: SshConnection, remotePath: string): string {
  return `remote:${conn.id}:${remotePath}`;
}

function markRemoteRead(ctx: ToolContext, conn: SshConnection, remotePath: string): void {
  ctx.session.readFileState.add(readKey(conn, remotePath));
}

function requireRemoteRead(ctx: ToolContext, conn: SshConnection, remotePath: string): void {
  if (!ctx.session.readFileState.has(readKey(conn, remotePath))) {
    throw new Error(
      `远程文件尚未读取: [${conn.id}] ${remotePath}。先用 read_file 读取,再编辑或覆写。`,
    );
  }
}

/** Enforces the per-server permission policy. Throws for read-only servers;
 * everything else falls through to the loop's normal permission gate. */
function enforcePermission(conn: SshConnection, toolName: string): void {
  if (conn.permission === 'read-only') {
    throw new Error(
      `服务器 "${conn.id}" 的权限策略是 read-only,拒绝执行修改类操作 (${toolName})。` +
        `如需放开:/remote edit ${conn.id} permission confirm-write 后重新连接。`,
    );
  }
}

/** Resolves the target session for a tool call (throws a model-readable
 * error for unknown targets; null only when no session is active at all). */
function targetConn(ctx: ToolContext, input: Record<string, unknown>): {
  connection: SshConnection;
  primary: boolean;
} {
  const manager = getRemoteManager();
  const target = input.target ? String(input.target) : undefined;
  const resolved = manager.resolveTarget(target);
  if (!resolved) throw new Error('没有活跃的远程会话。');
  return { connection: resolved.connection, primary: !target || target === manager.sessionIds[0] };
}

// ---------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------

/** Shared title prefix: every remote tool title carries the target id so the
 * transcript shows WHICH server each call hit (e.g. `remote[aliyun] read: …`).
 * The primary session shows its id too — ambiguity is worse than repetition. */
function remoteTitle(input: Record<string, unknown>, action: string, subject: string): string {
  const manager = getRemoteManager();
  const target = input.target ? String(input.target) : manager.sessionIds[0] ?? '?';
  return `remote[${target}] ${action}: ${subject}`;
}

export const remoteBashTool: AgentTool = {
  name: 'bash',
  description:
    'Run a shell command on a REMOTE server (SSH session active). The remote working ' +
    'directory persists between calls. Returns stdout, stderr and the exit code.\n' +
    'Avoid find/grep/cat/head/tail/sed/echo when a dedicated tool can do it: ' +
    'glob/grep/read_file/edit_file/write_file all operate on the remote server too.\n' +
    'Multi-server: pass target to address a specific connected server; omit for the primary.',
  kind: 'execute',
  isMutating: true,
  schema: z.object({
    command: z.string().describe('Shell command to run on the remote server'),
    timeout_ms: z.number().int().min(1000).max(600_000).nullable().optional().describe('Timeout in ms'),
    description: z.string().nullable().optional().describe('Short description'),
    target: targetField,
  }),
  title: (input) => {
    const command = String(input.command ?? '');
    const shown = command.length > 80 ? `${command.slice(0, 80)}...` : command;
    return remoteTitle(input, 'bash', shown);
  },
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    enforcePermission(conn, 'bash');
    const command = String(input.command);
    const timeoutMs = Number(input.timeout_ms ?? 120_000);
    if (ctx.signal?.aborted) return 'Command cancelled before it started.';

    const result = await conn.exec(command, { timeoutMs });

    const parts: string[] = [];
    if (result.stdout.trim()) parts.push(truncateMiddle(result.stdout.trimEnd()));
    if (result.stderr.trim()) parts.push(`[stderr]\n${truncateMiddle(result.stderr.trimEnd())}`);
    parts.push(
      result.timedOut
        ? `[exit] timed out after ${timeoutMs}ms`
        : `[exit] code=${result.code ?? 'null'}${result.signal ? ` signal=${result.signal}` : ''}`,
    );
    return parts.join('\n\n');
  },
};

export const remoteBashOutputTool: AgentTool = {
  name: 'bash_output',
  description:
    'Remote sessions run commands synchronously; there are no background tasks. ' +
    'Use bash with a longer timeout_ms instead, or nohup on the server.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    task_id: z.string().nullable().optional().describe('Unused in remote mode'),
    wait: z.boolean().nullable().optional().describe('Unused in remote mode'),
    target: targetField,
  }),
  title: () => 'bg output: (remote)',
  async execute() {
    return (
      '远程模式下命令同步执行,没有本地后台任务。长任务建议:\n' +
      '1. bash 加大 timeout_ms(最大 600000)\n' +
      '2. 服务器端 nohup <cmd> > /tmp/task.log 2>&1 & 然后用 bash 查看 /tmp/task.log'
    );
  },
};

// ---------------------------------------------------------------------------
// read_file / write_file / edit_file
// ---------------------------------------------------------------------------

export const remoteReadFileTool: AgentTool = {
  name: 'read_file',
  description:
    'Read a UTF-8 text file on a REMOTE server. Returns line-numbered content. ' +
    'Use offset (1-based line) and limit to read large files in chunks.',
  kind: 'read',
  isMutating: false,
  schema: z.object({
    path: z.string().describe('File path on the remote server (absolute, or relative to the remote cwd)'),
    offset: z.number().int().min(1).nullable().optional().describe('First line to read (1-based)'),
    limit: z.number().int().min(1).max(5000).nullable().optional().describe('Maximum number of lines'),
    target: targetField,
  }),
  title: (input) => remoteTitle(input, 'read', String(input.path ?? '')),
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    const remotePath = resolveRemotePath(conn, String(input.path));
    const stat = await conn.stat(remotePath);
    if (!stat) throw new Error(`远程文件不存在: [${conn.id}] ${remotePath}`);
    if (!stat.isFile) throw new Error(`不是文件: [${conn.id}] ${remotePath}`);
    if (stat.size > 5_000_000) {
      throw new Error(
        `文件 ${stat.size} 字节,超过 5MB 读取上限。用 grep 或 bash(head/tail)查看。`,
      );
    }
    if (stat.size > MAX_READ_BYTES && !input.offset && !input.limit) {
      throw new Error(`文件 ${stat.size} 字节。请传 offset/limit 分块读取。`);
    }

    const content = await conn.readFile(remotePath);
    markRemoteRead(ctx, conn, remotePath);

    const lines = content.split('\n');
    const offset = Math.max(1, Number(input.offset ?? 1));
    const limit = Math.min(Number(input.limit ?? 2000), 5000);
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    const numbered = selected
      .map((line, index) => {
        const clipped =
          line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}... [line truncated]` : line;
        return `${String(offset + index).padStart(6)}\t${clipped}`;
      })
      .join('\n');
    const more = offset - 1 + selected.length < lines.length;
    return truncate(numbered + (more ? `\n... (${lines.length} lines total)` : ''), MAX_READ_BYTES);
  },
};

export const remoteWriteFileTool: AgentTool = {
  name: 'write_file',
  description:
    'Create or overwrite a file on a REMOTE server with the given content. ' +
    'Existing files must be read with read_file first. ' +
    'Prefer edit_file for existing files so unrelated content is preserved.',
  kind: 'edit',
  isMutating: true,
  schema: z.object({
    path: z.string().describe('File path on the remote server'),
    content: z.string().describe('Full file content to write'),
    target: targetField,
  }),
  title: (input) => remoteTitle(input, 'write', String(input.path ?? '')),
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    enforcePermission(conn, 'write_file');
    const remotePath = resolveRemotePath(conn, String(input.path));
    const stat = await conn.stat(remotePath);
    if (stat) requireRemoteRead(ctx, conn, remotePath);

    const content = String(input.content);
    const parent = path.posix.dirname(remotePath);
    if (parent && parent !== '.' && parent !== '/') {
      await conn.mkdir(parent, true).catch(() => {});
    }
    let previous: string | null = null;
    if (stat) {
      previous = await conn.readFile(remotePath).catch(() => null);
    }
    await conn.writeFile(remotePath, content);
    markRemoteRead(ctx, conn, remotePath);

    const summary = `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to [${conn.id}] ${remotePath}`;
    if (previous !== null) {
      return { output: summary, diff: lineDiff(previous, content) || undefined };
    }
    const lines = content.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const shown = lines.slice(0, 20);
    const diffParts = shown.map((line) => `+${line}`);
    if (lines.length > 20) diffParts.push(`... (+${lines.length - 20} more lines)`);
    return {
      output: summary,
      diff: lines.length === 0 ? undefined : `@@ -0,0 +1,${lines.length} @@\n${diffParts.join('\n')}`,
    };
  },
};

export const remoteEditFileTool: AgentTool = {
  name: 'edit_file',
  description:
    'Replace an exact string in an existing REMOTE file. The old_string must appear exactly ' +
    'once unless replace_all is true. Read the file first to get exact text.',
  kind: 'edit',
  isMutating: true,
  schema: z.object({
    path: z.string().describe('File path on the remote server'),
    old_string: z.string().nullable().optional().describe('Exact text to replace (single-edit mode)'),
    new_string: z.string().nullable().optional().describe('Replacement text (single-edit mode)'),
    replace_all: z.boolean().nullable().optional().describe('Replace every occurrence'),
    edits: z
      .array(
        z.object({
          old_string: z.string().describe('Exact text to replace'),
          new_string: z.string().describe('Replacement text'),
          replace_all: z.boolean().nullable().optional().describe('Replace every occurrence'),
        }),
      )
      .nullable()
      .optional()
      .describe('Multiple edits applied in order (multi-edit mode; preferred for 2+ changes)'),
    target: targetField,
  }),
  title: (input) => remoteTitle(input, 'patch', String(input.path ?? '')),
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    enforcePermission(conn, 'edit_file');
    const remotePath = resolveRemotePath(conn, String(input.path));
    requireRemoteRead(ctx, conn, remotePath);

    const original = await conn.readFile(remotePath);
    const editList = Array.isArray(input.edits)
      ? (input.edits as Array<{ old_string: string; new_string: string; replace_all?: boolean }>)
      : [
          {
            old_string: String(input.old_string),
            new_string: String(input.new_string),
            replace_all: input.replace_all === true,
          },
        ];
    if (editList.length === 0) throw new Error('No edits given.');

    // Atomic multi-edit: validate everything in memory before writing.
    let updated = original;
    let replacedCount = 0;
    for (const edit of editList) {
      const oldString = String(edit.old_string);
      const newString = String(edit.new_string);
      if (oldString === newString) throw new Error('old_string and new_string are identical');
      const occurrences = oldString === '' ? 0 : updated.split(oldString).length - 1;
      if (occurrences === 0) {
        throw new Error('old_string was not found in the file. Read it again and use exact text.');
      }
      if (occurrences > 1 && edit.replace_all !== true) {
        throw new Error(
          `old_string appears ${occurrences} times. Pass replace_all=true or include more context.`,
        );
      }
      updated =
        edit.replace_all === true
          ? updated.split(oldString).join(newString)
          : updated.replace(oldString, () => newString);
      replacedCount += edit.replace_all === true ? occurrences : 1;
    }

    await conn.writeFile(remotePath, updated);
    return {
      output: `Replaced ${replacedCount} occurrence(s) in [${conn.id}] ${remotePath}`,
      diff: lineDiff(original, updated) || undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// glob / grep — implemented via remote find/grep -rn (no file walking over SFTP)
// ---------------------------------------------------------------------------

export const remoteGlobTool: AgentTool = {
  name: 'glob',
  description:
    'Find files on a REMOTE server by glob pattern (for example "**/*.ts" or "*.conf"). ' +
    'Returns paths relative to the remote search directory.',
  kind: 'search',
  isMutating: false,
  schema: z.object({
    pattern: z.string().describe('Glob pattern, matched against paths relative to the search dir'),
    path: z.string().nullable().optional().describe('Remote directory to search in (default: remote cwd)'),
    target: targetField,
  }),
  title: (input) => remoteTitle(input, 'search', String(input.pattern ?? '')),
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    const root = resolveRemotePath(conn, String(input.path ?? '.'));
    const pattern = String(input.pattern);

    // Translate the glob to find(1) primaries: **/*.ts → -name '*.ts' with a
    // recursive walk; a pattern without a slash matches the basename only.
    const base = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const namePattern = base.includes('/')
      ? base.split('/').pop()!
      : base;
    const escaped = namePattern.replace(/'/g, `'\\''`);

    const result = await conn.exec(
      `find ${sshQuote(root)} -type f -name '${escaped}' 2>/dev/null | head -n ${MAX_GLOB_FILES + 1}`,
      { timeoutMs: 30_000 },
    );
    const files = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    if (files.length === 0) return `No files matched ${pattern}`;
    const shown = files.slice(0, MAX_GLOB_FILES);
    return (
      shown.join('\n') +
      (files.length > MAX_GLOB_FILES ? `\n... (limited to ${MAX_GLOB_FILES} files)` : '')
    );
  },
};

export const remoteGrepTool: AgentTool = {
  name: 'grep',
  description:
    'Search file contents on a REMOTE server with a regular expression (grep -rnE). ' +
    'Returns path:line: text matches. Use include to restrict files by glob (for example "*.ts").',
  kind: 'search',
  isMutating: false,
  schema: z.object({
    pattern: z.string().describe('Regular expression to search for'),
    path: z.string().nullable().optional().describe('Remote directory or file to search (default: remote cwd)'),
    include: z.string().nullable().optional().describe('Glob that file paths must match (e.g. "*.ts")'),
    ignore_case: z.boolean().nullable().optional().describe('Case-insensitive search'),
    context: z.number().int().min(0).max(10).nullable().optional().describe('Show N context lines around each match'),
    target: targetField,
  }),
  title: (input) => remoteTitle(input, 'search', String(input.pattern ?? '')),
  async execute(input, ctx) {
    const { connection: conn } = targetConn(ctx, input);
    const target = resolveRemotePath(conn, String(input.path ?? '.'));
    const pattern = String(input.pattern);

    // Validate the regex locally first so a bad pattern fails fast with a
    // familiar message (grep -E uses POSIX ERE; most JS regexes translate).
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new Error(`Invalid regular expression: ${(error as Error).message}`);
    }

    const flags = input.ignore_case ? '-rniE' : '-rnE';
    const include = input.include ? String(input.include).replace(/'/g, `'\\''`) : '';
    const context = Number(input.context ?? 0);
    const contextArg = context > 0 ? ` -C ${context}` : '';
    const includeArg = include ? ` --include='${include}'` : '';

    const result = await conn.exec(
      `grep ${flags}${contextArg}${includeArg} ${sshQuote(pattern)} ${sshQuote(target)} 2>/dev/null | head -n ${MAX_GREP_MATCHES + 1}`,
      { timeoutMs: 30_000 },
    );
    const lines = result.stdout.split('\n').filter(Boolean);
    if (lines.length === 0) return `No matches for ${pattern}`;
    const shown = lines.slice(0, MAX_GREP_MATCHES).map((line) =>
      line.length > 500 ? `${line.slice(0, 500)}...` : line,
    );
    return (
      shown.join('\n') +
      (lines.length > MAX_GREP_MATCHES ? `\n... (limited to ${MAX_GREP_MATCHES} matches)` : '')
    );
  },
};

// ---------------------------------------------------------------------------
// Routing table
// ---------------------------------------------------------------------------

/** The tools replaced while a remote session is active, by name. */
export const REMOTE_TOOLS: Map<string, AgentTool> = new Map([
  [remoteBashTool.name, remoteBashTool],
  [remoteBashOutputTool.name, remoteBashOutputTool],
  [remoteReadFileTool.name, remoteReadFileTool],
  [remoteWriteFileTool.name, remoteWriteFileTool],
  [remoteEditFileTool.name, remoteEditFileTool],
  [remoteGlobTool.name, remoteGlobTool],
  [remoteGrepTool.name, remoteGrepTool],
]);

/** Returns the effective tool for a name: the remote variant when a remote
 * session is active and one exists, otherwise the original. */
export function routeTool(name: string, tools: AgentTool[]): AgentTool | undefined {
  const original = tools.find((tool) => tool.name === name);
  if (!getRemoteManager().active) return original;
  const remote = REMOTE_TOOLS.get(name);
  return remote ?? original;
}
