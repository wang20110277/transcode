import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluatePermission, parsePermissionRules } from './permission-rules.js';
import { isReadOnlyCommand } from './tools/read-only.js';

const tools = ['bash', 'edit_file', 'write_file', 'memory_delete', 'skill_install'];
const grants = parsePermissionRules({ permissions: { allow: [...tools, 'mcp__demo*'] } }, tools);
const session = grants.rules.map(rule => ({ ...rule, source: 'session' as const }));
const empty = { rules: [], invalid: [] };
const bash = (command: string) => ({
  name: 'bash', input: { command }, cwd: process.cwd(), isMutating: true, readOnly: isReadOnlyCommand(command),
});

describe('risk handling by mode (classification only; no commands run)', () => {
  for (const command of [
    'rm note.txt', 'ls && FOO=1 /bin/rm -rf ./build', 'find . -delete', 'xargs rm',
    `python3 -c 'import shutil; shutil.rmtree(p)'`, `node -e 'fs.rmSync(p)'`,
    'bash -c "rm file"', 'echo "$(rm file)"', 'command rm file', 'echo x > ../out',
    'Remove-Item -Recurse folder', 'docker --context desktop-linux volume rm vol',
    'docker system prune -a', 'docker compose down -v', 'npm cache clean --force',
    'bun pm cache rm', 'sudo ls', 'chmod 777 private', 'git push -f origin main',
    'git push origin +main', 'git push --force-with-lease', 'git reset --hard HEAD',
    'git clean -fd', 'git branch -D old', 'git stash clear', 'git checkout -- file',
    'psql -c "DROP TABLE records"', 'redis-cli FLUSHALL', 'npm publish', 'npm run deploy',
    'kubectl delete deployment app', 'mystery-tool arbitrary', 'cd .. && touch x',
  ]) {
    test(command, () => {
      const call = bash(command);
      expect(evaluatePermission(call, 'auto', empty, [])).toEqual({ action: 'allow' });
      expect(evaluatePermission(call, 'ask', grants, session)).toEqual({ action: 'ask', danger: expect.any(String) });
      expect(evaluatePermission(call, 'plan', grants, session).action).toBe('deny');
    });
  }

  test('explicit deny wins in auto and ask', () => {
    const config = parsePermissionRules({ permissions: { deny: ['bash(rm*)'] } }, tools);
    for (const mode of ['auto', 'ask'] as const) {
      expect(evaluatePermission(bash('rm x'), mode, config, session).action).toBe('deny');
    }
  });

  test('routine work stays automatic; data mentioning a dangerous command is not a command', () => {
    for (const command of ['git status', 'ls -la | wc -l', 'npm run build', 'bun test', 'npm install foo',
      'git diff && npm test', 'docker system df', `echo 'rm -rf tmp'`, 'mkdir -p src', 'cd src && bun test']) {
      expect(evaluatePermission(bash(command), 'ask', grants, session).action).toBe('allow');
    }
  });

  test('workspace boundary follows shell cwd and symlinks, including new nested files', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'transcode-risk-'));
    try {
      const cwd = path.join(dir, 'project');
      mkdirSync(cwd);
      symlinkSync(dir, path.join(cwd, 'link'), 'junction');
      for (const name of ['write_file', 'edit_file']) {
        const check = (file: string, shellCwd = cwd) => evaluatePermission({
          name, input: { path: file }, cwd, shellCwd, isMutating: true, readOnly: false,
        }, 'ask', grants, session).action;
        expect(check('src/file')).toBe('allow');
        expect(check('../other')).toBe('ask');
        expect(check('link/new/file')).toBe('ask');
        expect(check('new', dir)).toBe('ask');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('mutating external tools and deletion require one-time approval only in ask', () => {
    for (const name of ['memory_delete', 'skill_install', 'mcp__demo__delete']) {
      const call = { name, input: {}, cwd: process.cwd(), isMutating: true, readOnly: false };
      expect(evaluatePermission(call, 'auto', empty, [])).toEqual({ action: 'allow' });
      expect(evaluatePermission(call, 'ask', grants, session)).toEqual({ action: 'ask', danger: expect.any(String) });
    }
  });
});
