// Map layouts over the spanning forest. Pure, no DOM: unit-tested in tests/layout.test.ts.
// INTERFACE (LayoutOptions, LayoutNode, LayoutEdge, Layout, layoutChart, isSequenceLabel) is shared
// with src/views/map.ts: don't change it without changing the map renderer.
import { spanningTree } from "./model";
import type { Chart, Direction, MapLayout } from "./types";

export interface LayoutOptions {
  layout: MapLayout;
  /** Used by "tree" and "flow"; the other layouts ignore it. */
  dir: Direction;
  /** Nodes whose options are hidden. */
  collapsed: Set<string>;
}

/** Card size the renderer styles for: lg = 2-line card with meta row, md = smaller card, sm = one-line pill. */
export type Density = "lg" | "md" | "sm";

/** Where the collapse/expand button sits on a card (the side its children leave from). */
export type ToggleSide = "bottom" | "right" | "left";

export interface LayoutNode {
  id: string;
  /** Top-left corner, in world pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
  /** Tree children hidden because this node is collapsed (0 when expanded or a leaf). */
  hiddenKids: number;
  /** Number of options (outgoing edges) regardless of collapse. */
  outDegree: number;
  toggle: ToggleSide;
}

export interface LayoutEdge {
  from: string;
  to: string;
  label?: string;
  /** True when this edge is in the spanning tree; false = cross/back link (drawn dashed). */
  tree: boolean;
  /** Draw an arrowhead at the end of `d`. */
  arrow: boolean;
  /** SVG path data in world pixels, from the exit side of `from` to the entry side of `to`. */
  d: string;
  /** Where the label pill is centred. */
  mid: { x: number; y: number };
  /** "start": the label's left edge (not its centre) sits at mid. */
  labelAlign?: "start";
}

export interface Layout {
  nodes: Map<string, LayoutNode>;
  edges: LayoutEdge[];
  /** Bounding box of all nodes (ring guides may extend past it); every node has x, y >= 0. */
  width: number;
  height: number;
  layout: MapLayout;
  dir: Direction;
  density: Density;
  /** Faint guide circles (radial layout only). */
  rings?: { cx: number; cy: number; r: number }[];
}

