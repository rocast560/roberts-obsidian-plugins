import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { flashField, setFlash } from "../src/flash";

function ranges(state: EditorState) {
  const out: { from: number; to: number }[] = [];
  const iter = state.field(flashField).iter();
  while (iter.value) {
    out.push({ from: iter.from, to: iter.to });
    iter.next();
  }
  return out;
}

describe("flashField", () => {
  const base = () => EditorState.create({ doc: "hello world", extensions: [flashField] });

  it("holds a range after setFlash", () => {
    const s = base().update({ effects: setFlash.of({ from: 0, to: 3 }) }).state;
    expect(ranges(s)).toEqual([{ from: 0, to: 3 }]);
  });

  it("clears on null", () => {
    let s = base().update({ effects: setFlash.of({ from: 0, to: 3 }) }).state;
    s = s.update({ effects: setFlash.of(null) }).state;
    expect(ranges(s)).toEqual([]);
  });

  it("clears on a doc edit", () => {
    let s = base().update({ effects: setFlash.of({ from: 0, to: 3 }) }).state;
    s = s.update({ changes: { from: 0, insert: "x" } }).state;
    expect(ranges(s)).toEqual([]);
  });

  it("ignores an out-of-range or empty flash", () => {
    const s = base().update({ effects: setFlash.of({ from: 5, to: 5 }) }).state;
    expect(ranges(s)).toEqual([]);
  });
});
