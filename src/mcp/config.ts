/**
 * MCP server configuration: normalize the three sources (~/.transcode.json,
 * project .transcode/mcp.json, ACP session params) into one spec shape, and
 * merge them by priority acp > project > user (whole-server override by
 * name). Bad entries are skipped with a problem line — never thrown.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { contextAncestors, gitRootOf } from '../agent/context-files.js';
import { loadConfig } from '../config.js';

export type McpSource = 'user' | 'project' | 'acp';

export type McpServerSpec =
  | { name: string; source: McpSource; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; timeout?: number }
  | { name: string; source: McpSource; transport: 'http'; url: string; headers?: Record<string, string>; timeout?: number };

/** Server and tool naming contract for the `mcp__` prefix rules. */
export const MCP_NAME_RE = /^[a-zA-Z0-9_-]+$/;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optStringMap = (value: unknown): Record<string, string> | undefined =>
  asRecord(value) && Object.values(asRecord(value)!).every((item) => typeof item === 'string')
    ? (value as Record<string, string>)
    : undefined;

const optStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? (value as string[])
    : undefined;

const optTimeout = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

export function normalizeFileMcpServers(
  raw: unknown,
  source: McpSource,
): { servers: McpServerSpec[]; problems: string[] } {
  const servers: McpServerSpec[] = [];
  const problems: string[] = [];
  const record = asRecord(raw);
  if (!record) {
    if (raw !== undefined && raw !== null) problems.push('mcpServers: 必须是对象');
    return { servers, problems };
  }
  for (const [name, entry] of Object.entries(record)) {
    normalizeOne(name, entry, source, servers, problems);
  }
  return { servers, problems };
}

export function normalizeAcpMcpServers(
  raw: unknown[],
): { servers: McpServerSpec[]; problems: string[] } {
  const servers: McpServerSpec[] = [];
  const problems: string[] = [];
  for (const entry of raw) {
    const name = asRecord(entry)?.name;
    if (typeof name !== 'string') {
      problems.push(`mcp server 元素缺 name,已跳过: ${JSON.stringify(entry)}`);
      continue;
    }
    normalizeOne(name, entry, 'acp', servers, problems);
  }
  return { servers, problems };
}

function normalizeOne(
  name: string,
  entry: unknown,
  source: McpSource,
  servers: McpServerSpec[],
  problems: string[],
): void {
  const reject = (reason: string): void => {
    problems.push(`mcp server "${name}": ${reason},已跳过`);
  };
  if (!MCP_NAME_RE.test(name)) return reject('名字只能用字母数字_-');
  const rec = asRecord(entry);
  if (!rec) return reject('配置必须是对象');

  const timeout = optTimeout(rec.timeout);
  const command = typeof rec.command === 'string' ? rec.command : undefined;
  const url = typeof rec.url === 'string' ? rec.url : undefined;

  if (command !== undefined) {
    if (!command.trim()) return reject('command 为空');
    if (rec.args !== undefined && optStringArray(rec.args) === undefined) return reject('args 必须是字符串数组');
    if (rec.env !== undefined && optStringMap(rec.env) === undefined) return reject('env 必须是字符串映射');
    servers.push({
      name,
      source,
      transport: 'stdio',
      command,
      ...(optStringArray(rec.args) !== undefined ? { args: optStringArray(rec.args) } : {}),
      ...(optStringMap(rec.env) !== undefined ? { env: optStringMap(rec.env) } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    });
    return;
  }

  if (url !== undefined) {
    let ok = false;
    try {
      const parsed = new URL(url);
      ok = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      ok = false;
    }
    if (!ok) return reject('url 必须是可解析的 http(s) 地址');
    if (rec.headers !== undefined && optStringMap(rec.headers) === undefined) return reject('headers 必须是字符串映射');
    servers.push({
      name,
      source,
      transport: 'http',
      url,
      ...(optStringMap(rec.headers) !== undefined ? { headers: optStringMap(rec.headers) } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    });
    return;
  }

  reject('缺 command 或 url');
}

/** User level = `mcpServers` of ~/.transcode.json; project level = every
 * `.transcode/mcp.json` from cwd up to the git root, nearest wins per name. */
export async function loadMcpSources(cwd: string): Promise<{
  user: McpServerSpec[];
  project: McpServerSpec[];
  problems: string[];
}> {
  const user = normalizeFileMcpServers(loadConfig().mcpServers, 'user');
  const servers: McpServerSpec[] = [];
  const problems = [...user.problems];
  const gitRoot = await gitRootOf(cwd);
  for (const dir of await contextAncestors(cwd, gitRoot)) {
    const file = path.join(dir, '.transcode', 'mcp.json');
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      problems.push(`${file}: JSON 解析失败,已跳过`);
      continue;
    }
    const { servers: found, problems: bad } = normalizeFileMcpServers(parsed, 'project');
    problems.push(...bad);
    const known = new Set(servers.map((spec) => spec.name));
    for (const spec of found) {
      if (!known.has(spec.name)) servers.push(spec);
    }
  }
  return { user: user.servers, project: servers, problems };
}

export function mergeMcpSources(
  user: McpServerSpec[],
  project: McpServerSpec[],
  acp: McpServerSpec[],
): McpServerSpec[] {
  const byName = new Map<string, McpServerSpec>();
  for (const spec of user) byName.set(spec.name, spec);
  for (const spec of project) byName.set(spec.name, spec);
  for (const spec of acp) byName.set(spec.name, spec);
  return [...byName.values()];
}
