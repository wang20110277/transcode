import { describe, expect, test } from 'bun:test';
import { expandTemplate } from './template.js';

describe('expandTemplate', () => {
  test('$ARGUMENTS 整串替换,空白拆分归一', () => {
    expect(expandTemplate('all=$ARGUMENTS', 'a b  c')).toBe('all=a b  c');
  });

  test('$1..$3 位置替换', () => {
    expect(expandTemplate('first=$1 second=$2 third=$3', 'a b c')).toBe(
      'first=a second=b third=c',
    );
  });

  test('#36 评审:数组形态保留成组边界($1 绑整组,$ARGUMENTS 连接全文)', () => {
    expect(expandTemplate('$1|$2', ['src/my file.ts', 'strict'])).toBe('src/my file.ts|strict');
    expect(expandTemplate('all=$ARGUMENTS', ['a b', 'c'])).toBe('all=a b c');
    expect(expandTemplate('plain', ['two words'])).toBe('plain\n\nARGUMENTS: two words');
    // 空串参数仍被位置占位符跳过(与字符串形态 filter(Boolean) 一致)
    expect(expandTemplate('$1|$2', ['', 'x'])).toBe('x|');
  });

  test('$10 保持字面(单遍替换不回扫)', () => {
    // $1 后跟数字不匹配 → 无占位 → args 尾附;两件事一起钉住
    expect(expandTemplate('v=$10', 'a')).toBe('v=$10\n\nARGUMENTS: a');
  });

  test('插入参数含 $2 不二次展开', () => {
    expect(expandTemplate('x=$ARGUMENTS', 'a $2 b')).toBe('x=a $2 b');
  });

  test('无占位而有 args 尾附 ARGUMENTS 行', () => {
    expect(expandTemplate('plain', 'extra args')).toBe('plain\n\nARGUMENTS: extra args');
  });

  test('无占位无 args 原样返回', () => {
    expect(expandTemplate('plain')).toBe('plain');
  });

  test('超出 maxChars 截断并加自定义 marker', () => {
    const out = expandTemplate('x'.repeat(20_000), undefined, {
      maxChars: 100,
      truncateMarker: '(body truncated)',
    });
    expect(out.length).toBeLessThan(200);
    expect(out).toContain('(body truncated)');
  });

  test('恰好 maxChars 不截断', () => {
    expect(expandTemplate('x'.repeat(100), undefined, { maxChars: 100 })).toBe('x'.repeat(100));
  });

  test('默认 16K 上限', () => {
    const out = expandTemplate('y'.repeat(17_000));
    expect(out.length).toBeLessThan(17_100);
    expect(out).toContain('(body truncated)');
  });
});
