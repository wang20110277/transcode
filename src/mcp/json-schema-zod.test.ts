import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { jsonSchemaToZod } from './json-schema-zod.js';

describe('jsonSchemaToZod', () => {
  test('常见类型: string/integer/array/enum/nullable + required', () => {
    const schema = {
      type: 'object',
      properties: {
        q: { type: 'string' },
        n: { type: 'integer' },
        f: { type: 'number' },
        b: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        mode: { enum: ['fast', 'slow'] },
        note: { type: ['string', 'null'] },
      },
      required: ['q', 'mode'],
    };
    const tool = jsonSchemaToZod(schema);
    const ok = tool.safeParse({ q: 'x', f: 1.5, b: true, tags: ['a'], mode: 'fast', note: null });
    expect(ok.success).toBe(true);

    const missingRequired = tool.safeParse({ mode: 'fast' });
    expect(missingRequired.success).toBe(false);

    const badEnum = tool.safeParse({ q: 'x', mode: 'turbo' });
    expect(badEnum.success).toBe(false);
  });

  test('integer 拒绝小数', () => {
    const tool = jsonSchemaToZod({ type: 'object', properties: { n: { type: 'integer' } } });
    expect(tool.safeParse({ n: 1.5 }).success).toBe(false);
    expect(tool.safeParse({ n: 2 }).success).toBe(true);
  });

  test('未知形状 (allOf) → z.unknown(),接受任意值且不抛', () => {
    const tool = jsonSchemaToZod({
      type: 'object',
      properties: { weird: { allOf: [{ type: 'string' }, { minLength: 2 }] } },
    });
    const parsed = tool.safeParse({ weird: { anything: ['goes', 1] } });
    expect(parsed.success).toBe(true);
  });

  test('空 schema / 非 object 顶层 → passthrough 空对象', () => {
    const tool = jsonSchemaToZod({});
    const parsed = tool.safeParse({ anything: 1 });
    expect(parsed.success).toBe(true);
    expect(tool).toBeInstanceOf(z.ZodObject);
  });

  test('无 type 的属性宽松接受', () => {
    const tool = jsonSchemaToZod({ type: 'object', properties: { v: {} } });
    expect(tool.safeParse({ v: 'text' }).success).toBe(true);
    expect(tool.safeParse({ v: 42 }).success).toBe(true);
  });
});

describe('openai strict-mode 兼容(仓内 .nullable().optional() 惯例)', () => {
  const codegraphLike = {
    type: 'object',
    properties: {
      question: { type: 'string' },
      maxFiles: { type: 'integer' },
      projectPath: { type: ['string', 'null'] },
    },
    required: ['question'],
  };

  test('非必填字段 isOptional 即 isNullable(不满足 API 会告警的组合不存在)', () => {
    const shape = jsonSchemaToZod(codegraphLike).shape as Record<string, z.ZodTypeAny>;
    for (const [name, field] of Object.entries(shape)) {
      if (field.isOptional()) {
        expect(`${name}:nullable=true`).toBe(`${name}:nullable=${field.isNullable()}`);
      }
    }
    expect(shape.maxFiles!.isOptional()).toBe(true);
    expect(shape.maxFiles!.isNullable()).toBe(true);
    expect(shape.question!.isOptional()).toBe(false);
  });

  test('缺省与显式 null 都被接受(与内建工具同语义)', () => {
    const tool = jsonSchemaToZod(codegraphLike);
    expect(tool.safeParse({ question: 'q' }).success).toBe(true);
    expect(tool.safeParse({ question: 'q', maxFiles: null, projectPath: null }).success).toBe(true);
    expect(tool.safeParse({ question: 'q', maxFiles: 10 }).success).toBe(true);
  });

  test('openaiStrictMode 转换零告警(真实 vendor 复现路径)', () => {
    const { zodToJsonSchema } = require('openai/_vendor/zod-to-json-schema/zodToJsonSchema.js') as {
      zodToJsonSchema: (schema: z.ZodTypeAny, options?: Record<string, unknown>) => unknown;
    };
    const warns: string[] = [];
    const original = console.warn;
    console.warn = (msg?: unknown) => {
      warns.push(String(msg));
    };
    try {
      zodToJsonSchema(jsonSchemaToZod(codegraphLike), { openaiStrictMode: true, name: 'mcp__codegraph__codegraph_explore' });
    } finally {
      console.warn = original;
    }
    expect(warns).toEqual([]);
  });
});
