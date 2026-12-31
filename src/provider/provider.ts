import { providerFetch } from './openai-fetch.js';
import { ChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { loadConfig, saveConfig } from '../config.js';
import { resolveMaxTokens, toolCallArgsSafeFetch } from './openai-compat.js';

export type ModelId =
  | 'gpt'
  | 'deepseek'
  | 'glm'
  | 'glmc'
  | 'minimax'
  | 'kimi'
  | 'custom';

export type ProviderKind = 'openai' | 'anthropic';

export interface ModelConfig {
  name: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  envKey: string;
}

const MODEL_REGISTRY: Record<ModelId, ModelConfig> = {
  gpt: {
    name: 'OpenAI',
    provider: 'openai',
    model: '', // Live-only: the user picks a concrete openai:<id> in /models.
    envKey: 'OPENAI_API_KEY',
  },
  deepseek: {
    name: 'DeepSeek',
    provider: 'openai',
    // Current default (chat/reasoner ids retired 2026-07; live list:
    // deepseek-flash + deepseek-v4-pro).
    model: 'deepseek-v4-pro',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
  },
  glm: {
    name: 'GLM',
    provider: 'openai',
    model: 'glm-5.3',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    envKey: 'GLM_API_KEY',
  },
  glmc: {
    name: 'GLM Coding Plan',
    provider: 'openai',
    // The GLM Coding Plan subscription only bills against the dedicated
    // coding endpoint; the standard /api/paas/v4 endpoint answers 429
    // "余额不足或无可用资源包" because the plan is not applied there.
    model: 'glm-5.3',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    envKey: 'GLM_API_KEY',
  },
  minimax: {
    name: 'MiniMax',
    provider: 'openai',
    model: 'MiniMax-Text-01',
    baseUrl: 'https://api.minimax.chat/v1',
    envKey: 'MINIMAX_API_KEY',
  },
  kimi: {
    name: 'Kimi',
    provider: 'openai',
    // Current flagship. The old moonshot-v1-* ids are 已下线 (2026), and every
    // live Kimi model pins its sampling params — see openai-compat.ts.
    model: 'kimi-k3.1-pro',
    baseUrl: 'https://api.moonshot.cn/v1',
    envKey: 'KIMI_API_KEY',
  },
  custom: {
    name: 'Custom (OpenAI 兼容网关)',
    provider: 'openai',
    model: '',
    baseUrl: '',
    envKey: 'TRANSCODE_API_KEY',
  },
};

/** Curated model lists behind each vendor in the /models flow. */
const VENDOR_MODELS: Partial<Record<ModelId, string[]>> = {
  deepseek: ['deepseek-v4-pro', 'deepseek-flash'],
  glm: ['glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1', 'glm-4.6', 'glm-4.5', 'glm-4.5-air'],
  glmc: ['glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.6', 'glm-4.5'],
  minimax: ['MiniMax-Text-01'],
  // moonshot-v1-8k/128k 已下线;K2 系列 2026-12 底下线,新用户不可用。
  kimi: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
};

/** Registry id → spec prefix understood by resolveModel. */
const SPEC_PREFIX: Record<string, string> = {
  gpt: 'openai',
};

export function vendorModels(id: ModelId): string[] {
  if (id === 'custom') return [loadConfig().custom?.model ?? ''].filter(Boolean);
  return VENDOR_MODELS[id] ?? [MODEL_REGISTRY[id]?.model ?? ''].filter(Boolean);
}

/**
 * The actionable model catalog for hosts and the CLI: concrete selectable
 * entries (glmc:glm-5.3-flash), not the vendor registry layer. Curated
 * vendor lists expand into specs; every saved custom gateway (profile or
 * the legacy custom slot — possibly several) appends its own entry. Every
 * modelId passes validateModelSpec and resolves via resolveModel.
 */
export function getSelectableModels(): { modelId: string; name: string }[] {
  const byId = new Map<string, { modelId: string; name: string }>();
  for (const id of Object.keys(MODEL_REGISTRY) as ModelId[]) {
    // The legacy custom slot ships via listCustomGateways (one entry, with
    // its guards) — emitting it here too would duplicate the channel.
    if (id === 'custom') continue;
    // Channels without a configured key never appear — in any path.
    if (!lookupApiKey(id)) continue;
    const registryName = MODEL_REGISTRY[id].name;
    for (const model of vendorModels(id)) {
      const modelId = vendorModelSpec(id, model);
      if (!byId.has(modelId)) {
        byId.set(modelId, { modelId, name: `${registryName} ${model}` });
      }
    }
  }
  for (const gateway of listCustomGateways()) {
    // #32: a colon in a hand-edited profile name would emit catalog ids
    // that fail validateModelSpec — skip the channel entirely.
    if (gateway.spec.includes(':')) continue;
    if (!byId.has(gateway.spec)) {
      byId.set(gateway.spec, { modelId: gateway.spec, name: `${gateway.spec} · ${gateway.model}` });
    }
  }
  return [...byId.values()];
}

export function vendorModelSpec(id: ModelId, modelName: string): string {
  const prefix = SPEC_PREFIX[id] ?? id;
  return `${prefix}:${modelName}`;
}

const PROVIDER_DEFAULTS: Record<
  string,
  { provider: ProviderKind; baseUrl?: string; envKey: string }
> = {
  openai: { provider: 'openai', envKey: 'OPENAI_API_KEY' },
  anthropic: { provider: 'anthropic', envKey: 'ANTHROPIC_API_KEY' },
  deepseek: {
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
  },
  glm: {
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    envKey: 'GLM_API_KEY',
  },
  glmc: {
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    envKey: 'GLM_API_KEY',
  },
  minimax: {
    provider: 'openai',
    baseUrl: 'https://api.minimax.chat/v1',
    envKey: 'MINIMAX_API_KEY',
  },
  kimi: {
    provider: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    envKey: 'KIMI_API_KEY',
  },
  moonshot: {
    provider: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    envKey: 'KIMI_API_KEY',
  },
  custom: {
    provider: 'openai',
    baseUrl: undefined,
    envKey: 'TRANSCODE_API_KEY',
  },
};

export interface TransProvider {
  modelId: string;
  model: BaseChatModel;
  config: ModelConfig;
}

export interface ResolvedModel {
  /** Built-in OpenAI only; compatible gateways keep the SDK default. */
  useResponsesApi?: boolean;
  /** Stable id shown in the UI / accepted by `session/set_model`. */
  id: string;
  name: string;
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  envKey: string;
}

export function getAvailableModels(): { id: ModelId; name: string }[] {
  return Object.entries(MODEL_REGISTRY).map(([id, cfg]) => ({
    id: id as ModelId,
    name: cfg.name,
  }));
}

/**
 * Prefix-level model spec validation for hosts (session/new): a registry
 * id, a user profile name, or `known-prefix:model`. The model name after
 * the colon is NOT validated — vendor catalogs drift, and the typo that
 * silently falls back to the default model is at the prefix/name level.
 * Returns null when usable, an error message otherwise.
 */
export function validateModelSpec(spec: string): string | null {
  const raw = spec.trim();
  if (!raw) return null; // blank = not provided; caller uses its default
  const colon = raw.indexOf(':');
  const invalid = `invalid model id: ${raw}(可用模型见 agent/models)`;
  if (colon <= 0) {
    // #23/#24: agree with resolveModel — registry ids (case-insensitive,
    // own-property only), the fable alias when configured, and COMPLETE
    // profiles (a half-configured name is not selectable).
    const profile = loadConfig().profiles?.[raw];
    const complete = !!(profile?.baseUrl && profile?.model);
    const fableOk = raw.toLowerCase() === 'fable' && !!fableModelName();
    const known = isKnownModelId(raw) || complete || fableOk;
    return known ? null : invalid;
  }
  const prefix = raw.slice(0, colon).toLowerCase();
  const modelPart = raw.slice(colon + 1).trim();
  if (!modelPart) return invalid;
  // A complete saved gateway accepts any model after the colon.
  const profilePrefix = loadConfig().profiles?.[raw.slice(0, colon)];
  if (profilePrefix?.baseUrl && profilePrefix.model) return null;
  // #22: own-property checks — the prototype chain holds no vendors.
  const knownPrefix =
    Object.prototype.hasOwnProperty.call(MODEL_REGISTRY, prefix) ||
    Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULTS, prefix) ||
    Object.prototype.hasOwnProperty.call(SPEC_PREFIX, prefix);
  return knownPrefix ? null : invalid;
}

