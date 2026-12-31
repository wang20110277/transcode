import { readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { REMOTE_AUTH, resolveLocalKeyPath, type RemoteServerConfig } from '../remote/config.js';
import { parseCommandInput } from './arg-split.js';
import type { SlashCommand } from './slash-completion.js';

interface KeyQuery {
  prefix: string;
  dirPrefix: string;
  frag: string;
  quote: string;
}

interface RemoteMenu {
  candidates: (SlashCommand & { line: string })[];
  /** Only set while the menu needs a local directory listing. */
  keyQuery?: KeyQuery;
  hint?: string;
  /** Tab can advance past an already typed argument without intercepting Enter. */
  tabLine?: string;
}

type Choice = [name: string, description: string, insert?: string];
const commands: Choice[] = [
  ['connect', '连接已保存的服务器', 'connect '],
  ['add', '添加服务器 · <id> user@host[:port]', 'add '],
  ['list', '列出已保存的服务器'],
  ['status', '查看连接和主目标'],
  ['switch', '切换主目标', 'switch '],
  ['disconnect', '断开连接 · 省略 id 则断开主目标', 'disconnect '],
  ['edit', '修改服务器配置', 'edit '],
  ['remove', '删除服务器配置', 'remove '],
  ['help', '查看完整用法'],
];
const fields: Choice[] = [
  ['auth', '认证方式', 'auth '], ['keyPath', '设置本地私钥并启用', 'keyPath '],
  ['cwd', '默认远程工作目录', 'cwd '], ['environment', '环境标签', 'environment '],
  ['permission', '权限策略', 'permission '],
];
const environments: Choice[] = [['development', '开发'], ['staging', '预发布'], ['production', '⚠ 生产']];
const permissions: Choice[] = [
  ['read-only', '只读 · 禁用远程 bash'], ['confirm-write', '遵循会话权限（默认）'], ['auto', '不额外拦截'],
];
const authLabels = { password: '密码', key: '私钥', agent: 'SSH Agent' };
const keyHint = '本地私钥路径 · Tab 补全目录或文件，例如 ~/.ssh/id_ed25519';
const cwdHint = '输入远程工作目录，例如 /srv/app';

/** List just one local directory. Only symlinks need a stat; never read file contents. */
export async function loadKeyNames(dirPrefix: string): Promise<string[]> {
  const names: string[] = [];
  try {
    const base = resolveLocalKeyPath(dirPrefix);
    const entries = await readdir(base, { withFileTypes: true });
    for (const entry of entries) {
      if (/[\x00-\x1f\x7f]/.test(entry.name)) continue;
      const info = entry.isSymbolicLink() ? await stat(join(base, entry.name)).catch(() => null) : entry;
      if (info?.isDirectory()) names.push(`${entry.name}/`);
      else if (info?.isFile()) names.push(entry.name);
    }
    names.sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b));
    if (!dirPrefix && (await stat(resolveLocalKeyPath('~/.ssh')).catch(() => null))?.isDirectory()) {
      names.unshift('~/.ssh/');
    }
  } catch { /* Missing or unreadable parent: keep manual entry available. */ }
  return names;
}

