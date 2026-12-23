// scripts/bench/report.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CellResult } from './types.js';

const fmtMs = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 6000) / 10}min` : `${Math.round(ms / 100) / 10}s`;
const tok = (r: CellResult) => r.usage ? `${r.usage.input}/${r.usage.output}` : '-';
const mark = (b: boolean | null | undefined) => b == null ? '-' : b ? '✅' : '❌';

export function renderReport(results: CellResult[]): string {
  const lines: string[] = ['# 效果基准报告', '', `时间:${new Date().toISOString()}`, ''];
  lines.push('| task | variant | outcome | 回归 | 通过 | tokens(in/out) | 墙钟 | 相似度 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    lines.push(`| ${r.task} | ${r.variant} | ${r.outcome} | ${mark(r.regression?.passed)} | ${mark(r.accept?.passed)} | ${tok(r)} | ${fmtMs(r.wallMs)} | ${r.similarity ?? '-'} |`);
  }
  const valid = results.filter((r) => r.outcome !== 'infra-fail');
  const ok = valid.filter((r) => r.outcome === 'success');
  const tokens = valid.reduce((a, r) => a + (r.usage?.input ?? 0) + (r.usage?.output ?? 0), 0);
  lines.push('', `成功率 ${ok.length}/${valid.length};Σtokens ${tokens};infra-fail ${results.length - valid.length}`, '');
  for (const r of results.filter((x) => x.notes.length)) {
    lines.push(`## ${r.task} × ${r.variant} 备注`, ...r.notes.map((n) => `- ${n}`), '');
  }
  return lines.join('\n');
}

export async function writeReport(results: CellResult[], outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const md = path.join(outDir, 'report.md');
  writeFileSync(md, renderReport(results));
  writeFileSync(path.join(outDir, 'raw.json'), JSON.stringify(results, null, 2));
  return md;
}
