import { describe, expect, test } from 'bun:test';
import {
  repairHumanMessage,
  schemaSystemSection,
  stripJsonFences,
  validateStructuredOutput,
} from './structured-output.js';

describe('stripJsonFences', () => {
  test('剥掉首尾 ```json 围栏,前后空白容忍', () => {
    expect(stripJsonFences('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(stripJsonFences('  ```json{"a":1}```  ')).toBe('{"a":1}');
  });

  test('无围栏原样(仅去首尾空白);裸 ``` 也算围栏', () => {
    expect(stripJsonFences('{"a":1}')).toBe('{"a":1}');
    expect(stripJsonFences('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  test('只剥首尾一对,中段围栏不动;未闭合不剥', () => {
    expect(stripJsonFences('```json\n{"s":"```x```"}\n```')).toBe('{"s":"```x```"}');
    expect(stripJsonFences('```json\n{"a":1}')).toBe('```json\n{"a":1}');
  });
});

describe('validateStructuredOutput', () => {
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };

  test('合法 JSON 且合 schema → ok + 解析值', () => {
    const r = validateStructuredOutput('{"answer":"x"}', schema);
    expect(r).toEqual({ ok: true, value: { answer: 'x' } });
  });

  test('围栏包裹的合法 JSON → ok(归一化生效)', () => {
    const r = validateStructuredOutput('```json\n{"answer":"x"}\n```', schema);
    expect(r.ok).toBe(true);
  });

  test('JSON 语法坏 → ok:false 且 error 含解析错误', () => {
    const r = validateStructuredOutput('{"answer": unquoted}', schema);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });

  test('类型不符 → ok:false 且 error 含 zod 首条 issue', () => {
    const r = validateStructuredOutput('{"answer":42}', schema);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('answer');
  });

  test('schema 宽容形状(未知字段)空过——沿 MCP 工具 schema 口径', () => {
    const r = validateStructuredOutput('{"anything":1}', {});
    expect(r.ok).toBe(true);
  });
});

describe('文案逐字(契约钉)', () => {
  test('schemaSystemSection 尾附 schema 的 JSON.stringify', () => {
    const text = schemaSystemSection({ type: 'object' });
    expect(text.startsWith('## 结构化输出\n')).toBe(true);
    expect(text.endsWith(JSON.stringify({ type: 'object' }))).toBe(true);
  });

  test('repairHumanMessage 含校验错误与 schema', () => {
    const text = repairHumanMessage('bad json at line 1', { type: 'object' });
    expect(text.startsWith('上方的最终回复未通过输出 schema 校验:\n')).toBe(true);
    expect(text).toContain('bad json at line 1');
    expect(text).toContain(JSON.stringify({ type: 'object' }));
    expect(text).toContain('不要调用工具');
  });
});

describe('根类型分派(非对象根)', () => {
  test('array 根:数组合格,对象不合格', () => {
    const arraySchema = { type: 'array', items: { type: 'string' } };
    expect(validateStructuredOutput('[1,2]', arraySchema).ok).toBe(true);
    expect(validateStructuredOutput('{"a":1}', arraySchema).ok).toBe(false);
  });

  test('string 根:字符串合格,数字不合格', () => {
    const stringSchema = { type: 'string' };
    expect(validateStructuredOutput('"hello"', stringSchema).ok).toBe(true);
    expect(validateStructuredOutput('42', stringSchema).ok).toBe(false);
  });

  test('integer 根:整数合格,小数与其他不合格', () => {
    const intSchema = { type: 'integer' };
    expect(validateStructuredOutput('5', intSchema).ok).toBe(true);
    expect(validateStructuredOutput('5.5', intSchema).ok).toBe(false);
    expect(validateStructuredOutput('"x"', intSchema).ok).toBe(false);
  });

  test('union/$ref 等其余非对象根:JSON 合法即空过(文档承诺的宽容)', () => {
    expect(validateStructuredOutput('"anything"', { anyOf: [{ type: 'string' }] }).ok).toBe(true);
    expect(validateStructuredOutput('[1]', { $ref: '#/x' }).ok).toBe(true);
  });
});
