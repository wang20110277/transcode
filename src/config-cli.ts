/**
 * CLI for viewing and editing ~/.transcode.json:
 * `transcode config list|get|set|unset`.
 *
 * set/unset only open the leaf fields that have no dedicated command today
 * (autoUpdate / autoCompact scalars) — everything else keeps its wizard
 * (/models, /route, /search, /permissions, transcode mcp) and is refused
 * with a pointer to it. Secrets (apiKeys.*, webSearch.apiKey) are masked
 * in every read path and never settable from the command line: a key typed
 * into a shell lands in its history, and it would bypass the /models and
 * /search live-verification flows. Every write validates first — a bad
 * value is refused on the spot (the same rule the updater enforces at
 * startup), never written for later code to trip over.
 */
import {
  loadConfig,
  normalizeAgent,
  normalizeAutoCompact,
  normalizeAutoUpdate,
  normalizeMonitor,
  normalizeNotifications,
  saveConfig,
  type AgentConfig,
  type AutoCompactConfig,
  type AutoUpdateConfig,
  type MonitorConfig,
  type NotificationsConfig,
} from './config.js';
import { resolveUpdateRegistry } from './upgrade.js';

export interface ConfigCliResult {
  output: string;
  exitCode: 0 | 1 | 2;
  toStderr?: boolean;
}

export const CONFIG_USAGE = `Usage: transcode config <subcommand>

Subcommands:
  transcode config list                 列出全部配置(密钥脱敏显示)
  transcode config get <key>            查看一个字段(未设置时显示默认值)
  transcode config set <key> <value>    设置字段(仅下表字段,校验后写入)
  transcode config unset <key>          删除字段,恢复默认值

可设置字段(set/unset 白名单):
  autoUpdate.enabled             true | false
  autoUpdate.target              latest 或版本号(如 0.26.0;钉住不升)
  autoUpdate.registry            npm 更新源 URL(内网 Nexus 等;替换官方源,不回退)
  autoCompact.enabled            true | false
  autoCompact.contextTokens      >=0 整数(自动压缩的 token 预算;0 = 关闭)
  autoCompact.keepTurns          >=1 整数(压缩时保留的完整轮数)
  notifications.enabled          true | false(回合完成/权限等待终端铃)
  notifications.minSeconds       >=0 整数(短于此秒数的轮不响铃;0 = 每轮响)
  notifications.voice.enabled    true | false(语音播报:权限等待/回合结束出声;默认 false)
  notifications.voice.speaker    TTS 嗓音名 1-64 字符(macOS 如 Tingting,Windows 如 Huihui;缺省系统默认)
  monitor.intervalSeconds        1-3600 整数(monitor 工具兜底轮询间隔秒数;默认 180)
  agent.exploreStallThreshold    10-500 整数(多少次只读调用后提醒模型停止探索;默认 30)

说明:
  其余字段各有专属入口,不走本命令:model / custom / profiles / apiKeys 在
  REPL /models,routing 在 /route,webSearch 在 /search,permissions 在
  /permissions,mcpServers 用 transcode mcp;密钥只脱敏查看,不提供命令行
  设置或明文读取。配置改动在下次会话启动时生效。

Examples:
  transcode config set autoUpdate.registry http://nexus.example:8081/repository/npm-group
  transcode config get autoUpdate.registry
  transcode config unset autoUpdate.registry
  transcode config set notifications.enabled false
  transcode config set monitor.intervalSeconds 300
`;

const usage = (text?: string): ConfigCliResult => ({
  output: text ? `${text}\n\n${CONFIG_USAGE}` : CONFIG_USAGE,
  exitCode: 2,
  toStderr: true,
});

const fail = (output: string): ConfigCliResult => ({ output, exitCode: 1, toStderr: true });
const ok = (output: string): ConfigCliResult => ({ output, exitCode: 0 });

// --- settable whitelist ------------------------------------------------------

type ValueType = 'boolean' | 'target' | 'registry' | 'nonnegInt' | 'posInt' | 'stallThreshold' | 'string';

interface SettableField {
  section: 'autoUpdate' | 'autoCompact' | 'notifications' | 'monitor' | 'agent';
  /** Nested sub-object inside the section (one level); leaves live there. */
  sub?: 'voice';
  leaf: string;
  type: ValueType;
}

