import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A named model endpoint: model id → {address, model name, credential}. */
export interface ProfileConfig {
  baseUrl: string;
  model: string;
  /** Key store id this profile uses (e.g. "glm" for both zhipu endpoints). */
  keyId?: string;
  /** Fallback environment variable for the credential. */
  envKey?: string;
}

export interface TranscodeConfig {
  model?: string;
  /** Explicit vendor choices; saved gateways are already listed in profiles. */
  configuredModels?: string[];
  apiKeys?: Record<string, string>;
  /** Custom OpenAI-compatible gateway chosen in the /models flow. */
  custom?: { baseUrl: string; model: string };
  /** User-defined model profiles; override built-in registry ids by name. */
  profiles?: Record<string, ProfileConfig>;
  /** Role → profile routing (default / analysis / design / vision / …). */
  routing?: Record<string, string>;
  /** Auto-update on startup: `false` disables, an object configures it. */
  autoUpdate?: boolean | AutoUpdateConfig;
  /** Auto-compact on threshold: `false` disables, an object configures it. */
  autoCompact?: boolean | AutoCompactConfig;
  /** Turn-end / permission-wait terminal bell: `false` disables, an object configures it. Bad values fall back to defaults (never break startup). */
  notifications?: boolean | NotificationsConfig;
  /** Bg-task monitor (the `monitor` tool): `false` disables backstopping only — the close hook still fires; an object configures it. */
  monitor?: boolean | MonitorConfig;
  /** Agent-loop behavior (exploration-stall nudge threshold). Normalized by normalizeAgent. */
  agent?: AgentConfig;
  /** Web search vendor + key (user-configured; validated by normalizeWebSearchConfig). */
  webSearch?: unknown;
  /** Permission rules by effect; each entry is `tool` or `tool(object)`. See agent/permission-rules.ts. */
  permissions?: { allow?: string[]; ask?: string[]; deny?: string[] };
  /** MCP servers (user level; project level lives in .transcode/mcp.json). Normalized by mcp/config.ts. */
  mcpServers?: Record<string, unknown>;
}

/** Raw (on-disk) shape of the autoUpdate config block. */
export interface AutoUpdateConfig {
  enabled?: boolean;
  /** Registry version to stay at; defaults to 'latest'. */
  target?: string;
  /** Epoch ms of the last registry check; internal throttle cache. */
  lastCheck?: number;
  /** npm registry to check/install against (replaces the official one); validity is the updater's call. */
  registry?: string;
}

/** Normalized form used by the updater. */
export interface NormalizedAutoUpdate {
  enabled: boolean;
  target: string;
  lastCheck: number;
  /** Non-empty string or undefined — never validated here (a bad config must not break startup). */
  registry: string | undefined;
}

const DEFAULT_AUTO_UPDATE: NormalizedAutoUpdate = {
  enabled: true,
  target: 'latest',
  lastCheck: 0,
  registry: undefined,
};

/**
 * Normalizes the raw autoUpdate config value. Anything unrecognizable
 * (wrong type, null, arrays) falls back to the enabled default rather
 * than throwing — a bad config must never break startup.
 */
export function normalizeAutoUpdate(raw: unknown): NormalizedAutoUpdate {
  if (raw === false) return { ...DEFAULT_AUTO_UPDATE, enabled: false };
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AUTO_UPDATE };
  }
  const obj = raw as AutoUpdateConfig;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    target: typeof obj.target === 'string' && obj.target ? obj.target : 'latest',
    lastCheck: typeof obj.lastCheck === 'number' ? obj.lastCheck : 0,
    registry: typeof obj.registry === 'string' && obj.registry ? obj.registry : undefined,
  };
}

/** Raw (on-disk) shape of the autoCompact config block. */
export interface AutoCompactConfig {
  /** Token budget override per model spec (e.g. "glmc:glm-5.3"). 0 = off for that model. */
  byModel?: Record<string, number>;
  /** Global token budget. 0 = off. Legacy thresholdChars folds to /4 at read time. */
  contextTokens?: number;
  enabled?: boolean;
  /** Compact when the estimated context reaches this many chars. */
  thresholdChars?: number;
  /** Turns kept verbatim when auto-compacting (default 1). */
  keepTurns?: number;
}

/** Normalized form used by the REPL checkpoint. */
export interface NormalizedAutoCompact {
  enabled: boolean;
  thresholdChars: number;
  /** Token budget (contextTokens, folding legacy thresholdChars /4). */
  contextTokens: number;
  keepTurns: number;
}