/** Keep directories open for the next Tab. A complete file leaves Enter free to submit. */
export function keyPathMenu(query: KeyQuery, names: readonly string[]): RemoteMenu {
  const { prefix, dirPrefix, frag, quote } = query;
  const candidates: RemoteMenu['candidates'] = [];
  if (!dirPrefix && frag === '~') names = ['~/'];
  if (frag === '..') names = ['../'];
  for (const name of names) {
    if (!name.startsWith(frag) || (name.startsWith('.') && !frag.startsWith('.') && name !== '.ssh/')) continue;
    const dir = name.endsWith('/');
    let value = dirPrefix + name;
    if (value.startsWith('--')) value = `./${value}`;
    let delimiter = quote;
    if (!delimiter && (/\s/.test(value) || /^["']/.test(value))) delimiter = '"';
    if (delimiter && value.includes(delimiter)) delimiter = delimiter === '"' ? "'" : '"';
    if (delimiter && value.includes(delimiter)) continue; // Not representable by splitCommandArgs.
    const line = prefix + delimiter + value + (dir ? '' : delimiter);
    if (!dir && name === frag && !quote) return { candidates: [], tabLine: `${line} ` };
    candidates.push({ name, description: dir ? '本地目录' : '本地文件', line });
  }
  return { candidates, hint: candidates.length ? undefined : keyHint };
}

/** Only complete the trailing token. The prefix, including quoted paths, stays verbatim. */
export function remoteCompletion(
  input: string, saved: readonly RemoteServerConfig[], connected: readonly string[],
): RemoteMenu | null {
  if (!/^\/remote[ \t]/.test(input) || /[\r\n]/.test(input)) return null;
  const { parts, tokenStart, quote } = parseCommandInput(input);
  const args = parts.slice(1);
  const frag = tokenStart === input.length ? '' : args.pop() ?? '';
  const prefix = input.slice(0, tokenStart);
  const sub = args[0]?.toLowerCase();
  const field = args[2]?.toLowerCase();
  const keyFlag = args.at(-1) === '--key' && (
    (sub === 'add' && args.length >= 4) || (sub === 'connect' && args.length >= 3)
  );
  if (keyFlag || (sub === 'edit' && args.length === 3 && field === 'keypath')) {
    if (!quote && input.slice(tokenStart) !== frag) return { candidates: [], tabLine: `${input} ` };
    const cut = Math.max(frag.lastIndexOf('/'), frag.lastIndexOf(sep)) + 1;
    const keyQuery = { prefix, dirPrefix: frag.slice(0, cut), frag: frag.slice(cut), quote: quote ?? '' };
    return { candidates: [], keyQuery, hint: keyHint };
  }
  if (input.slice(tokenStart) !== frag) return null;
  const hint = (text: string): RemoteMenu => ({ candidates: [], hint: text });
  function menu(choices: Choice[]): RemoteMenu {
    const exact = choices.find(([name]) => name === frag);
    // Even if 'dev' also matches 'dev-2', Enter must address 'dev'.
    if (exact) return { candidates: [], tabLine: prefix + (exact[2] ?? exact[0]) };
    return {
      candidates: choices
        .filter(([name]) => name.toLowerCase().startsWith(frag.toLowerCase()))
        .map(([name, description, insert = name]) => ({ name, description, line: prefix + insert })),
    };
  }

  if (!sub) return menu(commands);
  const id = args[1];
  if (sub === 'add') {
    if (args.length === 1) return hint('输入新服务器的 id，例如 dev，然后按空格');
    if (args.length === 2) return {
      candidates: [], hint: '输入 user@host[:port] · 回车保存（默认密码），空格选择其他选项',
      tabLine: frag ? `${input} ` : undefined,
    };
  } else if (args.length === 1) {
    const live = sub === 'switch' || sub === 'disconnect';
    if (!live && !['connect', 'edit', 'remove'].includes(sub)) return null;
    const servers = new Map(saved.filter(r => typeof r?.id === 'string' && r.id).map(r => [r.id, r]));
    const ids = live ? connected : [...servers.keys()];
    if (!ids.length) return hint(live ? '暂无连接，先用 /remote connect' : '暂无配置，先用 /remote add');
    const active = new Set(connected);
    return menu(ids.map(name => {
      const server = servers.get(name);
      const state = name === connected[0] ? '● 主目标' : active.has(name) ? '已连接' : '';
      const address = server ? `${server.username}@${server.host}:${server.port}` : '';
      const description = [state, address, server?.environment, server?.auth?.type].filter(Boolean).join(' · ');
      const token = /\s/.test(name) ? `"${name}"` : name;
      // Picking a server leaves connect ready for Enter. A further Tab opens options.
      const advance = sub === 'edit' || (sub === 'connect' && name === frag);
      return [name, description, token + (advance ? ' ' : '')];
    }));
  }

  if (sub === 'edit') {
    if (args.length === 2) return menu(fields);
    if (args.length !== 3) return null;
    if (field === 'auth') {
      const hasKey = saved.find(r => r?.id === id)?.auth?.keyPath;
      const result = menu(REMOTE_AUTH.map(name => [name, authLabels[name]]));
      // Setting keyPath also selects key auth. Avoid a second edit command.
      const key = result.candidates.find(row => row.name === 'key');
      if (key && !hasKey) {
        key.description = '私钥 · 继续填写 keyPath';
        key.line = prefix.replace(/auth\s+$/i, 'keyPath ');
      }
      return result;
    }
    if (field === 'permission') return menu(permissions);
    if (field === 'environment') return menu(environments);
    if (field === 'cwd') return hint(`${cwdHint} · 留空清除默认目录`);
    return null;
  }
  if (sub !== 'add' && sub !== 'connect') return null;
  const options = args.slice(sub === 'add' ? 3 : 2);
  switch (options.at(-1)) {
    case '--auth': return menu(REMOTE_AUTH.map(name => [name, authLabels[name], name === 'key' ? 'key --key ' : name]));
    case '--cwd': return hint(cwdHint);
    case '--env': return menu(environments);
    case '--permission': return menu(permissions);
  }
  const flags: Choice[] = [];
  if (!options.includes('--auth') && !REMOTE_AUTH.some(name => options.includes(`--${name}`))) {
    flags.push(['--password', sub === 'add' ? '密码（默认，连接时输入）' : '仅本次使用密码'],
      ['--key', '私钥 · 指定本地路径', '--key '], ['--agent', 'SSH Agent']);
    flags.push(['--auth', '按名称选择认证方式', '--auth ']);
  } else if (options.includes('--auth') && options[options.indexOf('--auth') + 1] === 'key' && !options.includes('--key')) {
    return menu([['--key', '私钥 · 指定本地路径', '--key ']]);
  }
  flags.push(['--cwd', '远程工作目录', '--cwd ']);
  if (sub === 'add') flags.push(['--env', '环境标签', '--env '], ['--permission', '权限策略', '--permission ']);
  return menu(flags.filter(([name]) => !options.includes(name)));
}
