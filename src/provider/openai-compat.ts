/**
 * OpenAI-compatible gateway fixes applied at the request boundary.
 *
 * Some gateways (notably Zhipu GLM's coding endpoint, error 1210) reject
 * assistant-history tool_calls whose `function.arguments` is a JSON OBJECT;
 * the spec shape is a STRING. @langchain/openai serializes our object args
 * as-is, so multi-round tool calling dies on the second round — the gateway
 * answers with an error the SDK surfaces as an empty stream. Rewriting
 * object arguments to their JSON string form on the way out is invisible to
 * spec-compliant gateways (string arguments pass through untouched).
 */

/**
 * Contentless messages must never reach a gateway. Moonshot (Kimi) answers
 * `400 Invalid request: the message at position N with role 'assistant' must
 * not be empty` when an assistant message has no content and no tool calls
 * (probed 2026-12-28 against api.moonshot.cn, kimi-k3.1-pro):
 *
 *   rejected  assistant content '' / null / [] / [{text:''}] with no tool calls
 *              (also with a `name` or a `refusal` — neither makes it legal)
 *   rejected  the same shapes for user and system messages
 *   accepted  empty assistant content WITH tool_calls, with reasoning_content,
 *              or a whitespace-only string; an empty tool result
 *
 * The agent loop used to record a failed round as `new AIMessage({ content: '' })`,
 * which poisoned the persisted history: every later turn re-sent it and got
 * the same 400, so the session could never be resumed on Kimi. The loop no
 * longer writes such messages (agent/loop.ts); this rewrite heals the sessions
 * already on disk.
 *
 * Dropping is information-preserving — a message with neither content nor tool
 * calls says nothing — and cannot orphan a tool result: an assistant message
 * carrying tool_calls is always kept and tool messages are never touched.
 * Consecutive same-role messages are legal on both paths (Moonshot accepts
 * them; Anthropic's Messages API documents that "consecutive user or
 * assistant turns in your request will be combined into a single turn").
 * Bodies with no contentless message are returned byte-identical.
 */
type WireMessage = {
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  function_call?: unknown;
  reasoning_content?: unknown;
  audio?: unknown;
};

function hasOnlyEmptyTextBlocks(content: unknown[]): boolean {
  return content.every((block) => {
    if (!block || typeof block !== 'object') return false;
    const part = block as { type?: unknown; text?: unknown };
    return part.type === 'text' && (part.text === '' || part.text === undefined);
  });
}

/** True when a wire message carries neither content nor anything that makes it meaningful. */
export function isContentlessMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const wire = message as WireMessage;
  // Tool results are legal when empty (probed) — never dropped.
  if (wire.role !== 'assistant' && wire.role !== 'user' && wire.role !== 'system') return false;
  const content = wire.content;
  const empty =
    content === null ||
    content === undefined ||
    content === '' ||
    (Array.isArray(content) && hasOnlyEmptyTextBlocks(content));
  if (!empty) return false;
  if (wire.role === 'assistant') {
    // A tool-call round is meaningful without text, and dropping it would
    // orphan the tool results that follow it.
    if (Array.isArray(wire.tool_calls) && wire.tool_calls.length > 0) return false;
    if (wire.function_call != null) return false;
    if (typeof wire.reasoning_content === 'string' && wire.reasoning_content !== '') return false;
    // An audio replay turn carries its payload outside `content`.
    if (wire.audio != null) return false;
  }
  return true;
}

export function dropContentlessMessagesInBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object') return body;
  const record = parsed as { messages?: unknown[] };
  if (!Array.isArray(record.messages)) return body;

  const kept = record.messages.filter((message) => !isContentlessMessage(message));
  if (kept.length === record.messages.length) return body;
  // Never hand a gateway an empty message list ("messages must not be empty"):
  // a request whose every message is contentless is doomed either way, and
  // rewriting it would only swap one vendor error for another.
  if (kept.length === 0) return body;
  record.messages = kept;
  return JSON.stringify(record);
}