const SETTABLE: Record<string, SettableField> = {
  'autoUpdate.enabled': { section: 'autoUpdate', leaf: 'enabled', type: 'boolean' },
  'autoUpdate.target': { section: 'autoUpdate', leaf: 'target', type: 'target' },
  'autoUpdate.registry': { section: 'autoUpdate', leaf: 'registry', type: 'registry' },
  'autoCompact.enabled': { section: 'autoCompact', leaf: 'enabled', type: 'boolean' },
  'autoCompact.contextTokens': { section: 'autoCompact', leaf: 'contextTokens', type: 'nonnegInt' },
  'autoCompact.keepTurns': { section: 'autoCompact', leaf: 'keepTurns', type: 'posInt' },
  'notifications.enabled': { section: 'notifications', leaf: 'enabled', type: 'boolean' },
  'notifications.minSeconds': { section: 'notifications', leaf: 'minSeconds', type: 'nonnegInt' },
  'notifications.voice.enabled': { section: 'notifications', sub: 'voice', leaf: 'enabled', type: 'boolean' },
  'notifications.voice.speaker': { section: 'notifications', sub: 'voice', leaf: 'speaker', type: 'string' },
  'monitor.intervalSeconds': { section: 'monitor', leaf: 'intervalSeconds', type: 'posInt' },
  'agent.exploreStallThreshold': { section: 'agent', leaf: 'exploreStallThreshold', type: 'stallThreshold' },
};

/** Fields that have a dedicated command: set/unset refuses them with a pointer. */
const DEDICATED: Array<{ match: (key: string) => boolean; pointer: string }> = [
  { match: key => key === 'model' || key === 'custom' || key.startsWith('profiles.'), pointer: 'REPL /models' },
  { match: key => key === 'profiles', pointer: 'REPL /models' },
  { match: key => key === 'routing' || key.startsWith('routing.'), pointer: 'REPL /route' },
  {
    match: key => key === 'apiKeys' || key.startsWith('apiKeys.'),
    pointer: 'REPL /models(密钥不可命令行设置,避免进 shell 历史)',
  },
  {
    match: key => key === 'webSearch' || key.startsWith('webSearch.'),
    pointer: 'REPL /search(带连通验证;密钥不可命令行设置)',
  },
  { match: key => key === 'permissions' || key.startsWith('permissions.'), pointer: 'REPL /permissions' },
  { match: key => key === 'mcpServers' || key.startsWith('mcpServers.'), pointer: 'transcode mcp' },
];

function refuseSettable(key: string): ConfigCliResult {
  for (const rule of DEDICATED) {
    if (rule.match(key)) {
      return fail(`${key} 由专属入口管理:${rule.pointer}。transcode config list 查看可设置字段。`);
    }
  }
  return fail(`未知字段:${key}。transcode config list 查看现有配置与可设置字段。`);
}

const VERSION_RE = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

/** Interval upper bound shared by the CLI and normalizeMonitor (1..3600). */
const MONITOR_INTERVAL_MAX = 3600;
/** Threshold bounds shared by the CLI and normalizeAgent (10..500). */
const STALL_THRESHOLD_MIN = 10;
const STALL_THRESHOLD_MAX = 500;

