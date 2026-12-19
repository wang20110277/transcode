import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  USER_MEMORY_BUDGET_CHARS,
  deleteMemory,
  globalInstructionsPath,
  loadProjectMemory,
  loadUserMemory,
  memoryDir,
  projectMemoryDir,
  saveMemory,
} from './memory.js';

let root: string;

async function withRoot(run: () => Promise<void>): Promise<void> {
  root = mkdtempSync(path.join(tmpdir(), 'transcode-memory-'));
  process.env.TRANSCODE_USER_DIR = root;
  try {
    await run();
  } finally {
    delete process.env.TRANSCODE_USER_DIR;
    rmSync(root, { recursive: true, force: true });
  }
}

async function writeEntryFile(name: string, raw: string): Promise<void> {
  mkdirSync(memoryDir(), { recursive: true });
  await fs.writeFile(path.join(memoryDir(), `${name}.md`), raw, 'utf8');
}

describe('memory store', () => {
  test('save→load 往返:文件 + 索引 + frontmatter 三键', async () => {
    await withRoot(async () => {
      const { entry } = await saveMemory({
        name: 'bun-not-node',
        type: 'feedback',
        content: '所有项目用 bun 跑脚本。',
        description: '用户偏好 bun',
      });

      expect(entry.name).toBe('bun-not-node');
      expect(entry.type).toBe('feedback');

      const file = path.join(memoryDir(), 'bun-not-node.md');
      expect(existsSync(file)).toBe(true);
      const raw = await fs.readFile(file, 'utf8');
      expect(raw).toContain('name: bun-not-node');
      expect(raw).toContain('type: feedback');
      expect(raw).toContain('description: 用户偏好 bun');
      expect(raw).toContain('所有项目用 bun 跑脚本。');

      const index = await fs.readFile(path.join(memoryDir(), 'MEMORY.md'), 'utf8');
      expect(index).toContain('- [bun-not-node](bun-not-node.md) — 用户偏好 bun');

      const loaded = await loadUserMemory();
      expect(loaded.entries).toHaveLength(1);
      expect(loaded.entries[0]).toEqual(entry);
      expect(loaded.omitted).toEqual([]);
    });
  });

  test('索引是再生产物:手删 MEMORY.md 后 load 仍返回条目,save 后索引重建', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'a-first', type: 'user', content: '一', description: 'd1' });
      await saveMemory({ name: 'b-second', type: 'user', content: '二', description: 'd2' });
      await fs.rm(path.join(memoryDir(), 'MEMORY.md'));

      const loaded = await loadUserMemory();
      expect(loaded.entries.map((e) => e.name)).toEqual(['a-first', 'b-second']);

      await saveMemory({ name: 'c-third', type: 'user', content: '三', description: 'd3' });
      const index = await fs.readFile(path.join(memoryDir(), 'MEMORY.md'), 'utf8');
      expect(index).toContain('a-first');
      expect(index).toContain('b-second');
      expect(index).toContain('c-third');
    });
  });

  test('预算:大 reference + 小 user 超预算 → user 保留、reference 进 omitted', async () => {
    await withRoot(async () => {
      await saveMemory({
        name: 'aaa-big-ref',
        type: 'reference',
        content: 'x'.repeat(USER_MEMORY_BUDGET_CHARS),
        description: '大引用',
      });
      await saveMemory({ name: 'zzz-user', type: 'user', content: '小而重要', description: '用户事实' });

      const loaded = await loadUserMemory();
      expect(loaded.entries.map((e) => e.name)).toEqual(['zzz-user']);
      expect(loaded.omitted).toEqual(['aaa-big-ref']);
    });
  });

  test('TRANS.md 超预算 → 截断并附 "... (global instructions truncated)"', async () => {
    await withRoot(async () => {
      writeFileSync(globalInstructionsPath(), 'g'.repeat(USER_MEMORY_BUDGET_CHARS + 500));
      const loaded = await loadUserMemory();
      expect(loaded.globalInstructions).not.toBeNull();
      expect((loaded.globalInstructions ?? '').length).toBeLessThanOrEqual(
        USER_MEMORY_BUDGET_CHARS,
      );
      expect(loaded.globalInstructions).toContain('... (global instructions truncated)');
    });
  });

  test('坏 frontmatter(空文件/缺 type/未知 type)→ 跳过该条不崩', async () => {
    await withRoot(async () => {
      await writeEntryFile('empty', '');
      await writeEntryFile('no-frontmatter', '正文没有 frontmatter');
      await writeEntryFile('missing-type', '---\nname: missing-type\ndescription: d\n---\n正文');
      await writeEntryFile('unknown-type', '---\nname: unknown-type\ntype: diary\n---\n正文');
      await saveMemory({ name: 'good-one', type: 'user', content: '好条目', description: 'ok' });

      const loaded = await loadUserMemory();
      expect(loaded.entries.map((e) => e.name)).toEqual(['good-one']);
    });
  });

  test('危险 name(空、a/b、..)→ saveMemory 抛错,deleteMemory 返回 false', async () => {
    await withRoot(async () => {
      await expect(saveMemory({ name: '  ', type: 'user', content: 'x' })).rejects.toThrow();
      await expect(saveMemory({ name: 'a/b', type: 'user', content: 'x' })).rejects.toThrow();
      await expect(saveMemory({ name: '..', type: 'user', content: 'x' })).rejects.toThrow();

      expect(await deleteMemory('a/b')).toBeNull();
      expect(await deleteMemory('..')).toBeNull();
      expect(await deleteMemory('')).toBeNull();
    });
  });

  test('description 缺省取 content 首个非空行截 60 字符', async () => {
    await withRoot(async () => {
      const long = 'a'.repeat(80);
      const { entry } = await saveMemory({ name: 'derived', type: 'user', content: `\n\n${long}` });
      expect(entry.description).toBe('a'.repeat(60));
    });
  });

  test('deleteMemory:命中删文件并重写索引,未命中返回 false', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'keep-me', type: 'user', content: '留', description: 'k' });
      await saveMemory({ name: 'drop-me', type: 'user', content: '删', description: 'd' });

      expect(await deleteMemory('drop-me')).toBe('user');
      expect(existsSync(path.join(memoryDir(), 'drop-me.md'))).toBe(false);
      const index = await fs.readFile(path.join(memoryDir(), 'MEMORY.md'), 'utf8');
      expect(index).toContain('keep-me');
      expect(index).not.toContain('drop-me');
      expect(await loadUserMemory()).toMatchObject({ entries: [expect.objectContaining({ name: 'keep-me' })] });

      expect(await deleteMemory('drop-me')).toBeNull();
    });
  });

  test('路由:type=project 默认落项目目录,其余默认全局', async () => {
    await withRoot(async () => {
      const r = await saveMemory({ name: 'use-pnpm', type: 'project', content: '本项目用 pnpm。' });
      expect(r.scope).toBe('project');
      expect(existsSync(path.join(projectMemoryDir(process.cwd()), 'use-pnpm.md'))).toBe(true);
      expect(existsSync(path.join(memoryDir(), 'use-pnpm.md'))).toBe(false);
      const g = await saveMemory({ name: 'bun-first', type: 'feedback', content: '全局习惯。' });
      expect(g.scope).toBe('user');
      expect(existsSync(path.join(memoryDir(), 'bun-first.md'))).toBe(true);
    });
  });

  test('显式 scope 覆盖默认路由 + TRANSCODE_PROJECTS_DIR 隔离', async () => {
    await withRoot(async () => {
      process.env.TRANSCODE_PROJECTS_DIR = path.join(root, 'proj-override');
      try {
        const r = await saveMemory({
          name: 'repo-habit',
          type: 'feedback',
          content: '本仓库琐碎改动直连 main。',
          scope: 'project',
        });
        expect(r.scope).toBe('project');
        expect(existsSync(path.join(projectMemoryDir(process.cwd()), 'repo-habit.md'))).toBe(true);
      } finally {
        delete process.env.TRANSCODE_PROJECTS_DIR;
      }
    });
  });

  test('同名保存→created=false 带旧首行;新名→created=true', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'fact', type: 'user', content: '旧内容首行。' });
      const r = await saveMemory({ name: 'fact', type: 'user', content: '新内容。' });
      expect(r.created).toBe(false);
      expect(r.previousFirstLine).toBe('旧内容首行。');
      const n = await saveMemory({ name: 'fresh', type: 'user', content: 'x' });
      expect(n.created).toBe(true);
      expect(n.previousFirstLine).toBeUndefined();
    });
  });

  test('跨作用域同名不串扰 + cwd 不存在也能存', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'dup', type: 'project', content: '项目侧。' });
      const g = await saveMemory({ name: 'dup', type: 'user', content: '用户侧。' });
      expect(g.created).toBe(true); // user 侧新建,不碰项目条目
      const ghost = path.join(root, 'no-such-dir');
      await saveMemory({ name: 'ghost', type: 'project', content: 'x', cwd: ghost });
      expect(existsSync(path.join(projectMemoryDir(ghost), 'ghost.md'))).toBe(true);
    });
  });

  test('modified 往返:frontmatter 写入并可读回', async () => {
    await withRoot(async () => {
      const r = await saveMemory({ name: 'dated', type: 'user', content: 'x' });
      const raw = await fs.readFile(path.join(memoryDir(), 'dated.md'), 'utf8');
      expect(raw).toMatch(/^modified: \d{4}-\d{2}-\d{2}T/m);
      const loaded = await loadUserMemory();
      expect(loaded.entries[0]?.modified).toBe(r.entry.modified);
    });
  });

  test('旧文件无 modified → mtime 回退', async () => {
    await withRoot(async () => {
      await writeEntryFile('legacy', '---\nname: legacy\ntype: project\ndescription: 旧\n---\n旧内容。\n');
      const file = path.join(memoryDir(), 'legacy.md');
      const stamp = new Date('2026-01-02T03:04:05Z');
      utimesSync(file, stamp, stamp);
      const loaded = await loadUserMemory();
      expect(loaded.entries[0]?.modified).toBe(stamp.toISOString());
    });
  });

  test('默认先 user 后 project,返回删了哪个作用域', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'gone', type: 'project', content: 'x' });
      expect(await deleteMemory('gone')).toBe('project');
      await saveMemory({ name: 'gone', type: 'user', content: 'x' });
      await saveMemory({ name: 'gone', type: 'project', content: 'x' });
      expect(await deleteMemory('gone')).toBe('user'); // user 优先
      expect(existsSync(path.join(projectMemoryDir(process.cwd()), 'gone.md'))).toBe(true);
      expect(await deleteMemory('gone')).toBe('project');
      expect(await deleteMemory('gone')).toBeNull();
    });
  });

  test('显式 scope 只查该侧', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'only-p', type: 'project', content: 'x' });
      expect(await deleteMemory('only-p', 'user')).toBeNull(); // user 侧没有
      expect(await deleteMemory('only-p', 'project')).toBe('project');
    });
  });

  test('loadProjectMemory 独立预算与 omitted', async () => {
    await withRoot(async () => {
      await saveMemory({ name: 'p1', type: 'project', content: 'a'.repeat(USER_MEMORY_BUDGET_CHARS / 2) });
      await saveMemory({ name: 'p2', type: 'reference', content: 'b'.repeat(USER_MEMORY_BUDGET_CHARS), scope: 'project' });
      const m = await loadProjectMemory(process.cwd());
      expect(m.entries.map((e) => e.name)).toEqual(['p1']);
      expect(m.omitted).toEqual(['p2']);
    });
  });

  test('deleteMemory 可指定 cwd,与保存侧对齐', async () => {
    await withRoot(async () => {
      const ws = path.join(root, 'ws-a');
      await saveMemory({ name: 'p-del', type: 'project', content: 'x', cwd: ws });
      expect(await deleteMemory('p-del', 'project', ws)).toBe('project');
      expect(await deleteMemory('p-del', 'project', ws)).toBeNull();
    });
  });

  test('新建撞上另一作用域同名 → crossScopeName 提示分叉', async () => {
    await withRoot(async () => {
      await writeEntryFile(
        'legacy-map',
        '---\nname: legacy-map\ntype: project\ndescription: 旧全局\n---\n旧全局内容。\n',
      );
      const r = await saveMemory({ name: 'legacy-map', type: 'project', content: '新项目侧内容。' });
      expect(r.scope).toBe('project');
      expect(r.created).toBe(true);
      expect(r.crossScopeName).toBe('user');
      const plain = await saveMemory({ name: 'fresh-no-cross', type: 'project', content: 'x' });
      expect(plain.crossScopeName).toBeUndefined();
    });
  });

  test('lenient 时代松散名仍可删(仅 user 侧)', async () => {
    await withRoot(async () => {
      await writeEntryFile(
        'my memory',
        '---\nname: my memory\ntype: user\ndescription: 松散\n---\n旧内容。\n',
      );
      expect(await deleteMemory('my memory')).toBe('user');
      expect(existsSync(path.join(memoryDir(), 'my memory.md'))).toBe(false);
    });
  });
});

