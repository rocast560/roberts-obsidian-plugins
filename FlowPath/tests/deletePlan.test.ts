import { describe, expect, it } from "vitest";
import { isContentFile, planNoteDeletion } from "../src/deletePlan";

const n = (path: string) => ({ path, nodeTitle: "t" });
const plan = (notes: string[], allFiles: string[], keep: Record<string, string> = {}) =>
  planNoteDeletion({ notes: notes.map(n), keep: new Map(Object.entries(keep)), allFiles });

describe("deletePlan", () => {
  it("plans the folder of a lone BetterNote", () => {
    const p = plan(["X/X.md"], ["X/X.md"]);
    expect(p.folders).toEqual([{ path: "X", files: ["X/X.md"] }]);
    expect(p.files).toEqual([]);
    expect(p.doomedPaths).toEqual(["X"]);
  });

  it("takes attachments with the folder", () => {
    const p = plan(["X/X.md"], ["X/X.md", "X/Attachments/img.png"]);
    expect(p.folders).toEqual([{ path: "X", files: ["X/Attachments/img.png", "X/X.md"] }]);
    expect(p.files).toEqual([]);
  });

  it("a kept sub-step note blocks the folder", () => {
    const p = plan(["X/X.md"], ["X/X.md", "X/Y/Y.md"], { "X/Y/Y.md": 'used by step "Recon"' });
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["X/X.md"]);
    expect(p.doomedPaths).toEqual(["X/X.md"]);
  });

  it("an unrelated note blocks the folder", () => {
    const p = plan(["X/X.md"], ["X/X.md", "X/scratch.md"]);
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["X/X.md"]);
  });

  it("a flowpath chart blocks the folder", () => {
    const p = plan(["X/X.md"], ["X/X.md", "X/chart.flowpath"]);
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["X/X.md"]);
  });

  it("subtree delete lists only the top folder", () => {
    const p = plan(["X/X.md", "X/Y/Y.md"], ["X/X.md", "X/Y/Y.md"]);
    expect(p.folders).toEqual([{ path: "X", files: ["X/X.md", "X/Y/Y.md"] }]);
    expect(p.files).toEqual([]);
    expect(p.doomedPaths).toEqual(["X"]);
  });

  it("sibling BetterNotes give two folders", () => {
    const p = plan(["A/Y/Y.md", "A/X/X.md"], ["A/X/X.md", "A/Y/Y.md"]);
    expect(p.folders.map((f) => f.path)).toEqual(["A/X", "A/Y"]);
    expect(p.files).toEqual([]);
  });

  it("plain note stays a file", () => {
    const p = plan(["Notes/Thing.md"], ["Notes/Thing.md", "Notes/Other.md"]);
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["Notes/Thing.md"]);
  });

  it("root-level note is a file", () => {
    const p = plan(["Thing.md"], ["Thing.md"]);
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["Thing.md"]);
    expect(p.doomedPaths).toEqual(["Thing.md"]);
  });

  it("shared note is kept and blocks its folder", () => {
    const p = plan(["X/X.md", "Z/Z.md"], ["X/X.md", "Z/Z.md"], { "X/X.md": 'used by chart "Other"' });
    expect(p.kept).toEqual([{ path: "X/X.md", reason: 'used by chart "Other"' }]);
    expect(p.folders.map((f) => f.path)).toEqual(["Z"]);
    expect(p.files).toEqual([]);
    expect(p.doomedPaths).toEqual(["Z"]);
  });

  it("dedupes notes", () => {
    const p = plan(["Thing.md", "Thing.md"], ["Thing.md"], {});
    expect(p.files).toEqual(["Thing.md"]);
    const q = plan(["S.md", "S.md"], ["S.md"], { "S.md": "r" });
    expect(q.kept).toHaveLength(1);
  });

  it("prefix trap: A/X does not match A/X2", () => {
    const p = plan(["A/X/X.md"], ["A/X/X.md", "A/X2/X2.md"]);
    expect(p.folders).toEqual([{ path: "A/X", files: ["A/X/X.md"] }]);
    expect(p.doomedPaths).toEqual(["A/X"]);
  });

  it("names must match exactly, case-sensitive", () => {
    const p = plan(["X/x.md"], ["X/x.md"]);
    expect(p.folders).toEqual([]);
    expect(p.files).toEqual(["X/x.md"]);
  });

  it("isContentFile", () => {
    expect(isContentFile("a/b.MD")).toBe(true);
    expect(isContentFile("a/b.canvas")).toBe(true);
    expect(isContentFile("a/b.base")).toBe(true);
    expect(isContentFile("a/b.flowpath")).toBe(true);
    expect(isContentFile("a/b.png")).toBe(false);
    expect(isContentFile("a.md/b")).toBe(false);
  });
});