function parseValue(
  field: SettableField,
  raw: string,
): { ok: true; value: string | number | boolean } | { ok: false; error: string } {
  switch (field.type) {
    case 'boolean':
      if (raw === 'true' || raw === 'false') return { ok: true, value: raw === 'true' };
      return { ok: false, error: '只接受 true | false' };
    case 'target':
      if (raw === 'latest' || VERSION_RE.test(raw)) return { ok: true, value: raw };
      return { ok: false, error: '只接受 latest 或版本号(如 0.26.0)' };
    case 'registry': {
      // Same rule the updater applies at startup (BARE_WORD; env side unused
      // here), so a value accepted by set is never one startup will reject.
      const res = resolveUpdateRegistry(undefined, raw);
      return res.ok
        ? { ok: true, value: res.registry }
        : { ok: false, error: '更新源含空格或特殊字符(必须能作为单个参数传给 npm)' };
    }
    case 'nonnegInt':
    case 'posInt': {
      if (!/^\d+$/.test(raw)) return { ok: false, error: '需要整数' };
      const n = Number(raw);
      const min = field.type === 'nonnegInt' ? 0 : 1;
      if (n < min) return { ok: false, error: `需要 >=${min} 的整数` };
      // Same bound normalizeMonitor enforces at read time: a value set here
      // must never be one the monitor tool silently re-defaults.
      if (field.leaf === 'intervalSeconds' && n > MONITOR_INTERVAL_MAX) {
        return { ok: false, error: `需要 1-${MONITOR_INTERVAL_MAX} 的整数` };
      }
      return { ok: true, value: n };
    }
    case 'stallThreshold': {
      if (!/^\d+$/.test(raw)) return { ok: false, error: '需要整数' };
      const n = Number(raw);
      // Same bounds normalizeAgent enforces at read time: a value set here
      // must never be one the loop silently re-defaults.
      if (n < STALL_THRESHOLD_MIN || n > STALL_THRESHOLD_MAX) {
        return { ok: false, error: `需要 ${STALL_THRESHOLD_MIN}-${STALL_THRESHOLD_MAX} 的整数` };
      }
      return { ok: true, value: n };
    }
    case 'string': {
      const trimmed = raw.trim();
      if (trimmed.length < 1 || trimmed.length > 64 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        return { ok: false, error: '只接受 1-64 个字符的可读文本' };
      }
      return { ok: true, value: trimmed };
    }
  }
}

/** Folds a section's raw value into a writable object: a boolean `false`
 * off-switch becomes {enabled:false} (its normalized meaning), `true`/absent
 * a fresh object, an object a shallow copy. lastCheck may be lost in the
 * fold — it is an internal throttle cache, cheap to refill. */
function sectionObject(
  raw: boolean | AutoUpdateConfig | AutoCompactConfig | NotificationsConfig | MonitorConfig | AgentConfig | undefined,
): Record<string, unknown> {
  if (raw === false) return { enabled: false };
  if (raw && typeof raw === 'object') return { ...raw };
  return {};
}

/** True when the leaf is explicitly present on disk (not a normalized default).
 * `sub` first looks one level into that named sub-object (e.g. voice). */
function leafExplicitlySet(
  raw: boolean | AutoUpdateConfig | AutoCompactConfig | NotificationsConfig | MonitorConfig | AgentConfig | undefined,
  leaf: string,
  sub?: string,
): boolean {
  if (raw === false) return leaf === 'enabled' && sub === undefined;
  if (raw && typeof raw === 'object') {
    const holder = sub === undefined ? raw : (raw as Record<string, unknown>)[sub];
    return holder !== null && typeof holder === 'object' && Object.hasOwn(holder as object, leaf);
  }
  return false;
}

function readLeaf(
  raw: boolean | AutoUpdateConfig | AutoCompactConfig | NotificationsConfig | MonitorConfig | AgentConfig | undefined,
  leaf: string,
  sub?: string,
): unknown {
  if (raw && typeof raw === 'object') {
    const holder = sub === undefined ? raw : (raw as Record<string, unknown>)[sub];
    if (holder !== null && typeof holder === 'object') return (holder as Record<string, unknown>)[leaf];
  }
  return undefined;
}

// --- get / list shared rendering ----------------------------------------------

/** Mask a secret: last 4 chars only when there is enough length to hide. */
function mask(secret: string): string {
  return secret.length >= 8 ? `****${secret.slice(-4)}` : '****';
}

/** `key = value (默认)` — the marker only when the value came from a default. */
const line = (key: string, value: string, fromDefault: boolean): string =>
  `  ${key} = ${value}${fromDefault ? '(默认)' : ''}`;

function autoUpdateLines(raw: TranscodeRaw, withInternal: boolean): string[] {
  const auto = normalizeAutoUpdate(raw.autoUpdate);
  const d = normalizeAutoUpdate(undefined);
  return [
    line('autoUpdate.enabled', String(auto.enabled), !leafExplicitlySet(raw.autoUpdate, 'enabled')),
    line('autoUpdate.target', auto.target, !leafExplicitlySet(raw.autoUpdate, 'target')),
    line(
      'autoUpdate.registry',
      auto.registry ?? 'https://registry.npmjs.org',
      !leafExplicitlySet(raw.autoUpdate, 'registry'),
    ),
    ...(withInternal ? ['  autoUpdate.lastCheck = (内部字段,不展示)'] : []),
  ];
}