const DEFAULT_AUTO_COMPACT: NormalizedAutoCompact = {
  enabled: true,
  thresholdChars: 200_000,
  contextTokens: 50_000,
  keepTurns: 1,
};

/**
 * Normalizes the raw autoCompact config value. Anything unrecognizable
 * falls back to the enabled default rather than throwing — same contract
 * as normalizeAutoUpdate.
 */
export function normalizeAutoCompact(raw: unknown): NormalizedAutoCompact {
  if (raw === false) return { ...DEFAULT_AUTO_COMPACT, enabled: false };
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AUTO_COMPACT };
  }
  const obj = raw as AutoCompactConfig;
  const threshold =
    typeof obj.thresholdChars === 'number' && obj.thresholdChars > 0
      ? obj.thresholdChars
      : DEFAULT_AUTO_COMPACT.thresholdChars;
  const keepTurns =
    typeof obj.keepTurns === 'number' && obj.keepTurns >= 1
      ? Math.floor(obj.keepTurns)
      : DEFAULT_AUTO_COMPACT.keepTurns;
  const contextTokens =
    typeof obj.contextTokens === 'number' && obj.contextTokens >= 0
      ? Math.floor(obj.contextTokens)
      : Math.floor(threshold / 4);
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    thresholdChars: threshold,
    contextTokens,
    keepTurns,
  };
}

/** Raw (on-disk) shape of the monitor config block. */
export interface MonitorConfig {
  /** Backstop poll cadence for the monitor tool, in seconds (1..3600). */
  intervalSeconds?: number;
}

/** Normalized form used by the monitor tool. */
export interface NormalizedMonitor {
  intervalSeconds: number;
}

const DEFAULT_MONITOR: NormalizedMonitor = {
  intervalSeconds: 180,
};

/**
 * Normalizes the raw monitor config value — same lenient contract as the
 * other blocks: anything unrecognizable falls back to the default, never
 * throws, a bad config must not break startup. The interval keeps the
 * tool's 1..3600 range so a value accepted here is one the tool accepts.
 * `monitor: false` also only re-defaults the interval: the backstop poll is
 * the only piece this block governs — the spawn close hook (the real exit
 * detector) and the REPL exit notice are independent of this setting.
 */
export function normalizeMonitor(raw: unknown): NormalizedMonitor {
  if (raw === false) return { ...DEFAULT_MONITOR };
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_MONITOR };
  }
  const obj = raw as MonitorConfig;
  const n = obj.intervalSeconds;
  return {
    intervalSeconds:
      typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 3600
        ? n
        : DEFAULT_MONITOR.intervalSeconds,
  };
}

/** Raw (on-disk) shape of the agent config block. */
export interface AgentConfig {
  /** Read-only tool calls allowed before the exploration-stall nudge fires (10..500). */
  exploreStallThreshold?: number;
}

/** Normalized form used by the agent loop callers. */
export interface NormalizedAgent {
  exploreStallThreshold: number;
}

const DEFAULT_AGENT: NormalizedAgent = {
  exploreStallThreshold: 30,
};

/**
 * Normalizes the raw agent config value — same lenient contract as the
 * other blocks: anything unrecognizable falls back to the default, never
 * throws. The threshold keeps the loop's 10..500 range so a value accepted
 * here is one the loop honors: below 10 the nudge would fire on legitimate
 * exploration, above 500 it can never trigger within the turn cap.
 */
export function normalizeAgent(raw: unknown): NormalizedAgent {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AGENT };
  }
  const obj = raw as AgentConfig;
  const n = obj.exploreStallThreshold;
  return {
    exploreStallThreshold:
      typeof n === 'number' && Number.isInteger(n) && n >= 10 && n <= 500
        ? n
        : DEFAULT_AGENT.exploreStallThreshold,
  };
}

/** Caller-side resolver (REPL/ACP/run/dispatch): the loop stays config-free. */
export function resolveExploreStallThreshold(config: TranscodeConfig = loadConfig()): number {
  return normalizeAgent(config.agent).exploreStallThreshold;
}

/** Raw (on-disk) shape of the notifications config block. */
export interface NotificationsConfig {
  enabled?: boolean;
  /** Turns shorter than this (seconds) ring no bell; 0 = every turn. */
  minSeconds?: number;
  /** Speech announcement (src/speech.ts); off by default — speaking is more
   * intrusive than ringing, so it never turns itself on. */
  voice?: VoiceConfig;
}

