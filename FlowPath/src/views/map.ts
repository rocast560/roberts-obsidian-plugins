// Map view: the whole chart on a pan/zoom canvas.
import type { FlowHost, FlowRenderer } from "../host";
import { layoutChart, type Layout, type LayoutEdge, type LayoutNode } from "../layout";
import { childrenOf } from "../model";
import { layoutChoice, nextLayoutChoice, showLayoutMenu } from "../ui";
import { bindNode, colorClass, doneMark, icon, Keys, noteButton, optionsLabel, pathInfo, prepareRoot, releaseRoot } from "./common";

const SVG_NS = "http://www.w3.org/2000/svg";
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const PAD = 40;
let uidCounter = 0;

export class MapRenderer implements FlowRenderer {
  private el?: HTMLElement;
  private host?: FlowHost;
  private viewport?: HTMLElement;
  private world?: HTMLElement;
  private zoomLabel?: HTMLElement;
  private layout?: Layout;
  private ro?: ResizeObserver;
  private pendingInit = false;
  private animTimer?: number;
  private morphTimer?: number;
  private lastKey?: string;
  private keys = new Keys();

  render(el: HTMLElement, host: FlowHost): void {
    this.cleanupObservers();
    this.el = el;
    this.host = host;
    prepareRoot(el, host, "map");
    const st = host.mapState;
    const layout = layoutChart(host.chart, { layout: st.layout, dir: st.dir, collapsed: st.collapsed });
    this.layout = layout;
    const uid = ++uidCounter;

    const viewport = el.createDiv({ cls: "fp-map" });
    const world = viewport.createDiv({ cls: "fp-map-world fp-lay-" + layout.layout + " fp-dens-" + layout.density + " fp-dir-" + layout.dir });
    this.viewport = viewport;
    this.world = world;

    const key = layout.layout + ":" + layout.dir;
    if (this.morphTimer) {
      window.clearTimeout(this.morphTimer);
      this.morphTimer = undefined;
    }
    if (this.lastKey !== undefined && this.lastKey !== key) {
      world.addClass("fp-morph");
      this.morphTimer = window.setTimeout(() => {
        world.removeClass("fp-morph");
        this.morphTimer = undefined;
      }, 300);
    }
    this.lastKey = key;

    const { set: pathSet, path } = pathInfo(host);
    const hlEdges = new Set<string>();
    for (let i = 1; i < path.length; i++) hlEdges.add(path[i - 1] + "\u0000" + path[i]);
    const nextSet = new Set(childrenOf(host.chart, host.current).map((l) => l.node.id));

    // edges
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "fp-map-edges");
    svg.setAttribute("width", String(layout.width + 80));
    svg.setAttribute("height", String(layout.height + 80));
    const defs = document.createElementNS(SVG_NS, "defs");
    defs.appendChild(this.marker(uid, "n", "fp-arrowhead"));
    defs.appendChild(this.marker(uid, "h", "fp-arrowhead fp-arrowhead-hl"));
    svg.appendChild(defs);
    world.appendChild(svg);

    for (const r of layout.rings ?? []) {
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("cx", String(r.cx));
      c.setAttribute("cy", String(r.cy));
      c.setAttribute("r", String(r.r));
      c.setAttribute("class", "fp-ring");
      svg.appendChild(c);
    }

    const isHl = (e: LayoutEdge): boolean => hlEdges.has(e.from + "\u0000" + e.to);
    const rank = (e: LayoutEdge): number => (isHl(e) ? 2 : e.from === host.current ? 1 : 0);
    // plain edges first, then the current node's options, then the highlighted path on top
    const ordered = [...layout.edges].sort((a, b) => rank(a) - rank(b));
    const labels: { e: LayoutEdge; hl: boolean }[] = [];
    for (const e of ordered) {
      const hl = isHl(e);
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", e.d);
      p.setAttribute("class", "fp-edge" + (e.tree ? "" : " fp-edge-cross") + (hl ? " fp-edge-hl" : "") + (e.from === host.current ? " fp-edge-next" : ""));
      if (e.arrow) p.setAttribute("marker-end", `url(#fp-arrow-${hl ? "h" : "n"}-${uid})`);
      svg.appendChild(p);
      if (e.label) labels.push({ e, hl });
    }
    for (const l of labels) {
      const lab = world.createDiv({ cls: "fp-edge-label" + (l.hl ? " fp-edge-label-hl" : ""), text: l.e.label });
      lab.style.left = l.e.mid.x + "px";
      lab.style.top = l.e.mid.y + "px";
      if (l.e.labelAlign === "start") lab.addClass("fp-edge-label-start");
    }