function autoCompactLines(raw: TranscodeRaw): string[] {
  const compact = normalizeAutoCompact(raw.autoCompact);
  return [
    line('autoCompact.enabled', String(compact.enabled), !leafExplicitlySet(raw.autoCompact, 'enabled')),
    line(
      'autoCompact.contextTokens',
      String(compact.contextTokens),
      !leafExplicitlySet(raw.autoCompact, 'contextTokens'),
    ),
    line('autoCompact.keepTurns', String(compact.keepTurns), !leafExplicitlySet(raw.autoCompact, 'keepTurns')),
  ];
}

function notificationsLines(raw: TranscodeRaw): string[] {
  const n = normalizeNotifications(raw.notifications);
  return [
    line('notifications.enabled', String(n.enabled), !leafExplicitlySet(raw.notifications, 'enabled')),
    line('notifications.minSeconds', String(n.minSeconds), !leafExplicitlySet(raw.notifications, 'minSeconds')),
    line('notifications.voice.enabled', String(n.voice.enabled), !leafExplicitlySet(raw.notifications, 'enabled', 'voice')),
    line(
      'notifications.voice.speaker',
      n.voice.speaker ?? '(未设置,用系统默认)',
      !leafExplicitlySet(raw.notifications, 'speaker', 'voice'),
    ),
  ];
}

function monitorLines(raw: TranscodeRaw): string[] {
  const m = normalizeMonitor(raw.monitor);
  return [
    line('monitor.intervalSeconds', String(m.intervalSeconds), !leafExplicitlySet(raw.monitor, 'intervalSeconds')),
  ];
}

function agentLines(raw: TranscodeRaw): string[] {
  const a = normalizeAgent(raw.agent);
  return [
    line('agent.exploreStallThreshold', String(a.exploreStallThreshold), !leafExplicitlySet(raw.agent, 'exploreStallThreshold')),
  ];
}

interface TranscodeRaw {
  model?: unknown;
  apiKeys?: Record<string, string>;
  custom?: unknown;
  profiles?: Record<string, unknown>;
  routing?: Record<string, string>;
  autoUpdate?: boolean | AutoUpdateConfig;
  autoCompact?: boolean | AutoCompactConfig;
  notifications?: boolean | NotificationsConfig;
  monitor?: boolean | MonitorConfig;
  agent?: AgentConfig;
  webSearch?: { provider?: string; apiKey?: string };
  permissions?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
}

function webSearchLines(raw: TranscodeRaw): string[] {
  const ws = raw.webSearch;
  if (!ws || typeof ws !== 'object' || !ws.provider) return ['  webSearch = (未设置;REPL /search 配置)'];
  const apiKey = typeof ws.apiKey === 'string' && ws.apiKey ? `key ${mask(ws.apiKey)}` : 'key (未设置)';
  return [`  webSearch = ${ws.provider}(${apiKey})`];
}

/** One `key = value` line (or pointer block) for a readable non-whitelist key. */
function readOther(key: string, raw: TranscodeRaw): ConfigCliResult {
  const json = (value: unknown, unset: string): string =>
    value === undefined || value === null || (typeof value === 'object' && Object.keys(value).length === 0)
      ? unset
      : JSON.stringify(value);
  switch (true) {
    case key === 'model':
      return ok(
        line('model', typeof raw.model === 'string' && raw.model ? raw.model : '(未设置;REPL /models 选择)', false).trim(),
      );
    case key === 'custom':
      return ok(`custom = ${json(raw.custom, '(未设置;REPL /models 配置)')}`);
    case key === 'profiles': {
      const names = Object.keys(raw.profiles ?? {});
      return ok(`profiles = ${names.length > 0 ? names.join(', ') : '(未设置)'}(REPL /models 管理)`);
    }
    case key === 'routing':
      return ok(`routing = ${json(raw.routing, '(未设置)')}(REPL /route 管理)`);
    case key === 'webSearch':
      return ok(webSearchLines(raw)[0]!.trim());
    case key === 'permissions':
      return ok(`permissions = ${json(raw.permissions, '(未设置)')}(REPL /permissions 管理)`);
    case key === 'mcpServers': {
      const names = Object.keys(raw.mcpServers ?? {});
      return ok(
        `mcpServers = ${names.length > 0 ? names.join(', ') : '(未设置)'}(transcode mcp list 查看详情)`,
      );
    }
    case key === 'apiKeys': {
      const ids = Object.keys(raw.apiKeys ?? {});
      if (ids.length === 0) return ok('apiKeys = (未设置;REPL /models 录入)');
      return ok(ids.map(id => `apiKeys.${id} = ${mask(raw.apiKeys![id] ?? '')}`).join('\n'));
    }
    case key.startsWith('apiKeys.'): {
      const id = key.slice('apiKeys.'.length);
      const secret = raw.apiKeys?.[id];
      if (typeof secret !== 'string' || !secret) return fail(`${key} 未设置(REPL /models 录入)。`);
      return ok(`apiKeys.${id} = ${mask(secret)}`);
    }
    default:
      return fail(`未知字段:${key}。transcode config list 查看现有配置与可设置字段。`);
  }
}