export function serializeToolCallArgsInBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object') return body;
  const record = parsed as { messages?: unknown[] };
  if (!Array.isArray(record.messages)) return body;

  let changed = false;
  for (const message of record.messages) {
    if (!message || typeof message !== 'object') continue;
    const assistant = message as {
      role?: string;
      tool_calls?: Array<{ function?: { arguments?: unknown } }>;
    };
    if (assistant.role !== 'assistant' || !Array.isArray(assistant.tool_calls)) continue;
    for (const call of assistant.tool_calls) {
      const args = call.function?.arguments;
      if (args !== null && args !== undefined && typeof args === 'object') {
        call.function!.arguments = JSON.stringify(args);
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(record) : body;
}

/**
 * Kimi (Moonshot) pins the sampling parameters of every live model: the
 * parameter reference lists `temperature` as 固定 1.0 (K2: 1.0 with thinking,
 * 0.6 without), `top_p` 固定 0.95, `n` 固定 1 and both penalties 固定 0 —
 * "传入其他值会报错，请勿显式传入". Every OpenAI-compatible client here is
 * built with `temperature: 0`, so the very first request — the /models
 * connectivity ping included — comes back as
 * `400 invalid temperature: only 1 is allowed for this model`.
 *
 * Fix at the same request boundary: drop those keys from the outbound body
 * when the endpoint is Moonshot's or the model is a Kimi one, and let the
 * vendor apply its own pinned default. Requests to every other gateway keep
 * their explicit temperature (byte-identical passthrough), and a body that
 * carries none of the keys is returned untouched.
 */
const PINNED_SAMPLING_KEYS = [
  'temperature',
  'top_p',
  'n',
  'presence_penalty',
  'frequency_penalty',
] as const;

function isMoonshotEndpoint(endpoint: string | URL | Request | undefined): boolean {
  if (!endpoint) return false;
  const raw = typeof endpoint === 'string' ? endpoint : endpoint instanceof URL ? endpoint.href : endpoint.url;
  try {
    return /(^|\.)moonshot\.(cn|ai)$/i.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

export function stripPinnedSamplingParamsInBody(
  body: string,
  endpoint?: string | URL | Request,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
  const record = parsed as Record<string, unknown>;
  // The model name catches Kimi ids relayed by a custom gateway, whose host
  // says nothing about what answers the request. Only the platform's own id
  // shape counts (kimi-… / moonshot-…): an HF-style open-weight id on a
  // third-party host (SiliconFlow's moonshotai/Kimi-K2-Instruct) accepts
  // temperature 0 like any other model and keeps it.
  const model = typeof record.model === 'string' ? record.model : '';
  if (!isMoonshotEndpoint(endpoint) && !/^(kimi|moonshot)-/i.test(model)) return body;

  let changed = false;
  for (const key of PINNED_SAMPLING_KEYS) {
    if (key in record) {
      delete record[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(record) : body;
}

/** Every outbound-body rewrite, in one place (see toolCallArgsSafeFetch). */
export function applyRequestBodyFixes(body: string, endpoint?: string | URL | Request): string {
  return dropContentlessMessagesInBody(
    stripPinnedSamplingParamsInBody(serializeToolCallArgsInBody(body), endpoint),
  );
}


/**
 * Completion cap: default UNLIMITED. Thinking models count reasoning tokens
 * against max_tokens, so a fixed 8192 cap truncated long thinking rounds
 * before any content was emitted (empty replies). Each gateway applies its
 * own model-appropriate default when the field is omitted.
 */
export function resolveMaxTokens(env: Record<string, string | undefined>): number | undefined {
  const raw = Number(env.TRANSCODE_MAX_TOKENS ?? '');
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

/**
 * TRANSCODE_DEBUG_WIRE=1: append per-request diagnostics (URL, message
 * count, response status, finish_reason, usage) to ~/.transcode/wire-debug.log
 * — the ground truth for "empty response" investigations.
 */
export function wireDebugEnabled(): boolean {
  return process.env.TRANSCODE_DEBUG_WIRE === '1';
}

/**
 * Same gateways, second hole: some streamed responses omit `role` on the
 * assistant deltas entirely (observed on GLM coding glm-5.3-flash when all
 * thinking stays server-side — usage counts reasoning_tokens but no
 * reasoning_content ever streams, and tool_calls deltas arrive bare).
 * @langchain/openai's converter only builds tool_call_chunks in its
 * `role === "assistant"` branch and learns `defaultRole` from `delta.role`,
 * so a stream that never carries a role drops every tool call into a
 * role-less ChatMessageChunk — surfacing as a phantom "empty response".
 *
 * Fix at the same request boundary: rewrite the SSE so the FIRST role-less
 * delta gets `"role": "assistant"` injected. LangChain's defaultRole learning
 * then covers the rest of the stream. Streams that already carry a role
 * (every spec-compliant gateway) pass through byte-identical.
 */
interface RoleInjectionState {
  roleEstablished: boolean;
}

function rewriteSSELine(line: string, state: RoleInjectionState): string {
  if (state.roleEstablished) return line;
  const crlf = line.endsWith('\r');
  const bare = crlf ? line.slice(0, -1) : line;
  if (!bare.startsWith('data:')) return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bare.slice(5));
  } catch {
    return line; // [DONE] or malformed — pass through untouched
  }
  const delta = (parsed as { choices?: [{ delta?: { role?: unknown } }] })?.choices?.[0]?.delta;
  if (!delta || typeof delta !== 'object') return line;
  if (delta.role !== undefined) {
    state.roleEstablished = true;
    return line;
  }
  delta.role = 'assistant';
  state.roleEstablished = true;
  return 'data: ' + JSON.stringify(parsed) + (crlf ? '\r' : '');
}

export function ensureAssistantRoleInSSE(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state: RoleInjectionState = { roleEstablished: false };
  let pending = '';
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = pending.indexOf('\n');
          if (newline < 0) break;
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          controller.enqueue(encoder.encode(rewriteSSELine(line, state) + '\n'));
        }
      },
      flush(controller) {
        pending += decoder.decode();
        if (pending) controller.enqueue(encoder.encode(rewriteSSELine(pending, state)));
      },
    }),
  );
}

import { providerFetch } from './openai-fetch.js';

export async function toolCallArgsSafeFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const body = typeof init?.body === 'string' ? applyRequestBodyFixes(init.body, input) : init?.body;
  const res = await providerFetch(input, body === init?.body ? init : { ...init, body });
  // SSE role 注入只对事件流生效;注入会改变字节长度,必须剔掉陈旧的
  // content-length,否则消费端可能按旧长度截断。其他响应类型原样返回。
  const contentType = res.headers.get('content-type') ?? '';
  if (res.body && contentType.includes('text/event-stream')) {
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    return new Response(ensureAssistantRoleInSSE(res.body), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  if (wireDebugEnabled()) {
    try {
      const clone = res.clone();
      const text = await clone.text();
      let finish = '';
      let usage = '';
      for (const line of text.split('\n')) {
        if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
        try {
          const j = JSON.parse(line.slice(6));
          if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
          if (j.usage) usage = JSON.stringify(j.usage);
          if (j.error) finish += ' ERROR:' + JSON.stringify(j.error).slice(0, 200);
        } catch {}
      }
      const { appendFileSync, mkdirSync } = await import('node:fs');
      const { homedir } = await import('node:os');
      const dir = homedir() + '/.transcode';
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        dir + '/wire-debug.log',
        `[${new Date().toISOString()}] ${String(input).slice(0, 80)} status=${res.status} finish=${finish || '(stream)'} ${usage}\n`,
      );
    } catch {
      // Debug logging must never break the request.
    }
  }
  return res;
}
