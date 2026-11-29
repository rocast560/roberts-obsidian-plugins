// Contract between the view renderers (src/views/*) and whatever hosts them
// (the FlowView window/tab, or a ```flowpath``` embed inside a note).
import type { App, Component } from "obsidian";
import type { Chart, Direction, MapLayout, NoteTarget, ViewMode } from "./types";

export interface MapState {
  /** Arrangement of the map. */
  layout: MapLayout;
  /** Direction for the "tree" and "flow" layouts (ignored by the others). */
  dir: Direction;
  /** Node ids whose options are collapsed in the map. */
  collapsed: Set<string>;
  /** Current zoom (1 = 100%) and pan offset in screen pixels. NaN zoom = "not positioned yet, fit/center on first render". */
  zoom: number;
  panX: number;
  panY: number;
}

export interface FlowHost {
  readonly app: App;
  /** Live chart object. Renderers never mutate it directly; they call host methods. */
  readonly chart: Chart;
  /** Vault path of the .flowpath file. */
  readonly chartPath: string;
  /** Currently focused node id. */
  readonly current: string;
  /** True inside a note embed: smaller, fewer controls, no keyboard capture. */
  readonly compact: boolean;
  /** Map pan/zoom/collapse state. Renderers may mutate it, then call saveMapState(). */
  readonly mapState: MapState;
  /** Owner component for MarkdownRenderer and registered events. */
  readonly component: Component;

  /** True when this host has a note side panel (the window/tab view; embeds don't). */
  readonly hasNotePanel: boolean;
  /** True while the side panel is open (it then follows the selected node). */
  readonly notePanelOpen: boolean;

  /**
   * Focus a node. The host re-renders (calls renderer.render again), updates its breadcrumb and
   * then calls renderer.ensureVisible (clicks, keys) or renderer.reveal when `how` is "center" (jumps from links).
   */
  select(id: string, history?: boolean, how?: "nearest" | "center"): void;
  /**
   * Show the node's note. "auto" (default) = the side panel when hasNotePanel, else the main window.
   * Without a note: the panel shows link/create buttons; elsewhere a small menu offers them.
   */
  openNote(id: string, where?: NoteTarget): void;
  /** Change the map arrangement (and direction for tree/flow). Refits the map, saves, re-renders and notifies the host UI. */
  setMapLayout(layout: MapLayout, dir?: Direction): void;
  /** Show the full node context menu (rename, add option, link note, colour, delete, copy link...). */
  showNodeMenu(id: string, evt: MouseEvent): void;
  /** Prompt for a title and add a new option under `parentId`, then select it. */
  addOption(parentId: string): void;
  /** Prompt to rename the node. */
  rename(id: string): void;
  /** Toggle node.done and save. */
  toggleDone(id: string): void;
  /** Toggle collapse of a node in the map, save map state and re-render. */
  toggleCollapse(id: string): void;
  /** Switch to another view mode (host re-renders). */
  setMode(mode: ViewMode): void;
  /** Markdown body of the linked note (frontmatter stripped, cut at ~maxChars). null if no note/unresolved. */
  noteExcerpt(id: string, maxChars?: number): Promise<string | null>;
  /** Display name of the linked note (basename), or null. */
  noteName(id: string): string | null;
  /** Render markdown with Obsidian's renderer, links working. */
  renderMarkdown(md: string, el: HTMLElement): Promise<void>;
  /** Persist mapState (debounced by the host). */
  saveMapState(): void;
}

export interface FlowRenderer {
  /**
   * (Re)draw everything into `el` (the renderer owns el's children; clear first).
   * Called on first show, after every chart change and after select().
   */
  render(el: HTMLElement, host: FlowHost): void;
  /** Optional: centre a node (map: animate pan to it). Used for jumps from outside, e.g. a link click. */
  reveal?(id: string): void;
  /** Optional: pan only as far as needed so the node is fully visible (no-op when it already is). Used after clicks and keys. */
  ensureVisible?(id: string): void;
  /** Optional: fit the whole chart in view (map only). */
  fit?(): void;
  /** Called when the host is closed or switches mode. Remove listeners on window/document here. */
  destroy?(): void;
}
