// Finds the Markdown block around a line and plans where to put a ^id tag.
// Pure text work, no Obsidian imports.

export type BlockKind =
  | "paragraph"
  | "listItem"
  | "heading"
  | "code"
  | "math"
  | "table"
  | "quote"
  | "frontmatter";

export interface Block {
  kind: BlockKind;
  startLine: number;
  endLine: number;
  headingText?: string;
}

// Insert `text` at (line, ch).
export interface TagEdit {
  line: number;
  ch: number;
  text: string;
}

const HEADING = /^#{1,6}\s/;
const QUOTE = /^\s{0,3}>/;
const LIST_MARKER = /^\s*([-*+]|\d+[.)])(\s|$)/;

function isBlank(s: string): boolean {
  return s.trim() === "";
}

function fenceMarker(s: string): string | null {
  const t = s.trim();
  if (t.startsWith("```")) return "```";
  if (t.startsWith("~~~")) return "~~~";
  return null;
}

function isMathLine(s: string): boolean {
  return s.trim().startsWith("$$");
}

function isTableLine(s: string): boolean {
  return s.trim().startsWith("|");
}

// True when a line begins something other than plain paragraph text.
function startsBlock(s: string): boolean {
  return (
    HEADING.test(s) ||
    fenceMarker(s) !== null ||
    isMathLine(s) ||
    isTableLine(s) ||
    QUOTE.test(s) ||
    LIST_MARKER.test(s)
  );
}

function headingTextOf(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+#+\s*$/, "")
    .trim();
}

// Scan from the top so fences and front matter are known, and return the
// block that holds `line`.
export function findBlock(lines: string[], line: number): Block | null {
  const n = lines.length;
  if (line < 0 || line >= n) return null;

  let i = 0;
  if (lines[0] !== undefined && lines[0].trim() === "---") {
    for (let j = 1; j < n; j++) {
      if (lines[j].trim() === "---") {
        if (line <= j) return { kind: "frontmatter", startLine: 0, endLine: j };
        i = j + 1;
        break;
      }
    }
  }

  while (i < n) {
    const cur = lines[i];
    if (isBlank(cur)) {
      if (i === line) return null;
      i++;
      continue;
    }

    let block: Block;
    const fence = fenceMarker(cur);
    if (fence) {
      let end = n - 1;
      for (let j = i + 1; j < n; j++) {
        if (lines[j].trim().startsWith(fence)) {
          end = j;
          break;
        }
      }
      block = { kind: "code", startLine: i, endLine: end };
    } else if (isMathLine(cur)) {
      const t = cur.trim();
      let end = i;
      if (!(t.length > 2 && t.endsWith("$$"))) {
        end = n - 1;
        for (let j = i + 1; j < n; j++) {
          if (lines[j].trim().endsWith("$$")) {
            end = j;
            break;
          }
        }
      }
      block = { kind: "math", startLine: i, endLine: end };
    } else if (HEADING.test(cur)) {
      block = { kind: "heading", startLine: i, endLine: i, headingText: headingTextOf(cur) };
    } else if (isTableLine(cur)) {
      let end = i;
      while (end + 1 < n && isTableLine(lines[end + 1])) end++;
      block = { kind: "table", startLine: i, endLine: end };
    } else if (QUOTE.test(cur)) {
      let end = i;
      while (end + 1 < n && QUOTE.test(lines[end + 1])) end++;
      block = { kind: "quote", startLine: i, endLine: end };
    } else if (LIST_MARKER.test(cur)) {
      let end = i;
      while (end + 1 < n && !isBlank(lines[end + 1]) && !startsBlock(lines[end + 1])) end++;
      block = { kind: "listItem", startLine: i, endLine: end };
    } else {
      let end = i;
      while (end + 1 < n && !isBlank(lines[end + 1]) && !startsBlock(lines[end + 1])) end++;
      block = { kind: "paragraph", startLine: i, endLine: end };
    }

    if (line <= block.endLine) return block;
    i = block.endLine + 1;
  }
  return null;
}

// The ^id already on a block, or null.
export function existingBlockId(lines: string[], block: Block): string | null {
  if (block.kind === "paragraph" || block.kind === "listItem") {
    const m = /\s\^([A-Za-z0-9-]+)\s*$/.exec(lines[block.endLine] ?? "");
    return m ? m[1] : null;
  }
  if (block.kind === "heading" || block.kind === "frontmatter") return null;
  let at = block.endLine + 1;
  if (at < lines.length && isBlank(lines[at])) at++;
  if (at >= lines.length) return null;
  const m = /^\^([A-Za-z0-9-]+)\s*$/.exec(lines[at]);
  return m ? m[1] : null;
}

// Where and what to insert to tag a block. Not for headings or front matter.
export function planTag(lines: string[], block: Block, id: string): TagEdit {
  const last = lines[block.endLine] ?? "";
  if (block.kind === "paragraph" || block.kind === "listItem") {
    return { line: block.endLine, ch: last.length, text: " ^" + id };
  }
  let text = "\n\n^" + id;
  const next = lines[block.endLine + 1];
  if (next !== undefined && !isBlank(next)) text += "\n";
  return { line: block.endLine, ch: last.length, text };
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function makeId(rand: () => number): string {
  let s = "";
  for (let k = 0; k < 6; k++) {
    const r = Math.min(Math.max(rand(), 0), 0.999999);
    s += ALPHABET[Math.floor(r * ALPHABET.length)];
  }
  return s;
}

// A 6 character id that does not appear as a ^id in the note.
export function newBlockId(noteText: string, rand: () => number = Math.random): string {
  const used = new Set<string>();
  const re = /\^([A-Za-z0-9-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noteText))) used.add(m[1].toLowerCase());

  for (let attempt = 0; attempt < 1000; attempt++) {
    const id = makeId(rand);
    if (!used.has(id)) return id;
  }
  // A stuck random source: fall back to the real one.
  for (;;) {
    const id = makeId(Math.random);
    if (!used.has(id)) return id;
  }
}
