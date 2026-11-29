import { describe, expect, it } from "vitest";
import { layoutChart } from "../src/layout";
import type { Layout } from "../src/layout";
import { spanningTree } from "../src/model";
import type { Chart, Direction, MapLayout } from "../src/types";

const LAYOUTS: MapLayout[] = ["flow", "tree", "indented", "mindmap", "radial"];
const DIRS: Direction[] = ["TB", "LR"];

function mk(root: string, ids: string[], edges: [string, string, string?][]): Chart {
  const nodes: Chart["nodes"] = {};
  for (const id of ids) nodes[id] = { id, title: id };
  return {
    version: 1,
    id: "c",
    title: "t",
    root,
    nodes,
    edges: edges.map(([from, to, label]) => (label ? { from, to, label } : { from, to })),
  };
}

function staircase(): Chart {
  const ids: string[] = [];
  const edges: [string, string, string?][] = [];
  const add = (id: string) => { ids.push(id); return id; };
  for (let i = 0; i <= 6; i++) add("S" + i);
  for (let i = 0; i <= 6; i++) {
    for (let j = 0; j < 5; j++) {
      const l = add(`L${i}_${j}`);
      edges.push(["S" + i, l, "opt " + j]);
    }
    if (i === 3) {
      add("B");
      edges.push(["S3", "B", "branch"]);
      for (let k = 0; k < 3; k++) {
        add("B" + k);
        edges.push(["B", "B" + k]);
        for (let m = 0; m < 2; m++) {
          add(`B${k}_${m}`);
          edges.push(["B" + k, `B${k}_${m}`]);
        }
      }
    }
    if (i < 6) edges.push(["S" + i, "S" + (i + 1), "next phase"]);
  }
  edges.push(["S5", "S1", "retry"]); // back edge to an ancestor
  edges.push(["L0_0", "S3"]); // second parent
  edges.push(["L2_1", "L4_2"]);
  add("I0"); add("I1"); add("I2");
  edges.push(["I0", "I1"], ["I0", "I2"]);
  return mk("S0", ids, edges);
}

function bushy(): Chart {
  const ids = ["r"];
  const edges: [string, string, string?][] = [];
  let n = 0;
  const grow = (p: string, d: number) => {
    if (d === 0) return;
    for (let i = 0; i < 3; i++) {
      const id = "n" + n++;
      ids.push(id);
      edges.push([p, id]);
      grow(id, d - 1);
    }
  };
  grow("r", 3);
  edges.push(["n5", "n0"], ["n20", "r"]);
  return mk("r", ids, edges);
}

