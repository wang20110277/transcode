/**
 * CLI for managing MCP server config: `transcode mcp add|remove|list`.
 * User scope writes ~/.transcode.json via loadConfig/saveConfig (same
 * mechanism as autoUpdate); project scope writes .transcode/mcp.json as a
 * whole file. Every write goes through normalizeFileMcpServers first —
 * problems mean no disk change (spec: 校验入口唯一).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig } from '../config.js';
import { loadMcpSources, normalizeFileMcpServers, type McpServerSpec } from './config.js';

export interface McpCliResult {
  output: string;
  exitCode: 0 | 1 | 2;
  toStderr?: boolean;
}

export const MCP_USAGE = `Usage: transcode mcp <subcommand>

Subcommands:
  transcode mcp add <名> -- <命令> [参数...] [--env K=V]... [--scope user|project]
                            添加 stdio 服务器;-- 之后的 token 原样作为命令与参数
  transcode mcp add <名> --url <地址> [--header K=V]... [--timeout ms] [--scope user|project]
                            添加 streamable HTTP 服务器
  transcode mcp remove <名> [--scope user|project]
                            删除(--scope 默认 user)
  transcode mcp list
                            列出 user/project 两处配置(不连接,活状态在 REPL /mcp)

说明:
  --env/--header 可重复;--scope 默认 user(user=~/.transcode.json,project=.transcode/mcp.json);
  不用 -- 时,命令词之后的 token 全部原样作为参数(--env/--header 等要放在命令词之前);
  同名合并优先级 ACP > 项目 > 用户;配置改动在下次会话启动时连接。

Examples:
  transcode mcp add codegraph -- codegraph serve --mcp
  transcode mcp add internal --url http://intranet:8080/mcp --header "Authorization=Bearer x"
  transcode mcp remove internal --scope project
  transcode mcp list
`;

const usage = (text?: string): McpCliResult => ({
  output: text ? `${text}\n\n${MCP_USAGE}` : MCP_USAGE,
  exitCode: 2,
  toStderr: true,
});

const fail = (output: string): McpCliResult => ({ output, exitCode: 1, toStderr: true });

interface AddFlags {
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  scope?: 'user' | 'project';
  timeout?: number;
}

/** `K=V` → [K, V];值里允许再出现 =,第一个 = 分隔。 */
const parseKv = (token: string): [string, string] | undefined => {
  const eq = token.indexOf('=');
  return eq > 0 ? [token.slice(0, eq), token.slice(eq + 1)] : undefined;
};

const addKv = (map: Record<string, string> | undefined, token: string): Record<string, string> | undefined => {
  const kv = parseKv(token);
  if (!kv) return map;
  return { ...(map ?? {}), [kv[0]]: kv[1] };
};

/** Consumes one `--flag value` pair at tokens[i]; returns the next index or an error. */
function parseOneFlag(tokens: string[], i: number, flags: AddFlags): number | string {
  const flag = tokens[i]!;
  const value = tokens[i + 1];
  if (value === undefined) return `${flag} 缺值`;
  switch (flag) {
    case '--url':
      flags.url = value;
      break;
    case '--header': {
      const updated = addKv(flags.headers, value);
      if (!updated) return '--header 需要 K=V(如 Authorization=Bearer x)';
      flags.headers = updated;
      break;
    }
    case '--env': {
      const updated = addKv(flags.env, value);
      if (!updated) return '--env 需要 K=V(如 API_KEY=xxx)';
      flags.env = updated;
      break;
    }
    case '--scope':
      if (value !== 'user' && value !== 'project') return '--scope 只接受 user|project';
      flags.scope = value;
      break;
    case '--timeout': {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return '--timeout 需要正整数毫秒';
      flags.timeout = n;
      break;
    }
    default:
      return `未知选项:${flag}`;
  }
  return i + 2;
}

