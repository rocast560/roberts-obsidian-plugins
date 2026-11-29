import { describe, it, expect } from "vitest";
import { cleanLinkText, toPlainText, findSnippet, shortLabel } from "../src/text";

describe("cleanLinkText", () => {
  it("reduces links to their visible text", () => {
    expect(cleanLinkText("see [[Note|Shown]] and [[Other]] and [t](http://x)")).toBe("see Shown and Other and t");
  });
  it("removes breaks, pipes, brackets and a trailing block id", () => {
    expect(cleanLinkText("a\nb | c ]d[ ^abc123")).toBe("a b c d");
  });
  it("handles heading and block subpaths in links", () => {
    expect(cleanLinkText("[[Note#^abc]]")).toBe("Note#^abc");
  });
});

describe("toPlainText", () => {
  it("strips inline formatting", () => {
    expect(toPlainText("**bold** and *it* and __u__ and _i_ ==m== ~~s~~ `c`")).toBe("bold and it and u and i m s c");
  });
  it("strips list, task, links, embeds and block id", () => {
    expect(toPlainText("- [ ] task [[N|Shown]] ![[img.png]] ^abc123")).toBe("task Shown");
  });
  it("strips quote and heading markers", () => {
    expect(toPlainText("> quoted")).toBe("quoted");
    expect(toPlainText("## Head")).toBe("Head");
  });
  it("keeps snake_case words intact", () => {
    expect(toPlainText("use my_var_name here")).toBe("use my_var_name here");
  });
  it("joins lines with single spaces", () => {
    expect(toPlainText("- a\n- b")).toBe("a b");
  });
});

describe("findSnippet", () => {
  it("finds an exact match", () => {
    expect(findSnippet("one two three", "two")).toEqual({ start: 4, end: 7 });
  });
  it("ignores whitespace differences", () => {
    expect(findSnippet("one two\n  three", "two three")).toEqual({ start: 4, end: 15 });
  });
  it("returns null when absent", () => {
    expect(findSnippet("abc", "zzz")).toBeNull();
  });
  it("matches regex characters literally", () => {
    expect(findSnippet("a.b", "a.b")).toEqual({ start: 0, end: 3 });
    expect(findSnippet("axb", "a.b")).toBeNull();
  });
  it("returns null for an empty needle", () => {
    expect(findSnippet("abc", "   ")).toBeNull();
  });
});

describe("shortLabel", () => {
  it("shortens long text with an ellipsis", () => {
    const s = shortLabel("word ".repeat(20));
    expect(s.length).toBeLessThanOrEqual(41);
    expect(s.endsWith("…")).toBe(true);
  });
  it("leaves short text alone", () => {
    expect(shortLabel("short")).toBe("short");
  });
});
