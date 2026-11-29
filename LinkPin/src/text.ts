// Pure text helpers: no Obsidian imports.

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// Replace [[t|alias]], [[t]] and [text](url) with their visible text.
function reduceLinks(s: string): string {
  return s
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

// Make selected text safe to use as link text.
export function cleanLinkText(s: string): string {
  let out = reduceLinks(s);
  out = out.replace(/\s\^[A-Za-z0-9-]+\s*$/, "");
  out = out.replace(/[|\[\]]/g, " ");
  return collapse(out);
}

// Markdown to the text a reader sees.
export function toPlainText(md: string): string {
  const lines = md.split("\n").map((line) => {
    let l = line
      .replace(/^\s*>+\s?/, "")
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/, "");
    l = l.replace(/\s\^[A-Za-z0-9-]+\s*$/, "");
    return l;
  });
  let out = lines.join(" ");
  out = out
    .replace(/!\[\[[^\]]*\]\]/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\s\^[A-Za-z0-9-]+\s*$/, "");
  out = reduceLinks(out);
  out = out
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[^\w])__(.+?)__(?=[^\w]|$)/g, "$1$2")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/(^|[^\w])_(.+?)_(?=[^\w]|$)/g, "$1$2")
    .replace(/==(.+?)==/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]*)`/g, "$1");
  return collapse(out);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Find needle in haystack: exact first, then ignoring whitespace differences.
export function findSnippet(haystack: string, needle: string): { start: number; end: number } | null {
  const n = needle.trim();
  if (!n) return null;
  const i = haystack.indexOf(n);
  if (i >= 0) return { start: i, end: i + n.length };
  const pattern = n.split(/\s+/).map(escapeRegex).join("\\s*");
  const m = new RegExp(pattern).exec(haystack);
  return m ? { start: m.index, end: m.index + m[0].length } : null;
}

export function shortLabel(s: string, max = 40): string {
  const t = collapse(s);
  return t.length > max ? t.slice(0, max).trimEnd() + "…" : t;
}
