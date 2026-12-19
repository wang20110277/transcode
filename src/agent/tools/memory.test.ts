import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createToolSession, type ToolSession } from './session.js';
import type { ToolContext } from './types.js';
import { memoryDeleteTool, memorySaveTool } from './memory.js';
import { loadUserMemory, projectMemoryDir } from '../memory.js';

let root: string;

async function withRoot(run: (session: ToolSession) => Promise<void>): Promise<void> {
  root = mkdtempSync(path.join(tmpdir(), 'transcode-memory-tool-'));
  process.env.TRANSCODE_USER_DIR = root;
  const session = createToolSession(root);
  try {
    await run(session);
  } finally {
    delete process.env.TRANSCODE_USER_DIR;
    rmSync(root, { recursive: true, force: true });
  }
}

function ctx(session: ToolSession): ToolContext {
  return { cwd: session.cwd, session };
}

describe('memory tools', () => {
  test('memory_save 经 execute 落盘:文件 + 索引 + 返回含 name/type', async () => {
    await withRoot(async (session) => {
      const out = await memorySaveTool.execute(
        {
          name: 'commit-style-zh',
          type: 'feedback',
          content: 'Commit messages written in Chinese.',
          description: '中文 commit 惯例',
        },
        ctx(session),
      );

      expect(out).toContain('commit-style-zh');
      expect(out).toContain('user scope');

      const loaded = await loadUserMemory();
      expect(loaded.entries).toHaveLength(1);
      expect(loaded.entries[0].name).toBe('commit-style-zh');
      const index = await fs.readFile(
        path.join(root, 'memory', 'MEMORY.md'),
        'utf8',
      );
      expect(index).toContain('- [commit-style-zh](commit-style-zh.md) — 中文 commit 惯例');
    });
  });

  test('memory_delete 经 execute 删条目,未命中返回 "not found" 文案', async () => {
    await withRoot(async (session) => {
      await memorySaveTool.execute(
        { name: 'temp-note', type: 'user', content: 'soon gone' },
        ctx(session),
      );

      const out = await memoryDeleteTool.execute({ name: 'temp-note' }, ctx(session));
      expect(out).not.toContain('not found');
      expect((await loadUserMemory()).entries).toHaveLength(0);

      const miss = await memoryDeleteTool.execute({ name: 'no-such' }, ctx(session));
      expect(miss).toContain('not found');
    });
  });

  test('两工具 isMutating === true(被 plan/readonly 门禁拒绝的根据)', () => {
    expect(memorySaveTool.isMutating).toBe(true);
    expect(memoryDeleteTool.isMutating).toBe(true);
  });

  test('危险 name 经工具返回 Error 文案而非抛异常', async () => {
    await withRoot(async (session) => {
      const out = await memorySaveTool.execute(
        { name: 'a/b', type: 'user', content: 'x' },
        ctx(session),
      );
      expect(out).toContain('Error');

      const del = await memoryDeleteTool.execute({ name: '..' }, ctx(session));
      expect(del).toContain('not found');
    });
  });

  test('memory_save 带 scope 落项目目录;同名更新返回 Updated + 旧首行', async () => {
    await withRoot(async (session) => {
      const first = await memorySaveTool.execute(
        { name: 'h', type: 'feedback', content: '旧。', scope: 'project' },
        ctx(session),
      );
      expect(first).toContain('Saved memory h (project scope)');

      const second = await memorySaveTool.execute(
        { name: 'h', type: 'feedback', content: '新。', scope: 'project' },
        ctx(session),
      );
      expect(second).toContain('Updated memory h');
      expect(second).toContain('旧。');

      const third = await memorySaveTool.execute(
        { name: 'h', type: 'feedback', content: '再新。', scope: 'project' },
        ctx(session),
      );
      expect(third).toContain('Updated memory h');
      expect(third).toContain('新。');
    });
  });

  test('memory_delete 默认双作用域,文案带作用域', async () => {
    await withRoot(async (session) => {
      await memorySaveTool.execute({ name: 'both', type: 'user', content: 'u' }, ctx(session));
      await memorySaveTool.execute({ name: 'both', type: 'project', content: 'p' }, ctx(session));

      const a = await memoryDeleteTool.execute({ name: 'both' }, ctx(session));
      expect(a).toContain('Deleted memory both (user scope)');
      const b = await memoryDeleteTool.execute({ name: 'both' }, ctx(session));
      expect(b).toContain('Deleted memory both (project scope)');
      const c = await memoryDeleteTool.execute({ name: 'both' }, ctx(session));
      expect(c).toContain('not found');
    });
  });

  test('未带 scope 走 type 默认路由:type=project 落项目侧', async () => {
    await withRoot(async (session) => {
      const out = await memorySaveTool.execute(
        { name: 'no-scope', type: 'project', content: 'x' },
        ctx(session),
      );
      expect(out).toContain('Saved memory no-scope (project scope)');
    });
  });

  test('项目作用域按会话工作区(rootCwd)落盘与删除,不随进程 cwd(ACP 对齐)', async () => {
    await withRoot(async () => {
      const ws = mkdtempSync(path.join(tmpdir(), 'transcode-acp-ws-'));
      try {
        const wsSession = createToolSession(ws);
        const drifted: ToolContext = { cwd: '/elsewhere-live-cwd', session: wsSession };

        await memorySaveTool.execute({ name: 'acp-fact', type: 'project', content: 'x' }, drifted);
        expect(existsSync(path.join(projectMemoryDir(ws), 'acp-fact.md'))).toBe(true);
        expect(existsSync(path.join(projectMemoryDir(process.cwd()), 'acp-fact.md'))).toBe(false);

        const del = await memoryDeleteTool.execute({ name: 'acp-fact' }, drifted);
        expect(del).toContain('Deleted memory acp-fact (project scope)');
        expect(existsSync(path.join(projectMemoryDir(ws), 'acp-fact.md'))).toBe(false);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    });
  });

  test('新建撞另一作用域同名 → 回复带分叉提示', async () => {
    await withRoot(async (session) => {
      await memorySaveTool.execute({ name: 'dup-note', type: 'user', content: '全局。' }, ctx(session));
      const out = await memorySaveTool.execute(
        { name: 'dup-note', type: 'project', content: '项目。' },
        ctx(session),
      );
      expect(out).toContain('Saved memory dup-note (project scope)');
      expect(out).toContain('a user-scope memory with this name also exists');
    });
  });
});