function single(): Chart {
  return mk("a", ["a"], []);
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomCharts(): { c: Chart; collapsed: Set<string> }[] {
  const out: { c: Chart; collapsed: Set<string> }[] = [];
  for (let t = 0; t < 40; t++) {
    const rnd = lcg(1000 + t * 7919);
    const n = 1 + Math.floor(rnd() * 60);
    const ids = Array.from({ length: n }, (_, i) => "n" + i);
    const edges: [string, string, string?][] = [];
    const seen = new Set<string>();
    const push = (a: string, b: string, label?: string) => {
      if (a === b || seen.has(a + ">" + b)) return;
      seen.add(a + ">" + b);
      edges.push([a, b, label]);
    };
    for (let i = 1; i < n; i++) {
      if (rnd() < 0.92) push(ids[Math.floor(rnd() * i)], ids[i], rnd() < 0.2 ? "next step" : undefined);
    }
    const extra = Math.floor(rnd() * 6);
    for (let k = 0; k < extra; k++) push(ids[Math.floor(rnd() * n)], ids[Math.floor(rnd() * n)]);
    const collapsed = new Set<string>();
    for (const id of ids) if (rnd() < 0.2) collapsed.add(id);
    out.push({ c: mk("n0", ids, edges), collapsed });
  }
  return out;
}

const fixtures: { name: string; c: Chart; collapsed: Set<string> }[] = [
  { name: "staircase", c: staircase(), collapsed: new Set() },
  { name: "staircase collapsed", c: staircase(), collapsed: new Set(["S2", "B1"]) },
  { name: "bushy", c: bushy(), collapsed: new Set() },
  { name: "bushy collapsed", c: bushy(), collapsed: new Set(["n1", "n13"]) },
  { name: "single", c: single(), collapsed: new Set() },
  ...randomCharts().map((r, i) => ({ name: "random " + i, ...r })),
];

/** Visible ids by walking the spanning forest, skipping below collapsed nodes. */
function visibleIds(c: Chart, collapsed: Set<string>): Set<string> {
  const sp = spanningTree(c);
  const vis = new Set<string>();
  const go = (id: string) => {
    vis.add(id);
    if (collapsed.has(id)) return;
    for (const k of sp.kids.get(id) ?? []) go(k);
  };
  for (const r of sp.roots) if (!sp.parent.has(r)) go(r);
  return vis;
}

function overlaps(l: Layout): string[] {
  const ns = [...l.nodes.values()];
  const bad: string[] = [];
  const tol = 0.5;
  for (let i = 0; i < ns.length; i++)
    for (let j = i + 1; j < ns.length; j++) {
      const p = ns[i], q = ns[j];
      if (p.x + tol < q.x + q.w && q.x + tol < p.x + p.w && p.y + tol < q.y + q.h && q.y + tol < p.y + p.h)
        bad.push(p.id + "/" + q.id);
    }
  return bad;
}

const snap = (l: Layout) => JSON.stringify({ n: [...l.nodes.entries()], e: l.edges, w: l.width, h: l.height, r: l.rings });

describe("layout: invariants for every engine", () => {
  for (const layout of LAYOUTS)
    for (const dir of DIRS)
      for (const fx of fixtures) {
        it(`${layout} ${dir} ${fx.name}`, () => {
          const l = layoutChart(fx.c, { layout, dir, collapsed: fx.collapsed });
          const sp = spanningTree(fx.c);
          const vis = visibleIds(fx.c, fx.collapsed);
          expect(new Set(l.nodes.keys())).toEqual(vis);
          expect(l.layout).toBe(layout);
          expect(l.dir).toBe(dir);

          let maxR = 0, maxB = 0;
          for (const n of l.nodes.values()) {
            for (const v of [n.x, n.y, n.w, n.h]) expect(Number.isFinite(v)).toBe(true);
            expect(n.x).toBeGreaterThanOrEqual(-0.01);
            expect(n.y).toBeGreaterThanOrEqual(-0.01);
            maxR = Math.max(maxR, n.x + n.w);
            maxB = Math.max(maxB, n.y + n.h);
            const kids = sp.kids.get(n.id) ?? [];
            expect(n.hiddenKids).toBe(fx.collapsed.has(n.id) ? kids.length : 0);
            expect(n.outDegree).toBe(fx.c.edges.filter((e) => e.from === n.id).length);
          }
          expect(l.width).toBeGreaterThanOrEqual(maxR - 0.01);
          expect(l.height).toBeGreaterThanOrEqual(maxB - 0.01);
          expect(overlaps(l)).toEqual([]);

          const expectedEdges = fx.c.edges.filter((e) => vis.has(e.from) && vis.has(e.to) && !fx.collapsed.has(e.from));
          expect(l.edges.length).toBe(expectedEdges.length);
          for (const e of l.edges) {
            expect(e.d.startsWith("M")).toBe(true);
            expect(e.d).not.toMatch(/NaN|Infinity/);
            expect(Number.isFinite(e.mid.x) && Number.isFinite(e.mid.y)).toBe(true);
            expect(e.tree).toBe(sp.parent.get(e.to) === e.from);
            expect(e.arrow).toBe(layout === "flow" ? true : !e.tree);
          }
          // ring guides are centred on an island's start node; they may reach past the node bounds
          for (const r of l.rings ?? []) {
            expect(Number.isFinite(r.cx) && Number.isFinite(r.cy) && r.r > 0).toBe(true);
            expect([...l.nodes.values()].some((n) => Math.abs(n.x + n.w / 2 - r.cx) < 0.2 && Math.abs(n.y + n.h / 2 - r.cy) < 0.2)).toBe(true);
          }
          expect(snap(layoutChart(fx.c, { layout, dir, collapsed: fx.collapsed }))).toBe(snap(l));
        });
      }
});

describe("layout: collapse", () => {
  it("hides descendants of a collapsed node", () => {
    const c = bushy();
    const l = layoutChart(c, { layout: "tree", dir: "TB", collapsed: new Set(["n0"]) });
    expect(l.nodes.get("n0")!.hiddenKids).toBe(3);
    for (const id of ["n1", "n2", "n3", "n4"]) expect(l.nodes.has(id)).toBe(false);
    expect(l.edges.some((e) => e.from === "n0")).toBe(false);
  });
});

describe("layout: tree", () => {
  for (const dir of DIRS)
    for (const fx of fixtures) {
      it(`${dir} ${fx.name}`, () => {
        const l = layoutChart(fx.c, { layout: "tree", dir, collapsed: fx.collapsed });
        const sp = spanningTree(fx.c);
        const cx = (id: string) => l.nodes.get(id)!.x + l.nodes.get(id)!.w / 2;
        const cy = (id: string) => l.nodes.get(id)!.y + l.nodes.get(id)!.h / 2;
        for (const n of l.nodes.values()) {
          const ks = fx.collapsed.has(n.id) ? [] : sp.kids.get(n.id) ?? [];
          for (const k of ks) {
            const kn = l.nodes.get(k)!;
            if (dir === "TB") expect(n.y).toBeLessThan(kn.y);
            else expect(n.x).toBeLessThan(kn.x);
          }
          if (ks.length) {
            const f = (id: string) => (dir === "TB" ? cx(id) : cy(id));
            const lo = Math.min(f(ks[0]), f(ks[ks.length - 1]));
            const hi = Math.max(f(ks[0]), f(ks[ks.length - 1]));
            expect(f(n.id)).toBeGreaterThanOrEqual(lo - 0.15);
            expect(f(n.id)).toBeLessThanOrEqual(hi + 0.15);
          }
        }
        expect(l.density).toBe(dir === "TB" ? "md" : "sm");
      });
    }

  it("deep subtree slides under shallow siblings", () => {
    const l = layoutChart(staircase(), { layout: "tree", dir: "TB", collapsed: new Set() });
    // all leaf options of S0 and S0's next step share a narrow band; width stays well below the naive sum
    expect(l.width).toBeLessThan(180 * 40);
  });
});

describe("layout: indented", () => {
  for (const fx of fixtures)
    it(fx.name, () => {
      const l = layoutChart(fx.c, { layout: "indented", dir: "TB", collapsed: fx.collapsed });
      const sp = spanningTree(fx.c);
      const order: string[] = [];
      const go = (id: string) => {
        order.push(id);
        if (fx.collapsed.has(id)) return;
        for (const k of sp.kids.get(id) ?? []) go(k);
      };
      for (const r of sp.roots) if (!sp.parent.has(r)) go(r);
      expect(order.length).toBe(l.nodes.size);
      let prev = -Infinity;
      for (const id of order) {
        const n = l.nodes.get(id)!;
        expect(n.y).toBeGreaterThan(prev);
        prev = n.y;
        expect(n.x).toBe(sp.depth.get(id)! * 32);
        expect(n.w).toBe(260);
        expect(n.h).toBe(34);
      }
    });
});

describe("layout: mindmap", () => {
  for (const fx of fixtures)
    it(fx.name, () => {
      const l = layoutChart(fx.c, { layout: "mindmap", dir: "TB", collapsed: fx.collapsed });
      const sp = spanningTree(fx.c);
      const subtreeIds = (id: string): string[] => {
        const out = [id];
        if (!fx.collapsed.has(id)) for (const k of sp.kids.get(id) ?? []) out.push(...subtreeIds(k));
        return out;
      };
      for (const r of sp.roots) {
        if (sp.parent.has(r)) continue;
        const root = l.nodes.get(r)!;
        const ks = fx.collapsed.has(r) ? [] : sp.kids.get(r) ?? [];
        let right = 0, left = 0;
        for (const k of ks) {
          const kn = l.nodes.get(k)!;
          const isRight = kn.x >= root.x + root.w;
          const isLeft = kn.x + kn.w <= root.x;
          expect(isRight || isLeft).toBe(true);
          if (isRight) right++; else left++;
          for (const id of subtreeIds(k)) {
            const n = l.nodes.get(id)!;
            if (isRight) expect(n.x).toBeGreaterThanOrEqual(root.x + root.w - 0.01);
            else expect(n.x + n.w).toBeLessThanOrEqual(root.x + 0.01);
          }
        }
        if (ks.length) expect(right).toBeGreaterThan(0);
        expect(right + left).toBe(ks.length);
        // two or more branches: both sides get some, even when one child carries most of the chart
        if (ks.length >= 2) expect(left).toBeGreaterThan(0);
        if (ks.length === 2) expect(left).toBe(1);
      }
    });
});

describe("layout: radial", () => {
  for (const fx of fixtures)
    it(fx.name, () => {
      const l = layoutChart(fx.c, { layout: "radial", dir: "TB", collapsed: fx.collapsed });
      const sp = spanningTree(fx.c);
      const islandRoot = (id: string) => { while (sp.parent.has(id)) id = sp.parent.get(id)!; return id; };
      const centre = (id: string) => ({ x: l.nodes.get(id)!.x + l.nodes.get(id)!.w / 2, y: l.nodes.get(id)!.y + l.nodes.get(id)!.h / 2 });
      const dist = (id: string) => {
        const a = centre(id), b = centre(islandRoot(id));
        return Math.hypot(a.x - b.x, a.y - b.y);
      };
      const pairs = new Set<string>();
      for (const n of l.nodes.values()) {
        if (n.depth > 0) pairs.add(islandRoot(n.id) + "#" + n.depth);
        const p = sp.parent.get(n.id);
        if (p) expect(dist(n.id)).toBeGreaterThan(dist(p));
        else expect(dist(n.id)).toBeLessThan(0.1);
      }
      expect(l.rings!.length).toBe(pairs.size);
    });
});

describe("layout: flow", () => {
  for (const dir of DIRS)
    it(`next phase keeps its column ${dir}`, () => {
      const l = layoutChart(staircase(), { layout: "flow", dir, collapsed: new Set() });
      for (let i = 0; i < 6; i++) {
        const a = l.nodes.get("S" + i)!, b = l.nodes.get("S" + (i + 1))!;
        if (dir === "TB") expect(b.x).toBe(a.x);
        else expect(b.y).toBe(a.y);
        expect(l.nodes.get("S" + i)!.w).toBe(210);
      }
      expect(l.density).toBe("lg");
    });
});