/**
 * The header's "Model:" line: a registry id reads as its name (gpt →
 * "OpenAI"); a vendor:model spec or a saved gateway's name is shown as is.
 */
export function modelLabel(id: string): string {
  return getAvailableModels().find(m => m.id === id)?.name ?? id;
}

/**
 * Banner suffix like " [1M]" / " [200K]"; empty when unknown. Reads the
 * per-model context budget (autoCompact.byModel in ~/.transcode.json, the
 * value the /models flow writes) — the one user-maintained number per
 * model: it drives auto-compact AND labels the banner. Nothing hardcoded:
 * models without an entry display no suffix rather than a guess.
 */
export function contextSuffix(specOrId: string): string {
  const raw = loadConfig().autoCompact;
  const byModel =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as { byModel?: unknown }).byModel
      : undefined;
  if (!byModel || typeof byModel !== 'object' || Array.isArray(byModel)) return '';
  // #22: own-property only — 'toString' & friends are not config entries.
  if (!Object.prototype.hasOwnProperty.call(byModel, specOrId)) return '';
  const entry = (byModel as Record<string, unknown>)[specOrId];
  if (typeof entry !== 'number' || !Number.isFinite(entry)) return '';
  const tokens = Math.floor(entry);
  if (tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return ` [${Number.isInteger(millions) ? millions : millions.toFixed(1)}M]`;
  }
  return ` [${Math.round(tokens / 1_000)}K]`;
}

export function getModelConfig(id: ModelId): ModelConfig {
  return MODEL_REGISTRY[id];
}

export function isKnownModelId(value: string): value is ModelId {
  // Own-property only (#22: 'toString' & friends are not models) and
  // case-insensitive (#23: validate and resolve must agree on GLMC).
  return (
    Object.prototype.hasOwnProperty.call(MODEL_REGISTRY, value) ||
    Object.prototype.hasOwnProperty.call(MODEL_REGISTRY, value.toLowerCase())
  );
}

/** Auth headers for gateway model listings: Bearer plus Anthropic's x-api-key (#34). */
export function authHeaders(apiKey?: string): Record<string, string> {
  if (!apiKey) return {};
  return { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey };
}

function defaultProvider(): string {
  return (process.env.TRANSCODE_DEFAULT_PROVIDER ?? 'openai').toLowerCase();
}

function anthropicAuthToken(): string {
  return (process.env.ANTHROPIC_AUTH_TOKEN ?? '').trim();
}

function anthropicGatewayUrl(): string | undefined {
  return (process.env.ANTHROPIC_BASE_URL ?? '').trim() || undefined;
}

/** Model configured via the ANTHROPIC_* env vars of Anthropic-compatible setups. */
function fableModelName(): string {
  const value =
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME ??
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL ??
    process.env.ANTHROPIC_MODEL ??
    '';
  // Some Fable setups append a context-size marker such as "[1M]".
  return value.replace(/\[[^\]]+\]$/, '').trim();
}

function defaultModelSpec(): string {
  const explicit = process.env.TRANSCODE_MODEL?.trim();
  if (explicit) return explicit;

  // A model saved from the REPL `models` flow (~/.transcode.json) applies
  // everywhere — REPL, ACP (`transcode acp`), and model checks — so an
  // integration host without an explicit model gets the user's choice.
  const preferred = preferredModelId();
  if (preferred) return preferred;

  if (anthropicAuthToken() || anthropicGatewayUrl()) {
    const fable = fableModelName();
    if (fable) return `anthropic:${fable}`;
  }

  const anthropicModel = process.env.ANTHROPIC_MODEL?.trim();
  if (anthropicModel) return `anthropic:${anthropicModel}`;

  return 'gpt';
}

function apiKeyFor(envKey: string): string {
  const direct = process.env[envKey]?.trim();
  if (direct) return direct;

  if (envKey === 'ANTHROPIC_API_KEY') {
    const token = anthropicAuthToken();
    if (token) return token;
  }

  return (process.env.TRANSCODE_API_KEY ?? '').trim();
}

function maxTokens(): number | undefined {
  return resolveMaxTokens(process.env);
}

