// scripts/bench/fixtures/make-toy-repo.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sh } from '../sandbox.js';

export interface ToyRepo { repoRoot: string; base: string; fix: string; changedInFix: string[]; }

/** 玩具仓库:base 全绿;fix 扩展 sum 支持任意个数参数并扩展测试。
 *  opts.redBase:base 版测试额外带一条必红用例(终审 F3a 用——本底不绿的仓库)。 */
export async function makeToyRepo(parentDir: string, opts?: { redBase?: boolean }): Promise<ToyRepo> {
  const repoRoot = path.join(parentDir, 'toy-repo');
  mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'toy', type: 'module' }, null, 2));
  writeFileSync(path.join(repoRoot, 'src', 'add.ts'), 'export const sum = (a: number, b: number): number => a + b;\n');
  // base 版测试:只测两参(全绿)。判定-env 断言:runJudge 必须把五个
  // TRANSCODE_*_DIR 注入判定进程(沙箱根 bench-cell-*),否则旧 base 套件
  // 会按默认路径写真实 ~/.transcode(Task 9 真实轮发现的渗漏)。
  const envGuard = `  test('判定进程在沙箱 env 内', () => { expect(process.env.TRANSCODE_SESSIONS_DIR ?? '').toContain('bench-cell-'); });\n`;
  const redBase = opts?.redBase ? `  test('本底即红', () => { expect(1).toBe(2); });\n` : '';
  writeFileSync(path.join(repoRoot, 'src', 'add.test.ts'),
    `import { describe, expect, test } from 'bun:test';\nimport { sum } from './add.js';\n\ndescribe('sum', () => {\n  test('两参', () => { expect(sum(1, 2)).toBe(3); });\n${redBase}${envGuard}});\n`);
  await sh('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm base', { cwd: repoRoot });
  const base = (await sh('git rev-parse HEAD', { cwd: repoRoot })).stdout.trim();
  // fix:实现改可变参数,测试加多参用例(env 断言两版都带,通过闸同样受它保护)
  writeFileSync(path.join(repoRoot, 'src', 'add.ts'),
    'export const sum = (...ns: number[]): number => ns.reduce((a, b) => a + b, 0);\n');
  writeFileSync(path.join(repoRoot, 'src', 'add.test.ts'),
    `import { describe, expect, test } from 'bun:test';\nimport { sum } from './add.js';\n\ndescribe('sum', () => {\n  test('两参', () => { expect(sum(1, 2)).toBe(3); });\n  test('任意个数', () => { expect(sum(1, 2, 3, 4)).toBe(10); expect(sum()).toBe(0); });\n${envGuard}});\n`);
  await sh('git add -A && git -c user.email=t@t -c user.name=t commit -qm fix', { cwd: repoRoot });
  const fix = (await sh('git rev-parse HEAD', { cwd: repoRoot })).stdout.trim();
  const changedInFix = (await sh('git diff-tree --no-commit-id --name-only -r HEAD', { cwd: repoRoot }))
    .stdout.trim().split('\n').filter(Boolean);
  return { repoRoot, base, fix, changedInFix };
}