/** "next", "next phase", "next step"...: an edge to the following step of a sequence, not a sub-option. */
export function isSequenceLabel(label: string | undefined): boolean {
  return !!label && /^next\b/i.test(label.trim());
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

interface Raw {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
  toggle: ToggleSide;
}
interface Ring { cx: number; cy: number; r: number }
interface Island { root: string; raw: Raw[]; rings: Ring[] }
interface Pt { x: number; y: number }
type Route = (a: LayoutNode, b: LayoutNode, tree: boolean) => { d: string; mid: Pt; labelAlign?: "start" };
type Side = "root" | "r" | "l";

const f = (v: number): string => String(Math.round(v * 10) / 10);
const r1 = (v: number): number => Math.round(v * 10) / 10;
const pt = (p: Pt): Pt => ({ x: r1(p.x), y: r1(p.y) });

/** Cubic bezier from (x1,y1) to (x2,y2) with the given control points, and its t=0.5 point. */
function cubic(x1: number, y1: number, c1: Pt, c2: Pt, x2: number, y2: number): { d: string; mid: Pt } {
  return {
    d: `M ${f(x1)} ${f(y1)} C ${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(x2)} ${f(y2)}`,
    mid: pt({ x: (x1 + 3 * c1.x + 3 * c2.x + x2) / 8, y: (y1 + 3 * c1.y + 3 * c2.y + y2) / 8 }),
  };
}

/** The flow bezier: exits bottom (TB) or right (LR), enters top or left. */
function flowCurve(a: LayoutNode, b: LayoutNode, dir: Direction): { d: string; mid: Pt } {
  const tb = dir === "TB";
  const x1 = tb ? a.x + a.w / 2 : a.x + a.w;
  const y1 = tb ? a.y + a.h : a.y + a.h / 2;
  const x2 = tb ? b.x + b.w / 2 : b.x;
  const y2 = tb ? b.y : b.y + b.h / 2;
  const along = tb ? y2 - y1 : x2 - x1;
  const back = along < 20;
  const k = back ? 70 : Math.max(30, along * 0.5);
  const c1 = tb ? { x: x1, y: y1 + k } : { x: x1 + k, y: y1 };
  const c2 = tb ? { x: x2, y: y2 - k } : { x: x2 - k, y: y2 };
  return cubic(x1, y1, c1, c2, x2, y2);
}

// ----- tidy tree (contour based) -----

interface Sub { off: Map<string, number>; lo: number[]; hi: number[] }
interface Sibs extends Sub { centres: number[] }

function subtree(id: string, kidsOf: (id: string) => string[], size: number, gap: number): Sub {
  const ks = kidsOf(id);
  const half = size / 2;
  if (!ks.length) return { off: new Map([[id, 0]]), lo: [-half], hi: [half] };
  const sib = siblings(ks, kidsOf, size, gap);
  const mid = (sib.centres[0] + sib.centres[sib.centres.length - 1]) / 2;
  const off = new Map<string, number>();
  for (const [k, v] of sib.off) off.set(k, v - mid);
  off.set(id, 0);
  return { off, lo: [-half, ...sib.lo.map((v) => v - mid)], hi: [half, ...sib.hi.map((v) => v - mid)] };
}

/** Places sibling subtrees left to right; first sibling centre at 0. */
function siblings(ids: string[], kidsOf: (id: string) => string[], size: number, gap: number): Sibs {
  const lo: number[] = [];
  const hi: number[] = [];
  const off = new Map<string, number>();
  const centres: number[] = [];
  ids.forEach((id, i) => {
    const sub = subtree(id, kidsOf, size, gap);
    let s = 0;
    if (i > 0) {
      s = -Infinity;
      const n = Math.min(hi.length, sub.lo.length);
      for (let k = 0; k < n; k++) s = Math.max(s, hi[k] - sub.lo[k] + gap);
    }
    for (let k = 0; k < sub.lo.length; k++) {
      if (k < lo.length) {
        lo[k] = Math.min(lo[k], sub.lo[k] + s);
        hi[k] = Math.max(hi[k], sub.hi[k] + s);
      } else {
        lo.push(sub.lo[k] + s);
        hi.push(sub.hi[k] + s);
      }
    }
    for (const [k, v] of sub.off) off.set(k, v + s);
    centres.push(s);
  });
  return { off, lo, hi, centres };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Point where the ray from the rectangle's centre towards (tx,ty) leaves the rectangle. */
function clipToRect(n: LayoutNode, tx: number, ty: number): Pt {
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return { x: cx, y: cy };
  const t = Math.min(
    Math.abs(dx) < 1e-9 ? Infinity : n.w / 2 / Math.abs(dx),
    Math.abs(dy) < 1e-9 ? Infinity : n.h / 2 / Math.abs(dy),
  );
  return { x: cx + dx * t, y: cy + dy * t };
}

// ---------------------------------------------------------------------------

export function layoutChart(c: Chart, opts: LayoutOptions): Layout {
  const { layout, dir, collapsed } = opts;
  const tb = dir === "TB";
  const sp = spanningTree(c);
  const roots = sp.roots.filter((r) => !sp.parent.has(r));
  const kidsOf = (id: string): string[] => (collapsed.has(id) ? [] : sp.kids.get(id) ?? []);

  /** Pre-order walk of one island's visible tree. */
  const walk = (root: string): { order: string[]; depth: Map<string, number> } => {
    const order: string[] = [];
    const depth = new Map<string, number>([[root, 0]]);
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      order.push(id);
      const ks = kidsOf(id);
      for (let i = ks.length - 1; i >= 0; i--) {
        depth.set(ks[i], depth.get(id)! + 1);
        stack.push(ks[i]);
      }
    }
    return { order, depth };
  };

  const side = new Map<string, Side>();
  let islands: Island[] = [];
  let mode: "right" | "below" = "right";
  let islandGap = 80;
  let density: Density = "sm";
  let toggleDefault: ToggleSide = "bottom";
  let route: Route;

  // ----- flow -----
  if (layout === "flow") {
    density = "lg";
    toggleDefault = tb ? "bottom" : "right";
    const nodeW = 210;
    const nodeH = 64;
    const gapAcross = 28;
    const gapAlong = tb ? 70 : 90;
    const sizeAcross = tb ? nodeW : nodeH;
    const sizeAlong = tb ? nodeH : nodeW;
    const visible = new Set<string>();
    const step = sizeAcross + gapAcross;

    interface Block { pos: Map<string, { a: number; row: number }>; minA: number; maxA: number; rows: number }
    const labelOf = (from: string, to: string) => c.edges.find((e) => e.from === from && e.to === to)?.label;

    const block = (id: string, onSpine = false): Block => {
      visible.add(id);
      const kids = kidsOf(id);
      const seqKid = kids.find((k) => isSequenceLabel(labelOf(id, k)));
      const optKids = kids.filter((k) => k !== seqKid);
      const pos = new Map<string, { a: number; row: number }>();

      let cursor = 0;
      let optRows = 0;
      const rs: number[] = [];
      for (const k of optKids) {
        const b = block(k);
        const shift = cursor - b.minA;
        for (const [nid, p] of b.pos) pos.set(nid, { a: p.a + shift, row: p.row + 1 });
        rs.push(b.pos.get(k)!.a + shift);
        cursor += b.maxA - b.minA + step;
        optRows = Math.max(optRows, b.rows);
      }

      let selfA: number;
      if (seqKid || (onSpine && optKids.length)) {
        selfA = 0;
        if (optKids.length) for (const p of pos.values()) p.a += step;
        const rowOff = 1 + optRows;
        let rows = rowOff;
        if (seqKid) {
          const s = block(seqKid, true);
          const shift = selfA - s.pos.get(seqKid)!.a;
          for (const [nid, p] of s.pos) pos.set(nid, { a: p.a + shift, row: p.row + rowOff });
          rows = rowOff + s.rows;
        }
        pos.set(id, { a: selfA, row: 0 });
        let minA = Infinity, maxA = -Infinity;
        for (const p of pos.values()) { minA = Math.min(minA, p.a); maxA = Math.max(maxA, p.a); }
        return { pos, minA, maxA, rows };
      }

      selfA = rs.length ? (rs[0] + rs[rs.length - 1]) / 2 : 0;
      pos.set(id, { a: selfA, row: 0 });
      let minA = Infinity, maxA = -Infinity;
      for (const p of pos.values()) { minA = Math.min(minA, p.a); maxA = Math.max(maxA, p.a); }
      return { pos, minA, maxA, rows: 1 + optRows };
    };

    const raw: Raw[] = [];
    let cursor = 0;
    for (const r of roots) {
      if (visible.has(r)) continue;
      const b = block(r);
      const shift = cursor - b.minA;
      for (const [nid, p] of b.pos) {
        const a = p.a + shift;
        const l = p.row * (sizeAlong + gapAlong);
        raw.push({ id: nid, x: tb ? a : l, y: tb ? l : a, w: nodeW, h: nodeH, depth: p.row, toggle: toggleDefault });
      }
      cursor += b.maxA - b.minA + step + gapAcross * 2;
    }
    islands = [{ root: roots[0], raw, rings: [] }];
    route = (a, b) => flowCurve(a, b, dir);
  }

  // ----- tree -----
  else if (layout === "tree") {
    const w = tb ? 180 : 200;
    const h = tb ? 60 : 38; // TB: room for a two-line title plus the meta row
    const sibGap = tb ? 20 : 12;
    const levelGap = tb ? 64 : 72;
    density = tb ? "md" : "sm";
    toggleDefault = tb ? "bottom" : "right";
    mode = tb ? "right" : "below";
    islandGap = tb ? 80 : 60;
    const across = tb ? w : h;
    const along = tb ? h : w;
    for (const root of roots) {
      const { order, depth } = walk(root);
      const sub = subtree(root, kidsOf, across, sibGap);
      const raw: Raw[] = order.map((id) => {
        const a = sub.off.get(id)!;
        const l = depth.get(id)! * (along + levelGap);
        return {
          id,
          x: tb ? a - w / 2 : l,
          y: tb ? l : a - h / 2,
          w, h,
          depth: depth.get(id)!,
          toggle: toggleDefault,
        };
      });
      islands.push({ root, raw, rings: [] });
    }
    route = (a, b, tree) => {
      if (!tree) return flowCurve(a, b, dir);
      if (tb) {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y;
        const midY = y1 + levelGap / 2;
        const mid = pt({ x: x2, y: (midY + y2) / 2 });
        const dx = x2 - x1;
        if (Math.abs(dx) < 1) return { d: `M ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)}`, mid };
        const r = Math.min(8, Math.abs(dx) / 2, levelGap / 4);
        const s = dx > 0 ? 1 : -1;
        return {
          d: `M ${f(x1)} ${f(y1)} V ${f(midY - r)} Q ${f(x1)} ${f(midY)} ${f(x1 + s * r)} ${f(midY)} H ${f(x2 - s * r)} Q ${f(x2)} ${f(midY)} ${f(x2)} ${f(midY + r)} V ${f(y2)}`,
          mid,
        };
      }
      const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2;
      const midX = x1 + levelGap / 2;
      // label sits like a tab on the child's top edge (the short last segment has no room for it)
      const mid = pt({ x: b.x + 10, y: b.y });
      const labelAlign = "start" as const;
      const dy = y2 - y1;
      if (Math.abs(dy) < 1) return { d: `M ${f(x1)} ${f(y1)} L ${f(x2)} ${f(y2)}`, mid, labelAlign };
      const r = Math.min(8, Math.abs(dy) / 2, levelGap / 4);
      const s = dy > 0 ? 1 : -1;
      return {
        d: `M ${f(x1)} ${f(y1)} H ${f(midX - r)} Q ${f(midX)} ${f(y1)} ${f(midX)} ${f(y1 + s * r)} V ${f(y2 - s * r)} Q ${f(midX)} ${f(y2)} ${f(midX + r)} ${f(y2)} H ${f(x2)}`,
        mid,
        labelAlign,
      };
    };
  }

  // ----- indented -----
  else if (layout === "indented") {
    density = "sm";
    toggleDefault = "right";
    mode = "below";
    islandGap = 60;
    for (const root of roots) {
      const { order, depth } = walk(root);
      const raw: Raw[] = order.map((id, row) => ({
        id, x: depth.get(id)! * 32, y: row * 42, w: 260, h: 34, depth: depth.get(id)!, toggle: "right",
      }));
      islands.push({ root, raw, rings: [] });
    }
    route = (a, b, tree) => {
      if (tree) {
        const tx = a.x + 16;
        const py = a.y + a.h;
        const cy = b.y + b.h / 2;
        const r = 6;
        return {
          d: `M ${f(tx)} ${f(py)} V ${f(cy - r)} Q ${f(tx)} ${f(cy)} ${f(tx + r)} ${f(cy)} H ${f(b.x)}`,
          // label just right of the child's row
          mid: pt({ x: b.x + b.w + 10, y: cy }),
          labelAlign: "start",
        };
      }
      const sx = a.x + a.w, sy = a.y + a.h / 2, tx = b.x + b.w, ty = b.y + b.h / 2;
      const bb = clamp(Math.abs(ty - sy) * 0.35, 30, 140);
      return cubic(sx, sy, { x: sx + bb, y: sy }, { x: tx + bb, y: ty }, tx, ty);
    };
  }

  // ----- mindmap -----
  else if (layout === "mindmap") {
    const w = 180, h = 40, sibGap = 12, levelGap = 64;
    density = "sm";
    mode = "below";
    islandGap = 60;
    for (const root of roots) {
      const raw: Raw[] = [{ id: root, x: -w / 2, y: -h / 2, w, h, depth: 0, toggle: "bottom" }];
      side.set(root, "root");
      const top = kidsOf(root);
      const leaves = new Map<string, number>();
      const countLeaves = (id: string): number => {
        const ks = kidsOf(id);
        const n = ks.length ? ks.reduce((s, k) => s + countLeaves(k), 0) : 1;
        leaves.set(id, n);
        return n;
      };
      let total = 0;
      for (const k of top) total += countLeaves(k);
      // Split the children, in order, at the point that balances leaf counts best while keeping
      // both sides non-empty (a playbook's start step often has a few leaf options plus one heavy
      // "next phase" child; a greedy half-split would put everything on the right).
      let cut = top.length; // right = top[0..cut), left = the rest
      if (top.length >= 2) {
        let best = Infinity;
        let cum = 0;
        for (let k = 1; k < top.length; k++) {
          cum += leaves.get(top[k - 1])!;
          const diff = Math.abs(total - 2 * cum);
          if (diff < best) { best = diff; cut = k; }
        }
      }
      const right = top.slice(0, cut);
      const left = top.slice(cut);
      const place = (group: string[], sgn: 1 | -1) => {
        if (!group.length) return;
        const sib = siblings(group, kidsOf, h, sibGap);
        const mid = (sib.centres[0] + sib.centres[sib.centres.length - 1]) / 2;
        const stack: [string, number][] = group.map((g) => [g, 1]);
        const s: Side = sgn === 1 ? "r" : "l";
        while (stack.length) {
          const [id, d] = stack.pop()!;
          side.set(id, s);
          const cy = sib.off.get(id)! - mid;
          const near = w / 2 + levelGap + (d - 1) * (w + levelGap); // distance from root centre to near edge
          raw.push({
            id,
            x: sgn === 1 ? near : -near - w,
            y: cy - h / 2,
            w, h,
            depth: d,
            toggle: sgn === 1 ? "right" : "left",
          });
          for (const k of kidsOf(id)) stack.push([k, d + 1]);
        }
      };
      place(right, 1);
      place(left, -1);
      islands.push({ root, raw, rings: [] });
    }
    route = (a, b, tree) => {
      const acx = a.x + a.w / 2, bcx = b.x + b.w / 2;
      let sgn: 1 | -1;
      let k: number;
      if (tree) {
        const sd = side.get(a.id) === "root" ? side.get(b.id) : side.get(a.id);
        sgn = sd === "l" ? -1 : 1;
        const x1 = sgn === 1 ? a.x + a.w : a.x;
        const x2 = sgn === 1 ? b.x : b.x + b.w;
        k = (x2 - x1) / 2;
        const y1 = a.y + a.h / 2, y2 = b.y + b.h / 2;
        return cubic(x1, y1, { x: x1 + k, y: y1 }, { x: x2 - k, y: y2 }, x2, y2);
      }
      const dx = bcx - acx;
      sgn = dx >= 0 ? 1 : -1;
      k = Math.max(40, Math.abs(dx) / 2) * sgn;
      const x1 = sgn === 1 ? a.x + a.w : a.x;
      const x2 = sgn === 1 ? b.x : b.x + b.w;
      const y1 = a.y + a.h / 2, y2 = b.y + b.h / 2;
      return cubic(x1, y1, { x: x1 + k, y: y1 }, { x: x2 - k, y: y2 }, x2, y2);
    };
  }

  // ----- radial -----
  else {
    const w = 150, h = 36;
    density = "sm";
    mode = "right";
    islandGap = 80;
    for (const root of roots) {
      const { order, depth } = walk(root);
      // Angles come from a tidy tree's breadth positions wrapped around the circle, so a deep
      // branch can sit behind shallow leaf siblings (staircase playbooks stay compact) instead of
      // every leaf getting an equal slice.
      const UNIT = 1, GAP = 0.35;
      const sub = subtree(root, kidsOf, UNIT, GAP);
      let minP = Infinity, maxP = -Infinity;
      for (const id of order) { const p = sub.off.get(id)!; minP = Math.min(minP, p); maxP = Math.max(maxP, p); }
      const span = maxP - minP + UNIT + GAP; // one extra separation so the two ends don't meet
      const angle = (id: string) => -Math.PI / 2 + (2 * Math.PI * (sub.off.get(id)! - minP + (UNIT + GAP) / 2)) / span;
      const maxDepth = Math.max(...depth.values());
      const byDepth: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
      for (const id of order) byDepth[depth.get(id)!].push(id);
      const radius: number[] = [0];
      for (let d = 1; d <= maxDepth; d++) {
        const angs = byDepth[d].map(angle).sort((p, q) => p - q);
        let need = 0;
        if (angs.length > 1) {
          let minGap = 2 * Math.PI - (angs[angs.length - 1] - angs[0]);
          for (let i = 1; i < angs.length; i++) minGap = Math.min(minGap, angs[i] - angs[i - 1]);
          need = 165 / (2 * Math.sin(Math.min(minGap, Math.PI) / 2));
        }
        radius.push(Math.max(d * 190, radius[d - 1] + 170, need));
      }
      const raw: Raw[] = order.map((id) => {
        const d = depth.get(id)!;
        const th = angle(id);
        const cx = d === 0 ? 0 : radius[d] * Math.cos(th);
        const cy = d === 0 ? 0 : radius[d] * Math.sin(th);
        return { id, x: cx - w / 2, y: cy - h / 2, w, h, depth: d, toggle: "bottom" };
      });
      const rings: Ring[] = [];
      for (let d = 1; d <= maxDepth; d++) rings.push({ cx: 0, cy: 0, r: radius[d] });
      islands.push({ root, raw, rings });
    }
    // route is built after nodes exist (needs island root centres)
    route = () => ({ d: "", mid: { x: 0, y: 0 } });
  }

  // ----- place islands, normalise -----
  const finalRaw: Raw[] = [];
  const finalRings: Ring[] = [];
  const islandOf = new Map<string, string>();
  let cur = 0;
  for (const isl of islands) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of isl.raw) {
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h);
    }
    // ring guides are decoration: they don't count toward the bounds, so Fit frames the nodes
    const dx = (mode === "right" ? cur : 0) - minX;
    const dy = (mode === "below" ? cur : 0) - minY;
    cur = (mode === "right" ? maxX + dx : maxY + dy) + islandGap;
    for (const n of isl.raw) {
      finalRaw.push({ ...n, x: n.x + dx, y: n.y + dy });
      islandOf.set(n.id, isl.root);
    }
    for (const r of isl.rings) finalRings.push({ cx: r.cx + dx, cy: r.cy + dy, r: r.r });
  }

  const outDeg = new Map<string, number>();
  for (const e of c.edges) outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + 1);
  const nodes = new Map<string, LayoutNode>();
  let width = 0;
  let height = 0;
  for (const n of finalRaw) {
    nodes.set(n.id, {
      id: n.id,
      x: r1(n.x),
      y: r1(n.y),
      w: n.w,
      h: n.h,
      depth: n.depth,
      hiddenKids: collapsed.has(n.id) ? (sp.kids.get(n.id) ?? []).length : 0,
      outDegree: outDeg.get(n.id) ?? 0,
      toggle: n.toggle,
    });
    width = Math.max(width, r1(n.x) + n.w);
    height = Math.max(height, r1(n.y) + n.h);
  }

  if (layout === "radial") {
    route = (a, b, tree) => {
      const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
      const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      const p = clipToRect(a, bc.x, bc.y);
      const q = clipToRect(b, ac.x, ac.y);
      if (tree) {
        return {
          d: `M ${f(p.x)} ${f(p.y)} L ${f(q.x)} ${f(q.y)}`,
          mid: pt({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }),
        };
      }
      const rn = nodes.get(islandOf.get(a.id)!)!;
      const rc = { x: rn.x + rn.w / 2, y: rn.y + rn.h / 2 };
      const m = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
      const ctl = { x: m.x + (rc.x - m.x) * 0.25, y: m.y + (rc.y - m.y) * 0.25 };
      return {
        d: `M ${f(p.x)} ${f(p.y)} Q ${f(ctl.x)} ${f(ctl.y)} ${f(q.x)} ${f(q.y)}`,
        mid: pt({ x: 0.25 * p.x + 0.5 * ctl.x + 0.25 * q.x, y: 0.25 * p.y + 0.5 * ctl.y + 0.25 * q.y }),
      };
    };
  }

  const edges: LayoutEdge[] = [];
  for (const e of c.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b || collapsed.has(e.from)) continue;
    const tree = sp.parent.get(e.to) === e.from;
    const { d, mid, labelAlign } = route(a, b, tree);
    const edge: LayoutEdge = { from: e.from, to: e.to, label: e.label, tree, arrow: layout === "flow" ? true : !tree, d, mid };
    if (labelAlign) edge.labelAlign = labelAlign;
    edges.push(edge);
  }

  const out: Layout = {
    nodes,
    edges,
    width: r1(width),
    height: r1(height),
    layout,
    dir,
    density,
  };
  if (layout === "radial") {
    out.rings = finalRings.map((r) => ({ cx: r1(r.cx), cy: r1(r.cy), r: r1(r.r) }));
  }
  return out;
}