/**
 * Resolve a model spec into a concrete model configuration.
 *
 * Accepted forms:
 *   - a registry id (gpt, deepseek, glm, glmc, minimax, kimi)
 *   - provider:model (openai:gpt-4o, anthropic:claude-sonnet-4, deepseek:deepseek-v4-pro, ...)
 *   - a bare model name, routed by its name / TRANSCODE_DEFAULT_PROVIDER
 *   - an empty string, falling back to TRANSCODE_MODEL, the Fable/Anthropic
 *     gateway settings, then "gpt"
 */
export function resolveModel(spec?: string): ResolvedModel {
  const raw = (spec?.trim() || defaultModelSpec()).trim();

  // User profiles win over built-in registry ids (same name = override).
  // #31 (record-only): a HAND-EDITED profile whose name contains ':' can
  // never reach this lookup — such a spec parses as prefix:model below —
  // and both catalogs skip it (#32). The REPL's saveCustomProfile never
  // writes such names, so the edge is reachable only by hand-editing the
  // config; accepted as-is. Note a hand-named profile shadowing a vendor
  // prefix ('glm') DOES win below — by design, same as bare ids.
  const profile = raw.includes(':') ? undefined : loadConfig().profiles?.[raw];
  if (profile?.baseUrl && profile.model) {
    return {
      id: raw,
      name: `${raw} · ${profile.model}`,
      provider: 'openai',
      model: profile.model,
      baseUrl: profile.baseUrl,
      envKey: profile.envKey ?? keyIdToEnvKey(profile.keyId) ?? 'TRANSCODE_API_KEY',
      // Carried internally for key resolution; harmless extra field.
      ...({ keyId: profile.keyId } as object),
    } as ResolvedModel;
  }

  if (raw.toLowerCase() === 'fable') {
    const fable = fableModelName();
    if (fable) {
      return {
        id: 'fable',
        name: fable,
        provider: 'anthropic',
        model: fable,
        baseUrl: anthropicGatewayUrl(),
        envKey: 'ANTHROPIC_API_KEY',
      };
    }
  }

  if (isKnownModelId(raw)) {
    const cfg =
      MODEL_REGISTRY[raw] ??
      MODEL_REGISTRY[raw.toLowerCase() as ModelId];
    if (raw.toLowerCase() === 'custom') {
      const saved = loadConfig().custom;
      return {
        id: raw,
        name: saved?.model ? `${cfg.name} · ${saved.model}` : cfg.name,
        provider: cfg.provider,
        model: saved?.model ?? '',
        baseUrl: saved?.baseUrl ?? '',
        envKey: cfg.envKey,
      };
    }
    return {
      id: raw,
      name: cfg.name,
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      envKey: cfg.envKey,
    };
  }

  const colon = raw.indexOf(':');
  if (colon > 0) {
    const prefix = raw.slice(0, colon).toLowerCase();
    const model = raw.slice(colon + 1);
    // gw1:model-a routes through a saved custom gateway (multi-model per
    // gateway); profiles win over vendor prefixes by name, like bare ids.
    // (#31: a hand-edited profile named 'a:b' is unreachable here — the
    // prefix/model split makes its own name a different spec.)
    const profile = loadConfig().profiles?.[raw.slice(0, colon)];
    if (profile?.baseUrl && profile.model && model) {
      return {
        id: raw,
        name: `${raw.slice(0, colon)} · ${model}`,
        provider: 'openai',
        model,
        baseUrl: profile.baseUrl,
        envKey: profile.envKey ?? keyIdToEnvKey(profile.keyId) ?? 'TRANSCODE_API_KEY',
        ...({ keyId: profile.keyId } as object),
      } as ResolvedModel;
    }
    const defaults = PROVIDER_DEFAULTS[prefix];
    if (defaults && model) {
      const custom = prefix === 'custom' ? loadConfig().custom : undefined;
      return {
        id: raw,
        name: `${prefix}/${model}`,
        provider: defaults.provider,
        model,
        baseUrl:
          custom?.baseUrl ??
          (defaults.provider === 'anthropic' ? anthropicGatewayUrl() : defaults.baseUrl),
        envKey: defaults.envKey,
        ...(prefix === 'openai' ? { useResponsesApi: true } : {}),
      };
    }
  }

  // Bare unknown model name: route through a provider guessed from the name,
  // then fall back to TRANSCODE_DEFAULT_PROVIDER. This lets transonce/multica
  // users type a model id without remembering the provider:model syntax.
  const lower = raw.toLowerCase();
  let fallback = PROVIDER_DEFAULTS[defaultProvider()] ?? PROVIDER_DEFAULTS.openai;
  if (lower.startsWith('claude')) fallback = PROVIDER_DEFAULTS.anthropic;
  else if (lower.startsWith('deepseek')) fallback = PROVIDER_DEFAULTS.deepseek;
  else if (lower.startsWith('glm')) fallback = PROVIDER_DEFAULTS.glm;
  else if (lower.startsWith('moonshot') || lower.startsWith('kimi')) {
    fallback = PROVIDER_DEFAULTS.kimi;
  } else if (lower.startsWith('minimax')) fallback = PROVIDER_DEFAULTS.minimax;

  // An Anthropic-compatible gateway can host arbitrary model names. Prefer it
  // when the guessed provider has no credentials of its own.
  if (fallback.provider !== 'anthropic' && anthropicGatewayUrl()) {
    const guessedKey = process.env[fallback.envKey]?.trim();
    if (!guessedKey) {
      return {
        id: raw,
        name: fallbackLabel(raw, 'anthropic'),
        provider: 'anthropic',
        model: raw,
        baseUrl: anthropicGatewayUrl(),
        envKey: 'ANTHROPIC_API_KEY',
      };
    }
  }

  return {
    id: raw,
    name: fallbackLabel(raw, fallback.provider),
    provider: fallback.provider,
    model: raw,
    baseUrl: fallback.baseUrl,
    envKey: fallback.envKey,
    ...(fallback === PROVIDER_DEFAULTS.openai ? { useResponsesApi: true } : {}),
  };
}

/**
 * Display name for the bare-name fallback (#35b): '@'-shaped specs are
 * minted exclusively by customProfileName for saved gateways — reaching the
 * fallback means that gateway is gone. Routing keeps the id as typed (the
 * call will fail honestly at the endpoint), but the NAME says which channel
 * carried the fallback instead of silently posing as a resolvable model —
 * same honesty pattern as switchNote's 实际生效. Plain bare names (the
 * transonce/multica feature) keep their unlabelled form.
 */
function fallbackLabel(raw: string, channel: string): string {
  return raw.includes('@') ? `${raw}（经 ${channel} 通道回退）` : raw;
}

