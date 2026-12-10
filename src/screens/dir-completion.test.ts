import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyDirCompletion, cdArgQuery, filterDirNames, loadSubdirs } from './dir-completion.js';

/**
 * /cd 目录补全的纯函数层(镜像 slash-completion.ts 的切分):输入解析、
 * 候选过滤、补全替换,以及一层 readdir 的候选加载(fs 依赖注入 home)。
 */
let work: string;
let fakeHome: string;
beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'transcode-dircomp-'));
  fakeHome = mkdtempSync(path.join(tmpdir(), 'transcode-dircomp-home-'));
  mkdirSync(path.join(work, 'alpha'));
  mkdirSync(path.join(work, 'beta'));
  mkdirSync(path.join(work, '.hidden'));
  mkdirSync(path.join(work, 'alpha', 'inner'));
  writeFileSync(path.join(work, 'file.txt'), 'x'); // 普通文件:cd 目标不该出现
  mkdirSync(path.join(fakeHome, 'Projects'));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('cdArgQuery', () => {
  test('/cd 后的 token 拆 dirPrefix + frag;裸 /cd 与其它输入返回 null', () => {
    expect(cdArgQuery('/cd Doc')).toEqual({ dirPrefix: '', frag: 'Doc' });
    expect(cdArgQuery('/cd ')).toEqual({ dirPrefix: '', frag: '' });
    expect(cdArgQuery('/cd ~/Doc')).toEqual({ dirPrefix: '~/', frag: 'Doc' });
    expect(cdArgQuery('/cd ../Doc')).toEqual({ dirPrefix: '../', frag: 'Doc' });
    expect(cdArgQuery('/cd a/b/c')).toEqual({ dirPrefix: 'a/b/', frag: 'c' });
    expect(cdArgQuery('/cd alpha/')).toEqual({ dirPrefix: 'alpha/', frag: '' });
    expect(cdArgQuery('/cd a b')).toEqual({ dirPrefix: '', frag: 'a b' }); // 带空格路径与 /cd 的 args.join 一致
    expect(cdArgQuery('/cd C:\\Win')).toEqual({ dirPrefix: 'C:\\', frag: 'Win' }); // Windows 分隔符
    expect(cdArgQuery('/cd')).toBeNull();
    expect(cdArgQuery('/compact x')).toBeNull();
    expect(cdArgQuery('hello')).toBeNull();
    expect(cdArgQuery('/cdx y')).toBeNull();
  });
});

describe('loadSubdirs', () => {
  test('列 base 下子目录(带尾随 /),字母序;文件不出现', async () => {
    expect(await loadSubdirs('', work, fakeHome)).toEqual(['.hidden/', 'alpha/', 'beta/']);
    expect(await loadSubdirs('alpha/', work, fakeHome)).toEqual(['inner/']);
  });
  test('~ 前缀展开到 home;相对前缀相对 cwd 解析', async () => {
    expect(await loadSubdirs('~/', work, fakeHome)).toEqual(['Projects/']);
    const parent = await loadSubdirs('../', work, fakeHome);
    expect(parent.some((name) => name.startsWith('transcode-dircomp-home-'))).toBe(true);
  });
  test('目录不存在或不可读返回空数组,不抛', async () => {
    expect(await loadSubdirs('nope/', work, fakeHome)).toEqual([]);
  });
});

describe('filterDirNames', () => {
  test('前缀过滤;隐藏目录仅在 frag 以 . 开头时出现', () => {
    const names = ['.hidden/', 'alpha/', 'beta/'];
    expect(filterDirNames(names, '')).toEqual(['alpha/', 'beta/']);
    expect(filterDirNames(names, 'a')).toEqual(['alpha/']);
    expect(filterDirNames(names, '.')).toEqual(['.hidden/']);
    expect(filterDirNames(names, 'x')).toEqual([]);
  });
  test('唯一候选恰为已输入的完整路径时收起弹窗(Enter 提交而非补全)', () => {
    expect(filterDirNames(['alpha/'], 'alpha')).toEqual([]);
    expect(filterDirNames(['alpha/', 'alpha-x/'], 'alpha')).toEqual(['alpha/', 'alpha-x/']);
    expect(filterDirNames(['alpha/'], 'alph')).toEqual(['alpha/']);
  });
});

describe('applyDirCompletion', () => {
  test('替换尾部 frag 为候选,保留字面前缀(~、../ 原样)', () => {
    expect(applyDirCompletion('/cd Doc', 'Doc', 'Documents/')).toBe('/cd Documents/');
    expect(applyDirCompletion('/cd ~/Doc', 'Doc', 'Documents/')).toBe('/cd ~/Documents/');
    expect(applyDirCompletion('/cd ../Doc', 'Doc', 'Documents/')).toBe('/cd ../Documents/');
    expect(applyDirCompletion('/cd ../a/', '', 'b/')).toBe('/cd ../a/b/');
    expect(applyDirCompletion('/cd ', '', 'alpha/')).toBe('/cd alpha/');
  });
  test('非 /cd 输入原样返回', () => {
    expect(applyDirCompletion('hello', 'hel', 'x/')).toBe('hello');
  });
});
