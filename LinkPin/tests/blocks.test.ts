import { describe, it, expect } from "vitest";
import { findBlock, existingBlockId, planTag, newBlockId } from "../src/blocks";

describe("findBlock", () => {
  it("finds a paragraph and plans its tag", () => {
    const lines = ["Intro", "", "Line one", "line two", "", "After"];
    const b = findBlock(lines, 2);
    expect(b).toEqual({ kind: "paragraph", startLine: 2, endLine: 3 });
    expect(planTag(lines, b!, "abc123")).toEqual({ line: 3, ch: 8, text: " ^abc123" });
    expect(findBlock(lines, 3)).toEqual(b);
  });

  it("tags a nested list item on its own line", () => {
    const lines = ["- parent", "  - child", "- next"];
    expect(findBlock(lines, 0)).toEqual({ kind: "listItem", startLine: 0, endLine: 0 });
    expect(findBlock(lines, 1)).toEqual({ kind: "listItem", startLine: 1, endLine: 1 });
  });

  it("extends a list item over lazy continuation lines", () => {
    const lines = ["- item start", "continues here", "- next"];
    expect(findBlock(lines, 1)).toEqual({ kind: "listItem", startLine: 0, endLine: 1 });
    expect(findBlock(lines, 0)).toEqual({ kind: "listItem", startLine: 0, endLine: 1 });
  });

  it("finds headings", () => {
    expect(findBlock(["# Title", "text"], 0)).toEqual({
      kind: "heading", startLine: 0, endLine: 0, headingText: "Title",
    });
    expect(findBlock(["## Head ##"], 0)?.headingText).toBe("Head");
  });

  it("finds a fenced code block", () => {
    const lines = ["para", "", "```js", "x ^notid", "```", "after"];
    const b = findBlock(lines, 3);
    expect(b).toEqual({ kind: "code", startLine: 2, endLine: 4 });
    expect(planTag(lines, b!, "abc123")).toEqual({ line: 4, ch: 3, text: "\n\n^abc123\n" });
    expect(existingBlockId(lines, b!)).toBeNull();
  });

  it("omits the trailing newline at the end of the note", () => {
    const lines = ["para", "", "```js", "x", "```"];
    const b = findBlock(lines, 3)!;
    expect(planTag(lines, b, "abc123").text).toBe("\n\n^abc123");
  });

  it("omits the trailing newline when a blank line follows", () => {
    const lines = ["```", "x", "```", "", "after"];
    const b = findBlock(lines, 1)!;
    expect(planTag(lines, b, "abc123").text).toBe("\n\n^abc123");
  });

  it("finds a table", () => {
    const lines = ["| a | b |", "|---|---|", "| 1 | 2 |"];
    expect(findBlock(lines, 2)).toEqual({ kind: "table", startLine: 0, endLine: 2 });
  });

  it("finds a quote or callout", () => {
    const lines = ["> [!note] T", "> body", "", "x"];
    const b = findBlock(lines, 1);
    expect(b).toEqual({ kind: "quote", startLine: 0, endLine: 1 });
    expect(planTag(lines, b!, "abc123")).toEqual({ line: 1, ch: 6, text: "\n\n^abc123" });
  });

  it("finds front matter", () => {
    const lines = ["---", "tags: a", "---", "body"];
    expect(findBlock(lines, 1)).toEqual({ kind: "frontmatter", startLine: 0, endLine: 2 });
    expect(findBlock(lines, 3)).toEqual({ kind: "paragraph", startLine: 3, endLine: 3 });
  });

  it("finds a math block", () => {
    expect(findBlock(["$$", "x^2", "$$"], 1)).toEqual({ kind: "math", startLine: 0, endLine: 2 });
  });

  it("finds a fence inside a list item", () => {
    const lines = ["- item", "  ```", "  code", "  ```"];
    expect(findBlock(lines, 2)).toEqual({ kind: "code", startLine: 1, endLine: 3 });
    expect(findBlock(lines, 0)).toEqual({ kind: "listItem", startLine: 0, endLine: 0 });
  });

  it("returns null for a blank line", () => {
    expect(findBlock(["a", "", "b"], 1)).toBeNull();
  });

  it("ends a paragraph right before a heading line", () => {
    const lines = ["text", "# Head", "more"];
    expect(findBlock(lines, 0)).toEqual({ kind: "paragraph", startLine: 0, endLine: 0 });
    expect(findBlock(lines, 2)).toEqual({ kind: "paragraph", startLine: 2, endLine: 2 });
  });

  it("ignores heading-like lines inside a fence", () => {
    const lines = ["```", "# not a heading", "```"];
    expect(findBlock(lines, 1)?.kind).toBe("code");
  });

  it("does not treat later --- as front matter when line 0 is not ---", () => {
    const lines = ["text", "---", "x"];
    expect(findBlock(lines, 2)?.kind).toBe("paragraph");
  });

  it("returns null for out-of-range lines", () => {
    expect(findBlock(["a"], 5)).toBeNull();
  });
});

describe("existingBlockId", () => {
  it("reads the id from a paragraph's last line", () => {
    const lines = ["text here ^old123"];
    expect(existingBlockId(lines, { kind: "paragraph", startLine: 0, endLine: 0 })).toBe("old123");
  });

  it("reads the id from a list item", () => {
    const lines = ["- item ^li1"];
    expect(existingBlockId(lines, findBlock(lines, 0)!)).toBe("li1");
  });

  it("returns null when there is no id", () => {
    const lines = ["plain text"];
    expect(existingBlockId(lines, findBlock(lines, 0)!)).toBeNull();
  });

  it("reads the id after a structured block", () => {
    const lines = ["```", "x", "```", "", "^cid999"];
    expect(existingBlockId(lines, { kind: "code", startLine: 0, endLine: 2 })).toBe("cid999");
  });

  it("reads an id on the very next line", () => {
    const lines = ["> q", "^qid"];
    expect(existingBlockId(lines, { kind: "quote", startLine: 0, endLine: 0 })).toBe("qid");
  });
});

describe("newBlockId", () => {
  it("avoids ids already in the note", () => {
    const seq = [0, 0, 0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
    let i = 0;
    const rand = () => seq[i++ % seq.length];
    const id = newBlockId("a ^aaaaaa b", rand);
    expect(id).toMatch(/^[a-z0-9]{6}$/);
    expect(id).not.toBe("aaaaaa");
  });

  it("makes a valid id by default", () => {
    expect(newBlockId("")).toMatch(/^[a-z0-9]{6}$/);
  });
});
