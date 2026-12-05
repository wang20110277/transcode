import { jsonSchemaToZod } from '../mcp/json-schema-zod.js';

/**
 * Structured output for ACP session/prompt turns (approach A: prompt
 * guidance + end-of-turn validation + one repair re-ask). Pure helpers
 * only — the session wires them; these are independently tested.
 */

/** Strip ONE leading/trailing ```json fence pair (whitespace-tolerant).
 * The only normalization applied before parsing; unclosed or interior
 * fences are left alone. */
export function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

export type StructuredOutputValidation =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/**
 * Validate a final assistant message against the prompt's outputSchema.
 * The converter never rejects — unknown shapes degrade to z.unknown() and
 * pass vacuously, the same leniency MCP tool schemas have. The error
 * string names the parse failure or the first zod issue, and goes into
 * the repair round verbatim.
 */
export function validateStructuredOutput(
  text: string,
  schema: object,
): StructuredOutputValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFences(text));
  } catch (error) {
    return { ok: false, error: `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}` };
  }
  const result = jsonSchemaToZod(schema).safeParse(parsed);
  if (result.success) return { ok: true, value: result.data };
  const issue = result.error.issues[0];
  const path = issue?.path?.length ? ` (at ${issue.path.join('.')})` : '';
  return { ok: false, error: `${issue?.code ?? 'invalid'}${path}: ${issue?.message ?? 'schema validation failed'}` };
}

/** The per-turn system-prompt section instructing the final message's shape. */
export function schemaSystemSection(schema: object): string {
  return (
    '## 结构化输出\n' +
    '本提示词附带输出 schema。完成全部工具调用后,你的最终回复必须是只包含一个符合以下 JSON Schema 的 JSON 值,不要解释,不要代码围栏:\n' +
    JSON.stringify(schema)
  );
}

/** The human message that asks for the one repair round (tools disabled). */
export function repairHumanMessage(error: string, schema: object): string {
  return (
    '上方的最终回复未通过输出 schema 校验:\n' +
    `${error}\n` +
    '请只回复修正后的 JSON(符合原 schema),不要解释,不要调用工具。原 schema:\n' +
    JSON.stringify(schema)
  );
}