function parseAdd(rest: string[]): { name?: string; flags: AddFlags; cmd?: string[]; error?: string } {
  const [name, ...tokens] = rest;
  if (!name || name.startsWith('-')) return { flags: {}, error: name ? `意外 token:${name}` : '缺少服务器名' };
  const flags: AddFlags = {};
  const sep = tokens.indexOf('--');
  if (sep !== -1) {
    let i = 0;
    const before = tokens.slice(0, sep);
    while (i < before.length) {
      if (!before[i]!.startsWith('-')) return { flags: {}, error: `意外 token:${before[i]}(-- 之前只允许选项)` };
      const next = parseOneFlag(before, i, flags);
      if (typeof next === 'string') return { flags: {}, error: next };
      i = next;
    }
    return { name, flags, cmd: tokens.slice(sep + 1) };
  }
  // No separator: flags are interleaved before the command word; everything
  // from the first non-flag token on is command + args, verbatim.
  let i = 0;
  while (i < tokens.length && tokens[i]!.startsWith('-')) {
    const next = parseOneFlag(tokens, i, flags);
    if (typeof next === 'string') return { flags: {}, error: next };
    i = next;
  }
  return { name, flags, cmd: tokens.slice(i) };
}

const projectFile = (cwd: string): string => path.join(cwd, '.transcode', 'mcp.json');

function readProjectRecord(cwd: string): { record: Record<string, unknown>; exists: boolean } {
  const file = projectFile(cwd);
  if (!existsSync(file)) return { record: {}, exists: false };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return { record: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}, exists: true };
  } catch {
    throw new Error(`无法解析 ${file}:JSON 损坏,请手工修复后重试`);
  }
}

