export interface ParsedQuery {
  tags: string[];
  excludedTags: string[];
  text: string;
}

const TAG_PREFIX = /^-?tag:/i;

function tokenizeQuery(raw: string): string[] {
  // Mobile keyboards can insert smart quotes. Keep those paired in tag
  // modifiers while preserving curly punctuation in regular search text.
  return raw.match(/-?tag:[“”][^"”]*(?:["”]|$)|(?:[^\s"]|"[^"]*(?:"|$))+/gi) ??
    [];
}

function unquote(token: string): string {
  return token.replaceAll('"', "");
}

/**
 * Read tag: or -tag: with a quoted value or the longest known unquoted tag.
 * A new modifier always ends the preceding tag.
 */
function tagFilterAt(tokens: string[], start: number, known: Set<string>) {
  const token = tokens[start];
  const prefix = token.match(TAG_PREFIX)?.[0];
  if (!prefix) return;

  const rawValue = token.slice(prefix.length);
  const smartQuoted = /^[“”]/.test(rawValue);
  let value =
    (smartQuoted ? rawValue.slice(1).replace(/["”]$/, "") : unquote(rawValue))
      .toLowerCase();
  if (!value) return;

  let end = start;
  if (!smartQuoted && !rawValue.startsWith('"')) {
    let candidate = value;
    for (let i = start + 1; i < tokens.length; i++) {
      if (TAG_PREFIX.test(tokens[i])) break;
      candidate += ` ${unquote(tokens[i]).toLowerCase()}`;
      if (known.has(candidate)) {
        value = candidate;
        end = i;
      }
    }
  }

  return { value, end, excluded: prefix.startsWith("-") };
}

export function parseSearchQuery(
  raw: string,
  knownTags: string[] = [],
): ParsedQuery {
  const tokens = tokenizeQuery(raw);
  const tags = new Set<string>();
  const excludedTags = new Set<string>();
  const textParts: string[] = [];
  const known = new Set(knownTags.map((tag) => tag.toLowerCase()));

  for (let i = 0; i < tokens.length; i++) {
    const filter = tagFilterAt(tokens, i, known);
    if (filter) {
      (filter.excluded ? excludedTags : tags).add(filter.value);
      i = filter.end;
    } else {
      textParts.push(unquote(tokens[i]));
    }
  }

  return {
    tags: [...tags],
    excludedTags: [...excludedTags],
    text: textParts.filter(Boolean).join(" "),
  };
}

export function toggleTagInQuery(
  query: string,
  tag: string,
  knownTags: string[] = [],
  excluded = false,
): string {
  const tagLower = tag.toLowerCase();
  const tokens = tokenizeQuery(query);
  const known = new Set([...knownTags, tag].map((t) => t.toLowerCase()));
  const remaining: string[] = [];
  let removed = false;

  for (let i = 0; i < tokens.length; i++) {
    const filter = tagFilterAt(tokens, i, known);
    if (filter?.value === tagLower && filter.excluded === excluded) {
      removed = true;
    } else {
      remaining.push(...tokens.slice(i, (filter?.end ?? i) + 1));
    }
    i = filter?.end ?? i;
  }

  if (removed) return remaining.join(" ");

  const prefix = excluded ? "-tag:" : "tag:";
  const value = /\s/.test(tagLower) ? `"${tagLower}"` : tagLower;
  return `${prefix}${value} ${query.trim()}`.trimEnd();
}
