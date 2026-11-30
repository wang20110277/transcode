/**
 * Wraps one MCP server tool as an AgentTool for the session tool table:
 * naming (`mcp__<server>__<tool>`), schema conversion, read-only hints,
 * output truncation, image passthrough and error mapping. The server-side
 * validation is the final say on argument shapes (spec §二).
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { MCP_NAME_RE, type McpServerSpec } from './config.js';
import { jsonSchemaToZod } from './json-schema-zod.js';
import { truncateMiddle } from '../agent/tools/fs-utils.js';
import type { AgentTool } from '../agent/tools/types.js';

/** Structural subset of a server tool definition (no SDK zod types). */
export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000;

const isIllegalSegment = (segment: string): boolean =>
  segment === '' || /[\/\s]/.test(segment) || /[\x00-\x1f\x7f]/.test(segment);

/** Provider tool-name rules cap names at 64 chars of [a-zA-Z0-9_-]; a longer
 * or off-charset composite would 400 every request, so it is skipped instead. */
const MAX_COMPOSITE_TOOL_NAME = 64;

/** `mcp__<server>__<tool>`; illegal characters or an oversized composite → undefined. */
export function mcpToolName(server: string, tool: string): string | undefined {
  if (!MCP_NAME_RE.test(server)) return undefined;
  if (isIllegalSegment(tool) || !MCP_NAME_RE.test(tool)) return undefined;
  const name = `mcp__${server}__${tool}`;
  return name.length <= MAX_COMPOSITE_TOOL_NAME ? name : undefined;
}

export function wrapMcpTool(
  client: Client,
  spec: McpServerSpec,
  def: McpToolDef,
  opts: { isConnected: () => boolean },
): AgentTool {
  const name = mcpToolName(spec.name, def.name);
  if (!name) throw new Error(`illegal MCP tool name: ${spec.name}/${def.name}`);

  const readOnly = def.annotations?.readOnlyHint === true;
  const connected = () => opts.isConnected();
  const fail = (detail: string): string =>
    `MCP server "${spec.name}" tool "${def.name}" failed: ${truncateMiddle(detail)}`;

  return {
    name,
    description: def.description ?? `MCP tool ${def.name}`,
    schema: jsonSchemaToZod(def.inputSchema),
    kind: 'other',
    isMutating: !readOnly,
    ...(readOnly ? { isReadOnly: () => true } : {}),
    isEnabled: () => true,
    title: () => `${spec.name}: ${def.name}`,
    async execute(input: Record<string, unknown>) {
      if (!connected()) {
        throw new Error(`MCP server "${spec.name}" is not connected`);
      }
      let result: { content?: unknown; isError?: boolean };
      try {
        result = (await client.callTool(
          { name: def.name, arguments: input },
          undefined,
          { timeout: spec.timeout ?? DEFAULT_CALL_TIMEOUT_MS },
        )) as unknown as { content?: unknown; isError?: boolean };
      } catch (error) {
        throw new Error(fail((error as Error).message));
      }

      const blocks = Array.isArray(result.content) ? (result.content as unknown[]) : [];
      const texts: string[] = [];
      const images: Array<{ data: string; mediaType: string }> = [];
      for (const block of blocks) {
        const rec = (block ?? {}) as Record<string, unknown>;
        if (rec.type === 'text' && typeof rec.text === 'string') {
          texts.push(rec.text);
        } else if (rec.type === 'image' && typeof rec.data === 'string') {
          images.push({ data: rec.data, mediaType: String(rec.mimeType ?? 'image/png') });
        } else if (rec.type === 'resource') {
          const uri = (rec.resource as Record<string, unknown> | undefined)?.uri;
          texts.push(`[resource: ${String(uri ?? 'unknown')}]`);
        } else if (rec.type === 'resource_link') {
          texts.push(`[resource_link: ${String(rec.uri ?? 'unknown')}]`);
        } else {
          texts.push(`[${String(rec.type ?? 'unknown')}]`);
        }
      }

      const output = truncateMiddle(texts.join('\n') || '(no output)');
      if (result.isError) throw new Error(fail(output));
      return images.length > 0 ? { output, images } : output;
    },
  };
}
