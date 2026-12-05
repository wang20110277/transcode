import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  agentFilesHome,
  discoverAgentFiles,
  parseToolsField,
} from './agents.js';

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'tc-agents-home-'));
  workspace = mkdtempSync(path.join(tmpdir(), 'tc-agents-ws-'));
  process.env.TRANSCODE_AGENT_FILES_HOME = path.join(home, '.transcode', 'agents');
  mkdirSync(process.env.TRANSCODE_AGENT_FILES_HOME, { recursive: true });
});

afterEach(() => {
  delete process.env.TRANSCODE_AGENT_FILES_HOME;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function putAgent(root: string, file: string, raw: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, file), raw);
}

describe('parseToolsField', () => {
  test('逗号、全角逗号、空白与括号字面量等价解析', () => {
    expect(parseToolsField('read_file, grep')).toEqual(['read_file', 'grep']);
    expect(parseToolsField('[read_file  grep]')).toEqual(['read_file', 'grep']);
    expect(parseToolsField('read_file，grep')).toEqual(['read_file', 'grep']);
    expect(parseToolsField('  ')).toEqual([]);
  });
});

describe('discoverAgentFiles', () => {
  test('user 压过 project,遮蔽标注', async () => {
    putAgent(agentFilesHome(), 'dup.md', '---\nname: dup\ndescription: U\n---\nu');
    putAgent(path.join(workspace, '.transcode', 'agents'), 'dup.md', '---\nname: dup\ndescription: P\n---\np');
    const dup = (await discoverAgentFiles(workspace)).filter((e) => e.name === 'dup');
    expect(dup).toHaveLength(2);
    expect(dup[0]!.source).toBe('user');
    expect(dup[1]!.shadowedBy).toBe('user'); // #37 记胜者 source,非恒等自身名
  });

  test('项目层内就近优先', async () => {
    const deep = path.join(workspace, 'a', 'b');
    putAgent(path.join(workspace, '.transcode', 'agents'), 'near.md', '---\ndescription: ROOT\n---\nr');
    putAgent(path.join(deep, '.transcode', 'agents'), 'near.md', '---\ndescription: DEEP\n---\nd');
    const near = (await discoverAgentFiles(deep)).filter((e) => e.name === 'near');
    expect(near.find((e) => !e.shadowedBy)!.description).toBe('DEEP');
  });

  test('frontmatter name 覆盖 stem;缺省取 stem', async () => {
    putAgent(agentFilesHome(), 'auditor.md', '---\nname: security-auditor\ndescription: d\n---\nbody');
    putAgent(agentFilesHome(), 'writer.md', '---\ndescription: w\n---\nbody');
    const found = await discoverAgentFiles(workspace);
    expect(found.find((e) => e.name === 'security-auditor')!.filePath).toContain('auditor.md');
    expect(found.find((e) => e.name === 'writer')).toBeDefined();
  });

  test('model 与 tools 进字段', async () => {
    putAgent(
      agentFilesHome(),
      'a.md',
      '---\ndescription: d\nmodel: glmc\ntools: read_file, grep\n---\nbody',
    );
    const a = (await discoverAgentFiles(workspace)).find((e) => e.name === 'a')!;
    expect(a.modelSpec).toBe('glmc');
    expect(a.tools).toEqual(['read_file', 'grep']);
  });

  test('#38 纯分隔符 tools(如 ",")解析为空时视同未声明,不钉死零工具', async () => {
    putAgent(agentFilesHome(), 'comma.md', '---\ndescription: d\ntools: ,\n---\nbody');
    putAgent(agentFilesHome(), 'spaces.md', '---\ndescription: d\ntools: , ,,\n---\nbody');
    const found = await discoverAgentFiles(workspace);
    expect(found.find((e) => e.name === 'comma')!.tools).toBeUndefined();
    expect(found.find((e) => e.name === 'spaces')!.tools).toBeUndefined();
  });

  test('裸正文文件加载(全缺省)', async () => {
    putAgent(agentFilesHome(), 'bare.md', '# 深度审查\n\n你是一个审查员。');
    const bare = (await discoverAgentFiles(workspace)).find((e) => e.name === 'bare')!;
    expect(bare.description).toBe('深度审查');
    expect(bare.modelSpec).toBeUndefined();
    expect(bare.tools).toBeUndefined();
  });

  test('子目录跳过,同级平铺仍发现', async () => {
    putAgent(path.join(workspace, '.transcode', 'agents', 'team'), 'x.md', 'body');
    putAgent(path.join(workspace, '.transcode', 'agents'), 'y.md', '---\ndescription: y\n---\nbody');
    const names = (await discoverAgentFiles(workspace)).map((e) => e.name);
    expect(names).toContain('y');
    expect(names).not.toContain('x');
  });

  test('frontmatter name 含路径分隔符跳过', async () => {
    putAgent(agentFilesHome(), 'bad.md', '---\nname: a/b\ndescription: d\n---\nbody');
    putAgent(agentFilesHome(), 'good.md', '---\ndescription: g\n---\nbody');
    const names = (await discoverAgentFiles(workspace)).map((e) => e.name);
    expect(names).toContain('good');
    expect(names).not.toContain('a/b');
  });
});