function baseUrlFor(resolved: ResolvedModel): string | undefined {
  if (process.env.TRANSCODE_BASE_URL) return process.env.TRANSCODE_BASE_URL;
  if (resolved.provider === 'anthropic') {
    return resolved.baseUrl ?? anthropicGatewayUrl();
  }
  return (
    resolved.baseUrl ||
    process.env.OPENAI_BASE_URL ||
    process.env.OPENAI_API_BASE ||
    (resolved.envKey === 'OPENAI_API_KEY' ? 'https://api.openai.com/v1' : undefined)
  );
}

/** Effective endpoint for live model discovery, including environment overrides. */
export function endpointUrl(specOrId: string): string | undefined {
  return baseUrlFor(resolveModel(specOrId));
}

/** Display name for the model selected by the environment, if it is not a registry id. */
export function envModelLabel(): string | undefined {
  const resolved = resolveModel();
  return isKnownModelId(resolved.id) ? undefined : resolved.model;
}

export function createModel(spec?: string): TransProvider {
  const resolved = resolveModel(spec);
  // Keys entered in the REPL (`models` flow) take precedence over the
  // environment, so switching models in the session actually works. The
  // key may be empty — local deployments (Ollama/vLLM/LM Studio) have
  // none; buildChatModel substitutes a client-side placeholder.
  const apiKey = lookupApiKey(resolved.id) ?? '';

  const baseUrl = baseUrlFor(resolved);
  const model = buildChatModel(resolved, apiKey, baseUrl, maxTokens());

  return {
    modelId: resolved.id,
    model,
    config: {
      name: resolved.name,
      provider: resolved.provider,
      model: resolved.model,
      baseUrl,
      envKey: resolved.envKey,
    },
  };
}

/** Placeholder fed to client constructors when no key exists: the LangChain
 * clients reject an empty key at construction, while local no-auth endpoints
 * ignore the Authorization header it produces. Never persisted or shown. */
const NO_KEY = 'no-key';

function buildChatModel(
  resolved: ResolvedModel,
  apiKey: string,
  baseUrl: string | undefined,
  tokens: number | undefined,
): BaseChatModel {
  const effectiveKey = apiKey || NO_KEY;
  if (resolved.provider === 'anthropic') {
    // Only use bearer auth when there is no explicit ANTHROPIC_API_KEY, so a
    // real Anthropic endpoint never receives both x-api-key and Authorization.
    const authToken = process.env.ANTHROPIC_API_KEY?.trim() ? '' : anthropicAuthToken();
    return new ChatAnthropic({
      modelName: resolved.model,
      anthropicApiKey: effectiveKey,
      ...(baseUrl ? { anthropicApiUrl: baseUrl } : {}),
      ...(authToken ? { clientOptions: { authToken } } : {}),
      temperature: 0,
      // Anthropic requires max_tokens; keep a fixed floor when unrestricted.
      maxTokens: tokens ?? 8192,
      // 历史 workaround:@langchain/anthropic 0.x 默认 top_k/top_p = -1 且逐请求
      // 转发,严格网关拒收("top_p is in (0, 1.0]")。1.x 已上游修复(默认
      // undefined,未设不转发 — utils/params.js getSamplingParams);此处显式
      // undefined 仅作防御保留,序列化时该键自然消失。
      invocationKwargs: { top_k: undefined, top_p: undefined },
      maxRetries: 2, // transport instability (429/5xx) with SDK backoff
    });
  }
  if (resolved.id.toLowerCase() === 'gpt' && !resolved.model) {
    throw new Error('请先在 /models → OpenAI 选择模型，或指定 openai:<模型 ID>。');
  }
  if (!baseUrl && /custom/.test(resolved.id)) {
    throw new Error('Custom gateway is not configured yet — set a base URL and model first.');
  }
  return new ChatOpenAI({
    modelName: resolved.model,
    useResponsesApi: resolved.useResponsesApi,
    apiKey: effectiveKey,
    ...(resolved.useResponsesApi ? {} : { temperature: 0 }),
    // undefined = 不设上限(思考模型的 reasoning 计入 max_tokens,固定
    // 8192 会在长思考轮把正文截没 → 空响应)。TRANSCODE_MAX_TOKENS 可显式限制。
    ...(tokens !== undefined ? { maxTokens: tokens } : {}),
    maxRetries: 2, // transport instability (429/5xx) with SDK backoff
    // GLM 等 OpenAI 兼容网关要求 assistant 历史 tool_calls 的 arguments 为
    // 字符串;LangChain 以对象出站会在第二轮起被网关以 1210 拒绝并表现为
    // 空流(多轮工具调用全部丢失)。出站前改写,合规网关零影响。
    configuration: {
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      fetch: toolCallArgsSafeFetch,
    },
  });
}

/** True when the URL path already ends in an API version segment (/v1, /v4, /v1beta…). */
function hasVersionPath(url: string): boolean {
  try {
    return /\/v\d+[a-z]*$/i.test(new URL(url).pathname);
  } catch {
    return true; // not a URL — nothing sensible to suggest
  }
}

/**
 * Connectivity check used by the /models flow: one minimal completion with a
 * short timeout. Returns a readable message for the UI either way, plus the
 * address that was actually verified.
 *
 * `staged` is a custom gateway still being set up: it is verified against the
 * given address without being saved first, so a failed check never
 * overwrites what is already configured.
 */
