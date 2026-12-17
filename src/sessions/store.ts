import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
  type MessageContent,
} from '@langchain/core/messages';
import { clampSpeech } from '../speech.js';
import type { SessionEvent } from './stats.js';

/** A persisted conversation (one JSON file under ~/.transcode/sessions). */
export interface SessionRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  cwd: string;
  model: string;
  messages: BaseMessage[];
  /** Distilled digest of turns older than the kept compaction window. */
  summary?: string;
  /** Observability events, appended per round. Absent in pre-stats records. */
  events?: SessionEvent[];
  /**
   * Project directory the session was BORN in (#83): stats stay pinned to
   * the origin project across cross-project /resume hops, so one session
   * never lands in two project report groups. Absent in older records —
   * readers fall back to cwd.
   */
  originCwd?: string;
}

interface StoredMessage {
  type: string;
  content: MessageContent;
  tool_calls?: AIMessage['tool_calls'];
  tool_call_id?: string;
  name?: string;
}

// Test isolation mirrors TRANSCODE_CONFIG_PATH.
const sessionsDir = (): string =>
  process.env.TRANSCODE_SESSIONS_DIR ?? path.join(homedir(), '.transcode', 'sessions');

/** Store root + directory-name slug, shared with resume's scoped listing. */
export const sessionsRoot = sessionsDir;
export const projectDirName = (cwd: string): string => cwd.replace(/[\\/:]/g, '-');

/**
 * Project subdirectory name (mainstream convention: "/a/b" -> "-a-b",
 * "C:\Users\x" -> "C--Users-x"). The drive's colon goes with the separators:
 * it is not a legal part of a Windows directory name, and mkdir fails on it.
 */
const projectDir = projectDirName;

/**
 * Canonical project slug: realpath'd so symlink spellings (/tmp vs
 * /private/tmp) file into ONE directory; falls back to the raw spelling
 * when realpath fails (missing path).
 */
export function projectSlugDir(cwd: string): string {
  try {
    return projectDirName(fs.realpathSync(cwd));
  } catch {
    return projectDirName(cwd);
  }
}

/** Fresh conversation id: bare UUID v4 (agent-CLI session-file convention). */
export function newSessionId(): string {
  return randomUUID();
}

/** Inputs for assembling a persistable record (digest is optional). */
export interface SessionRecordInput {
  id: string;
  title: string;
  createdAt: number;
  cwd: string;
  model: string;
  messages: BaseMessage[];
  /** Compaction digest; null/undefined records carry no summary field. */
  summary?: string | null;
  /** Observability events; null/undefined records carry no events field. */
  events?: SessionEvent[] | null;
  /** Birth project (#83); null/undefined records carry no originCwd field. */
  originCwd?: string | null;
}

/**
 * Assemble the record persist() and /compact both write. The summary MUST
 * ride along here — a turn after a compaction otherwise erases the digest
 * from disk while the old turns are already discarded.
 */
export function buildSessionRecord(input: SessionRecordInput): SessionRecord {
  const { summary, events, originCwd, ...rest } = input;
  return {
    ...rest,
    updatedAt: Date.now(),
    ...(summary ? { summary } : {}),
    ...(events && events.length > 0 ? { events } : {}),
    ...(originCwd ? { originCwd } : {}),
  };
}

function serialize(messages: BaseMessage[]): StoredMessage[] {
  return messages.map((message) => {
    const stored: StoredMessage = { type: message.getType(), content: message.content };
    const ai = message as AIMessage;
    if (ai.tool_calls?.length) stored.tool_calls = ai.tool_calls;
    const tool = message as ToolMessage;
    if (tool.tool_call_id) {
      stored.tool_call_id = tool.tool_call_id;
      stored.name = tool.name;
    }
    return stored;
  });
}

function deserialize(stored: StoredMessage[]): BaseMessage[] {
  return stored.map((item) => {
    const content = item.content as MessageContent;
    switch (item.type) {
      case 'system':
        return new SystemMessage({ content: content as string });
      case 'ai':
        return new AIMessage({
          content,
          ...(item.tool_calls ? { tool_calls: item.tool_calls } : {}),
        });
      case 'tool':
        return new ToolMessage({
          content: content as string,
          tool_call_id: item.tool_call_id ?? '',
          name: item.name ?? 'tool',
        });
      default:
        return new HumanMessage({ content });
    }
  });
}

/** Single-file read for scoped listings (resume.js). */
export function readSessionRecord(file: string): SessionRecord | null {
  return readRecord(file);
}

function readRecord(file: string): SessionRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Omit<
      SessionRecord,
      'messages'
    > & {
      messages: StoredMessage[];
    };
    return { ...parsed, messages: deserialize(parsed.messages ?? []) };
  } catch {
    return null;
  }
}

