import { useCallback, useRef, useState } from "react";

/**
 * The workspace's one layout: a split tree whose leaves are every pane in the
 * window — the sidebar, the editor, and each terminal, all equal citizens.
 *
 * This began life as the terminal region's private tree and was promoted
 * whole: the same insertAt that ⌘\ uses to split a terminal is what docks the
 * sidebar against the editor's left edge, and the same removeLeaf that closes
 * a pane is half of every move. There are no groups, no dock modes and no
 * per-edge rules ("terminals at the bottom are full width" is gone) — a pane
 * is wherever the tree says it is, and anything that needs "the terminals"
 * asks about leaf identity, not about a container.
 *
 * Hiding is not removal: ⌘B and ⌘J leave the tree untouched and the layout
 * pass skips the hidden leaves, renormalising their siblings — so a pane
 * brought back lands exactly where it left. That is also why every path into
 * the tree stays valid whatever is hidden: there is only ever one tree.
 */

export type LayoutNode =
  | { type: "leaf"; id: string }
  /** `sizes` are each child's share of the split, summing to 1 */
  | { type: "split"; dir: "row" | "col"; children: LayoutNode[]; sizes?: number[] };

export type Side = "left" | "right" | "up" | "down";

/** the named leaves. Terminal ids are bare uuids and extra editor panes wear
 *  an `edit:` prefix, so neither can collide with these. */
export const SIDEBAR = "sidebar";
/** the first document pane — the name is old enough that sessions know it */
export const EDITOR = "editor";

/** a document pane: the original `editor`, or any pane split off it since */
export const isEditorPane = (id: string) => id === EDITOR || id.startsWith("edit:");

export const isTerm = (id: string) => id !== SIDEBAR && !isEditorPane(id);

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** the draggable seam between two visible children of one split */
export interface Divider {
  path: number[];
  /** the full-tree child indices either side of the seam — not necessarily
   *  adjacent, since hidden children may lie between them */
  li: number;
  ri: number;
  dir: "row" | "col";
  /** where the seam sits, as a fraction along the split */
  at: number;
  /** the split's own rect — the length a drag is measured against */
  host: Rect;
  /** the stored shares of the split's visible children summed — what a
   *  fraction of the visible span converts through to reach stored sizes */
  visSum: number;
}

// a split with no sizes yet is an even one
export function sizesOf(node: Extract<LayoutNode, { type: "split" }>): number[] {
  const n = node.children.length;
  if (node.sizes && node.sizes.length === n) return node.sizes;
  return Array.from({ length: n }, () => 1 / n);
}

/** the node a path addresses, by child indices from the root */
export function nodeAt(node: LayoutNode | null, path: number[]): LayoutNode | null {
  let cur: LayoutNode | null = node;
  for (const i of path) {
    if (!cur || cur.type !== "split") return null;
    cur = cur.children[i] ?? null;
  }
  return cur;
}

export function withSizes(node: LayoutNode, path: number[], sizes: number[]): LayoutNode {
  if (node.type !== "split") return node;
  if (path.length === 0) return { ...node, sizes };
  const [head, ...rest] = path;
  return {
    ...node,
    children: node.children.map((c, i) => (i === head ? withSizes(c, rest, sizes) : c)),
  };
}

export function insertAt(node: LayoutNode, targetId: string, side: Side, leaf: LayoutNode): LayoutNode {
  const dir: "row" | "col" = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  if (node.type === "leaf") {
    if (node.id !== targetId) return node;
    return { type: "split", dir, children: before ? [leaf, node] : [node, leaf], sizes: [0.5, 0.5] };
  }
  // if a direct child is the target and directions match, insert as sibling
  const idx = node.children.findIndex((c) => c.type === "leaf" && c.id === targetId);
  if (idx >= 0 && node.dir === dir) {
    const children = [...node.children];
    children.splice(before ? idx : idx + 1, 0, leaf);
    // the newcomer halves the target's share; every other pane keeps its own
    const sizes = [...sizesOf(node)];
    const half = sizes[idx] / 2;
    sizes[idx] = half;
    sizes.splice(before ? idx : idx + 1, 0, half);
    return { ...node, children, sizes };
  }
  return { ...node, children: node.children.map((c) => insertAt(c, targetId, side, leaf)) };
}

