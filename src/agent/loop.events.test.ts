import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HumanMessage, AIMessageChunk, SystemMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { runAgentLoop } from './loop.js';

// The tool-round case executes the real read_file tool: the workspace root
// must be the repo root so `src/loop.ts` resolves to an existing file.
const repoRoot = path.resolve(import.meta.dir, '..', '..');

const chunkModel = (chunks: Array<Record<string, unknown>>): BaseChatModel => {
  const model = {
    bindTools() {
      return model;
    },
    async stream() {
      return (async function* () {
        for (const chunk of chunks) yield new AIMessageChunk(chunk as never);
      })();
    },
  };
  return model as unknown as BaseChatModel;
};

const run = async (chunks: Array<Record<string, unknown>>) => {
  return runAgentLoop({
    model: chunkModel(chunks),
    modelSpec: 'glm-test',
    cwd: repoRoot,
    messages: [new SystemMessage('sys'), new HumanMessage('hi')],
    systemPrompt: 'sys',
    onEvent: () => undefined,
  });
};

// The loop reads the permission rules from the config on every tool call:
// keep it away from the developer's ~/.transcode.json.
let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(path.join(tmpdir(), 'transcode-loop-events-test-'));
  process.env.TRANSCODE_CONFIG_PATH = path.join(configDir, 'config.json');
  writeFileSync(process.env.TRANSCODE_CONFIG_PATH, '{}');
});
afterEach(() => {
  delete process.env.TRANSCODE_CONFIG_PATH;
  rmSync(configDir, { recursive: true, force: true });
});

describe('runAgentLoop events', () => {
  it('纯文本回合:usage(带 modelSpec)+ roundEnd,无 toolCall', async () => {
    const result = await run([
      { content: 'hello' },
      { content: '', usage_metadata: { input_tokens: 11, output_tokens: 3, total_tokens: 14 } },
    ]);
    expect(result.stopReason).toBe('end_turn');
    const usage = result.events.find((e) => e.type === 'usage') as { model: string; inputTokens?: number; streamMs?: number };
    expect(usage.model).toBe('glm-test');
    expect(usage.inputTokens).toBe(11);
    expect(typeof usage.streamMs).toBe('number');
    expect(usage.streamMs!).toBeGreaterThanOrEqual(0);
    expect(result.events.filter((e) => e.type === 'roundEnd')).toHaveLength(1);
    expect(result.events.some((e) => e.type === 'toolCall')).toBe(false);
  });

  it('网关没给 usage_metadata:usage 事件仍在,token 字段缺省(unknown)', async () => {
    const result = await run([{ content: 'hi' }]);
    const usage = result.events.find((e) => e.type === 'usage') as { inputTokens?: number; streamMs?: number };
    expect(usage).toBeDefined();
    expect(usage.inputTokens).toBeUndefined();
    // 事件仍须带计时(unknown 只关乎 token 字段)
    expect(usage.streamMs!).toBeGreaterThanOrEqual(0);
  });

  it('工具回合:toolCall 事件带归类对象与 error 标记', async () => {
    const { findAgentTool } = await import('./tools/index.js');
    const tool = findAgentTool('read_file');
    expect(tool).toBeDefined();
    const result = await run([
      { content: '', tool_call_chunks: [{ index: 0, id: 'c1', name: 'read_file', args: '{"path": "src/agent/loop.ts"}' }] },
      { content: '' },
    ]);
    const call = result.events.find((e) => e.type === 'toolCall') as {
      name: string; object?: string; error: boolean; durationMs: number;
    };
    expect(call.name).toBe('read_file');
    expect(call.object).toBe('src/agent');
    expect(call.error).toBe(false);
    expect(typeof call.durationMs).toBe('number');
  });
});
