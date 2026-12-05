import { AIMessage, type BaseMessage, type MessageContent } from '@langchain/core/messages';
import type { SessionRecord } from './store.js';
import { loadConfig } from '../config.js';

/** Default verbatim window kept on compaction; older turns get distilled. */
export const DEFAULT_KEEP_TURNS = 1;

/** Cap on the transcript fed to the distilling model (protects its context). */
export const TRANSCRIPT_LIMIT = 40_000;

/** Cap on the distilled summary: stop consuming the stream past this. */
export const COMPACT_MAX_SUMMARY_CHARS = 1200;

/** Minimal streaming model surface needed for distillation (mock-friendly).
 * LangChain's model.stream() returns Promise<IterableReadableStream>, plain
 * async generators return the iterable directly — both are accepted. */
export interface CompactModel {
  stream(
    input: string,
  ): AsyncIterable<{ content: unknown; usage_metadata?: { input_tokens?: number; output_tokens?: number } }> |
    Promise<AsyncIterable<{ content: unknown; usage_metadata?: { input_tokens?: number; output_tokens?: number } }>>;
}

const CJK_CHAR = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\u3000-\u303F]/;

/**
 * CJK-calibrated token estimate: ~1.5 chars/token for CJK text, ~4
 * chars/token otherwise (the old chars/4 flat rate underestimated Chinese
 * by 2-3x and compacted far too early on 1M-window models). Tool-call args
 * are included — in a coding session they are often the largest text.
 */
export function estimateTokens(messages: BaseMessage[]): number {
  let cjk = 0;
  let other = 0;
  const count = (text: string): void => {
    for (const ch of text) {
      if (CJK_CHAR.test(ch)) cjk++;
      else other++;
    }
  };
  for (const message of messages) {
    count(contentText(message.content));
    const calls = (message as AIMessage).tool_calls;
    if (calls?.length) count(JSON.stringify(calls));
  }
  return Math.floor(cjk / 1.5 + other / 4);
}

/** Auto-compact decision, token-to-token against the resolved budget. */
export function shouldAutoCompact(
  messages: BaseMessage[],
  cfg: { contextTokens: number },
): boolean {
  return estimateTokens(messages) >= cfg.contextTokens;
}

export type ContextBudgetSource = 'byModel' | 'env' | 'global' | 'default';

export interface ContextBudget {
  tokens: number;
  source: ContextBudgetSource;
  enabled: boolean;
}

const DEFAULT_CONTEXT_TOKENS = 100_000;

/**
 * Layered budget resolution (spec ruling #3): byModel[spec] beats the env
 * override (the interactive per-model pick is the strongest intent), env
 * beats the global config layer, legacy fields fold at read time and are
 * never written back. `enabled: false` gates every consumer; a 0 at any
 * layer is the per-layer off hatch.
 */
export function resolveContextTokens(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
  config: { autoCompact?: unknown } = loadConfig(),
): ContextBudget {
  // The master switch accepts the boolean form too (autoCompact: false);
  // ?? would silently re-enable compaction for explicitly-disabled users.
  const raw = config.autoCompact;
  const auto =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const enabled = raw !== false && auto.enabled !== false;

  const byModel = (auto.byModel as Record<string, number> | undefined)?.[modelId];
  if (typeof byModel === 'number') return { tokens: byModel, source: 'byModel', enabled };

  const envTokens = Number(env.TRANSCODE_COMPACT_TOKENS ?? '');
  if (env.TRANSCODE_COMPACT_TOKENS !== undefined && Number.isFinite(envTokens) && envTokens >= 0) {
    return { tokens: Math.floor(envTokens), source: 'env', enabled };
  }
  const envChars = Number(env.TRANSCODE_COMPACT_CHARS ?? '');
  if (env.TRANSCODE_COMPACT_CHARS !== undefined && Number.isFinite(envChars) && envChars >= 0) {
    return { tokens: Math.floor(envChars / 4), source: 'env', enabled };
  }

  const contextTokens = auto.contextTokens;
  if (typeof contextTokens === 'number') return { tokens: contextTokens, source: 'global', enabled };
  const legacy = auto.thresholdChars;
  if (typeof legacy === 'number' && legacy > 0) {
    return { tokens: Math.floor(legacy / 4), source: 'global', enabled };
  }
  return { tokens: DEFAULT_CONTEXT_TOKENS, source: 'default', enabled };
}

/**
 * Split a message list into leading (pre-first-human) messages and turns.
 * A turn starts at each HumanMessage and owns every AI/Tool message until
 * the next HumanMessage.
 */
export function splitTurns(messages: BaseMessage[]): {
  leading: BaseMessage[];
  turns: BaseMessage[][];
} {
  const leading: BaseMessage[] = [];
  const turns: BaseMessage[][] = [];
  for (const message of messages) {
    if (turns.length === 0 && message.getType() !== 'human') {
      leading.push(message);
      continue;
    }
    if (message.getType() === 'human') turns.push([message]);
    else turns[turns.length - 1]!.push(message);
  }
  return { leading, turns };
}

const contentText = (content: MessageContent): string =>
  typeof content === 'string' ? content : JSON.stringify(content);