export async function verifyModel(
  spec: string,
  apiKeyOverride?: string,
  staged?: { baseUrl: string; model: string },
): Promise<{ ok: boolean; message: string; served?: string; baseUrl?: string }> {
  const resolved = staged
    ? { ...resolveModel(spec), baseUrl: staged.baseUrl, model: staged.model, useResponsesApi: undefined }
    : resolveModel(spec);
  // An empty key is allowed — local no-auth endpoints verify fine without
  // one; an endpoint that demands auth answers 401 and the failure path
  // guides the user back to the key prompt.
  const apiKey = apiKeyOverride?.trim() || lookupApiKey(resolved.id) || '';

  let baseUrl = baseUrlFor(resolved);
  // A custom gateway can be saved with a root address (the
  // ANTHROPIC_BASE_URL convention). Resolve the path the gateway actually serves,
  // and remember it so the saved entry heals on its next verification. An
  // explicit TRANSCODE_BASE_URL override is not the saved entry's address:
  // resolving it must never rewrite the entry. Neither is a staged one.
  if (baseUrl && isCustomModelSpec(resolved.id) && !process.env.TRANSCODE_BASE_URL) {
    const effective = await resolveGatewayBaseUrl(baseUrl, apiKey);
    if (effective !== baseUrl) {
      baseUrl = effective;
      if (!staged) rememberGatewayBaseUrl(resolved.id, effective);
    }
  }
  try {
    const model = buildChatModel(resolved, apiKey, baseUrl, 16);
    // generate(), not invoke(): invoke() indexes generations[0][0].message
    // unchecked, so a gateway answering 200 with a non-completion body
    // (NewAPI serves its web page on every non-/v1 path) surfaces as a bare
    // TypeError. generate() hands the empty result back for a real reason.
    const { generations } = await Promise.race([
      model.generate([['ping']]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('连接超时（10s）')), 10_000).unref?.(),
      ),
    ]);
    // LLMResult is typed with the text-only Generation; a chat model's
    // entries also carry the reply message.
    const first = generations[0]?.[0] as { message?: { response_metadata?: Record<string, unknown> } } | undefined;
    if (!first) {
      // A 2xx without a completion: the address points at a web page or a
      // non-OpenAI API. A root address (the ANTHROPIC_BASE_URL
      // convention) is the usual cause — the OpenAI-style path carries /v1.
      const hint =
        baseUrl && !hasVersionPath(baseUrl) ? `，例如 ${baseUrl.replace(/\/+$/, '')}/v1` : '';
      return {
        ok: false,
        message:
          '网关返回的不是模型响应（HTTP 成功但内容不是 OpenAI 格式，通常是地址指向了网页或非 API 路径）。' +
          `请确认 BASE_URL 是 OpenAI 兼容的 API 根路径${hint}。`,
      };
    }
    const modelName = first.message?.response_metadata?.model_name;
    const served = typeof modelName === 'string' ? modelName : undefined;
    return {
      ok: true,
      served,
      baseUrl,
      message: `连通正常${served ? `（实际模型 ${served}）` : ''}`,
    };
  } catch (error) {
    const raw = (error as Error).message ?? String(error);
    return { ok: false, message: raw.length > 300 ? `${raw.slice(0, 300)}…` : raw };
  }
}

/**
 * Switch-line copy for applyModelSwitch: appends the effectively served
 * model when the gateway maps the picked name onto a different one
 * (e.g. glm-4.6 → glm-5.3-flash).
 */
export function switchNote(displayName: string, pickedModel: string, served?: string): string {
  if (served && served !== pickedModel) {
    return `已切换到 ${displayName}（实际生效 ${served}）`;
  }
  return `已切换到 ${displayName}`;
}

/** History line for a removed custom gateway; names the roles it unassigned, if any. */
export function deletedGatewayNote(removal: CustomGatewayRemoval): string {
  const roles = removal.roles.length > 0 ? ` · 已解除角色路由: ${removal.roles.join(', ')}` : '';
  return `已删除自定义模型 ${removal.model}（${removal.baseUrl}）${roles}`;
}

// ---- REPL key/model persistence (~/.transcode.json) ----

const keyStore = new Map<string, string>(
  Object.entries(loadConfig().apiKeys ?? {}),
);

/** Register an API key for a registry model and persist it to disk. */
export function registerApiKey(id: string, apiKey: string): void {
  // Empty = the user chose to run keyless (local deployment): persisting an
  // empty string would shadow the env-var fallback with a blank key.
  if (!apiKey.trim()) return;
  keyStore.set(id, apiKey);
  const cfg = loadConfig();
  cfg.apiKeys = { ...(cfg.apiKeys ?? {}), [id]: apiKey };
  saveConfig(cfg);
}

/** Key registered via the REPL, if any (env vars are the fallback). */
export function registeredApiKey(id: string): string | undefined {
  return keyStore.get(id);
}

/** Test helper: forget all REPL-registered keys. */
export function clearRegisteredApiKeys(): void {
  keyStore.clear();
}

/**
 * Resolves the API key for a spec or registry id: exact match first, then
 * the vendor prefix ("deepseek:deepseek-reasoner" → "deepseek"), then any
 * vendor sharing the same env credential family (glmc reuses the glm key),
 * then the environment.
 */
function keyCandidates(trimmed: string): string[] {
  // The picker opens gpt, but commits the prefix of openai:<model>.
  if (trimmed.toLowerCase() === 'gpt' && !isCustomModelSpec(trimmed) && !isCustomModelSpec('openai')) {
    return ['openai', 'gpt'];
  }
  return [trimmed, trimmed.split(':')[0]!];
}

export function lookupApiKey(specOrId: string): string | undefined {
  const trimmed = specOrId.trim();
  const candidates = keyCandidates(trimmed);
  const resolved = resolveModel(trimmed);
  for (const [id, config] of Object.entries(MODEL_REGISTRY)) {
    if (config.envKey === resolved.envKey) candidates.push(id);
  }
  const storedKeys = loadConfig().apiKeys;
  for (const candidate of candidates) {
    // Own-property only: the prototype chain holds no keys (#8 follow-up).
    const fromStore =
      storedKeys && Object.prototype.hasOwnProperty.call(storedKeys, candidate)
        ? storedKeys[candidate]
        : undefined;
    const key = keyStore.get(candidate) ?? fromStore;
    if (key) return key;
  }
  return apiKeyFor(resolved.envKey) || undefined;
}

/**
 * STRICT per-channel configured key — the /models key-first gate's notion
 * of "this channel already has a key". Mirrors lookupApiKey's candidate
 * chain (keyStore/saved store, spec prefix, same-envKey sibling channels,
 * the channel's OWN env var) but WITHOUT apiKeyFor's cross-channel
 * TRANSCODE_API_KEY blanket fallback: a generic gateway key must not make
 * every vendor look keyed (that skipped the key phase and left curated
 * lists whose live fetch then silently failed on the wrong credential).
 * 'custom' keeps TRANSCODE_API_KEY — that IS its own envKey, not a fallback.
 */