describe('scanEntries robustness', () => {
  test('memory 目录里混入目录/不可读项 → 跳过不崩', async () => {
    await withRoot(async () => {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(path.join(memoryDir(), 'trap.md'), { recursive: true });
      await saveMemory({ name: 'fine-one', type: 'user', content: 'ok', description: 'ok' });

      const loaded = await loadUserMemory();
      expect(loaded.entries.map((e) => e.name)).toEqual(['fine-one']);
    });
  });
});

describe('sanitizeMemoryName 加固(#1/#2/#3)', () => {
  test('拒保留 stem MEMORY(大小写不敏感)与内部空白', async () => {
    const { sanitizeMemoryName } = await import('./memory.js');
    expect(sanitizeMemoryName('MEMORY')).toBeNull();
    expect(sanitizeMemoryName('memory')).toBeNull();
    expect(sanitizeMemoryName('Memory')).toBeNull();
    expect(sanitizeMemoryName('my memory')).toBeNull();
    expect(sanitizeMemoryName('a\nb')).toBeNull();
    expect(sanitizeMemoryName('good-name')).toBe('good-name');
    expect(sanitizeMemoryName('  spaced  ')).toBe('spaced');
  });

  test('以 MEMORY 为名保存被拒,不吞掉索引', async () => {
    const { saveMemory } = await import('./memory.js');
    await expect(
      saveMemory({ name: 'MEMORY', type: 'project', content: 'x' }),
    ).rejects.toThrow(/invalid memory name/);
  });
});
