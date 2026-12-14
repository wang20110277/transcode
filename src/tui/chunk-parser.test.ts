import { describe, expect, test } from 'bun:test';
import { ChunkParser } from './chunk-parser.js';

/**
 * Bracketed paste (DECSET 2004): the terminal wraps pasted text in
 * \x1b[200~…\x1b[201~ so the app can tell a paste from keystrokes. The
 * parser splits stdin chunks into key events (existing splitKeys contract)
 * and paste events (inner text verbatim — \r inside is DATA, not Enter).
 */

describe('ChunkParser — 键流(非粘贴,行为与 splitKeys 一致)', () => {
  test('突发按键逐字符成键,\\r 单独成键(提交不被吞)', () => {
    const p = new ChunkParser();
    expect(p.feed('ab\r')).toEqual([{ type: 'keys', keys: ['a', 'b', '\r'] }]);
  });

  test('DEL(\\x7f)仍归一化为 \\b', () => {
    const p = new ChunkParser();
    expect(p.feed('a\x7f')).toEqual([{ type: 'keys', keys: ['a', '\b'] }]);
  });

  test('完整 CSI 序列整体成键(粘连的后续序列按既有 splitKeys 契约)', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[Ax')).toEqual([
      { type: 'keys', keys: ['\x1b[A', 'x'] },
    ]);
    expect(p.feed('\x1bOP')).toEqual([{ type: 'keys', keys: ['\x1bOP'] }]);
  });

  test('#54 粘连的多转义序列每个整体成键(快速连按被 runtime 合并成一个 chunk)', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[A\x1b[B')).toEqual([
      { type: 'keys', keys: ['\x1b[A', '\x1b[B'] },
    ]);
    // 序列后的普通字符仍各自成键,不被吞
    expect(p.feed('\x1b[Ax\x1b[B\r')).toEqual([
      { type: 'keys', keys: ['\x1b[A', 'x', '\x1b[B', '\r'] },
    ]);
    // 中段序列(前有普通字符)同样整体成键
    expect(p.feed('a\x1b[Db')).toEqual([
      { type: 'keys', keys: ['a', '\x1b[D', 'b'] },
    ]);
    // Alt+char(ESC+单字符)连续也不拆散
    expect(p.feed('\x1bax\x1bb')).toEqual([
      { type: 'keys', keys: ['\x1ba', 'x', '\x1bb'] },
    ]);
  });

  test('非 BMP 键入字符整体成键(一个 astral 字符 = 一键,按字符不按码元)', () => {
    const p = new ChunkParser();
    // 评审 Minor #1:重写循环曾把代理对拆成两个半代理键(旧 [...chunk]
    // 按码点迭代不拆)。端态虽收敛,但"一键一字符"契约不容破。
    expect(p.feed('\u{1D400}x')).toEqual([
      { type: 'keys', keys: ['\u{1D400}', 'x'] },
    ]);
    expect(p.feed('a\u{1F600}b')).toEqual([
      { type: 'keys', keys: ['a', '\u{1F600}', 'b'] },
    ]);
    // 孤立高代理项(理论上不该出现)仍按单码元送出,不吞不并
    expect(p.feed('a\uD800b')).toEqual([
      { type: 'keys', keys: ['a', '\uD800', 'b'] },
    ]);
  });

  test('CSI 序列跨 chunk 断开:先持有,拼齐后作为一键送出', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[')).toEqual([]);
    expect(p.feed('A')).toEqual([{ type: 'keys', keys: ['\x1b[A'] }]);
  });

  test('非 200~ 前缀的断开 CSI 不持有(与旧行为一致,不回归)', () => {
    const p = new ChunkParser();
    // \x1b[1;5 不是 \x1b[200~ 的前缀 — 不持有,按今天的规则切分
    expect(p.feed('\x1b[1;5')).toEqual([{ type: 'keys', keys: ['\x1b[1;5'] }]);
  });
});

