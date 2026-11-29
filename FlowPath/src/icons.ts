// FlowPath's own icons, so a chart tab doesn't look like Obsidian's graph view (lucide "git-fork").
// addIcon() takes the inner SVG for a 0 0 100 100 viewBox.
import { addIcon } from "obsidian";
import type { Direction, MapLayout } from "./types";

/** Tab, ribbon and menu icon. Same idea as logo.svg: a start step forks into two options; the path taken is solid. */
export const FLOWPATH_ICON = "flowpath";

const g = (body: string, transform = ""): string =>
  `<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"${transform ? ` transform="${transform}"` : ""}>${body}</g>`;

// x and y swapped: turns a top-down drawing into a left-to-right one.
const TRANSPOSE = "matrix(0 1 1 0 0 0)";

const FLOWPATH_BODY =
  '<rect x="31" y="9" width="38" height="24" rx="8"/>' +
  '<path d="M50 33v7a8 8 0 0 1-8 8H31a8 8 0 0 0-8 8v7"/>' +
  '<g opacity="0.45"><path d="M50 40a8 8 0 0 0 8 8h11a8 8 0 0 1 8 8v7"/><rect x="58" y="63" width="38" height="24" rx="8"/></g>' +
  '<rect x="4" y="63" width="38" height="24" rx="8" fill="currentColor"/>';

const TREE_BODY =
  '<rect x="35" y="12" width="30" height="20" rx="6"/>' +
  '<path d="M50 32v10M20 58v-8a8 8 0 0 1 8-8h44a8 8 0 0 1 8 8v8M50 42v16"/>' +
  '<rect x="5" y="58" width="30" height="20" rx="6"/><rect x="35" y="58" width="30" height="20" rx="6"/><rect x="65" y="58" width="30" height="20" rx="6"/>';

const INDENTED_BODY =
  '<rect x="8" y="10" width="44" height="20" rx="6"/>' +
  '<path d="M20 30v42h12M20 50h12"/>' +
  '<rect x="32" y="40" width="60" height="20" rx="6"/><rect x="32" y="62" width="60" height="20" rx="6"/>';

const MINDMAP_BODY =
  '<rect x="33" y="40" width="34" height="20" rx="6"/>' +
  '<path d="M67 50c10 0 8-24 18-24h8M67 50c10 0 8 24 18 24h8M33 50c-10 0-8-24-18-24H7M33 50c-10 0-8 24-18 24H7"/>';

const RADIAL_BODY =
  '<circle cx="50" cy="50" r="11"/>' +
  '<circle cx="50" cy="50" r="36" opacity="0.4" stroke-dasharray="3 11"/>' +
  '<circle cx="50" cy="14" r="7"/><circle cx="81" cy="68" r="7"/><circle cx="19" cy="68" r="7"/>' +
  '<path d="M50 39V21M59.5 55.5l15.6 9M40.5 55.5l-15.6 9"/>';

const FLOW_BODY =
  '<rect x="8" y="8" width="30" height="20" rx="6"/><rect x="8" y="40" width="30" height="20" rx="6"/><rect x="8" y="72" width="30" height="20" rx="6"/>' +
  '<path d="M23 28v12M23 60v12"/>' +
  '<g opacity="0.55"><path d="M38 18h10M38 50h10"/><rect x="50" y="8" width="42" height="20" rx="6"/><rect x="50" y="40" width="42" height="20" rx="6"/></g>';

const ICONS: Record<string, string> = {
  [FLOWPATH_ICON]: g(FLOWPATH_BODY, "translate(0 2)"),
  "fp-layout-tree": g(TREE_BODY, "translate(0 5)"),
  "fp-layout-tree-lr": g(TREE_BODY, `${TRANSPOSE} translate(0 5)`),
  "fp-layout-indented": g(INDENTED_BODY, "translate(0 4)"),
  "fp-layout-mindmap": g(MINDMAP_BODY),
  "fp-layout-radial": g(RADIAL_BODY),
  "fp-layout-flow": g(FLOW_BODY),
  "fp-layout-flow-lr": g(FLOW_BODY, TRANSPOSE),
};

export function registerIcons(): void {
  for (const [id, svg] of Object.entries(ICONS)) addIcon(id, svg);
}

/** Icon id for a map layout (direction matters for tree and flow). */
export function layoutIcon(layout: MapLayout, dir: Direction): string {
  if (layout === "tree" || layout === "flow") return `fp-layout-${layout}${dir === "LR" ? "-lr" : ""}`;
  return `fp-layout-${layout}`;
}

/** The FlowPath glyph as a CSS mask image (node-link chips in notes). Keep in sync with FLOWPATH_BODY. */
export const FLOWPATH_GLYPH_SVG = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'>${g(FLOWPATH_BODY, "translate(0 2)").replace(/currentColor/g, "black").replace(/"/g, "'")}</svg>`;
