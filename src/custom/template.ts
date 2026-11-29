/**
 * Shared prompt-template expansion (spec: docs/superpowers/specs/2026-11-29-custom-commands-agents-design.md).
 *
 * One expansion semantics for skills AND custom commands: placeholder
 * detection is BODY-only, a single pass substitutes $ARGUMENTS/$1..$9
 * ($10 stays literal; inserted args are never re-scanned), args without
 * a placeholder append as a trailing ARGUMENTS line, oversize bodies
 * truncate with a marker.
 */

/** Default body cap shared by skills and custom commands. */
export const BODY_MAX_CHARS = 16_000;

export interface ExpandTemplateOptions {
  maxChars?: number;
  truncateMarker?: string;
}

export function expandTemplate(
  body: string,
  args?: string,
  opts: ExpandTemplateOptions = {},
): string {
  const maxChars = opts.maxChars ?? BODY_MAX_CHARS;
  const truncateMarker = opts.truncateMarker ?? '(body truncated)';

  const positional = (args ?? '').split(/\s+/).filter(Boolean);
  const hasPlaceholder = /\$ARGUMENTS|\$[1-9](?!\d)/.test(body);
  let content = body.replace(/\$ARGUMENTS|\$([1-9])(?!\d)/g, (match, digit: string) => {
    if (match === '$ARGUMENTS') return args ?? '';
    return positional[Number(digit) - 1] ?? '';
  });
  if (!hasPlaceholder && args && args.trim()) {
    content += `\n\nARGUMENTS: ${args}`;
  }
  if (content.length > maxChars) {
    content = `${content.slice(0, maxChars)}\n... ${truncateMarker}`;
  }
  return content;
}
