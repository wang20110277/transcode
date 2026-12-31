import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/**
 * Remote server configuration (V1: Remote SSH).
 *
 * Stored at ~/.transcode/remotes.json — separate from ~/.transcode.json so a
 * corrupt remotes file can never break model/provider startup. Passwords are
 * NEVER persisted: new servers default to prompting at connect time.
 */

export const REMOTE_AUTH = ['password', 'key', 'agent'] as const;
export type RemoteAuthType = typeof REMOTE_AUTH[number] | 'ssh-config';

/** Per-server permission policy (V1: enforced at the tool-routing layer). */
export type RemotePermission = 'read-only' | 'confirm-write' | 'auto';

export interface RemoteServerConfig {
  /** Short unique id used in /remote connect <id> (e.g. "aliyun"). */
  id: string;
  /** Display name (optional). */
  name?: string;
  host: string;
  port: number;
  username: string;
  auth: {
    type: RemoteAuthType;
    /** Path to a private key file (auth.type === 'key'). */
    keyPath?: string;
    /** Passphrase for the key, resolved from env at connect time (never stored raw). */
    keyPassphraseEnv?: string;
  };
  /** Default working directory on the server (default: remote $HOME). */
  cwd?: string;
  /** Environment label shown in the status bar (e.g. "production"). */
  environment?: 'production' | 'staging' | 'development';
  /** Tool permission policy for this server (default: confirm-write). */
  permission?: RemotePermission;
  /** Extra SSH options passed to the connection (e.g. { StrictHostKeyChecking: "no" }). */
  sshOptions?: Record<string, string>;
}

export interface RemotesFile {
  version: 1;
  remotes: RemoteServerConfig[];
}

const EMPTY: RemotesFile = { version: 1, remotes: [] };

/** Overridable for tests — never touch the user's real file in tests. */
const remotesPath = (): string =>
  process.env.TRANSCODE_REMOTES_PATH ?? join(homedir(), '.transcode', 'remotes.json');

let corrupt = false;

/** True when the last loadRemotes hit an unparseable file. */
export function isRemotesCorrupt(): boolean {
  return corrupt;
}

export function loadRemotes(): RemotesFile {
  corrupt = false;
  const file = remotesPath();
  if (!existsSync(file)) return { ...EMPTY, remotes: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as RemotesFile;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.remotes)) {
      return parsed;
    }
  } catch {
    corrupt = true;
  }
  corrupt = true;
  return { ...EMPTY, remotes: [] };
}

export function saveRemotes(file: RemotesFile): void {
  if (corrupt) {
    throw new Error(
      `远程配置文件损坏,拒绝覆写(防止丢失服务器配置):${remotesPath()} — 请手工修复 JSON 后重试`,
    );
  }
  const dir = join(remotesPath(), '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(remotesPath(), JSON.stringify(file, null, 2) + '\n');
}

export function listRemotes(): RemoteServerConfig[] {
  return loadRemotes().remotes;
}

export function findRemote(id: string): RemoteServerConfig | undefined {
  return loadRemotes().remotes.find((r) => r.id === id);
}

/** Adds or updates (by id) a server config. Returns the effective entry. */
export function upsertRemote(config: RemoteServerConfig): RemoteServerConfig {
  const file = loadRemotes();
  const index = file.remotes.findIndex((r) => r.id === config.id);
  if (index >= 0) file.remotes[index] = config;
  else file.remotes.push(config);
  saveRemotes(file);
  return config;
}

export function removeRemote(id: string): boolean {
  const file = loadRemotes();
  const before = file.remotes.length;
  file.remotes = file.remotes.filter((r) => r.id !== id);
  if (file.remotes.length === before) return false;
  saveRemotes(file);
  return true;
}

/** Normalizes a raw config: fills defaults, validates required fields. */
export function normalizeRemote(raw: Partial<RemoteServerConfig>): RemoteServerConfig {
  const id = String(raw.id ?? '').trim();
  if (!id) throw new Error('远程服务器配置缺少 id');
  const host = String(raw.host ?? '').trim();
  if (!host) throw new Error(`远程服务器 ${id} 缺少 host`);
  const username = String(raw.username ?? '').trim();
  if (!username) throw new Error(`远程服务器 ${id} 缺少 username`);
  const authType: RemoteAuthType = (
    [...REMOTE_AUTH, 'ssh-config'] as const
  ).includes(raw.auth?.type as RemoteAuthType)
    ? (raw.auth?.type as RemoteAuthType)
    : 'password';
  return {
    id,
    ...(raw.name ? { name: String(raw.name) } : {}),
    host,
    port: typeof raw.port === 'number' && raw.port > 0 ? raw.port : 22,
    username,
    auth: {
      type: authType,
      ...(raw.auth?.keyPath ? { keyPath: String(raw.auth.keyPath) } : {}),
      ...(raw.auth?.keyPassphraseEnv ? { keyPassphraseEnv: String(raw.auth.keyPassphraseEnv) } : {}),
    },
    ...(raw.cwd ? { cwd: String(raw.cwd) } : {}),
    ...(raw.environment ? { environment: raw.environment } : {}),
    permission: raw.permission ?? 'confirm-write',
    ...(raw.sshOptions && typeof raw.sshOptions === 'object' ? { sshOptions: raw.sshOptions } : {}),
  };
}

/** Key paths always refer to the local machine, even during a remote session. */
export function resolveLocalKeyPath(value: string): string {
  if (value === '~' || value.startsWith('~/') || value.startsWith(`~${sep}`)) {
    return join(homedir(), value.slice(1));
  }
  return resolve(value);
}

/** Parses "user@host:port" into parts; port optional. */
export function parseTargetSpec(spec: string): { username?: string; host: string; port?: number } {
  let rest = spec.trim();
  let username: string | undefined;
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  if (!rest || rest === '@') throw new Error(`无效的服务器地址: ${spec}`);
  let port: number | undefined;
  const colon = rest.lastIndexOf(':');
  if (colon > 0) {
    const parsed = Number(rest.slice(colon + 1));
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      port = parsed;
      rest = rest.slice(0, colon);
    }
  }
  if (!rest) throw new Error(`无效的服务器地址: ${spec}`);
  return { ...(username ? { username } : {}), host: rest, ...(port ? { port } : {}) };
}