function messageLine(message: BaseMessage): string {
  const kind = message.getType();
  const text = contentText(message.content);
  if (kind === 'human') return `用户: ${text}`;
  if (kind === 'tool') return `工具结果: ${text}`;
  if (kind === 'ai') {
    const calls = (message as AIMessage).tool_calls?.map((c) => c.name).join(', ');
    return `助手: ${text}${calls ? ` [调用 ${calls}]` : ''}`;
  }
  return `系统: ${text}`;
}

function renderTranscriptText(turns: BaseMessage[][]): string {
  const body = turns
    .map((msgs, i) => `— 第${i + 1}轮 —\n${msgs.map(messageLine).join('\n')}`)
    .join('\n\n');
  if (body.length <= TRANSCRIPT_LIMIT) return body;
  return `(更早内容已截断)\n${body.slice(-TRANSCRIPT_LIMIT)}`;
}

function buildPrompt(previousSummary: string | undefined, oldTurns: BaseMessage[][]): string {
  const head =
    '把下面的对话历史提炼成一份"前情提要",供后续对话延续上下文使用。' +
    '必须保留:已做的决定与结论、关键事实(涉及的文件、代码、命令、错误)、尚未完成的事项。' +
    '直接输出提要正文,不要标题和客套,不超过 500 字。';
  const prior = previousSummary
    ? `\n已有前情提要(在此基础上合并更新):\n${previousSummary}\n`
    : '';
  return `${head}${prior}\n对话历史:\n${renderTranscriptText(oldTurns)}`;
}

/**
 * Validate a raw keep-turns argument: undefined → default (no opinion),
 * pure digits ≥1 → {keep}, anything else → {error} so callers can show a
 * usage hint and proceed with the default.
 */
export function parseKeepCount(raw: string | undefined): { keep?: number; error?: string } {
  if (raw === undefined) return {};
  if (/^\d+$/.test(raw) && Number(raw) >= 1) return { keep: Number(raw) };
  return { error: `保留轮数需为 ≥1 的整数,已按默认 ${DEFAULT_KEEP_TURNS} 轮执行` };
}

/**
 * Distill turns older than the kept window into `summary`, returning a new
 * record trimmed to [leading, last keepTurns turns]. At or below the window,
 * or on a failed model call, returns the original record unchanged (with
 * `error` set on failure) — callers fall back to a full restore.
 */
export async function compressSession(
  record: SessionRecord,
  model: CompactModel,
  keepTurns = DEFAULT_KEEP_TURNS,
  onDelta?: (delta: string) => void,
): Promise<{
  compressed: boolean;
  record: SessionRecord;
  error?: string;
  /** Distillation call's usage when the gateway reported it (aux-call accounting). */
  usage?: { input?: number; output?: number };
}> {
  const window = Math.max(1, keepTurns);
  const { leading, turns } = splitTurns(record.messages);
  if (turns.length <= window) return { compressed: false, record };
  const keep = turns.slice(-window);
  const old = turns.slice(0, turns.length - window);
  let raw = '';
  let usage: { input?: number; output?: number } | undefined;
  try {
    const stream = await model.stream(buildPrompt(record.summary, old));
    for await (const chunk of stream) {
      const text = typeof chunk.content === 'string' ? chunk.content : '';
      if (text) onDelta?.(text);
      raw += text;
      if (chunk.usage_metadata) {
        const meta = chunk.usage_metadata;
        usage = {
          ...(typeof meta.input_tokens === 'number' ? { input: meta.input_tokens } : {}),
          ...(typeof meta.output_tokens === 'number' ? { output: meta.output_tokens } : {}),
        };
      }
      if (raw.length >= COMPACT_MAX_SUMMARY_CHARS) break;
    }
  } catch (error) {
    return { compressed: false, record, error: error instanceof Error ? error.message : String(error) };
  }
  const summary = raw.slice(0, COMPACT_MAX_SUMMARY_CHARS).trim();
  if (!summary) return { compressed: false, record, error: '模型返回了空前情提要' };
  return {
    compressed: true,
    record: {
      ...record,
      summary,
      messages: [...leading, ...keep.flat()],
      updatedAt: Date.now(),
    },
    ...(usage ? { usage } : {}),
  };
}

/**
 * History entries for the restored view: optional digest first, then one
 * entry per message — human turns as `input` (rule-framed highlight), AI
 * replies as full-length `output`. Tool activity and system messages are
 * not replayed. Rendering is the existing per-entry chat form.
 */
export function transcriptEntries(
  summary: string | null,
  messages: BaseMessage[],
  oldTurnsCount?: number,
): { input: string; output: string }[] {
  const entries: { input: string; output: string }[] = [];
  if (summary) {
    entries.push({
      input: '',
      output: `📝 前情提要${oldTurnsCount ? `(旧 ${oldTurnsCount} 轮)` : ''}\n${summary}`,
    });
  }
  for (const message of messages) {
    const kind = message.getType();
    if (kind === 'human') entries.push({ input: contentText(message.content), output: '' });
    else if (kind === 'ai') {
      const text = contentText(message.content);
      if (text) entries.push({ input: '', output: text });
    }
  }
  return entries;
}