describe('ChunkParser — bracketed paste', () => {
  test('完整粘贴是一个 paste 事件,内部 \\r 不是回车', () => {
    const p = new ChunkParser();
    expect(p.feed('abc\x1b[200~第一行\r第二行\x1b[201~\r')).toEqual([
      { type: 'keys', keys: ['a', 'b', 'c'] },
      { type: 'paste', text: '第一行\n第二行' },
      { type: 'keys', keys: ['\r'] },
    ]);
  });

  test('起始标记跨 chunk 断开仍能识别', () => {
    const p = new ChunkParser();
    expect(p.feed('x\x1b[20')).toEqual([{ type: 'keys', keys: ['x'] }]);
    expect(p.feed('0~hi\x1b[201~')).toEqual([{ type: 'paste', text: 'hi' }]);
  });

  test('结束标记跨 chunk 断开仍能识别,之后回到键流', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~abc\x1b[2')).toEqual([{ type: 'paste', text: 'abc' }]);
    expect(p.feed('01~xy')).toEqual([{ type: 'keys', keys: ['x', 'y'] }]);
  });

  test('粘贴内部的 ESC 序列与 \\x7f 是字面文本,不是按键', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~a\x1b[31mb\x7f\x1b[201~')).toEqual([
      { type: 'paste', text: 'a\x1b[31mb\x7f' },
    ]);
  });

  test('粘贴内的 CR/CRLF 归一化为 \\n', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~a\r\nb\r\x1b[201~')).toEqual([
      { type: 'paste', text: 'a\nb\n' },
    ]);
  });

  test('同一 chunk 里两段粘贴夹按键', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~a\x1b[201~x\x1b[200~b\x1b[201~')).toEqual([
      { type: 'paste', text: 'a' },
      { type: 'keys', keys: ['x'] },
      { type: 'paste', text: 'b' },
    ]);
  });

  test('空粘贴不发事件', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~\x1b[201~')).toEqual([]);
  });

  test('CRLF 被 chunk 边界劈开不产生多余换行(\\r 持有到下一块)', () => {
    const p = new ChunkParser();
    // 尾部孤立 \r 可能是 CRLF 的前半 — 持有,先发前面的部分
    expect(p.feed('\x1b[200~pre\rcrlf-inside\r')).toEqual([
      { type: 'paste', text: 'pre\ncrlf-inside' },
    ]);
    // 拼回后:\r\n 仍是恰好一个换行
    expect(p.feed('\nx\r\ny\x1b[201~')).toEqual([{ type: 'paste', text: '\nx\ny' }]);
  });

  test('负载以 \\r 结尾、结束标记在下个 chunk:该 \\r 归一为末尾一个换行', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~end\r')).toEqual([{ type: 'paste', text: 'end' }]);
    expect(p.feed('\x1b[201~x')).toEqual([
      { type: 'paste', text: '\n' },
      { type: 'keys', keys: ['x'] },
    ]);
  });

  test('负载中孤立的 \\r(下一块不是 \\n)仍归一为一个换行', () => {
    const p = new ChunkParser();
    expect(p.feed('\x1b[200~a\r')).toEqual([{ type: 'paste', text: 'a' }]);
    expect(p.feed('b\x1b[201~')).toEqual([{ type: 'paste', text: '\nb' }]);
  });
});

describe('ChunkParser — 无标记粘贴启发式(不支持 2004 的终端,如 Windows conhost)', () => {
  test('多行粘贴(逐行 \\r)整体一个 paste 事件,不再逐行成 Enter 多次提交', () => {
    const p = new ChunkParser();
    expect(p.feed('第一行\r第二行\r第三行')).toEqual([
      { type: 'paste', text: '第一行\n第二行\n第三行' },
    ]);
  });

  test('CRLF 形式的多行粘贴同样整体成 paste', () => {
    const p = new ChunkParser();
    expect(p.feed('line1\r\nline2')).toEqual([{ type: 'paste', text: 'line1\nline2' }]);
  });

  test('以空行开头的粘贴(换行后有正文)也是 paste', () => {
    const p = new ChunkParser();
    expect(p.feed('\r\n第二行')).toEqual([{ type: 'paste', text: '\n第二行' }]);
  });

  test('打字合并块以 Enter 收尾(\\r 后无正文)不判粘贴,Enter 照常成键', () => {
    const p = new ChunkParser();
    expect(p.feed('hi\r')).toEqual([{ type: 'keys', keys: ['h', 'i', '\r'] }]);
    expect(p.feed('word\r')).toEqual([
      { type: 'keys', keys: ['w', 'o', 'r', 'd', '\r'] },
    ]);
  });

  test('连续 Enter 合并(全换行,无正文)不判粘贴', () => {
    const p = new ChunkParser();
    expect(p.feed('\r\r')).toEqual([{ type: 'keys', keys: ['\r', '\r'] }]);
    expect(p.feed('a\r\r')).toEqual([{ type: 'keys', keys: ['a', '\r', '\r'] }]);
  });

  test('词⏎词 的快速连打合并块会被判为粘贴(已接受的取舍:该 Enter 变换行)', () => {
    const p = new ChunkParser();
    expect(p.feed('run it\rok')).toEqual([{ type: 'paste', text: 'run it\nok' }]);
  });

  test('同一 chunk 里按键后紧跟完整标记仍走标记路径,启发式不插手', () => {
    const p = new ChunkParser();
    expect(p.feed('ab\r\x1b[200~payload\x1b[201~')).toEqual([
      { type: 'keys', keys: ['a', 'b', '\r'] },
      { type: 'paste', text: 'payload' },
    ]);
  });

  test('标记前缀跨 chunk 时不被启发式吞掉:Enter+半截标记保持键流+持有', () => {
    const p = new ChunkParser();
    expect(p.feed('ab\r\x1b[20')).toEqual([{ type: 'keys', keys: ['a', 'b', '\r'] }]);
    expect(p.feed('0~xy\x1b[201~')).toEqual([{ type: 'paste', text: 'xy' }]);
  });
});