export function channelConfiguredKey(specOrId: string): string | undefined {
  const trimmed = specOrId.trim();
  const resolved = resolveModel(trimmed);
  const candidates = keyCandidates(trimmed);
  for (const [id, config] of Object.entries(MODEL_REGISTRY)) {
    if (config.envKey === resolved.envKey) candidates.push(id);
  }
  const storedKeys = loadConfig().apiKeys;
  for (const candidate of candidates) {
    // Own-property only: the prototype chain holds no keys (#8 follow-up).
    const fromStore =
      storedKeys && Object.prototype.hasOwnProperty.call(storedKeys, candidate)
        ? storedKeys[candidate]
        : undefined;
    const key = keyStore.get(candidate) ?? fromStore;
    if (key) return key;
  }
  const direct = process.env[resolved.envKey]?.trim();
  if (direct) return direct;
  if (resolved.envKey === 'ANTHROPIC_API_KEY') {
    const token = anthropicAuthToken();
    if (token) return token;
  }
  return undefined;
}

/**
 * Live catalog for hosts: the models each KEY-CONFIGURED channel actually
 * serves, fetched in parallel from GET /models with per-channel fallback
 * (vendors → curated list, gateways → configured model). Channels without
 * a key never appear — same rule as the sync snapshot. The fetcher is
 * injectable for tests; the default hits the network with a 5s timeout.
 */
export async function fetchSelectableModelsLive(
  fetchModels: (baseUrl: string, apiKey?: string) => Promise<string[]> = fetchEndpointModels,
): Promise<{ modelId: string; name: string }[]> {
  // #33: results assemble in CHANNEL order after Promise.all — completion
  // order must not shuffle the catalog between calls.
  const jobs: Promise<Array<{ modelId: string; name: string }>>[] = [];

  for (const id of Object.keys(MODEL_REGISTRY) as ModelId[]) {
    if (id === 'custom') continue; // ships via listCustomGateways
    const key = lookupApiKey(id);
    if (!key) continue;
    const baseUrl = baseUrlFor(resolveModel(id))?.replace(/\/$/, '');
    const registryName = MODEL_REGISTRY[id].name;
    jobs.push((async () => {
      let live: string[] = [];
      try {
        live = baseUrl ? await fetchModels(baseUrl, key) : [];
      } catch {
        live = []; // channel-level fallback: curated list
      }
      const models = live.length > 0 ? live : vendorModels(id);
      return models.map((model) => ({
        modelId: vendorModelSpec(id, model),
        name: `${registryName} ${model}`,
      }));
    })());
  }

  for (const gateway of listCustomGateways()) {
    if (gateway.spec.includes(':')) continue; // #32: unvalidatable ids
    const key = lookupApiKey(gateway.spec);
    jobs.push((async () => {
      let live: string[] = [];
      try {
        // #35: same root-address probe as listEndpointModels — a root
        // gateway's live multi-model list must not degrade to the single
        // configured model here either.
        live = await probeEndpointModels(gateway.baseUrl.replace(/\/$/, ''), key, fetchModels);
      } catch {
        live = []; // channel-level fallback: configured model
      }
      const models = live.length > 0 ? live : [gateway.model];
      return models.map((model) => ({
        modelId: `${gateway.spec}:${model}`,
        name: `${gateway.spec} ${model}`,
      }));
    })());
  }

  const byId = new Map<string, { modelId: string; name: string }>();
  for (const entries of await Promise.all(jobs)) {
    for (const entry of entries) {
      if (!byId.has(entry.modelId)) byId.set(entry.modelId, entry);
    }
  }
  return [...byId.values()];
}

/** Persists the custom gateway chosen in the /models flow. */
export function setCustomModel(custom: { baseUrl: string; model: string }): void {
  const cfg = loadConfig();
  cfg.custom = { baseUrl: custom.baseUrl, model: custom.model };
  saveConfig(cfg);
}

/** A saved OpenAI-compatible gateway the /models flow can switch to. */
export interface CustomGatewayEntry {
  /** Spec to switch with: "custom" for the legacy slot, the profile name otherwise. */
  spec: string;
  model: string;
  baseUrl: string;
}

/** True for the custom slot, a custom:MODEL spec, or a saved custom gateway (user profile). */
export function isCustomModelSpec(spec: string): boolean {
  return spec === 'custom' || spec.startsWith('custom:') || loadConfig().profiles?.[spec] !== undefined;
}

/**
 * Saved custom gateways: the legacy `custom` slot plus every user profile
 * naming both an address and a model (resolveModel treats each profile as an
 * OpenAI-compatible endpoint).
 */
export function listCustomGateways(): CustomGatewayEntry[] {
  const cfg = loadConfig();
  const entries: CustomGatewayEntry[] = [];
  if (cfg.custom?.baseUrl && cfg.custom.model) {
    entries.push({ spec: 'custom', model: cfg.custom.model, baseUrl: cfg.custom.baseUrl });
  }
  for (const [name, profile] of Object.entries(cfg.profiles ?? {})) {
    if (profile?.baseUrl && profile.model) {
      entries.push({ spec: name, model: profile.model, baseUrl: profile.baseUrl });
    }
  }
  return entries;
}

