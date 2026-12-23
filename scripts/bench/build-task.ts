// scripts/bench/build-task.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sh } from './sandbox.js';
import { TaskManifestSchema } from './types.js';

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export async function buildTask(opts: {
  repoRoot: string; base: string; fix: string; id: string; title?: string; outRoot: string;
}): Promise<{ taskDir: string; acceptFiles: string[]; parentIsBase: boolean }> {
  const shas = { base: '', fix: '' };
  for (const [name, sha] of [['base', opts.base], ['fix', opts.fix]] as const) {
    const v = await sh(`git -C ${q(opts.repoRoot)} rev-parse --verify ${q(`${sha}^{commit}`)}`);
    if (v.code !== 0) throw new Error(`${name} 不是有效提交:${sha}`);
    shas[name] = v.stdout.trim();   // 归一为全量 SHA,下游一律使用
  }
  const { base: baseSha, fix: fixSha } = shas;
  const parent = (await sh(`git -C ${q(opts.repoRoot)} rev-parse ${q(`${fixSha}^`)}`)).stdout.trim();
  const parentIsBase = parent === baseSha;
  const changed = (await sh(`git -C ${q(opts.repoRoot)} diff-tree --no-commit-id --name-only -r ${q(fixSha)}`))
    .stdout.trim().split('\n').filter(Boolean);
  const acceptFiles = changed.filter((f) => f.endsWith('.test.ts'));
  if (acceptFiles.length === 0) throw new Error('fix 提交没有触及任何 .test.ts,不能当复放任务');
  const subject = (await sh(`git -C ${q(opts.repoRoot)} log -1 --format=%s ${q(fixSha)}`)).stdout.trim();
  const body = (await sh(`git -C ${q(opts.repoRoot)} log -1 --format=%b ${q(fixSha)}`)).stdout.trim();
  const manifest = TaskManifestSchema.parse({
    id: opts.id, title: opts.title ?? subject, base: baseSha, fix: fixSha,
    judge: { accept: { files: acceptFiles } },   // exclude 由人工按 base 年代补
  });
  const taskDir = path.join(opts.outRoot, opts.id);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(taskDir, 'task.md'), `<!-- DRAFT:build-task 生成,需人工蒸馏——去解法、留症状+验收;0.23 时代 base 记得补 judge.exclude 排除网络测试 -->
# ${manifest.title}

## 现象
<!-- 从下方 commit 原文蒸馏成用户可见的症状,不写实现思路 -->

## 验收
- 原有测试保持全绿(回归)
- 判定测试转绿(判定器私有,不在此列出)
- 不改模块路径与公共面;不引入新依赖

---
### commit 原文(蒸馏素材,完成后删除本节)
subject: ${subject}

${body}
`);
  return { taskDir, acceptFiles, parentIsBase };
}

// CLI
if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const base = arg('base'), fix = arg('fix'), id = arg('id');
  if (!base || !fix || !id) {
    console.error('用法:bun scripts/bench/build-task.ts --base <sha> --fix <sha> --id <task-id> [--title <标题>]');
    process.exit(2);
  }
  const repoRoot = (await sh('git rev-parse --show-toplevel')).stdout.trim();
  const r = await buildTask({ repoRoot, base, fix, id, title: arg('title'), outRoot: path.join(repoRoot, 'evals', 'tasks') });
  if (!r.parentIsBase) console.error('注意:base 不是 fix 的父提交(跨多提交),确认复放范围是否如此。');
  console.log(`任务已生成:${r.taskDir}(accept=${r.acceptFiles.join(', ')})`);
  console.log('下一步:人工蒸馏 task.md(去 DRAFT 标记),旧 base 补 judge.exclude。');
}
