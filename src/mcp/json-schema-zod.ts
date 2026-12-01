/**
 * Converts an MCP tool's JSON Schema into a zod object schema for the model
 * binding path. Covers the shapes MCP servers actually emit (flat objects of
 * primitives, arrays, enums, nullable fields); anything else — `$defs`,
 * `allOf`/`oneOf`/`anyOf`/`not`, composites — degrades to `z.unknown()` and
 * the server-side validation gets the final say (spec: 转不动的 passthrough).
 */
import { z } from 'zod';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function jsonSchemaToZod(schema: unknown): z.ZodObject<z.ZodRawShape> {
  return z.object(objectShape(schema)).passthrough();
}

function objectShape(schema: unknown): z.ZodRawShape {
  const record = asRecord(schema);
  const properties = asRecord(record?.properties) ?? {};
  const required = Array.isArray(record?.required)
    ? ((record?.required as unknown[]).filter((item) => typeof item === 'string') as string[])
    : [];
  // zod 4 的 ZodRawShape 索引签名只读,先在可变记录里组装再交出去。
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, propSchema] of Object.entries(properties)) {
    shape[key] = leafSchema(propSchema, required.includes(key));
  }
  return shape;
}

function leafSchema(schema: unknown, required: boolean): z.ZodTypeAny {
  const record = asRecord(schema);
  const types = Array.isArray(record?.type) ? (record?.type as unknown[]) : undefined;
  const primary = (types ?? [record?.type]).find((item) => item !== 'null');
  const nullable = Array.isArray(types) && types.includes('null');

  let out: z.ZodTypeAny;
  switch (primary) {
    case 'string':
      out = z.string();
      break;
    case 'number':
      out = z.number();
      break;
    case 'integer':
      out = z.number().int();
      break;
    case 'boolean':
      out = z.boolean();
      break;
    case 'array':
      out = z.array(leafSchema(record?.items, true));
      break;
    case 'object':
      out = jsonSchemaToZod(schema);
      break;
    default: {
      const values = Array.isArray(record?.enum) ? (record?.enum as unknown[]) : undefined;
      if (values && values.length > 0 && values.every((item) => typeof item === 'string')) {
        out = z.enum(values as [string, ...string[]]);
      } else {
        out = z.unknown();
      }
    }
  }

  if (nullable) out = out.nullable();
  // Repo convention (see agent/tools/schema-nullability.test.ts): bare
  // `.optional()` trips OpenAI strict-mode warnings — nullable+optional lets
  // the model omit the key AND send explicit null.
  return required ? out : out.nullable().optional();
}