/** Characters a model spec can carry (no ":" or "/" — resolveModel would parse those). */
function nameSlug(text: string): string {
  return text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Name for a saved custom gateway: the model id, plus the gateway host once
 * the same model id already names another endpoint or a built-in vendor.
 * Re-creating the same model on the same gateway keeps its name, so that
 * entry is updated in place instead of duplicated.
 */
export function customProfileName(model: string, baseUrl: string): string {
  const profiles = loadConfig().profiles ?? {};
  const usable = (name: string): boolean => {
    const existing = Object.prototype.hasOwnProperty.call(profiles, name) ? profiles[name] : undefined;
    if (existing) return existing.baseUrl === baseUrl && existing.model === model;
    return !isKnownModelId(name);
  };
  const base = nameSlug(model) || 'model';
  if (usable(base)) return base;
  let host = 'gateway';
  try {
    host = nameSlug(new URL(baseUrl).host) || 'gateway';
  } catch {
    // unparsable address — the generic suffix still keeps the name unique
  }
  const qualified = `${base}@${host}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? qualified : `${qualified}-${n}`;
    if (usable(name)) return name;
  }
}

/** Persists a custom gateway chosen in the /models flow as a user profile, so several can coexist. */
export function saveCustomProfile(custom: { baseUrl: string; model: string }): string {
  const name = customProfileName(custom.model, custom.baseUrl);
  const cfg = loadConfig();
  cfg.profiles = {
    ...(cfg.profiles ?? {}),
    [name]: { baseUrl: custom.baseUrl, model: custom.model, keyId: name },
  };
  saveConfig(cfg);
  return name;
}

/** What removing a saved custom gateway took with it. */
export interface CustomGatewayRemoval {
  model: string;
  baseUrl: string;
  /** Roles that routed to the entry and are now unassigned. */
  roles: string[];
}

/**
 * Removes a saved custom gateway (a user profile, or the legacy `custom`
 * slot) together with everything that is only its own: the key stored under
 * its name, its context budget and the roles routing to it. One config
 * write. Null when no saved gateway is listed under `spec`.
 */
export function deleteCustomGateway(spec: string): CustomGatewayRemoval | null {
  const entry = listCustomGateways().find(candidate => candidate.spec === spec);
  if (!entry) return null;
  const legacy = spec === 'custom';
  const cfg = loadConfig();
  if (legacy) delete cfg.custom;
  const profiles = { ...(cfg.profiles ?? {}) };
  delete profiles[spec];
  cfg.profiles = profiles;
  // The key under the entry's name is its own only while no remaining
  // profile borrows it (one written by hand may name it as keyId).
  const keyIsOwn = !Object.values(profiles).some(profile => profile?.keyId === spec);
  if (keyIsOwn) {
    cfg.apiKeys = { ...(cfg.apiKeys ?? {}) };
    delete cfg.apiKeys[spec];
    keyStore.delete(spec);
  }
  // A role left routing to the removed entry would fall through to the
  // default vendor under the entry's bare name: unassign it instead. The
  // legacy slot also serves every "custom:MODEL" spec.
  const routing = cfg.routing ?? {};
  const routesTo = (target: string): boolean => target === spec || (legacy && target.startsWith('custom:'));
  const roles = Object.keys(routing).filter(role => routesTo(routing[role]!));
  if (roles.length > 0) {
    cfg.routing = Object.fromEntries(Object.entries(routing).filter(([, target]) => !routesTo(target)));
  }
  const auto = cfg.autoCompact;
  if (auto && typeof auto === 'object') {
    const byModel = { ...(auto.byModel ?? {}) };
    delete byModel[spec];
    cfg.autoCompact = { ...auto, byModel };
  }
  saveConfig(cfg);
  return { model: entry.model, baseUrl: entry.baseUrl, roles };
}

/**
 * Remembers the path a saved custom gateway or user profile actually serves
 * (a root address heals into its versioned one).
 */
function rememberGatewayBaseUrl(id: string, baseUrl: string): void {
  const cfg = loadConfig();
  const profile = cfg.profiles?.[id];
  if (profile) {
    cfg.profiles = { ...cfg.profiles, [id]: { ...profile, baseUrl } };
  } else if (cfg.custom && (id === 'custom' || id.startsWith('custom:'))) {
    cfg.custom = { ...cfg.custom, baseUrl };
  } else {
    return; // nothing saved to heal
  }
  saveConfig(cfg);
}

/** Maps a key store id onto a sensible env var name (glm → GLM_API_KEY). */
function keyIdToEnvKey(keyId: string | undefined): string | undefined {
  if (!keyId) return undefined;
  const registry = MODEL_REGISTRY[keyId as ModelId];
  if (registry) return registry.envKey;
  return `${keyId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
}

/** Role → profile routing table. */
export function getRouting(): Record<string, string> {
  return { ...(loadConfig().routing ?? {}) };
}

/**
 * Newest-generation-first ordering for a live model list: numeric runs
 * compare pairwise, descending ('glm-5.3' > 'glm-4.6' > 'glm-4.5-air');
 * on a version tie the shorter base name leads ('glm-5.3' before
 * 'glm-5.3-flashx'), then alphabetical.
 */
function newestFirst(a: string, b: string): number {
  const digits = (s: string): number[] => (s.match(/\d+/g) ?? []).map(Number);
  const na = digits(a);
  const nb = digits(b);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const da = na[i] ?? -1;
    const db = nb[i] ?? -1;
    if (da !== db) return db - da;
  }
  if (a.length !== b.length) return a.length - b.length;
  return a.localeCompare(b);
}

/** GET {baseUrl}/models on an OpenAI-compatible gateway: the served ids, or [] when it is not one. */
async function fetchEndpointModels(baseUrl: string, apiKey?: string): Promise<string[]> {
  try {
    const official = new URL(baseUrl).origin === 'https://api.openai.com';
    const response = await Promise.race([
      providerFetch(`${baseUrl}/models`, {
        redirect: 'error',
        headers: official
          ? (apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
          : authHeaders(apiKey),
      }),
      new Promise<Response>((_, reject) => {
        // unref: the losing timer must not keep the CLI process alive for
        // Allow time for direct connect plus one proxy attempt on OpenAI.
        const timer = setTimeout(() => reject(new Error('timeout')), official ? 10_000 : 5_000);
        timer.unref?.();
      }),
    ]);
    if (!response.ok) return [];
    const body = (await response.json()) as { data?: Array<{ id?: string }> };
    const ids = (body.data ?? [])
      .map((entry) => entry?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return [...new Set(ids)].sort(newestFirst);
  } catch {
    return [];
  }
}

/**
 * Root-address probe shared by the live model surfaces (#35): NewAPI-style
 * gateways answer the ROOT /models with a 200 web page — try the typed base
 * first, then /v1 once. Versioned bases go straight through. Same order as
 * resolveGatewayBaseUrl, so already-versioned flows never double-probe.
 */
async function probeEndpointModels(
  baseUrl: string,
  apiKey: string | undefined,
  fetchModels: (baseUrl: string, apiKey?: string) => Promise<string[]> = fetchEndpointModels,
): Promise<string[]> {
  if (hasVersionPath(baseUrl)) return fetchModels(baseUrl, apiKey);
  const typed = await fetchModels(baseUrl, apiKey);
  return typed.length > 0 ? typed : fetchModels(`${baseUrl}/v1`, apiKey);
}

/**
 * Live model list from an endpoint's OpenAI-compatible GET /models, so the
 * /models picker shows what the gateway actually serves (Zhipu's coding
 * endpoint, for one, maps old names to newer generations). Empty list on
 * any failure — callers fall back to the curated list. The override form
 * queries an in-progress custom gateway before it is saved.
 */
export async function listEndpointModels(
  specOrId: string,
  override?: { baseUrl?: string; apiKey?: string },
): Promise<string[]> {
  try {
    const baseUrl = (override?.baseUrl ?? baseUrlFor(resolveModel(specOrId)))?.replace(/\/$/, '');
    if (!baseUrl) return [];
    const apiKey = override?.apiKey ?? lookupApiKey(resolveModel(specOrId).id);
    return probeEndpointModels(baseUrl, apiKey);
  } catch {
    return [];
  }
}

/**
 * Effective OpenAI-style base URL for an address typed by the user. The
 * ANTHROPIC_BASE_URL convention of mainstream terminal Agent CLIs is the
 * gateway root (http://host:3000) while
 * OpenAI-style clients need the versioned path (http://host:3000/v1): on
 * NewAPI every non-/v1 path answers 200 with the web page, so the root
 * address fails only as an empty completion. The typed URL wins when its
 * /models answers; an unversioned path is then probed once with /v1
 * appended. Anything else comes back as typed.
 */
export async function resolveGatewayBaseUrl(baseUrl: string, apiKey?: string): Promise<string> {
  const typed = baseUrl.trim().replace(/\/+$/, '');
  if (hasVersionPath(typed)) return typed;
  if ((await fetchEndpointModels(typed, apiKey)).length > 0) return typed;
  const versioned = `${typed}/v1`;
  return (await fetchEndpointModels(versioned, apiKey)).length > 0 ? versioned : typed;
}

/** Set (or clear with "-") a role's profile. */
export function setRouting(role: string, profile: string): void {
  if (!role.trim()) throw new Error('Role name cannot be empty.');
  const cfg = loadConfig();
  cfg.routing = { ...(cfg.routing ?? {}) };
  if (profile.trim() === '-') delete cfg.routing[role];
  else cfg.routing[role] = profile.trim();
  saveConfig(cfg);
}

/** Resolve a role name to its routed model, if configured. */
export function resolveRole(role: string): ResolvedModel | undefined {
  const profile = getRouting()[role];
  if (!profile) return undefined;
  return resolveModel(profile);
}

/**
 * One-shot delegation to a routed role (used by the ask_model tool): sends
 * the prompt — optionally with base64 images for vision roles — to the
 * role's model and returns its text answer.
 */
/** Pull aux-call token usage out of a model response — undefined when the
 * gateway reported none (honest absence, never fabricated zeros). */
export function extractUsage(
  response: { usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown } },
): { input?: number; output?: number } | undefined {
  const meta = response.usage_metadata;
  if (!meta) return undefined;
  const usage = {
    ...(typeof meta.input_tokens === 'number' ? { input: meta.input_tokens } : {}),
    ...(typeof meta.output_tokens === 'number' ? { output: meta.output_tokens } : {}),
  };
  return usage.input !== undefined || usage.output !== undefined ? usage : undefined;
}

export async function askRole(
  role: string,
  prompt: string,
  images?: Array<{ data: string; mediaType: string }>,
  opts?: {
    /** Fires with the routed profile spec, the call's usage (when the gateway
     * reported it) and the call's duration ms. */
    onUsage?: (usage: { model: string; input?: number; output?: number; ms: number }) => void;
  },
): Promise<string> {
  const routing = getRouting();
  const profile = routing[role];
  if (!profile) {
    const names = Object.keys(routing).join(', ');
    throw new Error(`Unknown role "${role}". Configured roles: ${names || '(none — set one with /route)'}`);
  }

  const provider = createModel(profile);
  const content = images?.length
    ? ([
        { type: 'text', text: prompt },
        ...images.map((image) => ({
          type: 'image_url' as const,
          image_url: { url: `data:${image.mediaType};base64,${image.data}` },
        })),
      ] as unknown as string)
    : prompt;

  const startMs = Date.now();
  const response = (await Promise.race([
    provider.model.invoke(content),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('角色模型超时（180s）')), 180_000),
    ),
  ])) as { content: unknown; usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown } };

  const usage = extractUsage(response);
  if (usage) opts?.onUsage?.({ model: profile, ...usage, ms: Date.now() - startMs });

  if (typeof response.content === 'string') return response.content;
  if (Array.isArray(response.content)) {
    return response.content
      .map((block) =>
        block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

/** Model chosen in the REPL on a previous run, if any. */
export function preferredModelId(): string | undefined {
  const cfg = loadConfig();
  const saved = cfg.model?.trim();
  // Ignore the retired built-in, but keep a user-defined profile of the same name.
  if (saved?.toLowerCase() === 'opus' && !cfg.profiles?.[saved]?.model) return undefined;
  return saved || undefined;
}

/** Local cycle only: a channel key alone never opts in its catalog. */
export function configuredModelIds(): string[] {
  const cfg = loadConfig();
  const ids = new Set(listCustomGateways().map(g => g.spec).filter(id => !id.includes(':')));
  const ordered = new Set(ids);
  const choices = Array.isArray(cfg.configuredModels) ? cfg.configuredModels : [];
  for (const spec of [...choices, cfg.model]) {
    if (typeof spec === 'string' && spec.trim().toLowerCase() === 'gpt' && !isCustomModelSpec(spec)) continue;
    if (typeof spec === 'string' && spec.trim() && !validateModelSpec(spec) &&
        (!isCustomModelSpec(spec) || cfg.custom?.baseUrl)) ids.add(spec);
  }
  // Older configs only saved the channel key. Use one default for each
  // such channel, never its full catalog or a sibling sharing credentials.
  // Keep registry order stable when the first cycle saves that default.
  for (const { id } of getAvailableModels()) {
    if (id === 'custom') continue;
    const prefix = SPEC_PREFIX[id] ?? id;
    const selected = [...ids].filter(spec => spec === id || spec.startsWith(`${prefix}:`));
    if (selected.length) {
      for (const spec of selected) ordered.add(spec);
    } else if (MODEL_REGISTRY[id].model && (cfg.apiKeys?.[id]?.trim() || cfg.apiKeys?.[prefix]?.trim())) {
      ordered.add(vendorModelSpec(id, MODEL_REGISTRY[id].model));
    }
  }
  for (const spec of ids) ordered.add(spec);
  return [...ordered];
}

/** Persist the REPL's model choice (registry id or provider:model spec). */
export function setPreferredModel(id: string): void {
  const cfg = loadConfig();
  // Retain the previous explicit choice when migrating a single-model config.
  const choices = new Set(Array.isArray(cfg.configuredModels) ? cfg.configuredModels : []);
  for (const spec of [cfg.model, id]) {
    if (spec && !isCustomModelSpec(spec) && !validateModelSpec(spec)) choices.add(spec);
  }
  if (choices.size) cfg.configuredModels = [...choices];
  cfg.model = id;
  saveConfig(cfg);
}
