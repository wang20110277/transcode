/**
 * SKILL.md frontmatter parsing: plain scalars plus folded (>) and
 * literal (|) block scalars — enough YAML for real-world skills (the
 * bundled ppt-master description is a folded CJK block). Unknown keys
 * are preserved verbatim; consumers ignore what they do not support.
 */

export interface ParsedFrontmatter {
  fields: Record<string, string>;
  body: string;
}

export function parseSkillFile(raw: string): ParsedFrontmatter | null {
  const lines = raw.split('\n');
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === '') start++;
  if (start >= lines.length || lines[start]!.trim() !== '---') return null;

  const fields: Record<string, string> = {};
  let i = start + 1;
  let bodyStart = -1;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '---') {
      bodyStart = i + 1;
      break;
    }
    if (!line.trim() || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();

    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const folded = value.startsWith('>');
      const collected: string[] = [];
      let j = i + 1;
      let indent = -1;
      for (; j < lines.length; j++) {
        const next = lines[j]!;
        if (next.trim() === '') {
          // Blank inside a block: only continues if a deeper line follows.
          let k = j + 1;
          while (k < lines.length && lines[k]!.trim() === '') k++;
          if (k < lines.length && lines[k]!.startsWith('  ')) {
            collected.push('');
            j = k - 1;
            continue;
          }
          break;
        }
        if (!next.startsWith('  ') && !next.startsWith('\t')) break;
        const stripped = next.replace(/^(\t| {1,8})/, '');
        if (indent === -1) indent = next.length - next.trimStart().length;
        // A '---' at a STRICTLY smaller indent ends the frontmatter; at
        // the block's own indent it is block content (M1).
        if (next.trim() === '---' && next.length - next.trimStart().length < indent) break;
        collected.push(stripped);
      }
      i = j - 1;
      if (folded) {
        fields[key] = collected
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
      } else {
        fields[key] = collected.join('\n').replace(/\r/g, '').replace(/\n+$/, '');
      }
      continue;
    }

    fields[key] = value;
  }

  if (bodyStart === -1) return null;
  return { fields, body: lines.slice(bodyStart).join('\n') };
}