export function saveSession(record: SessionRecord): void {
  const dir = path.join(sessionsDir(), projectSlugDir(record.cwd));
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${record.id}.json`);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ ...record, messages: serialize(record.messages) }, null, 2),
  );
  try {
    // Atomic replace: a crash mid-write can never truncate the previous session.
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup; the original error matters more.
    }
    throw error;
  }
}

/** All session files, one per-project subdirectory each. */
function sessionFiles(): string[] {
  const root = sessionsDir();
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of fs.readdirSync(path.join(root, entry.name))) {
      if (file.endsWith('.json')) files.push(path.join(root, entry.name, file));
    }
  }
  return files;
}

/** All conversations, newest first. */
export function listSessions(): SessionRecord[] {
  return sessionFiles()
    .map((file) => readRecord(file))
    .filter((record): record is SessionRecord => record !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getSession(id: string): SessionRecord | undefined {
  for (const file of sessionFiles()) {
    if (path.basename(file) !== `${id}.json`) continue;
    const record = readRecord(file);
    if (record) return record;
  }
  return undefined;
}

/** Keyword search over titles AND message content (case-insensitive). */
export function searchSessions(keyword: string): SessionRecord[] {
  const query = keyword.trim().toLowerCase();
  if (!query) return listSessions();
  return listSessions().filter(
    (record) =>
      record.title.toLowerCase().includes(query) ||
      record.messages.some((message) =>
        typeof message.content === 'string'
          ? message.content.toLowerCase().includes(query)
          : JSON.stringify(message.content).toLowerCase().includes(query),
      ),
  );
}

/**
 * Model-generated conversation title (≤12 chars). Returns the derived
 * fallback when the model call fails.
 */
export async function generateTitle(
  model: { invoke: (input: string) => Promise<{ content: unknown; usage_metadata?: { input_tokens?: number; output_tokens?: number } }> },
  firstUserText: string,
  firstAssistantText: string,
): Promise<{ title: string; usage?: { input?: number; output?: number } }> {
  const fallback = firstUserText.replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话';
  try {
    const response = await model.invoke(
      '为下面这段对话生成一个不超过 12 个字的中文标题，只输出标题本身，不要标点。\n' +
        `用户：${firstUserText.slice(0, 500)}\n助手：${firstAssistantText.slice(0, 500)}`,
    );
    const text = (typeof response.content === 'string'
      ? response.content
      : JSON.stringify(response.content)
    )
      .replace(/["“”'‘’\s]/g, '')
      .slice(0, 16);
    const usage =
      response.usage_metadata &&
      (typeof response.usage_metadata.input_tokens === 'number' ||
        typeof response.usage_metadata.output_tokens === 'number')
        ? {
            ...(typeof response.usage_metadata.input_tokens === 'number'
              ? { input: response.usage_metadata.input_tokens }
              : {}),
            ...(typeof response.usage_metadata.output_tokens === 'number'
              ? { output: response.usage_metadata.output_tokens }
              : {}),
          }
        : undefined;
    return text.length >= 2 ? { title: text, ...(usage ? { usage } : {}) } : { title: fallback };
  } catch {
    return { title: fallback };
  }
}

/**
 * Model-generated turn summary for the voice announcement (src/speech.ts).
 * Mirrors generateTitle: best-effort aux call, usage folded by the next
 * flush. Brevity is asked for in the prompt (一句简短扼要), not enforced by
 * a tight clamp — clampSpeech's 200 default is only the safety net. Fallback
 * chain on failure: first non-empty line of the assistant reply with leading
 * markdown markers (# > * - backticks) stripped, '' when there is nothing
 * worth reading (the caller then speaks 任务完成 alone).
 */
export async function generateTurnSummary(
  model: { invoke: (input: string) => Promise<{ content: unknown; usage_metadata?: { input_tokens?: number; output_tokens?: number } }> },
  userText: string,
  assistantText: string,
): Promise<{ summary: string; usage?: { input?: number; output?: number } }> {
  const fallback = firstSpeechLine(assistantText);
  try {
    const response = await model.invoke(
      '用一句简短扼要的中文总结这轮助手完成了什么,只输出总结本身。\n' +
        `用户:${userText.slice(0, 300)}\n助手:${assistantText.slice(0, 1000)}`,
    );
    const usage =
      response.usage_metadata &&
      (typeof response.usage_metadata.input_tokens === 'number' ||
        typeof response.usage_metadata.output_tokens === 'number')
        ? {
            ...(typeof response.usage_metadata.input_tokens === 'number'
              ? { input: response.usage_metadata.input_tokens }
              : {}),
            ...(typeof response.usage_metadata.output_tokens === 'number'
              ? { output: response.usage_metadata.output_tokens }
              : {}),
          }
        : undefined;
    const text = clampSpeech(
      (typeof response.content === 'string' ? response.content : JSON.stringify(response.content))
        .replace(/["“”'‘’]/g, ''),
    );
    return text ? { summary: text, ...(usage ? { usage } : {}) } : { summary: fallback };
  } catch {
    return { summary: fallback };
  }
}

/** First non-empty line of the reply, leading markdown markers stripped,
 * clamped by the speech safety net. '' when the reply has nothing readable. */
function firstSpeechLine(assistantText: string): string {
  const line = assistantText
    .split('\n')
    .map((l) => l.replace(/^[#>*`-]+\s*/, '').trim())
    .find((l) => l.length > 0);
  return line === undefined ? '' : clampSpeech(line);
}
