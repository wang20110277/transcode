/**
 * File-defined sub-agent discovery (spec: docs/superpowers/specs/2026-11-29-custom-commands-agents-design.md).
 *
 * Flat `.md` files registering as dispatch_agent roles: the body is the
 * sub-agent system prompt, frontmatter carries name/description/model/
 * tools. Two tiers only (user → project, nearest-first); validation is
 * lazy — model specs resolve at dispatch time, not here.
 */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { contextAncestors, gitRootOf } from '../agent/context-files.js';
import { isValidSkillName } from '../skills/skills.js';
import { parseSkillFile } from '../skills/frontmatter.js';

export type AgentSource = 'user' | 'project';

export interface AgentFileEntry {
  /** Invocation name: frontmatter `name` or the file stem. */
  name: string;
  /** Dispatch guidance for the model. */
  description: string;
  /** Profile spec (same value space as /route); default is the session model. */
  modelSpec?: string;
  /** Tool whitelist; default is the dispatch read-only set. */
  tools?: string[];
  filePath: string;
  source: AgentSource;
  /** Name of the entry that won this name (shadowed duplicates only). */
  /** Source of the winning same-name entry (#37; was the name itself — always equal to the loser's own, no information). */
  shadowedBy?: string;
}

const DESCRIPTION_FALLBACK_CHARS = 100;

/** User-level root (env-overridable for tests). Note: TRANSCODE_AGENTS_HOME is the ~/.agents/skills hub. */
export function agentFilesHome(): string {
  return (
    process.env.TRANSCODE_AGENT_FILES_HOME ??
    path.join(process.env.HOME ?? '~', '.transcode', 'agents')
  );
}

/** Parse a tools frontmatter string: tolerate commas (ascii/fullwidth), whitespace, [a, b] literals. */
export function parseToolsField(raw: string): string[] {
  return raw
    .trim()
    .replace(/^\[|\]$/g, '')
    .split(/[,，\s]+/)
    .filter(Boolean);
}

async function loadAgentDir(dir: string, source: AgentSource): Promise<AgentFileEntry[]> {
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: AgentFileEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      process.stderr.write(`[transcode] skipping namespaced agent directory: ${path.join(dir, dirent.name)}\n`);
      continue;
    }
    if (!dirent.name.endsWith('.md')) continue;
    try {
      if (!(await fs.stat(path.join(dir, dirent.name))).isFile()) continue;
    } catch {
      continue;
    }
    const filePath = path.join(dir, dirent.name);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseSkillFile(raw);
    const fields = parsed?.fields ?? {};
    const body = parsed?.body ?? raw;
    // The EFFECTIVE name (frontmatter name || stem) is what validation and
    // shadowing key on.
    const name = fields.name?.trim() || path.basename(dirent.name, '.md');
    if (!isValidSkillName(name)) {
      process.stderr.write(`[transcode] skipping invalid agent name: ${name}\n`);
      continue;
    }
    const fallback = (body
      .split('\n')
      .map((line) => line.replace(/^#\s*/, '').trim())
      .find(Boolean) ?? '').slice(0, DESCRIPTION_FALLBACK_CHARS);
    // #38: a separators-only field ("," / " ,,") parses to [] — truthy, so a
    // naive spread pins a zero-tool whitelist and silently neuters the
    // subagent. An empty parse means undeclared: fall back to the default.
    const tools = fields.tools?.trim() ? parseToolsField(fields.tools) : undefined;
    entries.push({
      name,
      description: fields.description?.trim() || fallback,
      ...(fields.model?.trim() ? { modelSpec: fields.model.trim() } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      filePath,
      source,
    });
  }
  return entries;
}

/**
 * All agent files visible at `cwd`, winner-first per name. Tiers: user
 * (agentFilesHome) → project (.transcode/agents, nearest ancestor first).
 */
export async function discoverAgentFiles(cwd: string): Promise<AgentFileEntry[]> {
  const gitRoot = await gitRootOf(cwd);
  const ancestors = await contextAncestors(cwd, gitRoot); // nearest → root

  const scanDirs: Array<{ dir: string; source: AgentSource }> = [
    { dir: agentFilesHome(), source: 'user' },
  ];
  for (const dir of ancestors) {
    scanDirs.push({ dir: path.join(dir, '.transcode', 'agents'), source: 'project' });
  }

  const winners = new Map<string, AgentFileEntry>();
  const all: AgentFileEntry[] = [];
  for (const { dir, source } of scanDirs) {
    for (const entry of await loadAgentDir(dir, source)) {
      if (winners.has(entry.name)) {
        all.push({ ...entry, shadowedBy: winners.get(entry.name)!.source }); // #37: 胜者 source(旧值恒等于自身名,无信息量)
      } else {
        winners.set(entry.name, entry);
        all.push(entry);
      }
    }
  }
  return all;
}