// --- subcommands ---------------------------------------------------------------

function cmdGet(rest: string[]): ConfigCliResult {
  const [key] = rest;
  if (key === undefined || rest.length > 1) return usage(`transcode config get:需要恰好一个 <key>`);
  const raw = loadConfig() as TranscodeRaw;
  if (key === 'autoUpdate.enabled' || key === 'autoUpdate.target' || key === 'autoUpdate.registry') {
    const which =
      key === 'autoUpdate.enabled'
        ? autoUpdateLines(raw, false)[0]!
        : key === 'autoUpdate.target'
          ? autoUpdateLines(raw, false)[1]!
          : autoUpdateLines(raw, false)[2]!;
    return ok(which.trim());
  }
  if (
    key === 'autoCompact.enabled' ||
    key === 'autoCompact.contextTokens' ||
    key === 'autoCompact.keepTurns'
  ) {
    const index = ['autoCompact.enabled', 'autoCompact.contextTokens', 'autoCompact.keepTurns'].indexOf(key);
    return ok(autoCompactLines(raw)[index]!.trim());
  }
  if (
    key === 'notifications.enabled' ||
    key === 'notifications.minSeconds' ||
    key === 'notifications.voice.enabled' ||
    key === 'notifications.voice.speaker'
  ) {
    const index = [
      'notifications.enabled',
      'notifications.minSeconds',
      'notifications.voice.enabled',
      'notifications.voice.speaker',
    ].indexOf(key);
    return ok(notificationsLines(raw)[index]!.trim());
  }
  if (key === 'monitor.intervalSeconds') {
    return ok(monitorLines(raw)[0]!.trim());
  }
  if (key === 'agent.exploreStallThreshold') {
    return ok(agentLines(raw)[0]!.trim());
  }
  if (key === 'autoUpdate' || key === 'autoCompact' || key === 'notifications' || key === 'monitor') {
    const lines =
      key === 'autoUpdate'
        ? autoUpdateLines(raw, true)
        : key === 'autoCompact'
          ? autoCompactLines(raw)
          : key === 'notifications'
            ? notificationsLines(raw)
            : monitorLines(raw);
    return ok(lines.map(l => l.trim()).join('\n'));
  }
  return readOther(key, raw);
}

function cmdSet(rest: string[]): ConfigCliResult {
  const [key, value] = rest;
  if (key === undefined || value === undefined || rest.length > 2) {
    return usage(`transcode config set:需要 <key> <value>`);
  }
  const field = SETTABLE[key];
  if (!field) return refuseSettable(key);
  if (value === '') return fail(`${key}:值不能为空(清除请用 transcode config unset ${key})`);
  const parsed = parseValue(field, value);
  if (!parsed.ok) return fail(`${key}:${parsed.error}(收到:${JSON.stringify(value)})`);
  const config = loadConfig();
  const section = sectionObject(config[field.section]);
  if (field.sub) {
    // Nested leaf: shallow-copy the sub-object too — sectionObject only
    // copies one level, a shared `voice` reference would mutate history.
    const sub = sectionObject(section[field.sub] as NotificationsConfig | undefined);
    sub[field.leaf] = parsed.value;
    section[field.sub] = sub;
  } else {
    section[field.leaf] = parsed.value;
  }
  (config as Record<string, unknown>)[field.section] = section;
  try {
    saveConfig(config);
  } catch (error) {
    return fail((error as Error).message);
  }
  return ok(`已设置 ${key} = ${String(parsed.value)}(写入 ~/.transcode.json,下次会话启动生效)。`);
}