/** Raw shape of the voice sub-block. */
export interface VoiceConfig {
  enabled?: boolean;
  /** TTS voice name: macOS maps to `say -v`, Windows to SelectVoice. */
  speaker?: string;
}

/** Normalized form used by the bell emitters (src/notify.ts). */
export interface NormalizedNotifications {
  enabled: boolean;
  minSeconds: number;
  voice: { enabled: boolean; speaker?: string };
}

const DEFAULT_NOTIFICATIONS: NormalizedNotifications = {
  enabled: true,
  minSeconds: 10,
  voice: { enabled: false },
};

/**
 * Normalizes the raw notifications config value. Anything unrecognizable
 * falls back to the enabled default rather than throwing — same contract
 * as normalizeAutoUpdate. The voice sub-block follows the same lenient
 * per-field normalization; speaker survives only as a trimmed 1..64-char
 * string (garbage drops the key, never the block).
 */
export function normalizeNotifications(raw: unknown): NormalizedNotifications {
  if (raw === false) return { ...DEFAULT_NOTIFICATIONS, enabled: false };
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_NOTIFICATIONS };
  }
  const obj = raw as NotificationsConfig;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    minSeconds:
      typeof obj.minSeconds === 'number' && Number.isFinite(obj.minSeconds) && obj.minSeconds >= 0
        ? obj.minSeconds
        : DEFAULT_NOTIFICATIONS.minSeconds,
    voice: normalizeVoice(obj.voice),
  };
}

/** Voice sub-block normalization: non-object → default-off; speaker trimmed
 * to 1..64 chars or omitted. */
function normalizeVoice(raw: unknown): { enabled: boolean; speaker?: string } {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false };
  }
  const obj = raw as VoiceConfig;
  const speaker =
    typeof obj.speaker === 'string' && obj.speaker.trim().length >= 1 && obj.speaker.trim().length <= 64
      ? obj.speaker.trim()
      : undefined;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : false,
    ...(speaker !== undefined ? { speaker } : {}),
  };
}

// Overridable so tests never touch the user's real ~/.transcode.json.
const configPath = (): string =>
  process.env.TRANSCODE_CONFIG_PATH ?? join(homedir(), '.transcode.json');

/** True when the last loadConfig hit an unparseable (corrupt) file. */
let configCorrupt = false;

export function loadConfig(): TranscodeConfig {
  configCorrupt = false;
  let raw: string;
  try {
    raw = readFileSync(configPath(), 'utf8');
  } catch {
    return {}; // missing file — genuinely empty, saving is safe
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed as TranscodeConfig;
  } catch {
    configCorrupt = true;
  }
  return {};
}

export function saveConfig(config: TranscodeConfig): void {
  // A corrupt file must never be overwritten: saveConfig merges over
  // loadConfig's {} and would silently drop apiKeys/routing/profiles.
  // Refuse loudly so the user can repair the file by hand.
  if (configCorrupt) {
    throw new Error(
      `配置文件损坏,拒绝覆写(防止丢失 apiKeys 等字段):${configPath()} — 请手工修复 JSON 后重试`,
    );
  }
  writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n');
}

/** Set (tokens) or remove (null) the per-model context budget entry. */
export function writeContextTokens(modelId: string, tokens: number | null): void {
  const config = loadConfig();
  const raw = config.autoCompact;
  // Preserve the boolean off-switch: autoCompact:false must stay off after write.
  const auto: AutoCompactConfig =
    raw === false ? { enabled: false } : raw && typeof raw === 'object' ? { ...raw } : {};
  const byModel = { ...(auto.byModel ?? {}) };
  if (tokens === null) delete byModel[modelId];
  else byModel[modelId] = tokens;
  auto.byModel = byModel;
  saveConfig({ ...config, autoCompact: auto });
}

/** /models flow budget presets; tokens=null means "remove the entry" (fall back to global). */
export const CONTEXT_BUDGET_CHOICES: Array<{ label: string; tokens: number | null; custom?: boolean }> = [
  { label: '默认(100k)', tokens: null },
  { label: '128k', tokens: 128_000 },
  { label: '256k', tokens: 256_000 },
  { label: '512k', tokens: 512_000 },
  { label: '1M', tokens: 1_000_000 },
  { label: '自定义…', tokens: null, custom: true },
];
