// NotePanel: a resizable side panel next to the chart that shows the selected node's note.
import { Component, MarkdownRenderer, Notice, TFile, debounce, getLinkpath, type App } from "obsidian";
import type FlowPathPlugin from "./main";
import type { FlowController } from "./controller";
import { childrenOf, pathTo } from "./model";
import { noteBody } from "./links";
import { colorClass, edgePill, icon } from "./views/common";

export interface NotePanelDeps {
  plugin: FlowPathPlugin;
  /** FlowView: owner for registerEvent/registerDomEvent and child components. */
  owner: Component;
  /** Flex row holding the chart stage; the panel appends its resizer and <aside> to it. */
  row: HTMLElement;
  /** The live controller (null while a file loads). */
  controller(): FlowController | null;
  /** Called after the panel opens or closes. */
  onToggle(open: boolean): void;
}

const MIN_W = 280;
const MAX_W = 900;
const DEFAULT_W = 420;

/** The slice of Obsidian's markdown embed that the panel uses. */
interface NoteEmbed extends Component {
  editable: boolean;
  loadFile(): Promise<void>;
  showEditor(): void;
  showPreview(): void;
  requestSave?: { run?: () => void };
}

/** One shown note: its component (child of the owner) and, if the real embed worked, the embed. */
interface ShownNote {
  comp: Component;
  embed: NoteEmbed | null;
}

export class NotePanel {
  readonly el: HTMLElement;
  private resizer: HTMLElement;
  private head: HTMLElement;
  private titleBar: HTMLElement;
  private sub: HTMLElement;
  private body: HTMLElement;
  private descEl: HTMLElement;
  private noteEl: HTMLElement;
  private foot: HTMLElement;

  private open_ = false;
  private destroyed = false;
  private shownId: string | null = null;
  private sig = "";
  private noteKey = "";
  private noteFile: TFile | null = null;
  private note: ShownNote | null = null;
  private buildToken = 0;
  private swallowClick = false;
  private switchTimer: number | null = null;

