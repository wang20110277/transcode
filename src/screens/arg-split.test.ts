import { describe, expect, test } from 'bun:test';
import { splitCommandArgs } from './arg-split.js';

describe('splitCommandArgs(#36)', () => {
  test('无引号行与 split(/\\s+/) 逐例一致(既有行为不变)', () => {
    expect(splitCommandArgs('skills install')).toEqual(['skills', 'install']);
    expect(splitCommandArgs('a  b\t c')).toEqual(['a', 'b', 'c']);
    expect(splitCommandArgs('x')).toEqual(['x']);
    expect(splitCommandArgs('')).toEqual([]);
  });

  test('双/单引号成组,引号本身剥离;组内空白保留', () => {
    expect(splitCommandArgs('install "/path/with space/x.md"')).toEqual([
      'install',
      '/path/with space/x.md',
    ]);
    expect(splitCommandArgs("install '/Users/me/My Dir/SKILL.md' --project")).toEqual([
      'install',
      '/Users/me/My Dir/SKILL.md',
      '--project',
    ]);
    // 引号组紧贴前后字符:同一参数
    expect(splitCommandArgs('x "a b"c')).toEqual(['x', 'a bc']);
  });

  test('词中引号保持字面(撇号/半引号不吞参)', () => {
    expect(splitCommandArgs("echo don't panic")).toEqual(['echo', "don't", 'panic']);
    expect(splitCommandArgs('say a"b')).toEqual(['say', 'a"b']);
  });

  test('未闭合引号:余行整体作一个参数(宽容,不吞命令)', () => {
    expect(splitCommandArgs('install "unclosed path')).toEqual(['install', 'unclosed path']);
  });

  test('多组混合与嵌套异引号(评审补钉)', () => {
    expect(splitCommandArgs('q "a b" x "c d"')).toEqual(['q', 'a b', 'x', 'c d']);
    expect(splitCommandArgs('q "a \'b\' c"')).toEqual(['q', "a 'b' c"]);
  });

  test('空引号组是真实的空参数;裸空白不产空参', () => {
    expect(splitCommandArgs('x "" y')).toEqual(['x', '', 'y']);
  });
});