function cmdUnset(rest: string[]): ConfigCliResult {
  const [key] = rest;
  if (key === undefined || rest.length > 1) return usage(`transcode config unset:需要恰好一个 <key>`);
  const field = SETTABLE[key];
  if (!field) return refuseSettable(key);
  const config = loadConfig();
  const section = sectionObject(config[field.section]);
  if (field.sub) {
    const sub = sectionObject(section[field.sub] as NotificationsConfig | undefined);
    if (!Object.hasOwn(sub, field.leaf)) {
      return ok(`${key} 已是默认值,未改动。`);
    }
    delete sub[field.leaf];
    // An emptied sub-object drops its key entirely (unlike the section level,
    // where the convention keeps `{notifications:{}}`).
    if (Object.keys(sub).length > 0) section[field.sub] = sub;
    else delete section[field.sub];
  } else {
    if (!Object.hasOwn(section, field.leaf)) {
      return ok(`${key} 已是默认值,未改动。`);
    }
    delete section[field.leaf];
  }
  (config as Record<string, unknown>)[field.section] = section;
  try {
    saveConfig(config);
  } catch (error) {
    return fail((error as Error).message);
  }
  return ok(`已删除 ${key},恢复默认(写入 ~/.transcode.json,下次会话启动生效)。`);
}

function cmdList(): ConfigCliResult {
  const raw = loadConfig() as TranscodeRaw;
  const apiIds = Object.keys(raw.apiKeys ?? {});
  const profileCount = Object.keys(raw.profiles ?? {}).length;
  const routingEntries = Object.entries(raw.routing ?? {});
  const mcpCount = Object.keys(raw.mcpServers ?? {}).length;
  const lines = [
    '自动更新(autoUpdate):',
    ...autoUpdateLines(raw, true),
    '',
    '自动压缩(autoCompact):',
    ...autoCompactLines(raw),
    '',
    '回合完成通知(notifications):',
    ...notificationsLines(raw),
    '',
    '后台任务监控(monitor):',
    ...monitorLines(raw),
    '',
    'Agent 行为(agent):',
    ...agentLines(raw),
    '',
    '模型:',
    `  model = ${typeof raw.model === 'string' && raw.model ? raw.model : '(未设置)'}`,
    `  custom = ${raw.custom && typeof raw.custom === 'object' ? JSON.stringify(raw.custom) : '(未设置)'}`,
    `  profiles = ${profileCount} 个(REPL /models 管理)`,
    `  routing = ${routingEntries.length > 0 ? routingEntries.map(([r, p]) => `${r}=${p}`).join(', ') : '(未设置)'}(REPL /route 管理)`,
    '',
    '密钥(脱敏显示):',
    ...(apiIds.length > 0
      ? apiIds.map(id => `  apiKeys.${id} = ${mask(raw.apiKeys![id] ?? '')}`)
      : ['  apiKeys = (未设置;REPL /models 录入)']),
    ...webSearchLines(raw),
    '',
    '其它:',
    `  permissions = ${raw.permissions ? JSON.stringify(raw.permissions) : '(未设置)'}(REPL /permissions 管理)`,
    `  mcpServers = ${mcpCount} 个(transcode mcp list 查看)`,
    '',
    '可设置字段与用法:transcode config --help',
  ];
  return ok(lines.join('\n'));
}

export async function runConfigCommand(args: string[]): Promise<ConfigCliResult> {
  const [sub, ...rest] = args;
  if (sub === '--help' || sub === '-h' || sub === 'help') return { output: CONFIG_USAGE, exitCode: 0 };
  if (sub === 'list') return cmdList();
  if (sub === 'get') return cmdGet(rest);
  if (sub === 'set') return cmdSet(rest);
  if (sub === 'unset') return cmdUnset(rest);
  return usage(sub ? `Unknown config subcommand: ${sub}` : 'transcode config 需要一个子命令');
}

/** Thin shell for runCli: prints to the right stream and sets the exit code. */
export async function runConfigCli(args: string[]): Promise<void> {
  const result = await runConfigCommand(args);
  const stream = result.toStderr ? process.stderr : process.stdout;
  stream.write(`${result.output}\n`);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}