    // nodes
    for (const ln of layout.nodes.values()) this.buildNode(world, host, ln, pathSet, nextSet, layout.density);

    this.buildControls(viewport, host);
    this.attachPanZoom(viewport, host);

    // position
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (Number.isNaN(st.zoom)) {
      if (vw > 0 && vh > 0) this.initialPosition(host, vw, vh);
      else {
        this.pendingInit = true;
        this.applyTransform(1, 0, 0);
        this.ro = new ResizeObserver(() => {
          if (!this.pendingInit || !this.viewport || !this.host) return;
          if (this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0) {
            this.pendingInit = false;
            this.initialPosition(this.host, this.viewport.clientWidth, this.viewport.clientHeight);
            this.ro?.disconnect();
            this.ro = undefined;
          }
        });
        this.ro.observe(viewport);
      }
    } else this.applyTransform(st.zoom, st.panX, st.panY);

    this.keys.bind(el, host, {
      extra: (e, cur) => this.mapKey(e, cur),
    });
  }

  reveal(id: string): void {
    const host = this.host;
    const vp = this.viewport;
    const ln = this.layout?.nodes.get(id);
    if (!host || !vp || !ln || vp.clientWidth === 0) return;
    const st = host.mapState;
    if (Number.isNaN(st.zoom)) return;
    const z = st.zoom;
    this.commit(z, vp.clientWidth / 2 - (ln.x + ln.w / 2) * z, vp.clientHeight / 2 - (ln.y + ln.h / 2) * z, true);
  }

  ensureVisible(id: string): void {
    const host = this.host;
    const vp = this.viewport;
    const ln = this.layout?.nodes.get(id);
    if (!host || !vp || !ln || vp.clientWidth === 0) return;
    const st = host.mapState;
    if (Number.isNaN(st.zoom)) return;
    const z = st.zoom;
    const M = 40;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    const axis = (start: number, size: number, view: number, pan: number): number => {
      const lo = start * z + pan;
      const hi = lo + size * z;
      if (size * z > view - 2 * M) return M - start * z;
      if (lo < M) return pan + (M - lo);
      if (hi > view - M) return pan + (view - M - hi);
      return pan;
    };
    const px = axis(ln.x, ln.w, vw, st.panX);
    const py = axis(ln.y, ln.h, vh, st.panY);
    if (px === st.panX && py === st.panY) return;
    this.commit(z, px, py, true);
  }

  fit(): void {
    const host = this.host;
    const vp = this.viewport;
    const lay = this.layout;
    if (!host || !vp || !lay || vp.clientWidth === 0) return;
    const t = this.fitTransform(lay, vp.clientWidth, vp.clientHeight, 1.2);
    this.commit(t.zoom, t.panX, t.panY, true);
  }

  destroy(): void {
    this.cleanupObservers();
    this.keys.unbind();
    if (this.animTimer) window.clearTimeout(this.animTimer);
    if (this.morphTimer) window.clearTimeout(this.morphTimer);
    releaseRoot(this.el);
    this.el = undefined;
    this.host = undefined;
    this.viewport = undefined;
    this.world = undefined;
  }

  // ---------- internals ----------

  private cleanupObservers(): void {
    this.ro?.disconnect();
    this.ro = undefined;
    this.pendingInit = false;
  }

  private marker(uid: number, kind: string, cls: string): SVGElement {
    const m = document.createElementNS(SVG_NS, "marker");
    m.setAttribute("id", `fp-arrow-${kind}-${uid}`);
    m.setAttribute("viewBox", "0 0 10 10");
    m.setAttribute("refX", "9");
    m.setAttribute("refY", "5");
    m.setAttribute("markerWidth", "9");
    m.setAttribute("markerHeight", "9");
    m.setAttribute("markerUnits", "userSpaceOnUse");
    m.setAttribute("orient", "auto");
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", "M1,1.5 L9,5 L1,8.5 Z");
    p.setAttribute("class", cls);
    m.appendChild(p);
    return m;
  }

  private buildNode(world: HTMLElement, host: FlowHost, ln: LayoutNode, pathSet: Set<string>, nextSet: Set<string>, density: string): void {
    const node = host.chart.nodes[ln.id];
    if (!node) return;
    const card = world.createDiv({ cls: "fp-node" });
    card.dataset.id = ln.id;
    const cc = colorClass(node);
    if (cc) card.addClass(cc);
    if (ln.id === host.current) card.addClass("fp-current");
    else if (pathSet.has(ln.id)) card.addClass("fp-onpath");
    if (ln.id === host.chart.root) card.addClass("fp-node-root");
    if (nextSet.has(ln.id)) card.addClass("fp-next");
    if (node.done) card.addClass("fp-done");
    card.style.left = ln.x + "px";
    card.style.top = ln.y + "px";
    card.style.width = ln.w + "px";
    card.style.height = ln.h + "px";

    const title = card.createDiv({ cls: "fp-node-title", text: node.title });
    if (density === "sm") title.setAttr("aria-label", node.title);
    const meta = card.createDiv({ cls: "fp-node-meta" });
    if (node.done) doneMark(meta);
    if (node.note) noteButton(meta, host, node);
    if (ln.outDegree > 0) meta.createSpan({ cls: "fp-node-count", text: String(ln.outDegree) }).setAttr("aria-label", optionsLabel(ln.outDegree));

    if (ln.outDegree > 0) {
      const collapsed = ln.hiddenKids > 0 || host.mapState.collapsed.has(ln.id);
      const t = card.createEl("button", { cls: "fp-node-toggle fp-toggle-" + ln.toggle + (collapsed ? " is-collapsed" : "") });
      t.setAttr("aria-label", collapsed ? "Expand options" : "Collapse options");
      if (ln.hiddenKids > 0) t.setText("+" + ln.hiddenKids);
      else if (collapsed) icon(t, "plus");
      else icon(t, ln.toggle === "bottom" ? "chevron-down" : ln.toggle === "right" ? "chevron-right" : "chevron-left");
      t.addEventListener("click", (ev) => {
        ev.stopPropagation();
        host.toggleCollapse(ln.id);
      });
      t.addEventListener("dblclick", (ev) => ev.stopPropagation());
      t.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    }
    bindNode(card, host, ln.id);
  }

  private buildControls(viewport: HTMLElement, host: FlowHost): void {
    const bar = viewport.createDiv({ cls: "fp-controls" });
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.addEventListener("dblclick", (e) => e.stopPropagation());
    bar.addEventListener("wheel", (e) => e.stopPropagation());
    const btn = (ic: string, label: string, fn: () => void, text?: string): HTMLElement => {
      const b = bar.createEl("button", { cls: "fp-ctl" });
      b.setAttr("aria-label", label);
      if (text) b.setText(text);
      else icon(b, ic);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };
    btn("minus", "Zoom out", () => this.zoomBy(1 / 1.25));
    if (!host.compact) this.zoomLabel = bar.createSpan({ cls: "fp-zoom-label", text: "100%" });
    else this.zoomLabel = undefined;
    btn("plus", "Zoom in", () => this.zoomBy(1.25));
    btn("maximize", "Fit chart", () => this.fit());
    if (!host.compact) {
      bar.createSpan({ cls: "fp-ctl-sep" });
      btn("crosshair", "Center on current", () => this.centerOn(host.current));
    } else {
      const st = host.mapState;
      const lb = btn(layoutChoice(st.layout, st.dir).icon, "Layout: " + layoutChoice(st.layout, st.dir).label, () => undefined);
      lb.addEventListener("click", (evt) => showLayoutMenu(evt, st, (l, d) => host.setMapLayout(l, d), lb));
    }
    if (host.mapState.collapsed.size > 0) {
      btn("chevrons-down-up", "Expand all", () => {
        host.mapState.collapsed.clear();
        host.saveMapState();
        host.select(host.current);
      }).addClass("fp-ctl-expand");
    }
  }

  private attachPanZoom(vp: HTMLElement, host: FlowHost): void {
    let drag: { id: number; sx: number; sy: number; px: number; py: number; moved: boolean } | null = null;
    vp.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      if ((e.target as HTMLElement).closest(".fp-node, .fp-controls")) return;
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, px: host.mapState.panX, py: host.mapState.panY, moved: false };
      vp.setPointerCapture(e.pointerId);
      vp.addClass("is-panning");
    });
    vp.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx;
      const dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      drag.moved = true;
      this.commit(host.mapState.zoom, drag.px + dx, drag.py + dy, false);
    });
    const end = (e: PointerEvent): void => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      vp.removeClass("is-panning");
    };
    vp.addEventListener("pointerup", end);
    vp.addEventListener("pointercancel", end);
    vp.addEventListener("dblclick", (e) => {
      if ((e.target as HTMLElement).closest(".fp-node, .fp-controls")) return;
      this.fit();
    });

    vp.addEventListener(
      "wheel",
      (e) => {
        if (host.compact && !(e.ctrlKey || e.metaKey)) return; // let the note scroll
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
        const k = Math.exp((-e.deltaY * unit) * (e.ctrlKey ? 0.01 : 0.0018));
        const r = vp.getBoundingClientRect();
        this.zoomAt(host.mapState.zoom * k, e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false },
    );
  }

  private mapKey(e: KeyboardEvent, cur: string): boolean {
    const host = this.host;
    if (!host) return false;
    switch (e.key) {
      case "f":
        this.fit();
        return true;
      case "c":
        this.centerOn(cur);
        return true;
      case "+":
      case "=":
        this.zoomBy(1.25);
        return true;
      case "-":
        this.zoomBy(1 / 1.25);
        return true;
      case "l": {
        const n = nextLayoutChoice(host.mapState.layout, host.mapState.dir);
        host.setMapLayout(n.layout, n.dir);
        return true;
      }
    }
    const dirs: Record<string, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    const u = dirs[e.key];
    if (!u) return false;
    const nodes = this.layout?.nodes;
    const from = nodes?.get(cur);
    if (!nodes || !from) return true;
    const cx = from.x + from.w / 2;
    const cy = from.y + from.h / 2;
    const pick = (tan: number): string | undefined => {
      let best: string | undefined;
      let bestScore = Infinity;
      for (const n of nodes.values()) {
        if (n.id === cur) continue;
        const dx = n.x + n.w / 2 - cx;
        const dy = n.y + n.h / 2 - cy;
        const along = dx * u[0] + dy * u[1];
        const perp = Math.abs(dx * u[1] - dy * u[0]);
        if (along <= 0 || perp > along * tan) continue;
        const score = along + 2 * perp;
        if (score < bestScore) {
          bestScore = score;
          best = n.id;
        }
      }
      return best;
    };
    const target = pick(1.73) ?? pick(11.43);
    if (target) host.select(target);
    return true;
  }

  // ----- transform handling -----

  private applyTransform(z: number, x: number, y: number): void {
    if (this.world) this.world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    if (this.zoomLabel) this.zoomLabel.setText(Math.round(z * 100) + "%");
  }

  private animateTo(z: number, x: number, y: number): void {
    const w = this.world;
    if (!w) return;
    w.addClass("is-animating");
    this.applyTransform(z, x, y);
    if (this.animTimer) window.clearTimeout(this.animTimer);
    this.animTimer = window.setTimeout(() => {
      w.removeClass("is-animating");
      this.animTimer = undefined;
    }, 280);
  }

  /** Writes state, applies it, and asks the host to persist. */
  private commit(z: number, x: number, y: number, animate: boolean): void {
    const host = this.host;
    if (!host) return;
    const st = host.mapState;
    st.zoom = z;
    st.panX = x;
    st.panY = y;
    if (animate) this.animateTo(z, x, y);
    else this.applyTransform(z, x, y);
    host.saveMapState();
  }

  private zoomAt(target: number, cx: number, cy: number, animate = false): void {
    const host = this.host;
    if (!host) return;
    const st = host.mapState;
    const z0 = Number.isNaN(st.zoom) ? 1 : st.zoom;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, target));
    const r = z / z0;
    this.commit(z, cx - (cx - st.panX) * r, cy - (cy - st.panY) * r, animate);
  }

  private zoomBy(f: number): void {
    const vp = this.viewport;
    const host = this.host;
    if (!vp || !host) return;
    this.zoomAt(host.mapState.zoom * f, vp.clientWidth / 2, vp.clientHeight / 2, true);
  }

  private centerOn(id: string): void {
    const host = this.host;
    const vp = this.viewport;
    const ln = this.layout?.nodes.get(id);
    if (!host || !vp || !ln) return;
    const z = Number.isNaN(host.mapState.zoom) ? 1 : host.mapState.zoom;
    this.commit(z, vp.clientWidth / 2 - (ln.x + ln.w / 2) * z, vp.clientHeight / 2 - (ln.y + ln.h / 2) * z, true);
  }

  private fitTransform(lay: Layout, vw: number, vh: number, cap: number): { zoom: number; panX: number; panY: number } {
    const w = Math.max(lay.width, 1);
    const h = Math.max(lay.height, 1);
    const pad = vw < 420 || vh < 260 ? 16 : PAD;
    const z = Math.min(cap, Math.max(MIN_ZOOM, Math.min((vw - pad * 2) / w, (vh - pad * 2) / h)));
    // if even the minimum zoom can't fit it, anchor at the top-left (where the start node is) instead of centring
    const panX = w * z + pad * 2 > vw ? pad : (vw - w * z) / 2;
    const panY = h * z + pad * 2 > vh ? pad : (vh - h * z) / 2;
    return { zoom: z, panX, panY };
  }

  private initialPosition(host: FlowHost, vw: number, vh: number): void {
    const lay = this.layout;
    if (!lay) return;
    const pad = vw < 420 || vh < 260 ? 16 : PAD;
    const fitZ = Math.min(1, (vw - pad * 2) / Math.max(lay.width, 1), (vh - pad * 2) / Math.max(lay.height, 1));
    if (fitZ >= 0.55) {
      const t = this.fitTransform(lay, vw, vh, 1);
      this.commit(t.zoom, t.panX, t.panY, false);
      return;
    }
    const isRoot = host.current === host.chart.root;
    const ln = lay.nodes.get(isRoot ? host.chart.root : host.current) ?? lay.nodes.get(host.chart.root);
    if (!ln) {
      const t = this.fitTransform(lay, vw, vh, 1);
      this.commit(t.zoom, t.panX, t.panY, false);
      return;
    }
    const z = 0.8;
    const cx = ln.x + ln.w / 2;
    const cy = ln.y + ln.h / 2;
    let sx = vw / 2;
    let sy = vh / 2;
    if (isRoot) {
      const tbLike = lay.layout === "tree" || lay.layout === "flow";
      if (tbLike && lay.dir === "TB") sy = 48 + (ln.h * z) / 2;
      else if (tbLike) sx = 48 + (ln.w * z) / 2;
      else if (lay.layout === "indented") {
        sx = 48 + (ln.w * z) / 2;
        sy = 48 + (ln.h * z) / 2;
      }
    }
    this.commit(z, sx - cx * z, sy - cy * z, false);
  }
}
