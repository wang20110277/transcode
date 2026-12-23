// scripts/bench/types.ts
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const TaskManifestSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  base: z.string().regex(/^[0-9a-f]{7,40}$/, 'base 必须是提交 SHA'),
  fix: z.string().regex(/^[0-9a-f]{7,40}$/, 'fix 必须是提交 SHA'),
  judge: z.object({
    accept: z.object({ files: z.array(z.string()).min(1) }),
    exclude: z.array(z.string()).optional(),
  }),
  limits: z.object({
    timeoutMin: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
  }).default({ timeoutMin: 15, maxTokens: 300000 }),
  card: z.string().default('task.md'),
});
export type TaskManifest = z.infer<typeof TaskManifestSchema>;

export const VariantSchema = z.object({
  label: z.string().min(1),
  bin: z.string().min(1),                       // transcode 可执行入口
  runner: z.enum(['node', 'bun']).default('node'), // bin=.ts 时用 bun
  config: z.string().optional(),                // 完整沙箱配置文件(gitignore 内路径或绝对路径)
  model: z.string().optional(),                 // 映射 run --model
  keyId: z.string().optional(),                 // 注入 config.apiKeys[keyId] = $TRANSCODE_BENCH_KEY
});
export type Variant = z.infer<typeof VariantSchema>;

export type Outcome = 'success' | 'agent-fail' | 'infra-fail';

export interface GateResult { passed: boolean; outputTail: string; }

export interface CellUsage { input: number; output: number; cacheRead: number; unknownCalls: number; }

export interface CellResult {
  task: string; variant: string; outcome: Outcome;
  regression: GateResult | null; accept: GateResult | null;
  usage: CellUsage | null;
  wallMs: number; stopReason: string | null; sessionId: string | null;
  timeout: boolean; tokenOverCap: boolean;
  changedFiles: string[]; similarity: number | null; // 与 fix 提交改动路径的 Jaccard
  notes: string[];
}

export function loadTaskManifest(dir: string): TaskManifest {
  const file = path.join(dir, 'task.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`task.json 不可读/非法 JSON:${file} — ${(e as Error).message}`);
  }
  const parsed = TaskManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`task.json 校验失败:${file} — ${parsed.error.message}`);
  return parsed.data;
}

export function loadVariant(file: string): Variant {
  const parsed = VariantSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`变体文件校验失败:${file} — ${parsed.error.message}`);
  return parsed.data;
}

export function buildTaskPrompt(card: string): string {
  return `${card}

---
工作目录即仓库根。完成上述修复,遵守:
- 不改模块路径与公共面(文件相对路径、导出名保持不变)
- 不引入新依赖
- 可自行用 \`bun test <相关测试文件>\` 自查
- 完成后简述改动即停,不做任务之外的清理或重构`;
}
