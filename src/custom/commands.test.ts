import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  claudeCommandsHome,
  commandsHome,
  discoverCustomCommands,
  expandCustomCommand,
  resolveCustomCommand,
  type CustomCommandEntry,
} from './commands.js';

let home: string;
let workspace: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'tc-cmds-home-'));
  workspace = mkdtempSync(path.join(tmpdir(), 'tc-cmds-ws-'));
  process.env.TRANSCODE_COMMANDS_HOME = path.join(home, '.transcode', 'commands');
  mkdirSync(process.env.TRANSCODE_COMMANDS_HOME, { recursive: true });
  process.env.TRANSCODE_CLAUDE_COMMANDS_HOME = path.join(home, '.claude', 'commands');
  mkdirSync(process.env.TRANSCODE_CLAUDE_COMMANDS_HOME, { recursive: true });
});

afterEach(() => {
  delete process.env.TRANSCODE_COMMANDS_HOME;
  delete process.env.TRANSCODE_CLAUDE_COMMANDS_HOME;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function putCommand(root: string, file: string, raw: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, file), raw);
}

describe('discoverCustomCommands', () => {
  test('四级顺序 user → project → compat-user → compat-project 先到先得', async () => {
    putCommand(commandsHome(), 'dup.md', '---\ndescription: USER\n---\nu');
    putCommand(path.join(workspace, '.transcode', 'commands'), 'dup.md', '---\ndescription: PROJ\n---\np');
    putCommand(claudeCommandsHome(), 'dup.md', '---\ndescription: CU\n---\ncu');
    putCommand(path.join(workspace, '.claude', 'commands'), 'dup.md', '---\ndescription: CP\n---\ncp');
    const dup = (await discoverCustomCommands(workspace)).filter((e) => e.name === 'dup');
    expect(dup).toHaveLength(4);
    expect(dup[0]!.source).toBe('user');
    expect(dup[1]!.shadowedBy).toBe('user'); // #37 胜者 source
    expect(dup[2]!.source).toBe('compat-user');
    expect(dup[3]!.source).toBe('compat-project');
  });

  test('项目 .transcode/commands 压过用户 ~/.claude/commands(家族分层)', async () => {
    putCommand(path.join(workspace, '.transcode', 'commands'), 'x.md', '---\ndescription: PROJ\n---\np');
    putCommand(claudeCommandsHome(), 'x.md', '---\ndescription: CU\n---\ncu');
    const x = (await discoverCustomCommands(workspace)).filter((e) => e.name === 'x');
    expect(x.find((e) => !e.shadowedBy)!.source).toBe('project');
    expect(x.find((e) => e.source === 'compat-user')!.shadowedBy).toBe('project'); // #37 胜者 source
  });

  test('项目层内就近优先', async () => {
    const deep = path.join(workspace, 'a', 'b');
    putCommand(path.join(workspace, '.transcode', 'commands'), 'near.md', '---\ndescription: ROOT\n---\nr');
    putCommand(path.join(deep, '.transcode', 'commands'), 'near.md', '---\ndescription: DEEP\n---\nd');
    const near = (await discoverCustomCommands(deep)).filter((e) => e.name === 'near');
    expect(near.find((e) => !e.shadowedBy)!.description).toBe('DEEP');
  });

  test('裸正文文件加载,description 取正文首行(去 # 前缀截 100)', async () => {
    putCommand(claudeCommandsHome(), 'bare.md', '# 审查当前改动\n\n正文第一行');
    const bare = (await discoverCustomCommands(workspace)).find((e) => e.name === 'bare');
    expect(bare!.description).toBe('审查当前改动');
  });

  test('子目录整体跳过,同级平铺命令仍发现', async () => {
    putCommand(path.join(workspace, '.claude', 'commands', 'frontend'), 'setup.md', 'body');
    putCommand(path.join(workspace, '.claude', 'commands'), 'flat.md', '---\ndescription: flat\n---\nf');
    const names = (await discoverCustomCommands(workspace)).map((e) => e.name);
    expect(names).toContain('flat');
    expect(names).not.toContain('setup');
  });

  test('非法 stem 跳过', async () => {
    putCommand(commandsHome(), 'a b.md', '---\ndescription: x\n---\nbody');
    putCommand(commandsHome(), 'ok.md', '---\ndescription: ok\n---\nbody');
    const names = (await discoverCustomCommands(workspace)).map((e) => e.name);
    expect(names).toContain('ok');
    expect(names).not.toContain('a b');
  });
});

describe('expandCustomCommand', () => {
  test('$ARGUMENTS/$1 替换与 16K 截断', async () => {
    putCommand(commandsHome(), 'tpl.md', '---\ndescription: d\n---\nall=$ARGUMENTS first=$1');
    const entry = (await discoverCustomCommands(workspace)).find((e) => e.name === 'tpl')!;
    expect(expandCustomCommand(entry, 'a b')).toBe('all=a b first=a');

    putCommand(commandsHome(), 'big.md', `---\ndescription: d\n---\n${'x'.repeat(20_000)}`);
    const big = (await discoverCustomCommands(workspace)).find((e) => e.name === 'big')!;
    const out = expandCustomCommand(big);
    expect(out.length).toBeLessThan(17_000);
    expect(out).toContain('(body truncated)');
  });

  test('#42 发现后被删的命令文件:展开具名抛错,不静默空正文', async () => {
    putCommand(commandsHome(), 'gone.md', '---\ndescription: d\n---\nBODY');
    const entry = (await discoverCustomCommands(workspace)).find((e) => e.name === 'gone')!;
    rmSync(entry.filePath);
    expect(() => expandCustomCommand(entry)).toThrow(/gone\.md|vanished|消失/);
  });
});
describe('resolveCustomCommand', () => {
  test('只回胜者,查无返回 undefined', async () => {
    putCommand(commandsHome(), 'win.md', '---\ndescription: W\n---\nw');
    putCommand(path.join(workspace, '.transcode', 'commands'), 'win.md', '---\ndescription: P\n---\np');
    const winner = await resolveCustomCommand(workspace, 'win');
    expect(winner!.source).toBe('user');
    expect(await resolveCustomCommand(workspace, 'nope')).toBeUndefined();
  });
});