/**
 * Insert against the whole window's edge rather than any one pane — the drop
 * a window-edge strip offers. The newcomer takes a third rather than half:
 * half of a window is a wall, a third is a dock.
 */
export function insertAtRoot(
  root: LayoutNode | null,
  side: Side,
  leaf: LayoutNode,
  share = 1 / 3
): LayoutNode {
  if (!root) return leaf;
  const dir: "row" | "col" = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  // a root already split this way takes the newcomer as one more sibling,
  // rather than wrapping itself a level deeper on every drop
  if (root.type === "split" && root.dir === dir) {
    const sizes = sizesOf(root).map((s) => s * (1 - share));
    const children = [...root.children];
    if (before) {
      children.unshift(leaf);
      sizes.unshift(share);
    } else {
      children.push(leaf);
      sizes.push(share);
    }
    return { ...root, children, sizes };
  }
  return {
    type: "split",
    dir,
    children: before ? [leaf, root] : [root, leaf],
    sizes: before ? [share, 1 - share] : [1 - share, share],
  };
}

/**
 * Remove `id` from the tree. With `equalize` — the close gesture — the
 * departed pane's siblings of its own kind (terminals among terminals,
 * document panes among document panes) pool their shares with the freed one
 * and come out equal, so a row of terminals is always evenly split after a
 * close; siblings of any other kind keep their exact share, which is what
 * keeps a sidebar or editor in the same split from moving. Without it — the
 * move paths, where the leaf is coming straight back — the freed share goes
 * to the immediate neighbours alone: half each, or all to the only one.
 */