  constructor(private deps: NotePanelDeps) {
    const { row, owner, plugin } = deps;
    this.resizer = row.createDiv({ cls: "fp-panel-resizer is-hidden" });
    this.el = row.createEl("aside", { cls: "fp-notepane is-hidden" });
    this.head = this.el.createDiv({ cls: "fp-pane-head" });
    this.titleBar = this.head.createDiv({ cls: "fp-pane-titlebar" });
    this.sub = this.head.createDiv({ cls: "fp-pane-sub" });
    this.body = this.el.createDiv({ cls: "fp-pane-body" });
    this.descEl = this.body.createDiv({ cls: "fp-pane-desc markdown-rendered is-hidden" });
    this.noteEl = this.body.createDiv({ cls: "fp-pane-note" });
    this.foot = this.el.createDiv({ cls: "fp-pane-foot" });

    this.applyWidth(plugin.settings.notePanelWidth || DEFAULT_W);
    this.bindResizer();

    owner.registerDomEvent(this.el, "click", (e) => this.onLinkEvent(e), true);
    owner.registerDomEvent(this.el, "mousedown", (e) => this.onLinkEvent(e), true);
    owner.registerDomEvent(this.el, "keydown", (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".cm-editor, input, textarea, [contenteditable='true']")) return;
      e.preventDefault();
      e.stopPropagation();
      this.close();
    });

    const touches = (path: string): boolean => !this.destroyed && this.open_ && !!this.noteFile && this.noteFile.path === path;
    owner.registerEvent(plugin.app.vault.on("rename", (f, old) => {
      if (touches(f.path) || touches(old)) this.show(this.shownId, true);
    }));
    owner.registerEvent(plugin.app.vault.on("delete", (f) => {
      if (touches(f.path)) this.show(this.shownId, true);
    }));

    if (plugin.settings.notePanelOpen) {
      this.open_ = true;
      this.el.removeClass("is-hidden");
      this.resizer.removeClass("is-hidden");
    }
  }

  get isOpen(): boolean {
    return this.open_;
  }

  open(nodeId?: string): void {
    const was = this.open_;
    this.open_ = true;
    const s = this.deps.plugin.settings;
    s.notePanelOpen = true;
    this.deps.plugin.saveSettingsSoon();
    this.el.removeClass("is-hidden");
    this.resizer.removeClass("is-hidden");
    if (!was) {
      this.applyWidth(s.notePanelWidth || DEFAULT_W);
      this.el.removeClass("is-entering");
      void this.el.offsetWidth;
      this.el.addClass("is-entering");
    }
    const c = this.deps.controller();
    this.show(nodeId ?? c?.current ?? null, true);
    if (!was) this.deps.onToggle(true);
  }

  close(): void {
    if (!this.open_) return;
    this.flush();
    this.clearNote();
    this.open_ = false;
    this.sig = "";
    this.noteKey = "";
    this.shownId = null;
    this.el.addClass("is-hidden");
    this.el.removeClass("is-entering");
    this.resizer.addClass("is-hidden");
    this.deps.plugin.settings.notePanelOpen = false;
    this.deps.plugin.saveSettingsSoon();
    this.deps.onToggle(false);
  }

  toggle(): void {
    if (this.open_) this.close();
    else this.open();
  }

  sync(): void {
    if (!this.open_ || this.destroyed) return;
    const c = this.deps.controller();
    if (!c) return;
    this.show(c.current, false);
  }

  flush(): void {
    try { this.note?.embed?.requestSave?.run?.(); } catch { /* ignore */ }
  }

  /** Lets go of the shown note before its file is trashed, so a pending auto-save can't recreate it. */
  async release(paths: string[]): Promise<void> {
    const cur = this.noteFile?.path;
    if (!cur || !paths.some((p) => cur === p || cur.startsWith(p + "/"))) return;
    const embed = this.note?.embed;
    try { embed?.requestSave?.run?.(); } catch { /* ignore */ }
    try { await (embed as unknown as { savePromise?: Promise<unknown> } | null | undefined)?.savePromise; } catch { /* ignore */ }
    this.clearNote();
    this.noteKey = "";
    this.sig = "";
  }

  destroy(): void {
    if (this.destroyed) return;
    this.flush();
    this.clearNote();
    this.destroyed = true;
    this.open_ = false;
    if (this.switchTimer !== null) window.clearTimeout(this.switchTimer);
    this.el.remove();
    this.resizer.remove();
  }

  // ---- showing a node ----

  private signature(c: FlowController, id: string, file: TFile | null): string {
    const n = c.chart.nodes[id];
    const anc = pathTo(c.chart, id).slice(0, -1).map((a) => a + ":" + (c.chart.nodes[a]?.title ?? "")).join("|");
    const kids = childrenOf(c.chart, id).map((l) => `${l.node.id}:${l.node.title}:${l.edge.label ?? ""}:${l.node.done ? 1 : 0}:${l.node.color ?? ""}`).join("|");
    return [id, n.title, n.desc ?? "", n.color ?? "", n.done ? 1 : 0, n.note ?? "", file?.path ?? "", anc, kids, this.deps.plugin.settings.notePanelMode].join("\u0001");
  }

  private show(id: string | null, force: boolean): void {
    const c = this.deps.controller();
    if (!c || !id || !c.chart.nodes[id]) return;
    const file = c.noteFile(id);
    const sig = this.signature(c, id, file);
    if (!force && sig === this.sig) return;
    const changed = id !== this.shownId;
    this.sig = sig;
    this.shownId = id;
    this.noteFile = file;
    if (changed) this.flashSwitching();

    this.renderHead(c, id);
    this.renderDesc(c, id);
    this.renderFoot(c, id);

    const n = c.chart.nodes[id];
    const key = file ? "f:" + file.path : n.note ? `m:${id}:${n.note}` : "n:" + id;
    if (key !== this.noteKey) {
      this.noteKey = key;
      this.renderNote(c, id, file);
    }
  }

  private flashSwitching(): void {
    this.body.addClass("is-switching");
    if (this.switchTimer !== null) window.clearTimeout(this.switchTimer);
    this.switchTimer = window.setTimeout(() => {
      this.switchTimer = null;
      this.body.removeClass("is-switching");
    }, 150);
  }

  // ---- header ----

  private iconBtn(parent: HTMLElement, name: string, label: string, on: (e: MouseEvent) => void, cls = ""): HTMLElement {
    const b = parent.createEl("button", { cls: "fp-pane-iconbtn " + cls, attr: { type: "button", "aria-label": label } });
    icon(b, name);
    b.addEventListener("click", (e) => { e.stopPropagation(); on(e); });
    return b;
  }

  private renderHead(c: FlowController, id: string): void {
    const n = c.chart.nodes[id];
    const file = this.noteFile;
    this.titleBar.empty();
    this.sub.empty();

    this.titleBar.createSpan({ cls: "fp-pane-dot " + colorClass(n) });
    const title = this.titleBar.createEl("h3", { cls: "fp-pane-title", text: n.title });
    title.addEventListener("dblclick", () => void c.rename(id));

    const actions = this.titleBar.createDiv({ cls: "fp-pane-actions" });
    this.iconBtn(actions, "check", n.done ? "Mark not done" : "Mark done", () => c.toggleDone(id), n.done ? "is-on" : "");
    if (file) {
      const reading = this.deps.plugin.settings.notePanelMode === "read";
      this.iconBtn(actions, reading ? "pencil" : "book-open", reading ? "Edit note" : "Reading view", () => this.toggleMode());
      this.iconBtn(actions, "external-link", "Open in main window (Ctrl+click: new tab)", (e) => void this.deps.plugin.openInMainWindow(file, e.ctrlKey || e.metaKey));
    }
    this.iconBtn(actions, "more-horizontal", "More", (e) => c.showNodeMenu(id, e));
    this.iconBtn(actions, "x", "Close panel (Esc)", () => this.close());

    const ancestors = pathTo(c.chart, id).slice(0, -1);
    ancestors.forEach((aid, i) => {
      if (i) icon(this.sub, "chevron-right", "fp-pane-sep");
      const b = this.sub.createEl("button", { cls: "fp-pane-crumb", text: c.chart.nodes[aid]?.title ?? "?", attr: { type: "button" } });
      b.addEventListener("click", () => c.select(aid));
    });
    if (file) {
      if (ancestors.length) icon(this.sub, "chevron-right", "fp-pane-sep");
      const b = this.sub.createEl("button", { cls: "fp-pane-crumb fp-pane-notename", attr: { type: "button", "aria-label": file.path } });
      icon(b, "file-text");
      b.createSpan({ text: file.basename });
      b.addEventListener("click", (e) => void this.deps.plugin.openInMainWindow(file, e.ctrlKey || e.metaKey));
    }
    this.sub.toggleClass("is-hidden", !this.sub.hasChildNodes());
  }

  private toggleMode(): void {
    const s = this.deps.plugin.settings;
    s.notePanelMode = s.notePanelMode === "read" ? "edit" : "read";
    this.deps.plugin.saveSettingsSoon();
    const embed = this.note?.embed;
    if (embed) {
      try {
        if (s.notePanelMode === "read") embed.showPreview();
        else embed.showEditor();
      } catch { /* ignore */ }
    }
    const c = this.deps.controller();
    if (c && this.shownId) {
      this.sig = this.signature(c, this.shownId, this.noteFile);
      this.renderHead(c, this.shownId);
    }
  }

  // ---- description and options ----

  private renderDesc(c: FlowController, id: string): void {
    const n = c.chart.nodes[id];
    this.descEl.empty();
    this.descEl.className = "fp-pane-desc markdown-rendered " + colorClass(n);
    const desc = n.desc?.trim();
    if (!desc) {
      this.descEl.addClass("is-hidden");
      return;
    }
    const file = c.noteFile(id);
    if (!file) {
      void c.renderMarkdown(desc, this.descEl);
      return;
    }
    // BetterNotes start with the node's description: only show it when the note doesn't already say it
    this.descEl.addClass("is-hidden");
    const token = ++this.descToken;
    const norm = (s: string) => s.replace(/[\s*_`>#-]+/g, " ").trim().toLowerCase();
    void this.deps.plugin.app.vault.cachedRead(file).then((text) => {
      if (token !== this.descToken || norm(text).includes(norm(desc))) return;
      this.descEl.removeClass("is-hidden");
      void c.renderMarkdown(desc, this.descEl);
    }, () => { /* unreadable: leave it hidden */ });
  }
  private descToken = 0;

  private renderFoot(c: FlowController, id: string): void {
    this.foot.empty();
    const opts = childrenOf(c.chart, id);
    const row = this.foot.createDiv({ cls: "fp-pane-next" });
    if (!opts.length) {
      row.createSpan({ cls: "fp-pane-muted", text: "End of this path" });
      const add = row.createEl("button", { cls: "fp-pane-chip fp-pane-chip-add", attr: { type: "button" } });
      icon(add, "plus");
      add.createSpan({ text: "Add option" });
      add.addEventListener("click", () => void c.addOption(id));
      return;
    }
    row.createSpan({ cls: "fp-pane-label", text: "Next" });
    for (const l of opts) {
      const chip = row.createEl("button", { cls: "fp-pane-chip " + colorClass(l.node), attr: { type: "button" } });
      chip.createSpan({ cls: "fp-pane-dot" });
      edgePill(chip, l.edge.label);
      chip.createSpan({ cls: "fp-pane-chip-title", text: l.node.title });
      if (l.node.done) icon(chip, "check", "fp-done-ico");
      chip.addEventListener("click", () => c.select(l.node.id));
    }
  }

  // ---- the note itself ----

  /** Flushes the shown embed and unloads its component. */
  private clearNote(): void {
    this.buildToken++;
    const cur = this.note;
    this.note = null;
    if (cur) {
      try { cur.embed?.requestSave?.run?.(); } catch { /* ignore */ }
      try { this.deps.owner.removeChild(cur.comp); } catch { /* ignore */ }
    }
    this.noteEl.empty();
  }

  private renderNote(c: FlowController, id: string, file: TFile | null): void {
    this.clearNote();
    const n = c.chart.nodes[id];
    if (file) {
      void this.buildFileNote(file, this.buildToken);
      return;
    }
    if (n.note) {
      const box = this.noteEl.createDiv({ cls: "fp-pane-empty" });
      box.createDiv({ cls: "fp-pane-empty-sub", text: `Linked note "${n.note}" wasn't found.` });
      const btns = box.createDiv({ cls: "fp-pane-empty-btns" });
      const link = btns.createEl("button", { cls: "fp-btn fp-btn-primary", text: "Link another note…", attr: { type: "button" } });
      link.addEventListener("click", () => void c.linkNote(id));
      const un = btns.createEl("button", { cls: "fp-btn", text: "Unlink", attr: { type: "button" } });
      un.addEventListener("click", () => { c.mutate((ch) => { delete ch.nodes[id].note; }); });
      return;
    }
    const box = this.noteEl.createDiv({ cls: "fp-pane-empty" });
    icon(box, "file-plus", "fp-pane-empty-ico");
    box.createDiv({ cls: "fp-pane-empty-title", text: "No note for this step yet" });
    box.createDiv({ cls: "fp-pane-empty-sub", text: "Create a BetterNote for it or link one you already have." });
    const btns = box.createDiv({ cls: "fp-pane-empty-btns" });
    const create = btns.createEl("button", { cls: "fp-btn fp-btn-primary", text: "Create BetterNote", attr: { type: "button" } });
    create.addEventListener("click", () => void c.createBetterNote(id, false));
    const link = btns.createEl("button", { cls: "fp-btn", text: "Link existing note…", attr: { type: "button" } });
    link.addEventListener("click", () => void c.linkNote(id));
  }

  private async buildFileNote(file: TFile, token: number): Promise<void> {
    const app = this.deps.plugin.app;
    const comp = new Component();
    this.deps.owner.addChild(comp);
    const shown: ShownNote = { comp, embed: null };
    this.note = shown;
    const host = this.noteEl.createDiv({ cls: "fp-pane-embed" });
    let failedEmbed: NoteEmbed | null = null;

    try {
      const factory = (app as unknown as { embedRegistry?: { embedByExtension?: { md?: (ctx: unknown, f: TFile, sub: string) => NoteEmbed } } }).embedRegistry?.embedByExtension?.md;
      if (!factory) throw new Error("markdown embed unavailable");
      const embed = factory({ app, containerEl: host, state: {} }, file, "");
      comp.addChild(embed);
      failedEmbed = embed;
      embed.editable = true;
      shown.embed = embed;
      await embed.loadFile();
      if (token !== this.buildToken || this.destroyed) return;
      if (this.deps.plugin.settings.notePanelMode === "read") embed.showPreview();
      else embed.showEditor();
      return;
    } catch (e) {
      console.warn("FlowPath: embedded note editor unavailable, showing a read-only view", e);
    }
    if (token !== this.buildToken || this.destroyed) return;
    shown.embed = null;
    if (failedEmbed) comp.removeChild(failedEmbed);
    host.empty();
    this.buildReadOnly(app, file, host, comp, token);
  }

  private buildReadOnly(app: App, file: TFile, host: HTMLElement, comp: Component, token: number): void {
    const bar = host.createDiv({ cls: "fp-pane-ro-bar" });
    const b = bar.createEl("button", { cls: "fp-btn", text: "Edit in main window", attr: { type: "button" } });
    b.addEventListener("click", (e) => void this.deps.plugin.openInMainWindow(file, e.ctrlKey || e.metaKey));
    const content = host.createDiv({ cls: "fp-pane-ro markdown-rendered" });
    const render = async (): Promise<void> => {
      let text = "";
      try { text = await app.vault.cachedRead(file); } catch { /* shown empty */ }
      if (token !== this.buildToken || this.destroyed) return;
      content.empty();
      await MarkdownRenderer.render(app, noteBody(text), content, file.path, comp);
    };
    void render();
    const again = debounce(() => void render(), 250, true);
    comp.registerEvent(app.vault.on("modify", (f) => { if (f.path === file.path) again(); }));
  }

  // ---- links inside the panel ----

  /** True when the cursor is inside a live-preview link, so its source (with brackets) is shown. */
  private linkIsBeingEdited(link: HTMLElement): boolean {
    const isBracket = (el: Element | null) => !!el?.classList.contains("cm-formatting-link");
    let prev = link.previousElementSibling;
    while (prev?.classList.contains("cm-hmd-internal-link")) prev = prev.previousElementSibling;
    let next = link.nextElementSibling;
    while (next?.classList.contains("cm-hmd-internal-link")) next = next.nextElementSibling;
    return isBracket(prev) || isBracket(next);
  }

  private onLinkEvent(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    const isClick = e.type === "click";
    if (isClick && this.swallowClick) {
      this.swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const link = target?.closest?.<HTMLElement>(".internal-link, .cm-hmd-internal-link");
    if (!link || !this.el.contains(link)) return;
    const mod = e.ctrlKey || e.metaKey;
    const isCm = link.classList.contains("cm-hmd-internal-link") && !link.classList.contains("internal-link");
    // In live preview a plain click on a rendered link opens it, and Obsidian would open it in this
    // chart's own leaf. Take it over unless the link is being edited (its [[ ]] brackets are showing).
    if (isCm && !mod && this.linkIsBeingEdited(link)) return;
    if (!isClick && !isCm) return;
    if (e.button !== 0) return;

    let text = link.getAttribute("data-href") ?? link.getAttribute("href") ?? link.textContent ?? "";
    if (/^obsidian:\/\/flowpath/i.test(text) || /^obsidian:\/\/flowpath/i.test(link.getAttribute("href") ?? "")) return;
    text = text.split("|")[0].trim();
    e.preventDefault();
    e.stopPropagation();
    if (!isClick) this.swallowClick = true;

    const app = this.deps.plugin.app;
    const c = this.deps.controller();
    const source = this.noteFile?.path ?? c?.chartPath ?? "";
    const dest = app.metadataCache.getFirstLinkpathDest(getLinkpath(text), source);
    if (!dest) {
      this.swallowClick = false;
      new Notice(`No note named "${text}".`);
      return;
    }
    if (c) {
      for (const nid of Object.keys(c.chart.nodes)) {
        if (c.noteFile(nid)?.path === dest.path) {
          c.select(nid);
          return;
        }
      }
    }
    void this.deps.plugin.openInMainWindow(dest, mod);
  }

  // ---- resizing ----

  private applyWidth(w: number): void {
    const rowW = this.deps.row.clientWidth;
    const max = rowW > 0 ? Math.max(MIN_W, Math.min(MAX_W, rowW * 0.75)) : MAX_W;
    const v = Math.round(Math.min(max, Math.max(MIN_W, w)));
    this.el.style.flex = `0 0 ${v}px`;
    this.el.style.width = `${v}px`;
  }

  private bindResizer(): void {
    const { plugin, row, owner } = this.deps;
    const r = this.resizer;
    let startX = 0;
    let startW = 0;
    let dragging = false;
    const widthFrom = (clientX: number): number => startW + (startX - clientX);
    owner.registerDomEvent(r, "pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startW = this.el.getBoundingClientRect().width;
      r.setPointerCapture(e.pointerId);
      row.addClass("is-resizing");
    });
    owner.registerDomEvent(r, "pointermove", (e: PointerEvent) => {
      if (dragging) this.applyWidth(widthFrom(e.clientX));
    });
    const end = (e: PointerEvent): void => {
      if (!dragging) return;
      dragging = false;
      row.removeClass("is-resizing");
      try { r.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      plugin.settings.notePanelWidth = Math.round(this.el.getBoundingClientRect().width);
      plugin.saveSettingsSoon();
    };
    owner.registerDomEvent(r, "pointerup", end);
    owner.registerDomEvent(r, "pointercancel", end);
    owner.registerDomEvent(r, "dblclick", () => {
      this.applyWidth(DEFAULT_W);
      plugin.settings.notePanelWidth = DEFAULT_W;
      plugin.saveSettingsSoon();
    });
  }
}
