/**
 * Manual check against a real gateway (OpenAI-compatible or Anthropic).
 * Requires the model's API key (or TRANSCODE_MODEL + keys).
 *
 * Phase 1: one streaming text round.
 * Phase 2: one tool-call round — the second request carries assistant
 * tool_calls history, which is the live-gateway proof for both GLM fixes
 * (stringified arguments + role-less stream tolerance).
 */
import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createModel, resolveModel } from '../src/provider/provider.js';

const spec = process.argv[2];
const resolved = resolveModel(spec);
const provider = createModel(spec);

console.log('resolved:', {
  id: resolved.id,
  provider: resolved.provider,
  model: resolved.model,
  baseUrl: resolved.baseUrl ?? '(env)',
  envKey: resolved.envKey,
});

let failed = false;

// ---- Phase 1: streaming text ----
const stream = await provider.model.stream('Reply with exactly one word: pong');
let text = '';
for await (const chunk of stream) {
  const content = chunk.content;
  if (typeof content === 'string') text += content;
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && 'text' in block) {
        text += String((block as { text?: unknown }).text ?? '');
      }
    }
  }
}

console.log('reply:', JSON.stringify(text));
if (!text.trim()) {
  console.error('phase1: FAIL — no text returned');
  failed = true;
} else {
  console.log('phase1: PASS');
}

// ---- Phase 2: multi-round tool calling ----
const echo = tool(
  async ({ value }) => `echo:${String(value)}`,
  {
    name: 'echo',
    description: 'Echo the value back verbatim.',
    schema: z.object({ value: z.string().describe('text to echo') }),
  },
);

const prompt = 'Call the echo tool with value "ping".';
try {
  const bound = provider.model.bindTools([echo]);
  const first = await bound.invoke(prompt);
  const call = first.tool_calls?.[0];
  if (!call) {
    console.error('phase2: FAIL — no tool call in first round', JSON.stringify(first.content));
    process.exit(1);
  }
  console.log('tool_call:', JSON.stringify({ name: call.name, args: call.args }));
  const result = await echo.invoke(call.args as Record<string, unknown>);
  const final = await bound.invoke([
    new HumanMessage(prompt),
    first,
    new ToolMessage({ tool_call_id: call.id ?? '', content: String(result) }),
  ]);
  const finalText =
    typeof final.content === 'string'
      ? final.content
      : Array.isArray(final.content)
        ? final.content.map(b => (b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('')
        : '';
  console.log('final:', JSON.stringify(finalText));
  if (!finalText.trim()) {
    console.error('phase2: FAIL — no final text after tool result');
    process.exit(1);
  }
  console.log('phase2: PASS');
} catch (error) {
  console.error('phase2: FAIL —', (error as Error).message ?? error);
  process.exit(1);
}

if (failed) process.exit(1);
