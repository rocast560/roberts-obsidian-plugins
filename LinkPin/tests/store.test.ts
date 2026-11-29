import { describe, it, expect, vi } from "vitest";
import { PinStore, LinkPinData } from "../src/store";

function make(data: any = null) {
  const save = vi.fn(async (_d: LinkPinData) => {});
  return { store: new PinStore(data, save), save };
}

describe("PinStore", () => {
  it("starts empty with null data", () => {
    expect(make(null).store.pin).toBeNull();
  });

  it("setPin saves the pin and its words", async () => {
    const { store, save } = make();
    const pin = { path: "A.md", subpath: "#^x1", words: "hi", label: "hi" };
    await store.setPin(pin);
    expect(store.pin).toEqual(pin);
    const d = save.mock.calls[0][0];
    expect(d.pin).toEqual(pin);
    expect(d.words["A.md"]["#^x1"]).toBe("hi");
  });

  it("empty words do not overwrite stored words", async () => {
    const { store } = make();
    await store.setPin({ path: "A.md", subpath: "#^x1", words: "hi", label: "hi" });
    await store.setPin({ path: "A.md", subpath: "#^x1", words: "", label: "para" });
    expect(store.wordsFor("A.md", "#^x1")).toBe("hi");
  });

  it("clearPin clears the pin but keeps words", async () => {
    const { store, save } = make();
    await store.setPin({ path: "A.md", subpath: "#^x1", words: "hi", label: "hi" });
    await store.clearPin();
    expect(store.pin).toBeNull();
    expect(save.mock.calls.at(-1)![0].pin).toBeNull();
    expect(store.wordsFor("A.md", "#^x1")).toBe("hi");
  });

  it("wordsFor falls back to a case-insensitive subpath", async () => {
    const { store } = make({ pin: null, words: { "A.md": { "#My Head": "x" } } });
    expect(store.wordsFor("A.md", "#my head")).toBe("x");
    expect(store.wordsFor("A.md", "#other")).toBeUndefined();
    expect(store.wordsFor("Z.md", "#my head")).toBeUndefined();
  });

  it("renames a file", async () => {
    const { store } = make();
    await store.setPin({ path: "A.md", subpath: "#^x1", words: "hi", label: "hi" });
    await store.renamePath("A.md", "B.md");
    expect(store.pin!.path).toBe("B.md");
    expect(store.wordsFor("B.md", "#^x1")).toBe("hi");
    expect(store.wordsFor("A.md", "#^x1")).toBeUndefined();
  });

  it("renames a folder without touching siblings", async () => {
    const { store } = make({
      pin: null,
      words: { "dir/C.md": { "#^a": "c" }, "dir2/D.md": { "#^b": "d" } },
    });
    await store.renamePath("dir", "new");
    expect(store.wordsFor("new/C.md", "#^a")).toBe("c");
    expect(store.wordsFor("dir/C.md", "#^a")).toBeUndefined();
    expect(store.wordsFor("dir2/D.md", "#^b")).toBe("d");
  });
});
