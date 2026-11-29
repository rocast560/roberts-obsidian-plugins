// Small shared UI bits: view-mode switcher, map layout choices and clipboard.
import { Menu, setIcon } from "obsidian";
import type { Direction, MapLayout, ViewMode } from "./types";
import { VIEW_MODES } from "./types";
import { layoutIcon } from "./icons";

export interface LayoutChoice {
  layout: MapLayout;
  dir: Direction;
  label: string;
  /** One line for menus and settings. */
  hint: string;
  icon: string;
}

/** Every arrangement the map offers, in menu order. "l" in the map cycles through them. */
export const LAYOUT_CHOICES: LayoutChoice[] = (
  [
    ["tree", "TB", "Tree", "Top-down, each step above its options"],
    ["tree", "LR", "Tree, sideways", "Left to right"],
    ["indented", "TB", "Indented", "One row per step, like a file explorer"],
    ["mindmap", "TB", "Mind map", "Start in the middle, branches to both sides"],
    ["radial", "TB", "Radial", "Start in the centre, one ring per level"],
    ["flow", "TB", "Flow", "Next-phase steps down a spine, options beside them"],
    ["flow", "LR", "Flow, sideways", "Next-phase steps left to right"],
  ] as [MapLayout, Direction, string, string][]
).map(([layout, dir, label, hint]) => ({ layout, dir, label, hint, icon: layoutIcon(layout, dir) }));

/** The choice that matches a map state (direction only matters for tree and flow). */
export function layoutChoice(layout: MapLayout, dir: Direction): LayoutChoice {
  const usesDir = layout === "tree" || layout === "flow";
  return LAYOUT_CHOICES.find((c) => c.layout === layout && (!usesDir || c.dir === dir)) ?? LAYOUT_CHOICES[0];
}

/** The choice after the current one, wrapping around. */
export function nextLayoutChoice(layout: MapLayout, dir: Direction): LayoutChoice {
  const i = LAYOUT_CHOICES.indexOf(layoutChoice(layout, dir));
  return LAYOUT_CHOICES[(i + 1) % LAYOUT_CHOICES.length];
}

/** Adds one checked item per layout to `menu` (used by the toolbar picker, map controls and chart menu). */
export function addLayoutItems(menu: Menu, cur: { layout: MapLayout; dir: Direction }, pick: (layout: MapLayout, dir: Direction) => void): void {
  const active = layoutChoice(cur.layout, cur.dir);
  for (const c of LAYOUT_CHOICES) {
    menu.addItem((i) => i.setTitle(c.label).setIcon(c.icon).setChecked(c === active).onClick(() => pick(c.layout, c.dir)));
  }
}

/** Pops the layout menu under `anchor` (or at the mouse). */
export function showLayoutMenu(evt: MouseEvent, cur: { layout: MapLayout; dir: Direction }, pick: (layout: MapLayout, dir: Direction) => void, anchor?: HTMLElement): void {
  const menu = new Menu();
  addLayoutItems(menu, cur, pick);
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, anchor.doc);
  } else menu.showAtMouseEvent(evt);
}

export const MODE_ICONS: Record<ViewMode, string> = {
  map: "workflow",
  focus: "crosshair",
  outline: "list-tree",
  columns: "columns-3",
};

export const MODE_LABELS: Record<ViewMode, string> = {
  map: "Map",
  focus: "Focus",
  outline: "Outline",
  columns: "Columns",
};

export interface ModeSwitcher {
  el: HTMLElement;
  set(mode: ViewMode): void;
}

export function modeSwitcher(parent: HTMLElement, current: ViewMode, onPick: (m: ViewMode) => void, withLabels: boolean): ModeSwitcher {
  const el = parent.createDiv({ cls: "fp-segmented" + (withLabels ? " fp-segmented-labels" : "") });
  const buttons = new Map<ViewMode, HTMLElement>();
  VIEW_MODES.forEach((m, i) => {
    const b = el.createEl("button", { cls: "fp-seg-btn", attr: { "aria-label": `${MODE_LABELS[m]} view (Alt+${i + 1})`, type: "button" } });
    setIcon(b.createSpan({ cls: "fp-seg-icon" }), MODE_ICONS[m]);
    if (withLabels) b.createSpan({ cls: "fp-seg-label", text: MODE_LABELS[m] });
    b.addEventListener("click", () => onPick(m));
    buttons.set(m, b);
  });
  const set = (mode: ViewMode) => {
    for (const [m, b] of buttons) b.toggleClass("is-active", m === mode);
  };
  set(current);
  return { el, set };
}

export async function copyText(el: HTMLElement, text: string): Promise<void> {
  try {
    await el.win.navigator.clipboard.writeText(text);
  } catch {
    await navigator.clipboard.writeText(text);
  }
}
