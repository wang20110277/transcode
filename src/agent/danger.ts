import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { PermissionCall, PermissionGates } from './permission-rules.js';
import { isReadOnlyCommand, parseSegments } from './tools/read-only.js';

// Resolve the existing prefix too: a new file below a symlink can be outside
// even when its spelling is workspace-relative. Broken links fail closed.
function physicalPath(file: string): string | undefined {
  let prefix = file;
  for (;;) {
    try {
      if (lstatSync(prefix, { throwIfNoEntry: false })) {
        return path.resolve(realpathSync(prefix), path.relative(prefix, file));
      }
    } catch { return undefined; }
    const parent = path.dirname(prefix);
    if (parent === prefix) return undefined;
    prefix = parent;
  }
}

function outside(root: string, cwd: string, target: string): boolean {
  if (/^[~$]/.test(target)) return true;
  const base = physicalPath(path.resolve(root));
  const dest = physicalPath(path.resolve(cwd, target));
  if (!base || !dest) return true;
  const rel = path.relative(base, dest);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

const EXTERNAL = '可能写入工作区外的文件';
const UNKNOWN = '无法确定命令的影响范围';
const PACKAGE = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ROUTINE = new Set(['install', 'i', 'ci', 'add', 'build', 'test', 'lint', 'typecheck', 'dev', 'start', 'check']);
const GIT = new Set(['add', 'commit', 'push', 'fetch', 'pull', 'switch', 'tag', 'branch', 'stash']);
const SCRIPT = /^(python[\d.]*|node|ruby|perl|php|sh|bash|zsh|pwsh|powershell|eval|exec|xargs|env|command|awk|foreach-object)$/;

function gitRisk(sub: string, args: string[]): boolean {
  if (['clean', 'restore', 'reset', 'checkout'].includes(sub)) return true;
  if (args.some(a => /^--(force(?:-with-lease)?|delete|hard|mirror|discard-changes|amend)(=|$)|^-[^-]*[fD]/.test(a))) return true;
  if (sub === 'push' && args.some(a => /^[+:]|^-\w*d/.test(a))) return true;
  if (['tag', 'branch'].includes(sub) && args.includes('-d')) return true;
  return ['stash', 'reflog'].includes(sub) && args.some(a => ['drop', 'clear', 'pop', 'expire', 'delete'].includes(a));
}

/** Only ordinary development operations get automatic approval. In particular
 * we cannot infer the effects of arbitrary interpreters or shell wrappers. */
function shellRisk(command: string, root: string, cwd: string): string | undefined {
  const { segments, unsafe } = parseSegments(command);
  if (unsafe || /\$\(|`/.test(command)) return '命令包含写入重定向、命令替换或复杂 Shell 语法';
  let externalDirectory = false;
  for (const { tokens, raw } of segments) {
    const start = tokens.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    if (start < 0) continue;
    const executable = tokens[start]!;
    const bin = path.basename(executable).toLowerCase().replace(/\.exe$/, '');
    const args = tokens.slice(start + 1);
    const sub = args[0] ?? '';
    if (/^(rm|rmdir|unlink|del|erase|remove-item|rimraf|trash|truncate|shred)$/.test(bin) ||
        (bin === 'find' && args.includes('-delete'))) return '删除文件或目录';
    if (/^(sudo|su|doas|chmod|chown|chgrp|dd|mkfs|diskutil|shutdown|reboot|systemctl|launchctl)$/.test(bin)) return '提权、修改权限或系统设置';
    if (bin === 'docker' && args.some(a => /^(rm|rmi|prune|down|remove)$/.test(a))) return '删除 Docker 资源或数据卷';
    if (/^(psql|mysql|sqlite3|redis-cli|mongosh|dropdb)$/.test(bin)) return '数据库操作';
    if (bin === 'git' && gitRisk(sub, args)) return '可能丢弃 Git 改动或覆盖历史';
    if (PACKAGE.has(bin) && args.some(a => /^(publish|unpublish|deploy|release|clean|prune|uninstall|remove|rm|-g|--global)$/.test(a))) return '发布、清理或全局修改依赖';
    if (SCRIPT.test(bin)) {
      if (/\b(?:rmtree|unlink|rmdir|rmSync|remove|removeSync|unlinkSync)\s*\(/.test(raw)) return '脚本可能删除文件或目录';
      if (args.length === 1 && sub === '--version' && ['node', 'python', 'python3'].includes(executable)) continue;
      return '脚本或间接执行命令';
    }
    if (bin === 'cd' || bin === 'set-location') {
      externalDirectory ||= args.length !== 1 || !/^[\w./-]+$/.test(sub) || sub === '-' || outside(root, cwd, sub);
      cwd = path.resolve(cwd, sub);
    }
    if (bin === 'sort' && args.some(a => /^(-[^-]*o|--output)/.test(a))) return UNKNOWN;
    if (bin === 'git' && args.some(a => /^--(output(?:=|$)|exec(?:=|$))/.test(a))) return UNKNOWN;
    if (bin === 'rg' && args.some(a => /^--pre(?:=|$)/.test(a))) return UNKNOWN;
    if (bin === 'sed' && args.some(a => /(?:^|[;\s/])[we](?:\s|$)/.test(a))) return UNKNOWN;
    if (isReadOnlyCommand(raw)) continue;
    if (externalDirectory || outside(root, cwd, '.')) return EXTERNAL;
    if (args.some(a => /(?:^|=)(?:[~$]|\.\.(?:\/|$)|\/)|\/\.\.(?:\/|$)/.test(a))) return EXTERNAL;
    if (executable !== bin) return UNKNOWN;
    if (args.length === 1 && ['--version', '-v'].includes(sub) && (PACKAGE.has(bin) || bin === 'git')) continue;
    if (PACKAGE.has(bin) && ROUTINE.has(sub === 'run' || sub === 'run-script' ? args[1] ?? '' : sub)) continue;
    if (bin === 'git' && GIT.has(sub)) continue;
    if (['sleep', 'tsc', 'eslint', 'prettier', 'vitest', 'jest'].includes(bin)) continue;
    if (bin === 'make' && (!sub || ROUTINE.has(sub)) && args.length <= 1) continue;
    if (bin === 'cargo' && ['build', 'check', 'test', 'fmt', 'clippy'].includes(sub)) continue;
    if (bin === 'docker' && ['ps', 'images', 'inspect', 'logs', 'stats', 'info', 'version'].includes(sub)) continue;
    if (bin === 'docker' && ['system df', 'volume ls', 'buildx du', 'buildx ls', 'context show'].includes(args.slice(0, 2).join(' '))) continue;
    if (bin === 'mkdir' || bin === 'touch') {
      if (args.some(a => !a.startsWith('-') && outside(root, cwd, a))) return EXTERNAL;
      continue;
    }
    return UNKNOWN;
  }
}

export function dangerReason(call: PermissionCall & PermissionGates): string | undefined {
  const { name, input, cwd, shellCwd = cwd } = call;
  if (name === 'bash') return shellRisk(String(input.command ?? ''), cwd, shellCwd);
  if (name === 'memory_delete') return '删除已保存的记忆';
  if (name === 'skill_install') return '安装外部技能';
  if (name.startsWith('mcp__') && call.isMutating) return '外部工具可能修改数据';
  if ((name === 'write_file' || name === 'edit_file') && typeof input.path === 'string' && outside(cwd, shellCwd, input.path)) return EXTERNAL;
}
