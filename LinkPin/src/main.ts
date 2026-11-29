import {
  Editor,
  MarkdownFileInfo,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  TFile,
  resolveSubpath,
  setIcon,
  stripHeadingForLink,
} from "obsidian";
import { existingBlockId, findBlock, newBlockId, planTag } from "./blocks";
import { cleanLinkText, findSnippet, shortLabel, toPlainText } from "./text";
import { LinkPinData, PinStore } from "./store";
import { flashEditorRange, flashField, flashTextInElement } from "./flash";

const PIN_TITLE = "Pin selection as link target";
const LINK_TITLE = "Link selection to pinned text";

export default class LinkPinPlugin extends Plugin {
  store!: PinStore;
  private statusEl!: HTMLElement;

  async onload() {
    const data = (await this.loadData()) as Partial<LinkPinData> | null;
    this.store = new PinStore(data, (d) => this.saveData(d));

    this.registerEditorExtension([flashField]);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("linkpin-status");
    this.registerDomEvent(this.statusEl, "click", (e) => this.statusMenu(e));
    this.refreshStatus();

    this.addCommand({
      id: "pin-selection",
      name: PIN_TITLE,
      editorCallback: (editor, ctx) => this.pin(editor, ctx.file),
    });
    this.addCommand({
      id: "link-to-pin",
      name: LINK_TITLE,
      editorCallback: (editor, ctx) => this.link(editor, ctx.file),
    });

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
        const file = info.file;
        menu.addItem((item) =>
          item.setTitle(PIN_TITLE).setIcon("pin").onClick(() => this.pin(editor, file))
        );
        if (this.store.pin) {
          menu.addItem((item) =>
            item.setTitle(LINK_TITLE).setIcon("link").onClick(() => this.link(editor, file))
          );
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.store
          .renamePath(oldPath, file.path)
          .catch((e) => console.error("[LinkPin] rename failed", e))
          .finally(() => this.refreshStatus());
      })
    );

    this.hookArrival();
  }

  // Wrap setEphemeralState to see link arrivals; restored on unload.
  private hookArrival() {
    const proto = MarkdownView.prototype as any;
    const orig = proto.setEphemeralState;
    const plugin = this;
    proto.setEphemeralState = function (this: MarkdownView, state: any) {
      const result = orig.call(this, state);
      try {
        if (state?.subpath && this.file) plugin.onArrive(this, state.subpath);
      } catch (e) {
        console.error("[LinkPin] arrival hook failed", e);
      }
      return result;
    };
    this.register(() => {
      proto.setEphemeralState = orig;
    });
  }

  private refreshStatus() {
    const pin = this.store.pin;
    this.statusEl.empty();
    if (!pin) {
      this.statusEl.style.display = "none";
      return;
    }
    this.statusEl.style.display = "";
    const icon = this.statusEl.createSpan({ cls: "linkpin-status-icon" });
    setIcon(icon, "link");
    this.statusEl.createSpan({ text: " “" + pin.label + "”" });
    const base = pin.path.split("/").pop()?.replace(/\.md$/, "") ?? pin.path;
    this.statusEl.setAttr("aria-label", "Pinned link target in " + base);
  }

  private statusMenu(e: MouseEvent) {
    const pin = this.store.pin;
    if (!pin) return;
    const menu = new Menu();
    menu.addItem((item) =>
      item.setTitle("Go to pinned text").setIcon("arrow-right").onClick(() => {
        this.app.workspace.openLinkText(pin.path + pin.subpath, "");
      })
    );
    menu.addItem((item) =>
      item.setTitle("Clear pin").setIcon("x").onClick(async () => {
        await this.store.clearPin();
        this.refreshStatus();
      })
    );
    menu.showAtMouseEvent(e);
  }

  private async pin(editor: Editor, file: TFile | null) {
    try {
      if (!file) return;
      const text = editor.getValue();
      const lines = text.split("\n");
      const sels = editor.listSelections();
      const sel = sels[0] ?? { anchor: editor.getCursor(), head: editor.getCursor() };
      const a = sel.anchor;
      const b = sel.head;
      const aFirst = a.line < b.line || (a.line === b.line && a.ch <= b.ch);
      const from = aFirst ? a : b;
      let to = aFirst ? b : a;

      const block = findBlock(lines, from.line);
      if (!block) {
        new Notice("Put the cursor in a paragraph to pin it");
        return;
      }
      if (block.kind === "frontmatter") {
        new Notice("Properties can't be pinned");
        return;
      }

      // Words come from the original text, clipped to the block.
      if (to.line > block.endLine) to = { line: block.endLine, ch: lines[block.endLine].length };
      const words = editor
        .getRange(from, to)
        .replace(/\s\^[A-Za-z0-9-]+\s*$/, "")
        .trim();

      let subpath: string;
      if (block.kind === "heading") {
        subpath = "#" + stripHeadingForLink(block.headingText ?? "");
      } else {
        let id = existingBlockId(lines, block);
        if (!id) {
          id = newBlockId(text);
          const edit = planTag(lines, block, id);
          editor.replaceRange(edit.text, { line: edit.line, ch: edit.ch });
          editor.setSelection(a, b);
        }
        subpath = "#^" + id;
      }

      const label = shortLabel(
        toPlainText(words || lines.slice(block.startLine, block.endLine + 1).join(" "))
      );
      await this.store.setPin({ path: file.path, subpath, words, label });
      this.refreshStatus();
      new Notice("Pinned “" + label + "”");
    } catch (e) {
      console.error("[LinkPin] pin failed", e);
      new Notice("LinkPin could not pin that text");
    }
  }

  private async link(editor: Editor, file: TFile | null) {
    try {
      const pin = this.store.pin;
      if (!pin) {
        new Notice("Nothing pinned yet");
        return;
      }
      if (!file) return;
      const target = this.app.vault.getAbstractFileByPath(pin.path);
      if (!(target instanceof TFile)) {
        new Notice("The pinned note no longer exists");
        await this.store.clearPin();
        this.refreshStatus();
        return;
      }
      const alias =
        cleanLinkText(editor.getSelection()) || cleanLinkText(pin.words) || pin.label;
      const md = this.app.fileManager.generateMarkdownLink(target, file.path, pin.subpath, alias);
      editor.replaceSelection(md);
    } catch (e) {
      console.error("[LinkPin] link failed", e);
      new Notice("LinkPin could not insert the link");
    }
  }

  onArrive(view: MarkdownView, subpath: string) {
    const file = view.file;
    if (!file) return;
    const words = this.store.wordsFor(file.path, subpath);
    if (!words) return;
    window.setTimeout(() => {
      try {
        this.flashWords(view, file, subpath, words);
      } catch (e) {
        console.error("[LinkPin] highlight failed", e);
      }
    }, 150);
  }

  private flashWords(view: MarkdownView, file: TFile, subpath: string, words: string) {
    if (view.getMode() === "source") {
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) return;
      const res = resolveSubpath(cache, subpath);
      if (!res) return;
      const editor = view.editor;
      const startLine = res.start.line;
      const endLine = Math.min(res.end?.line ?? startLine, editor.lastLine());
      const windowText = editor.getRange(
        { line: startLine, ch: 0 },
        { line: endLine, ch: editor.getLine(endLine).length }
      );
      const hit = findSnippet(windowText, words);
      if (!hit) return;
      const base = editor.posToOffset({ line: startLine, ch: 0 });
      const cm = (editor as any).cm;
      if (cm) flashEditorRange(cm, base + hit.start, base + hit.end);
      return;
    }
    const root = view.previewMode?.containerEl;
    if (!root) return;
    const plain = toPlainText(words);
    const flashing = root.querySelector<HTMLElement>(".is-flashing");
    if (flashing && flashTextInElement(flashing, plain)) return;
    flashTextInElement(root, plain);
  }
}