export function removeLeaf(node: LayoutNode, id: string, equalize = false): LayoutNode | null {
  if (node.type === "leaf") return node.id === id ? null : node;
  const sizes = sizesOf(node);
  const children: LayoutNode[] = [];
  const kept: number[] = [];
  let freed = -1;
  node.children.forEach((c, i) => {
    const next = removeLeaf(c, id, equalize);
    if (next === null) {
      freed = i;
      return;
    }
    children.push(next);
    kept.push(sizes[i]);
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  if (freed >= 0) {
    const kind = isTerm(id) ? isTerm : isEditorPane(id) ? isEditorPane : null;
    const ofKind = (n: LayoutNode): boolean =>
      n.type === "leaf" ? kind!(n.id) : n.children.every(ofKind);
    const peers = equalize && kind ? children.flatMap((c, i) => (ofKind(c) ? [i] : [])) : [];
    if (peers.length > 0) {
      const pool = peers.reduce((a, i) => a + kept[i], sizes[freed]);
      for (const i of peers) kept[i] = pool / peers.length;
    } else {
      // children before the gap keep their index in `kept`; the one after
      // sits at `freed`
      const targets = [freed - 1, freed].filter((i) => i >= 0 && i < kept.length);
      for (const t of targets) kept[t] += sizes[freed] / targets.length;
    }
  }
  const total = kept.reduce((a, b) => a + b, 0);
  return { ...node, children, sizes: kept.map((s) => s / total) };
}

export function hasLeaf(node: LayoutNode | null, id: string): boolean {
  if (!node) return false;
  return node.type === "leaf" ? node.id === id : node.children.some((c) => hasLeaf(c, id));
}

/** the direction of the split a leaf sits directly inside, or null for a
 *  leaf that is the whole tree. This is what tells a drop's two natures
 *  apart: along the parent's own axis a drop is a re-seat among siblings —
 *  previewed live — and across it, a new split — previewed as a line. */
export function parentDirOf(node: LayoutNode, id: string): "row" | "col" | null {
  if (node.type === "leaf") return null;
  for (const c of node.children) {
    if (c.type === "leaf" && c.id === id) return node.dir;
    const d = parentDirOf(c, id);
    if (d) return d;
  }
  return null;
}

/** the tree as it would stand after splitting `targetId` with `id` — the
 *  drag's split preview and the drop itself are both this, which is what
 *  keeps what you watched and what you get the same tree */
export function movedLeaf(root: LayoutNode, id: string, targetId: string, side: Side): LayoutNode {
  if (id === targetId || !hasLeaf(root, id)) return root;
  const without = removeLeaf(root, id);
  if (!without || !hasLeaf(without, targetId)) return root;
  return insertAt(without, targetId, side, { type: "leaf", id });
}

/** the tree as it would stand after docking `id` against the window's edge */
export function movedLeafToRoot(root: LayoutNode, id: string, side: Side): LayoutNode {
  const without = removeLeaf(root, id);
  if (!without) return root; // the only pane is already everywhere
  return insertAtRoot(without, side, { type: "leaf", id });
}

/** the split holding both leaves as direct children, or null — the test for
 *  a re-seat that is a pure reorder, where nobody's share may change */
function splitWithBoth(
  node: LayoutNode,
  a: string,
  b: string
): Extract<LayoutNode, { type: "split" }> | null {
  if (node.type === "leaf") return null;
  const direct = (id: string) => node.children.some((c) => c.type === "leaf" && c.id === id);
  if (direct(a) && direct(b)) return node;
  for (const c of node.children) {
    const found = splitWithBoth(c, a, b);
    if (found) return found;
  }
  return null;
}

/** whether leaf `a` sits before leaf `b` among one split's direct children —
 *  null when they aren't direct siblings, which is its own answer */
export function precedes(root: LayoutNode, a: string, b: string): boolean | null {
  const p = splitWithBoth(root, a, b);
  if (!p) return null;
  const ia = p.children.findIndex((c) => c.type === "leaf" && c.id === a);
  const ib = p.children.findIndex((c) => c.type === "leaf" && c.id === b);
  return ia < ib;
}

/** order changed, sizes untouched: the child and its share travel together */
function spliceIn(
  node: LayoutNode,
  parent: LayoutNode,
  id: string,
  targetId: string,
  before: boolean
): LayoutNode {
  if (node.type === "leaf") return node;
  if (node !== parent)
    return { ...node, children: node.children.map((c) => spliceIn(c, parent, id, targetId, before)) };
  const children = [...node.children];
  const sizes = [...sizesOf(node)];
  const from = children.findIndex((c) => c.type === "leaf" && c.id === id);
  const [moved] = children.splice(from, 1);
  const [movedSize] = sizes.splice(from, 1);
  const at = children.findIndex((c) => c.type === "leaf" && c.id === targetId) + (before ? 0 : 1);
  children.splice(at, 0, moved);
  sizes.splice(at, 0, movedSize);
  return { ...node, children, sizes };
}

/** like insertAt, but the newcomer and the target split the target's share
 *  by `ratio` (newcomer's part) instead of half each */
function insertRatio(
  node: LayoutNode,
  targetId: string,
  side: Side,
  leaf: LayoutNode,
  ratio: number
): LayoutNode {
  const dir: "row" | "col" = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  if (node.type === "leaf") {
    if (node.id !== targetId) return node;
    return {
      type: "split",
      dir,
      children: before ? [leaf, node] : [node, leaf],
      sizes: before ? [ratio, 1 - ratio] : [1 - ratio, ratio],
    };
  }
  const idx = node.children.findIndex((c) => c.type === "leaf" && c.id === targetId);
  if (idx >= 0 && node.dir === dir) {
    const children = [...node.children];
    children.splice(before ? idx : idx + 1, 0, leaf);
    const sizes = [...sizesOf(node)];
    const combined = sizes[idx];
    sizes[idx] = combined * (1 - ratio);
    sizes.splice(before ? idx : idx + 1, 0, combined * ratio);
    return { ...node, children, sizes };
  }
  return { ...node, children: node.children.map((c) => insertRatio(c, targetId, side, leaf, ratio)) };
}

/**
 * Re-seat `id` against `targetId` without inventing sizes. Direct siblings
 * along their split's own axis just change order — every share, the moved
 * pane's included, survives untouched. Seating into a foreign split, the
 * mover keeps the extent it was carried in at rather than being dealt half
 * of someone else's: `ratio` is mover / (mover + target) as drawn, the pair
 * split the target's old share by it, and only the target gives ground.
 */
export function seatedLeaf(
  root: LayoutNode,
  id: string,
  targetId: string,
  side: Side,
  ratio: number
): LayoutNode {
  if (id === targetId || !hasLeaf(root, id)) return root;
  const axis = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  const p = splitWithBoth(root, id, targetId);
  if (p && p.dir === axis) return spliceIn(root, p, id, targetId, before);
  const without = removeLeaf(root, id);
  if (!without || !hasLeaf(without, targetId)) return root;
  return insertRatio(without, targetId, side, { type: "leaf", id }, clampShare(ratio, 0.15, 0.85));
}

/** seat against the whole window's edge. A direct child of a matching root
 *  split only moves to the end — its share survives; anything else docks at
 *  the extent it was carried in at, not at a number made up on arrival. */
export function seatedLeafAtRoot(
  root: LayoutNode,
  id: string,
  side: Side,
  extent: number
): LayoutNode {
  const axis = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  if (
    root.type === "split" &&
    root.dir === axis &&
    root.children.some((c) => c.type === "leaf" && c.id === id)
  ) {
    const edge = root.children[before ? 0 : root.children.length - 1];
    if (edge.type === "leaf" && edge.id === id) return root; // already there
    const anchor = before ? root.children[0] : root.children[root.children.length - 1];
    const anchorId = anchor.type === "leaf" ? anchor.id : null;
    if (anchorId) return spliceIn(root, root, id, anchorId, before);
  }
  const without = removeLeaf(root, id);
  if (!without) return root;
  return insertAtRoot(without, side, { type: "leaf", id }, clampShare(extent, 0.08, 0.6));
}

const clampShare = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

/** the path to a leaf — indices down through the splits — or null if the
 *  tree doesn't hold it */
export function pathOf(node: LayoutNode | null, id: string, path: number[] = []): number[] | null {
  if (!node) return null;
  if (node.type === "leaf") return node.id === id ? path : null;
  for (let i = 0; i < node.children.length; i++) {
    const p = pathOf(node.children[i], id, [...path, i]);
    if (p) return p;
  }
  return null;
}

export function leafIds(node: LayoutNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.type === "leaf") out.push(node.id);
  else node.children.forEach((c) => leafIds(c, out));
  return out;
}

export function firstTermId(node: LayoutNode | null): string | null {
  return leafIds(node).find(isTerm) ?? null;
}

/** every leaf of the subtree is hidden — the whole branch takes no room */
function subtreeHidden(node: LayoutNode, hidden: ReadonlySet<string>): boolean {
  return node.type === "leaf"
    ? hidden.has(node.id)
    : node.children.every((c) => subtreeHidden(c, hidden));
}

/**
 * Flatten the tree into absolute percentage rects, skipping hidden leaves —
 * their siblings renormalise into the room, and nothing is emitted for them,
 * so a hidden pane simply has no rect. Dividers come out between *visible*
 * neighbours, carrying the full-tree indices a resize must write back to.
 * Panes render as keyed siblings of one container, so tree restructuring
 * never re-parents (and therefore never remounts / kills) a live pane.
 */
export function collectRects(
  node: LayoutNode,
  rect: Rect,
  path: number[],
  hidden: ReadonlySet<string>,
  out: { id: string; rect: Rect }[],
  dividers: Divider[]
) {
  if (node.type === "leaf") {
    if (!hidden.has(node.id)) out.push({ id: node.id, rect });
    return;
  }
  const stored = sizesOf(node);
  const vis = node.children.map((c) => !subtreeHidden(c, hidden));
  const visSum = stored.reduce((a, s, i) => (vis[i] ? a + s : a), 0);
  if (visSum <= 0) return;
  let at = 0;
  let prevVisible = -1;
  node.children.forEach((c, i) => {
    if (!vis[i]) return;
    const f = stored[i] / visSum;
    const r =
      node.dir === "row"
        ? { x: rect.x + rect.w * at, y: rect.y, w: rect.w * f, h: rect.h }
        : { x: rect.x, y: rect.y + rect.h * at, w: rect.w, h: rect.h * f };
    if (prevVisible >= 0) {
      dividers.push({ path, li: prevVisible, ri: i, dir: node.dir, at, host: rect, visSum });
    }
    collectRects(c, r, [...path, i], hidden, out, dividers);
    at += f;
    prevVisible = i;
  });
}

/**
 * One split shared out evenly — what double-clicking a seam asks for. Every
 * visible child of that split, not only the two the seam runs between: a seam
 * is a fact about the whole split, and evening out two of five panes would
 * leave the row as uneven as it found it.
 *
 * `held` children keep the share they have and are divided around: a hidden
 * pane holds the room it is owed for when it comes back, and the folded
 * sidebar is a rail held in pixels rather than a pane taking a share. Null
 * when the split is already even, so a second double-click is not a write.
 */
export function evenSizes(node: LayoutNode, held: ReadonlySet<string>): number[] | null {
  if (node.type !== "split") return null;
  const sizes = sizesOf(node);
  const shares = node.children.map((c) => !subtreeHidden(c, held));
  const n = shares.filter(Boolean).length;
  if (n < 2) return null;
  const sum = sizes.reduce((a, s, i) => (shares[i] ? a + s : a), 0);
  if (!(sum > 0)) return null;
  const next = sizes.map((s, i) => (shares[i] ? sum / n : s));
  return next.every((v, i) => Math.abs(v - sizes[i]) < 1e-4) ? null : next;
}

/**
 * The sidebar's split, re-shared so the sidebar draws at `w` percent of the
 * field again. Shares are renormalised among the *visible* children of a
 * split when drawn, so a terminal hidden or shown beside the sidebar — or
 * one closed, or one opened — stretches or squeezes the sidebar with it,
 * though nothing touched it. This solves for the stored share that lands
 * the sidebar back where it was, and lets its siblings take the difference.
 * The one limit: the siblings keep at least a usable pane each, so a wide
 * terminal reappearing beside a narrow editor does push into the sidebar
 * rather than crush the editor — but only that far, and no further.
 * Null when there is nothing to correct.
 */
export function pinnedSidebar(
  root: LayoutNode,
  hidden: ReadonlySet<string>,
  w: number,
  hostPx: number
): { path: number[]; sizes: number[] } | null {
  const path = pathOf(root, SIDEBAR);
  if (!path || path.length === 0) return null;
  const parentPath = path.slice(0, -1);
  const parent = nodeAt(root, parentPath);
  if (!parent || parent.type !== "split" || parent.dir !== "row") return null;
  const idx = path[path.length - 1];
  const sizes = sizesOf(parent);
  const vis = parent.children.map((c) => !subtreeHidden(c, hidden));
  if (!vis[idx]) return null;
  const drawn: { id: string; rect: Rect }[] = [];
  collectRects(root, { x: 0, y: 0, w: 100, h: 100 }, [], hidden, drawn, []);
  const r = drawn.find((p) => p.id === SIDEBAR)?.rect;
  if (!r || !(r.w > 0)) return null;
  const visSum = sizes.reduce((a, s, i) => (vis[i] ? a + s : a), 0);
  const others = visSum - sizes[idx];
  const nOthers = vis.filter(Boolean).length - 1;
  if (others <= 0 || nOthers <= 0) return null;
  // the split's own width, in percent of the field
  const hostW = (r.w * visSum) / sizes[idx];
  const minFrac = Math.min(0.15, 60 / Math.max((hostPx * hostW) / 100, 1));
  const t = Math.min(Math.max(w / hostW, 0.01), Math.max(1 - nOthers * minFrac, 0.01));
  const want = (t * others) / (1 - t);
  // the siblings take the difference in proportion — except that none may
  // come out under the minimum, so a narrow editor beside a wide terminal
  // is topped up from the widest sibling rather than crushed
  const next = sizes.map((v, i) => (i === idx ? want : v));
  const total0 = want + others;
  const floor = minFrac * total0;
  const vidx = vis.flatMap((v, i) => (v && i !== idx ? [i] : []));
  for (const i of vidx) {
    if (next[i] >= floor) continue;
    const widest = vidx.reduce((a, j) => (next[j] > next[a] ? j : a), vidx[0]);
    if (widest === i) continue;
    const give = Math.min(floor - next[i], Math.max(next[widest] - floor, 0));
    next[i] += give;
    next[widest] -= give;
  }
  if (next.every((v, i) => Math.abs(v - sizes[i]) < 1e-4)) return null;
  const total = next.reduce((a, b) => a + b, 0);
  return { path: parentPath, sizes: next.map((v) => v / total) };
}

/* ---------- boot commands ----------
   Commands to type into a terminal the moment its shell is up, keyed by the
   leaf created to run them. Module state rather than tree state so a restored
   layout can never replay one: only `newTerminal(boot)` writes here, and the
   pane consumes its entry on first spawn. */
const boots = new Map<string, string>();

export function takeBoot(id: string): string | undefined {
  const boot = boots.get(id);
  boots.delete(id);
  return boot;
}

/* ---------- the hook ---------- */

export interface LayoutTree {
  root: LayoutNode;
  cwd: string;
  focusedId: string | null;
  setFocused: (id: string) => void;
  /** `boot`, when given, is a command typed into the new shell once it's up */
  newTerminal: (boot?: string, beside?: { id: string; side: Side }) => string;
  splitFocused: (dir: "row" | "col") => void;
  splitPane: (id: string, side: Side) => void;
  removePane: (id: string) => void;
  /** a fresh document pane against `anchorId`'s `side`; returns its id, so
   *  the caller can seat a tab in it in the same breath */
  splitEditorPane: (anchorId: string, side: Side) => string;
  /** a document pane whose last tab left — never the last one standing */
  removeEditorPane: (id: string) => void;
  /** split another pane with this one — out of the tree, back in on `side` */
  moveLeaf: (id: string, targetId: string, side: Side) => void;
  /** split the whole window's edge off for this pane */
  moveLeafToRoot: (id: string, side: Side) => void;
  /** re-seat beside another pane, sizes preserved (see seatedLeaf) */
  seatLeaf: (id: string, targetId: string, side: Side, ratio: number) => void;
  /** re-seat at the window's edge, sizes preserved (see seatedLeafAtRoot) */
  seatLeafAtRoot: (id: string, side: Side, extent: number) => void;
  setSizes: (path: number[], sizes: number[]) => void;
}

const freshLeaf = (): LayoutNode => ({ type: "leaf", id: crypto.randomUUID() });

/**
 * A usable tree from whatever was stored. A saved layout is taken as long as
 * it still holds the editor; anything older — the era when the terminal tree
 * and the row order were separate facts — is synthesised into the shape it
 * described, using the retired localStorage keys one last time. The classic
 * arrangement (sidebar and editor side by side, terminals along the floor)
 * survives here as the default for a fresh project, no longer as a rule.
 */
function migrated(saved?: { layout?: LayoutNode | null; term?: LayoutNode | null }): LayoutNode {
  // any document pane will do — the original `editor` may have been closed
  // in favour of panes split off it, and the layout is no less usable for it
  if (saved?.layout && leafIds(saved.layout).some(isEditorPane)) {
    // a corrupt tree without a sidebar still opens; the leaf is re-seated
    return hasLeaf(saved.layout, SIDEBAR)
      ? saved.layout
      : insertAtRoot(saved.layout, "left", { type: "leaf", id: SIDEBAR }, 0.2);
  }

  const px = (key: string, fallback: number) => {
    const v = parseFloat(localStorage.getItem(key) ?? "");
    return Number.isFinite(v) ? v : fallback;
  };
  const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

  const legacy = localStorage.getItem("zero-row-order")?.split(",");
  const order =
    legacy?.length === 3 && ["sidebar", "editor", "term"].every((k) => legacy.includes(k))
      ? legacy
      : ["sidebar", "editor", "term"];
  const dock = localStorage.getItem("zero-term-dock");
  const bottom = dock !== "left" && dock !== "right" && dock !== "row";
  const terms: LayoutNode = saved?.term ?? freshLeaf();

  const w = Math.max(window.innerWidth, 600);
  const kids: LayoutNode[] = [];
  const sizes: number[] = [];
  for (const m of order) {
    if (m === "sidebar") {
      kids.push({ type: "leaf", id: SIDEBAR });
      sizes.push(clamp((px("zero-sidebar-w", 260) + 8) / w, 0.12, 0.4));
    } else if (m === "editor") {
      kids.push({ type: "leaf", id: EDITOR });
      sizes.push(0); // takes the remainder below
    } else if (!bottom) {
      kids.push(terms);
      sizes.push(clamp((px("zero-term-w", 420) + 8) / w, 0.15, 0.5));
    }
  }
  const editorIdx = kids.findIndex((k) => k.type === "leaf" && k.id === EDITOR);
  sizes[editorIdx] = Math.max(1 - sizes.reduce((a, b) => a + b, 0), 0.2);
  const total = sizes.reduce((a, b) => a + b, 0);
  const row: LayoutNode = {
    type: "split",
    dir: "row",
    children: kids,
    sizes: sizes.map((s) => s / total),
  };
  if (!bottom) return row;

  const h = Math.max(window.innerHeight, 400);
  const tShare = clamp((px("zero-term-h", 300) + 8) / h, 0.15, 0.6);
  return { type: "split", dir: "col", children: [row, terms], sizes: [1 - tShare, tShare] };
}

/**
 * `saved` is last session's layout, if there was one. Only read on the first
 * render — the tree is this hook's from then on.
 */
export function useLayoutTree(
  cwd: string,
  saved?: { layout?: LayoutNode | null; term?: LayoutNode | null; focusedId?: string | null }
): LayoutTree {
  const [root, setRoot] = useState<LayoutNode>(() => migrated(saved));
  const [focusedId, setFocused] = useState<string | null>(() => {
    const want = saved?.focusedId;
    return want && hasLeaf(root, want) && isTerm(want) ? want : firstTermId(root);
  });
  // the keyboard's newTerminal closes over no state through this
  const focusedRef = useRef(focusedId);
  focusedRef.current = focusedId;

  const newTerminal = useCallback((boot?: string, beside?: { id: string; side: Side }) => {
    const id = crypto.randomUUID();
    if (boot) boots.set(id, boot);
    setRoot((r) => {
      // seated against a pane the caller named — the board's helper sits
      // beside the board, not wherever the last terminal happened to be
      if (beside && hasLeaf(r, beside.id)) return insertAt(r, beside.id, beside.side, { type: "leaf", id });
      const anchorId =
        focusedRef.current && hasLeaf(r, focusedRef.current) && isTerm(focusedRef.current)
          ? focusedRef.current
          : firstTermId(r);
      if (anchorId) return insertAt(r, anchorId, "right", { type: "leaf", id });
      // no terminal anywhere: the classic seat, a strip along the floor
      return insertAtRoot(r, "down", { type: "leaf", id });
    });
    setFocused(id);
    return id;
  }, []);

  const setSizes = useCallback((path: number[], sizes: number[]) => {
    setRoot((r) => withSizes(r, path, sizes));
  }, []);

  const splitPane = useCallback((id: string, side: Side) => {
    const leaf = freshLeaf();
    setRoot((r) => insertAt(r, id, side, leaf));
    setFocused((leaf as { id: string }).id);
  }, []);

  const splitFocused = useCallback(
    (dir: "row" | "col") => {
      if (!focusedId) return;
      splitPane(focusedId, dir === "row" ? "right" : "down");
    },
    [focusedId, splitPane]
  );

  const removePane = useCallback((id: string) => {
    if (!isTerm(id)) return;
    setRoot((r) => {
      const next = removeLeaf(r, id, true);
      if (!next) return r; // can't happen: a document pane always survives
      setFocused((f) => (f === id ? firstTermId(next) : f));
      return next;
    });
  }, []);

  const splitEditorPane = useCallback((anchorId: string, side: Side) => {
    const id = `edit:${crypto.randomUUID()}`;
    setRoot((r) => (hasLeaf(r, anchorId) ? insertAt(r, anchorId, side, { type: "leaf", id }) : r));
    return id;
  }, []);

  const removeEditorPane = useCallback((id: string) => {
    setRoot((r) => {
      // the last document pane stays whatever happens to its tabs — the
      // migration reads an editorless tree as no layout at all
      if (!isEditorPane(id) || leafIds(r).filter(isEditorPane).length < 2) return r;
      return removeLeaf(r, id, true) ?? r;
    });
  }, []);

  const moveLeaf = useCallback((id: string, targetId: string, side: Side) => {
    setRoot((r) => movedLeaf(r, id, targetId, side));
  }, []);

  const moveLeafToRoot = useCallback((id: string, side: Side) => {
    setRoot((r) => movedLeafToRoot(r, id, side));
  }, []);

  const seatLeaf = useCallback((id: string, targetId: string, side: Side, ratio: number) => {
    setRoot((r) => seatedLeaf(r, id, targetId, side, ratio));
  }, []);

  const seatLeafAtRoot = useCallback((id: string, side: Side, extent: number) => {
    setRoot((r) => seatedLeafAtRoot(r, id, side, extent));
  }, []);

  return {
    root,
    cwd,
    focusedId,
    setFocused,
    newTerminal,
    splitFocused,
    splitPane,
    removePane,
    splitEditorPane,
    removeEditorPane,
    moveLeaf,
    moveLeafToRoot,
    seatLeaf,
    seatLeafAtRoot,
    setSizes,
  };
}