function writeProjectRecord(cwd: string, record: Record<string, unknown>): void {
  const file = projectFile(cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
}

async function addServer(rest: string[], opts: { cwd?: string }): Promise<McpCliResult> {
  const parsed = parseAdd(rest);
  if (parsed.error || !parsed.name) return usage(`transcode mcp add: ${parsed.error ?? '缺少服务器名'}`);
  const { name, flags, cmd } = parsed;
  if (flags.url && cmd !== undefined && cmd.length > 0) {
    return usage('transcode mcp add: --url 与命令参数互斥,二选一');
  }
  const scope = flags.scope ?? 'user';
  let spec: Record<string, unknown>;
  if (flags.url) {
    spec = {
      url: flags.url,
      ...(flags.headers ? { headers: flags.headers } : {}),
      ...(flags.timeout !== undefined ? { timeout: flags.timeout } : {}),
    };
  } else {
    if (!cmd || cmd.length === 0) return usage('transcode mcp add: 缺少命令(用 -- 分隔,或用 --url)');
    const [command, ...args] = cmd;
    spec = {
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(flags.env ? { env: flags.env } : {}),
      ...(flags.timeout !== undefined ? { timeout: flags.timeout } : {}),
    };
  }
  const record: Record<string, unknown> = { [name]: spec };
  const { problems } = normalizeFileMcpServers(record, scope);
  if (problems.length > 0) return fail(problems.join('\n'));
  try {
    if (scope === 'user') {
      const config = loadConfig();
      config.mcpServers = { ...(config.mcpServers ?? {}), ...record };
      saveConfig(config);
    } else {
      const { record: existing } = readProjectRecord(opts.cwd ?? process.cwd());
      writeProjectRecord(opts.cwd ?? process.cwd(), { ...existing, ...record });
    }
  } catch (error) {
    return fail((error as Error).message);
  }
  return {
    output:
      `已添加 ${name}(${scope === 'user' ? '~/.transcode.json' : '.transcode/mcp.json'})。` +
      '配置改动在下次会话启动时连接生效;transcode mcp list 查看。',
    exitCode: 0,
  };
}

async function removeServer(rest: string[], opts: { cwd?: string }): Promise<McpCliResult> {
  const [name, ...tokens] = rest;
  if (!name || name.startsWith('-')) return usage(name ? `意外 token:${name}` : '缺少服务器名');
  const flags: AddFlags = {};
  let i = 0;
  while (i < tokens.length) {
    if (!tokens[i]!.startsWith('-')) return usage(`意外 token:${tokens[i]}`);
    const next = parseOneFlag(tokens, i, flags);
    if (typeof next === 'string') return usage(`transcode mcp remove: ${next}`);
    i = next;
  }
  const scope = flags.scope ?? 'user';
  const cwd = opts.cwd ?? process.cwd();
  try {
    if (scope === 'user') {
      const config = loadConfig();
      // Own-property checks: names like `toString` are on the prototype chain,
      // and `name in obj` would report a hit that then deletes nothing.
      if (!Object.hasOwn((config.mcpServers ?? {}) as Record<string, unknown>, name)) {
        const { record: project, exists } = readProjectRecord(cwd);
        if (Object.hasOwn(project, name)) {
          return fail(`"${name}" 在项目配置(.transcode/mcp.json)而不在 user 配置;用 --scope project 删除。`);
        }
        return fail(`"${name}" 不在 user 配置里。transcode mcp list 查看现有条目。`);
      }
      const { [name]: _removed, ...restServers } = config.mcpServers as Record<string, unknown>;
      config.mcpServers = restServers;
      saveConfig(config);
    } else {
      const { record, exists } = readProjectRecord(cwd);
      if (!exists || !Object.hasOwn(record, name)) {
        if (Object.hasOwn((loadConfig().mcpServers ?? {}) as Record<string, unknown>, name)) {
          return fail(`"${name}" 在 user 配置(~/.transcode.json)而不在项目配置;用 --scope user(或不带 --scope)删除。`);
        }
        return fail(`"${name}" 不在项目配置里。transcode mcp list 查看现有条目。`);
      }
      delete record[name];
      writeProjectRecord(cwd, record);
    }
  } catch (error) {
    return fail((error as Error).message);
  }
  return { output: `已删除 ${name}(${scope === 'user' ? '~/.transcode.json' : '.transcode/mcp.json'})。`, exitCode: 0 };
}

const describeSpec = (spec: McpServerSpec): string =>
  spec.transport === 'stdio'
    ? `${spec.name} · stdio · ${[spec.command, ...(spec.args ?? [])].join(' ')}`
    : `${spec.name} · http · ${spec.url}`;

async function listServers(opts: { cwd?: string }): Promise<McpCliResult> {
  const { user, project, problems } = await loadMcpSources(opts.cwd ?? process.cwd());
  const lines = [
    '用户级 (~/.transcode.json):',
    ...(user.length > 0 ? user.map(describeSpec) : ['  (无)']),
    '',
    '项目级 (.transcode/mcp.json):',
    ...(project.length > 0 ? project.map(describeSpec) : ['  (无)']),
  ];
  if (problems.length > 0) lines.push('', '问题:', ...problems.map((item) => `  ${item}`));
  lines.push('', '同名合并:ACP > 项目 > 用户;活状态在 REPL 里 /mcp;配置改动在下次会话启动时连接。');
  return { output: lines.join('\n'), exitCode: 0 };
}

export async function runMcpCommand(args: string[], opts: { cwd?: string } = {}): Promise<McpCliResult> {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') return { output: MCP_USAGE, exitCode: 0 };
  if (sub === 'add') return addServer(rest, opts);
  if (sub === 'remove') return removeServer(rest, opts);
  if (sub === 'list') return listServers(opts);
  return usage(`Unknown mcp subcommand: ${sub}`);
}

/** Thin shell for runCli: prints to the right stream and sets the exit code. */
export async function runMcpCli(args: string[]): Promise<void> {
  const result = await runMcpCommand(args);
  const stream = result.toStderr ? process.stderr : process.stdout;
  stream.write(`${result.output}\n`);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}
