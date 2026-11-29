import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { findSnippet } from "./text";

export const setFlash = StateEffect.define<{ from: number; to: number } | null>();

const mark = Decoration.mark({ class: "linkpin-flash" });

// One highlighted range; cleared by setFlash(null) or any doc edit.
export const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    if (tr.docChanged) return Decoration.none;
    for (const e of tr.effects) {
      if (e.is(setFlash)) {
        const v = e.value;
        if (!v || v.from >= v.to || v.from < 0 || v.to > tr.state.doc.length) return Decoration.none;
        return Decoration.set([mark.range(v.from, v.to)]);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Only the newest flash may clear itself; an older timer must not cut a newer flash short.
let editorFlashes = 0;
let readingFlashes = 0;

export function flashEditorRange(cm: EditorView, from: number, to: number, ms = 4000): void {
  const mine = ++editorFlashes;
  cm.dispatch({ effects: setFlash.of({ from, to }) });
  setTimeout(() => {
    if (mine !== editorFlashes) return;
    try {
      cm.dispatch({ effects: setFlash.of(null) });
    } catch {
      // view was destroyed
    }
  }, ms);
}

// Minimal typing for the CSS Custom Highlight API.
interface HighlightRegistry {
  set(name: string, h: unknown): void;
  delete(name: string): void;
}

// Reading view. Returns false if the text is not found or the API is missing.
export function flashTextInElement(root: HTMLElement, plain: string, ms = 4000): boolean {
  const registry = (globalThis as any).CSS?.highlights as HighlightRegistry | undefined;
  const HighlightCtor = (globalThis as any).Highlight;
  if (!registry || !HighlightCtor) return false;

  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number }[] = [];
  let text = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push({ node: n as Text, start: text.length });
    text += (n as Text).data;
  }

  const hit = findSnippet(text, plain);
  if (!hit) return false;

  const locate = (offset: number, isEnd: boolean) => {
    for (const { node, start } of nodes) {
      const end = start + node.data.length;
      // A start sits in the node that holds it; an end sits in the node that finishes it.
      const inside = isEnd ? offset > start && offset <= end : offset >= start && offset < end;
      if (inside) return { node, off: offset - start };
    }
    return null;
  };
  const a = locate(hit.start, false);
  const b = locate(hit.end, true);
  if (!a || !b) return false;

  const range = doc.createRange();
  range.setStart(a.node, a.off);
  range.setEnd(b.node, b.off);
  const mine = ++readingFlashes;
  registry.set("linkpin-flash", new HighlightCtor(range));
  setTimeout(() => {
    if (mine === readingFlashes) registry.delete("linkpin-flash");
  }, ms);
  return true;
}
