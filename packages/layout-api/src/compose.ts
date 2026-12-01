/**
 * `@sgl/layout-api/compose` — per-container layout engines, composed by the
 * host (B8; DD-14 C23, ADR-0002's amendment of 2026-09-28).
 *
 * A container the plan names is a **boundary**: its engine lays out the
 * container and everything inside it down to the next boundary, and its
 * parent's engine sees it as one box of fixed size. `composeLayout` runs one
 * request's whole plan:
 *
 * 1. the boundaries are the plan's visible scopes with a visible child;
 * 2. each boundary, in post-order (reverse `graph.order`), is laid out by its
 *    engine on its **view** (`layoutView`, C24), with `scope` = the boundary;
 *    the host fallbacks are applied to the view, and the result is checked
 *    (`describeShapeError`, `validateResult`). It is stored moved so the
 *    boundary's frame starts at `(0, 0)`, snapped to the 1/64 grid when the
 *    engine is `quantized` (C31), and its size is what the parent's view gets;
 * 3. the root's engine lays out the root's view the same way;
 * 4. each box's stored result is moved by the box's place in its parent,
 *    pre-order, and the nodes, edges, labels and notes merged;
 * 5. an edge that crosses a boundary is **lifted** (C14): its routing scope is
 *    the innermost scope holding both ends, and there each end is replaced
 *    by its representative, the end itself or the box holding it. Under a
 *    scope whose engine routes and has ports (`elk`), the lifted edge is in
 *    that scope's view, to a **boundary port** the host placed on the box's
 *    side (C16, C17), and after composition a short straight **leg** inside
 *    the box joins the port to the real end (C19), with the arrowheads at the
 *    real ends only (C20). Under any other engine (`grid`, `fixed`, `tree`,
 *    `radial`), and for an edge between a box and a node inside it, the edge
 *    is in no view and is drawn straight from its real source to its real
 *    target over the merged result, and labelled then (C15, C21).
 *
 * A boundary whose engine fails (throws, is not registered, returns a shape
 * the host refuses or a result `validateResult` rejects against its view) is
 * **dissolved**: its layer joins its parent's view, its own inner boundaries
 * stay boundaries, and one `SGL4013` note says so (C28). The root's failure
 * is today's: a throw rejects (the worker's `SGL4011`) and a malformed result
 * is returned as is (the host's `SGL4002`).
 *
 * `ctx.signal` is checked before every scope, so a superseded request stops
 * at the next boundary (C27). No clock, no `ctx.random` of its own; every
 * traversal is ordered by `graph.order` (C31).
 *
 * **The per-box cache** (`LayoutCache`, C32, `perf/b8-cache`): in the worker,
 * a box whose view, options and engine are unchanged since one of the last
 * two requests reuses its result instead of running its engine again, so a
 * keystroke re-lays out only the boxes it changed (and the root's layer).
 *
 * Its own entry, loaded by the worker as the lazy `compose` chunk, so it is
 * never on the boot path (DD-14 C47).
 */

import type { EdgeId, GraphEdge, GraphNode, LabelId, LabelSpec, NodeId, Point, PortId, PortSpec, Rect, SemanticGraph, ShapeId, Size, SourceSpan } from '@sgl/core';
import { anchorPoint, centreOf, unit } from './anchor.js';
import type { EdgeLayout, EngineNote, LabelPlacement, LayoutContext, LayoutEngine, LayoutInput, LayoutResult, NodeLayout, NodeSizing, PortPosition } from './contract.js';
import { applyHostFallbacks, finishEngineRoutes, placeLabels, routeStraight } from './fallbacks.js';
import { workerText } from './host.js';
import { checkResult, describeShapeError, mapGeometry } from './validate.js';

/** One boundary of a plan (DD-14 C8): the container, its engine's full id, and
 *  that engine's options, complete (the plan's builder resolved inheritance). */
export interface LayoutScope {
  readonly node: NodeId;
  readonly engine: string;
  readonly options: Readonly<Record<string, unknown>>;
  /** The span of the container's `@layout` `engine` key, where `SGL4013`
   *  is reported (fix round 1, item 1); the container's own span without it. */
  readonly span?: SourceSpan;
}

/** The boundaries of one request, in `graph.order` (DD-14 C8). */
export type LayoutPlan = readonly LayoutScope[];

/** The most boundaries one request may carry (`feat/b8-wire` fix round 1,
 *  item 5): far above any document the budgets allow (n2000 has 200). */
export const MAX_PLAN_SCOPES = 10_000;

/** Whether `plan` is what the host sends: an array of at most
 *  `MAX_PLAN_SCOPES` scopes, each with string `node` and `engine` and a
 *  plain-object `options`. The worker's message is untrusted input (B17's
 *  iframe host), as an engine's output is. A scope's `span` is not checked:
 *  it only reaches an `SGL4013` note, whose span the host checks
 *  (`engineNotes`). Here, in the lazy chunk, it costs the boot path nothing. */
function wellFormedPlan(plan: unknown): boolean {
  return (
    Array.isArray(plan) &&
    plan.length <= MAX_PLAN_SCOPES &&
    plan.every((s: { node?: unknown; engine?: unknown; options?: unknown } | null) => typeof s?.node === 'string' && typeof s.engine === 'string' && typeof s.options === 'object' && s.options !== null && !Array.isArray(s.options))
  );
}

/** `rec[key]` only if `rec` has `key` as its own property (fix round 1,
 *  item 5): ids are text from the document or the worker's message, and a
 *  plain object answers `constructor`, `toString` or `__proto__` from its
 *  prototype. */
function getOwn<K extends string, T>(rec: Readonly<Record<K, T>>, key: K): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/** `rec[key] = value` as an own property, even for `__proto__`, which plain
 *  assignment would make the object's prototype instead. */
function setOwn<K extends string, T>(rec: Record<K, T>, key: K, value: T): void {
  if (key === '__proto__') Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
  else rec[key] = value;
}

/** A box's leaf sizing in its parent's view (C24): fixed at its own engine's
 *  size, with a leaf's insets (no title band: the title is already placed). */
function boxSizing(sizing: NodeSizing | undefined, size: Size): NodeSizing {
  const inset = sizing?.contentInset ?? ([0, 0, 0, 0] as const);
  return { intrinsic: size, fixed: size, contentInset: inset, padding: inset };
}

// ---------------------------------------------------------------------------
// Boundary ports and legs (DD-14 C16–C20; `feat/b8-ports`).
// ---------------------------------------------------------------------------

type Side = PortSpec['side'];

/** The four sides in the order that breaks a tie (C16 step 4). */
const SIDES: readonly Side[] = ['north', 'east', 'south', 'west'];

/** A boundary port's least distance from a corner of its side, and from the
 *  next port on that side (C16 steps 2 and 5). */
const PORT_GAP = 8;

/** The side an edge leaves a box by, and enters it by, in the flow of the
 *  parent's `direction` (C16 step 1). */
const FLOW: Readonly<Record<string, readonly [Side, Side]>> = {
  down: ['south', 'north'],
  up: ['north', 'south'],
  right: ['east', 'west'],
  left: ['west', 'east'],
};

/** Shapes whose outline is not their frame's: a leg to one aims at its anchor. */
const CURVED: ReadonlySet<string> = new Set(['ellipse', 'diamond', 'hexagon']);

/** One lifted end inside a box, in the box's frame of reference (its frame at
 *  the origin): the real endpoint's shape and frame, its named port if the
 *  edge names one, the flow side, and what a leg must not cross (every frame
 *  inside the box but the endpoint's own and its ancestors', and the box's
 *  title text box). */
export interface BoundaryEnd {
  readonly shape: ShapeId;
  readonly frame: Rect;
  readonly port?: { readonly point: Point; readonly side: Side };
  readonly flow: Side;
  readonly obstacles: readonly Rect[];
}

const across = (side: Side): boolean => side === 'north' || side === 'south';

/** The point `offset` along `side` of a box of `size` at the origin. */
function pointOn(size: Size, { side, offset }: PortPosition): Point {
  if (side === 'north') return { x: offset, y: 0 };
  if (side === 'south') return { x: offset, y: size.h };
  return { x: side === 'west' ? 0 : size.w, y: offset };
}

/**
 * Where a lifted end's port goes on its box (DD-14 C16, steps 1–4): on the
 * named port's side, else the flow side, at the projection of the port's
 * point (else the endpoint's centre), at least `PORT_GAP` from either corner.
 * A leg from there that crosses an obstacle (shrunk 0.5 px, so touching is
 * not crossing) is blocked, and the other sides are tried, nearest to the
 * endpoint first (ties: north, east, south, west); with none clear, the
 * preferred side. A named port keeps its side: a leg from any other would
 * run past the node to reach it. `+ − × ÷` and comparisons only: `bitwise`.
 */
export function boundaryPort(size: Size, end: BoundaryEnd): PortPosition {
  const f = end.frame;
  const target = end.port?.point ?? centreOf(f);
  const preferred = end.port?.side ?? end.flow;
  const distance: Readonly<Record<Side, number>> = { north: f.y, east: size.w - f.x - f.w, south: size.h - f.y - f.h, west: f.x };
  const at = (side: Side): PortPosition => {
    const len = across(side) ? size.w : size.h;
    const along = across(side) ? target.x : target.y;
    return { side, offset: len < 2 * PORT_GAP ? len / 2 : Math.min(Math.max(along, PORT_GAP), len - PORT_GAP) };
  };
  // A stable sort keeps SIDES' order between equals.
  const sides = end.port !== undefined ? [preferred] : [preferred, ...SIDES.filter((s) => s !== preferred).sort((a, b) => distance[a] - distance[b])];
  for (const side of sides) {
    const position = at(side);
    const from = pointOn(size, position);
    const to = legEnd(end.shape, f, end.port?.point, from, side);
    if (!end.obstacles.some((r) => crosses(from, to, r))) return position;
  }
  return at(preferred);
}

/**
 * C16 step 5: ports on one side closer than `PORT_GAP` are spread that far
 * apart, by offset and then in the given order (`graph.edges` order), and
 * moved back from the far end if that pushes one within `PORT_GAP` of it.
 * Returns the positions in the given order.
 */
export function spreadPorts(size: Size, ports: readonly PortPosition[]): PortPosition[] {
  const out = [...ports];
  for (const side of SIDES) {
    const at = ports.flatMap((p, i) => (p.side === side ? [i] : [])).sort((i, j) => ports[i]!.offset - ports[j]!.offset || i - j);
    if (at.length < 2) continue;
    const len = across(side) ? size.w : size.h;
    const offsets = at.map((i) => ports[i]!.offset);
    for (let k = 1; k < offsets.length; k += 1) offsets[k] = Math.max(offsets[k]!, offsets[k - 1]! + PORT_GAP);
    for (let k = offsets.length - 1; k >= 0; k -= 1) offsets[k] = Math.max(0, Math.min(offsets[k]!, k === offsets.length - 1 ? Math.max(len - PORT_GAP, len / 2) : offsets[k + 1]! - PORT_GAP));
    at.forEach((i, k) => (out[i] = { side, offset: offsets[k]! }));
  }
  return out;
}

/**
 * Where a leg from `from`, a port on `side` of the box, meets its endpoint
 * (C16 step 3): the named port's point; else the perpendicular from `from`
 * to the node's frame, for a shape whose outline is its frame and a point
 * within the node's extent along the side; else the shape's anchor towards
 * `from` (DD-06 §4.3), which is the perpendicular too when the port is level
 * with the node's centre.
 */
export function legEnd(shape: ShapeId, frame: Rect, port: Point | undefined, from: Point, side: Side): Point {
  if (port !== undefined) return port;
  const along = across(side) ? from.x : from.y;
  const lo = across(side) ? frame.x : frame.y;
  if (CURVED.has(shape) || along < lo || along > lo + (across(side) ? frame.w : frame.h)) return anchorPoint(shape, frame, from);
  if (side === 'north') return { x: along, y: frame.y };
  if (side === 'south') return { x: along, y: frame.y + frame.h };
  return { x: side === 'west' ? frame.x : frame.x + frame.w, y: along };
}

/** Whether the segment `a–b` meets `r` shrunk by 0.5 px on every side
 *  (Liang–Barsky; touching the shrunk rectangle counts). */
function crosses(a: Point, b: Point, r: Rect): boolean {
  const x0 = r.x + 0.5;
  const x1 = r.x + r.w - 0.5;
  const y0 = r.y + 0.5;
  const y1 = r.y + r.h - 0.5;
  if (x1 < x0 || y1 < y0) return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let lo = 0;
  let hi = 1;
  for (const [p, q] of [
    [-dx, a.x - x0],
    [dx, x1 - a.x],
    [-dy, a.y - y0],
    [dy, y1 - a.y],
  ] as const) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) lo = Math.max(lo, t);
    else hi = Math.min(hi, t);
    if (lo > hi) return false;
  }
  return true;
}

/** One lifted end (C14): the box that represents it in the routing scope's
 *  view, the boundary port placed on it, and the real endpoint. */
interface LiftEnd {
  readonly box: NodeId;
  readonly port: PortId;
  readonly position: PortPosition;
  readonly node: NodeId;
  readonly nodePort: PortId | undefined;
}

/** An edge across a boundary, as its routing scope's view holds it. */
interface Lift {
  readonly edge: GraphEdge;
  readonly from: LiftEnd | undefined;
  readonly to: LiftEnd | undefined;
}

/** Lookups over one graph that `layoutView` reuses across a request's views:
 *  each node's first position in `graph.order`, and the indices in
 *  `graph.edges` of the edges at each node. */
export interface ViewIndex {
  readonly position: ReadonlyMap<NodeId, number>;
  readonly incident: ReadonlyMap<NodeId, readonly number[]>;
}

export function viewIndex(graph: SemanticGraph): ViewIndex {
  const position = new Map<NodeId, number>();
  graph.order.forEach((id, i) => {
    if (!position.has(id)) position.set(id, i);
  });
  const incident = new Map<NodeId, number[]>();
  const add = (id: NodeId, i: number): void => {
    const list = incident.get(id);
    if (list === undefined) incident.set(id, [i]);
    else list.push(i);
  };
  graph.edges.forEach((e, i) => {
    add(e.from.node, i);
    if (e.to.node !== e.from.node) add(e.to.node, i);
  });
  return { position, incident };
}

/**
 * The `LayoutInput` one scope's engine sees (DD-14 C24). `scope` is the
 * boundary, or `null` for the root's layer; `boxes` are the inner boundaries
 * already laid out, with their sizes.
 *
 * - **Nodes:** the scope node (its view's only top node, `parent: null`, no
 *   ports: its ports are its parent's, C22), every node inside it down to the
 *   next box, hidden ones included (engines filter them, as they do today),
 *   and each box as a **leaf**: `children: []`, `labelId: null`, its author
 *   ports and its `config` (so its `@pin` and hints reach the parent).
 * - **Sizing:** as the document's, except a box's (`boxSizing`).
 * - **Edges:** those with both ends in the view (C14: a scope node or box
 *   counts as present, a port on the scope node does not), except a self-loop
 *   on the scope node, which belongs to its parent's view (the box's outside).
 *   Every other edge crosses a boundary and is drawn after composition.
 * - **Order:** `graph.order`, filtered in place (so traversal is unchanged),
 *   each id once, at its first place.
 *
 * Every lookup by id is of an own property (`getOwn`, `setOwn`), so a node
 * named `constructor` or `__proto__` is no different (fix round 1, item 5).
 *
 * With an `index` of `input.graph` (`viewIndex`), the edges and the order are
 * found from the view's own nodes instead of by a pass over the whole graph:
 * the same view, in time proportional to it (`perf/b8-cache`: 200 views of
 * a 2 000-node document took ~150 ms without it).
 */
export function layoutView(input: LayoutInput, scope: NodeId | null, boxes: ReadonlyMap<NodeId, Size>, index?: ViewIndex): LayoutInput {
  const { graph } = input;
  const nodes: Record<NodeId, GraphNode> = {};
  const sizing: Record<NodeId, NodeSizing> = {};
  const labels: Record<LabelId, LabelSpec> = {};
  const labelSizes: Record<LabelId, Size> = {};
  const addLabel = (id: LabelId | null): void => {
    if (id === null) return;
    const spec = getOwn(graph.labels, id);
    if (spec === undefined) return;
    setOwn(labels, id, spec);
    const size = getOwn(input.labelSizes, id);
    if (size !== undefined) setOwn(labelSizes, id, size);
  };

  const stack: NodeId[] = [];
  if (scope === null) {
    for (let i = graph.rootChildren.length - 1; i >= 0; i -= 1) stack.push(graph.rootChildren[i]!);
  } else {
    const node = getOwn(graph.nodes, scope);
    if (node !== undefined) {
      setOwn(nodes, scope, { ...node, parent: null, ports: [] });
      const s = getOwn(input.sizing, scope);
      if (s !== undefined) setOwn(sizing, scope, s);
      addLabel(node.labelId);
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
    }
  }
  // Iterative (DD-12 N28): a document may nest deeper than the call stack.
  while (stack.length > 0) {
    const id = stack.pop()!;
    const node = getOwn(graph.nodes, id);
    if (node === undefined) continue;
    const box = boxes.get(id);
    if (box !== undefined) {
      setOwn(nodes, id, { ...node, children: [], labelId: null });
      setOwn(sizing, id, boxSizing(getOwn(input.sizing, id), box));
      continue;
    }
    setOwn(nodes, id, node);
    const s = getOwn(input.sizing, id);
    if (s !== undefined) setOwn(sizing, id, s);
    addLabel(node.labelId);
    for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
  }

  const present = (end: GraphEdge['from']): boolean => Object.hasOwn(nodes, end.node) && !(end.node === scope && end.port !== undefined);
  const keep = (e: GraphEdge): boolean => present(e.from) && present(e.to) && !(e.from.node === scope && e.to.node === scope);
  let edges: GraphEdge[];
  let order: NodeId[];
  if (index === undefined) {
    edges = graph.edges.filter(keep);
    const seen = new Set<NodeId>();
    order = graph.order.filter((id) => {
      if (seen.has(id) || !Object.hasOwn(nodes, id)) return false;
      seen.add(id);
      return true;
    });
  } else {
    // The same two lists from the view's own nodes, not the whole graph's:
    // an edge the view keeps has its source in the view, and `graph.order`'s
    // positions sort the nodes back into its order.
    const ids = Object.keys(nodes) as NodeId[];
    const at = new Set<number>();
    for (const id of ids) for (const i of index.incident.get(id) ?? []) at.add(i);
    edges = [...at].sort((a, b) => a - b).map((i) => graph.edges[i]!).filter(keep);
    order = ids.filter((id) => index.position.has(id)).sort((a, b) => index.position.get(a)! - index.position.get(b)!);
  }
  for (const e of edges) addLabel(e.labelId);

  const view: SemanticGraph = {
    ...graph,
    nodes,
    edges,
    rootChildren: scope === null ? graph.rootChildren : [scope],
    order,
    labels,
    meta: { nodeCount: order.length, edgeCount: edges.length, containerCount: order.filter((id) => nodes[id]!.children.length > 0).length },
  };
  return { graph: view, scope, sizing, labelSizes };
}

type ScopeOutcome = { readonly ok: true; readonly result: LayoutResult; readonly determinism: string } | { readonly ok: false; readonly detail: string };

/** One scope's engine on its view, the worker's sequence (DD-06 §3):
 *  `layout -> applyHostFallbacks`, then checked against the view. An abort is
 *  not a failure: it propagates.
 *
 *  With a `cache` (DD-14 C32), a box whose key is cached is not laid out: its
 *  stored outcome is returned, a copy. Only a success is stored, only when
 *  the request was not aborted by the time the box finished, and only
 *  when the engine called none of `ctx.random`, `ctx.measure` (either
 *  member), `ctx.log` and `ctx.sublayout`: its result is then a function of
 *  the key alone (a random draw would also depend on the draws before it in
 *  the request; a measurement on the fonts, which the key does not hold). */
async function runScope(engine: LayoutEngine | undefined, view: LayoutInput, options: Readonly<Record<string, unknown>>, ctx: LayoutContext, cache?: LayoutCache): Promise<ScopeOutcome> {
  if (engine === undefined) return { ok: false, detail: 'not registered in this worker' };
  // A key that cannot be built (fix round 1, item 2) only skips the cache.
  const key = cache === undefined ? undefined : cacheKey(engine, view, options, ctx.metrics);
  const hit = key === undefined ? undefined : cache?.lookup(key, view);
  if (hit !== undefined) return { ok: true, result: structuredClone(hit.result), determinism: hit.determinism };
  let pure = true;
  const scoped: LayoutContext =
    cache === undefined
      ? { ...ctx, options }
      : {
          ...ctx,
          options,
          random: () => {
            pure = false;
            return ctx.random();
          },
          measure: {
            layoutRuns: (runs, box) => {
              pure = false;
              return ctx.measure.layoutRuns(runs, box);
            },
            layoutRunsAsync: (runs, box) => {
              pure = false;
              return ctx.measure.layoutRunsAsync(runs, box);
            },
          },
          log: (level, message, nodeId) => {
            pure = false;
            ctx.log(level, message, nodeId);
          },
          sublayout: (engineId, scope, opts) => {
            pure = false;
            return ctx.sublayout(engineId, scope, opts);
          },
        };
  let raw: LayoutResult;
  try {
    raw = await engine.layout(view, scoped);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
  const shape = describeShapeError(raw);
  if (shape !== null) return { ok: false, detail: shape };
  const result = applyHostFallbacks(view, raw, engine.capabilities, ctx.metrics);
  // `SGL4003` (a warning) is left to the host's validation of the whole
  // result, which reports it once (C29); only an error fails the box.
  let invalid = false;
  checkResult(result, view.graph, (code) => {
    invalid ||= code === 'SGL4002';
  });
  if (invalid) return { ok: false, detail: 'returned invalid geometry' };
  // `ctx.signal` is an input the key does not hold: an engine may return a
  // cheaper result once its request is aborted (fix round 1, item 1).
  if (pure && !ctx.signal.aborted && key !== undefined) cache?.store(key, view, result, engine.capabilities.determinism);
  return { ok: true, result, determinism: engine.capabilities.determinism };
}

// ---------------------------------------------------------------------------
// The per-box cache (DD-14 C32; `perf/b8-cache`).
// ---------------------------------------------------------------------------

interface CacheEntry {
  /** The box's checked result on its view (after the host fallbacks), before
   *  the composer moves it: a copy of the fields the composer uses
   *  (`store`). Never handed out: `runScope` returns a copy. */
  readonly result: LayoutResult;
  readonly determinism: string;
  /** The view's node and edge spans, kept only when the result has notes: a
   *  note's span is the one place a result can carry a span (`fixed`'s
   *  `SGL4020`), so only then must the spans match too. */
  readonly spans: string | undefined;
  /** Estimated size in bytes: the key, the result's JSON and the spans, two
   *  bytes a character. */
  readonly bytes: number;
  /** The generation of the last request that used it. */
  used: number;
}

/** The cache's bounds (DD-14 C32): at most this many boxes, and this many
 *  bytes by `CacheEntry.bytes`. n2000's 200 boxes take ~400 entries (two
 *  generations) and ~4 MB. */
export interface LayoutCacheLimits {
  readonly entries: number;
  readonly bytes: number;
}

export const LAYOUT_CACHE_LIMITS: LayoutCacheLimits = { entries: 2_000, bytes: 32 * 1024 * 1024 };

/**
 * Each box's laid-out result, by its **key** (`cacheKey`): everything its
 * engine and the host fallbacks read (the engine's id, version, API version
 * and capabilities, the box's options, the theme's metrics, and its whole
 * view: nodes, sizes (an inner box's included), labels and their measured
 * sizes, edges, order), as exact JSON. Spans are left out, so an edit
 * elsewhere in the text, which moves every span after it, does not miss (a
 * result with notes also keeps its spans, and a hit needs them equal). Keys
 * are content, compared in full; never object identity across requests.
 *
 * **Policy: the last two requests** (C32, the A9 import cache's rule). An
 * entry used by a request that ran to the end, or by the one before it, is
 * kept; the rest are dropped when a request finishes. A superseded request
 * that stopped part-way ends no generation, so fast typing does not age out
 * the boxes it never reached. One edit at a time changes one box's key, and
 * the old entry stays one more generation (typing a character and deleting it
 * hits). **When full, a new entry is not stored** rather than evicting one
 * not yet reached in this request: a request scans its boxes in the same
 * order every time, and any recency policy over a scan larger than the cache
 * misses on every box (07 §2.1 F24's lesson with an LRU); keeping what is in
 * gives a larger document its partial hits.
 *
 * The cache is cleared when the document's own engine changes, and lives in
 * the worker's lazy `compose` chunk (`composeInWorker`), so a respawned worker
 * starts with an empty one.
 */
export class LayoutCache {
  readonly #entries = new Map<string, CacheEntry>();
  #bytes = 0;
  #generation = 0;
  #root: string | undefined;
  /** Boxes found, and laid out, since the cache was made (for tests and the bench). */
  hits = 0;
  misses = 0;

  constructor(readonly limits: LayoutCacheLimits = LAYOUT_CACHE_LIMITS) {}

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }

  /** A request begins, laid out under `root` (its engine's id and version). */
  begin(root: string): void {
    if (this.#root !== root) this.clear();
    this.#root = root;
  }

  lookup(key: string, view: LayoutInput): CacheEntry | undefined {
    const entry = this.#entries.get(key);
    if (entry !== undefined && (entry.spans === undefined || entry.spans === spansOf(view))) {
      entry.used = this.#generation;
      this.hits += 1;
      return entry;
    }
    this.misses += 1;
    return undefined;
  }

  /** Stores a copy of the fields of `result` the composer uses (fix round 1,
   *  item 2): an engine's extra keys, `diagnostics` and `layers` are dropped
   *  by the composer, so they are not stored. A result whose kept fields are
   *  not plain data (a function, a Symbol, a BigInt, a cycle, a `Map`, ...)
   *  is not stored: it is laid out again next time, never a failed request. */
  store(key: string, view: LayoutInput, result: LayoutResult, determinism: string): void {
    const { bounds, nodes, edges, labels, notes } = result;
    const kept: LayoutResult = { bounds, nodes, edges, labels, ...(notes !== undefined && { notes }) };
    let json: string;
    let copy: LayoutResult;
    try {
      json = JSON.stringify(kept, plainOnly);
      copy = structuredClone(kept);
    } catch {
      return;
    }
    const spans = (notes?.length ?? 0) > 0 ? spansOf(view) : undefined;
    const bytes = 2 * (key.length + json.length + (spans?.length ?? 0));
    const old = this.#entries.get(key);
    const total = this.#bytes - (old?.bytes ?? 0) + bytes;
    if ((old === undefined && this.#entries.size >= this.limits.entries) || total > this.limits.bytes) return;
    this.#entries.set(key, { result: copy, determinism, spans, bytes, used: this.#generation });
    this.#bytes = total;
  }

  /** A request ran to the end: drop what neither it nor the one before used. */
  finish(): void {
    for (const [key, entry] of this.#entries) {
      if (entry.used >= this.#generation - 1) continue;
      this.#entries.delete(key);
      this.#bytes -= entry.bytes;
    }
    this.#generation += 1;
  }
}

/** A `JSON.stringify` replacer that throws on anything but plain data: JSON
 *  would drop a function or a Symbol, or write a `Map` or a class instance
 *  as `{}` (fix round 1, item 2). A null-prototype object is plain. */
function plainOnly(this: unknown, k: string, v: unknown): unknown {
  const raw = (this as Record<string, unknown>)[k];
  if (typeof raw === 'function' || typeof raw === 'symbol') throw new TypeError('not plain data');
  if (typeof raw === 'object' && raw !== null) {
    const proto = Object.getPrototypeOf(raw) as unknown;
    if ((proto !== Object.prototype && proto !== Array.prototype && proto !== null) || Object.getOwnPropertySymbols(raw).length > 0) throw new TypeError('not plain data');
  }
  return v;
}

/** A box's cache key (`LayoutCache`): exact JSON of everything that decides
 *  its result, its nodes' and edges' spans left out. `-0`, `undefined` and
 *  non-finite numbers are kept apart from `0`, a missing key and `null`, and a
 *  string that starts with the marker is escaped, so two different inputs
 *  never share a key. Anything JSON cannot write exactly (`plainOnly`, a
 *  BigInt, a cycle) gives no key: the box is not cached (fix round 1, item 2). */
function cacheKey(engine: LayoutEngine, view: LayoutInput, options: Readonly<Record<string, unknown>>, metrics: LayoutContext['metrics']): string | undefined {
  try {
    const own = new Set<unknown>(view.graph.edges);
    for (const id of Object.keys(view.graph.nodes)) own.add(view.graph.nodes[id as NodeId]);
    return JSON.stringify([engine.id, engine.version, engine.apiVersion, engine.capabilities, options, metrics, view], function (this: unknown, k: string, v: unknown) {
      plainOnly.call(this, k, v);
      if (k === 'span' && own.has(this)) return undefined;
      if (typeof v === 'number') return Object.is(v, -0) ? '\u0000-0' : Number.isFinite(v) ? v : `\u0000${v}`;
      if (v === undefined) return '\u0000u';
      return typeof v === 'string' && v.startsWith('\u0000') ? `\u0000${v}` : v;
    });
  } catch {
    return undefined;
  }
}

/** Every node's and edge's span in a view, as one string. */
function spansOf(view: LayoutInput): string {
  const { nodes, edges } = view.graph;
  return JSON.stringify([Object.keys(nodes).sort().map((id) => nodes[id as NodeId]!.span), edges.map((e) => e.span)]);
}

function checkAbort(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (typeof DOMException !== 'undefined') throw new DOMException('The operation was aborted.', 'AbortError');
  throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

/** `result` moved by `(dx, dy)`; with `snap`, every coordinate and length
 *  on the 1/64 grid after the move (C31). */
function moved(result: LayoutResult, dx: number, dy: number, snap: boolean): LayoutResult {
  if (!snap && dx === 0 && dy === 0) return result;
  const q = snap ? (v: number): number => Math.round(v * 64) / 64 : (v: number): number => v;
  return mapGeometry(
    result,
    (x) => q(x + dx),
    (y) => q(y + dy),
    q,
  );
}

/**
 * Lays out `input` under `root` (the document's engine, with `options`) and
 * every boundary in `plan` under its own engine, and composes one raw
 * `LayoutResult` (DD-14 C23). `engines` looks an engine up by id (the
 * worker's registry). `ctx` is the request's: its `options` are replaced per
 * scope, its `signal` is checked between scopes.
 *
 * The result is raw, as an engine's is after the host fallbacks: the caller
 * validates it against the full graph and quantizes it (`host.ts`,
 * `runHostSequence`).
 *
 * With a `cache` (DD-14 C32; the worker's is `composeInWorker`'s), a box
 * whose key is cached reuses its stored result instead of running its engine;
 * the composed result is byte for byte what it is without one. The root's
 * layer is always laid out.
 */
export async function composeLayout(
  root: LayoutEngine,
  input: LayoutInput,
  options: Readonly<Record<string, unknown>>,
  plan: LayoutPlan,
  engines: (id: string) => LayoutEngine | undefined,
  ctx: LayoutContext,
  cache?: LayoutCache,
): Promise<LayoutResult> {
  // A malformed plan fails the request with one fixed reason (the worker
  // posts it; the host's SGL4011), never a raw TypeError.
  if (!wellFormedPlan(plan)) throw new Error('the request carried a malformed plan');
  cache?.begin(`${root.id}@${root.version}`);
  const { graph } = input;
  const index = viewIndex(graph);

  // 1. The boundaries: visible scopes with a visible child, one per node, in
  //    graph.order.
  const byNode = new Map<NodeId, LayoutScope>();
  for (const s of plan) {
    const node = getOwn(graph.nodes, s.node);
    if (node === undefined || node.hidden || byNode.has(s.node)) continue;
    if (!node.children.some((c) => getOwn(graph.nodes, c)?.hidden === false)) continue;
    byNode.set(s.node, s);
  }
  const boundaries = graph.order.filter((id) => byNode.has(id));
  const active = new Set<NodeId>(boundaries);
  const enclosing = (id: NodeId): NodeId | null => {
    for (let at = getOwn(graph.nodes, id)?.parent ?? null; at !== null; at = getOwn(graph.nodes, at)?.parent ?? null) if (active.has(at)) return at;
    return null;
  };

  // C14: the edges that cross a boundary. An end is in the view of the
  // boundary around it, and a box's end (not at one of its ports) in its own
  // view too; an edge whose ends share no view crosses. A failed box only
  // removes boundaries, so no other edge can come to cross one later.
  const crossesNow = (e: GraphEdge): boolean => {
    const views = (end: GraphEdge['from']): (NodeId | null)[] => (active.has(end.node) && end.port === undefined ? [enclosing(end.node), end.node] : [enclosing(end.node)]);
    const to = views(e.to);
    return !views(e.from).some((v) => to.includes(v));
  };
  const crossers = graph.edges.filter((e) => !e.hidden && e.from.node !== e.to.node && crossesNow(e));
  const edgeAt = new Map<EdgeId, number>(crossers.length === 0 ? [] : graph.edges.map((e, i) => [e.id, i]));
  /** The innermost scope holding both ends (C14). */
  const routingScope = (e: GraphEdge): NodeId | null => {
    const up = new Set<NodeId>();
    for (let at = enclosing(e.from.node); at !== null; at = enclosing(at)) up.add(at);
    for (let at = enclosing(e.to.node); at !== null; at = enclosing(at)) if (up.has(at)) return at;
    return null;
  };
  /** `id` itself if `scope`'s engine places it, else the box directly in
   *  `scope`'s layer that holds it (C14). */
  const representative = (id: NodeId, scope: NodeId | null): NodeId => {
    let at = id;
    for (let up = enclosing(at); up !== scope && up !== null; up = enclosing(at)) at = up;
    return at;
  };

  // 2. Post-order: every box's size is known before its parent's view is built.
  const sizes = new Map<NodeId, Size>();
  const stored = new Map<NodeId, LayoutResult>();
  const failed = new Map<NodeId, string>();
  /** Each standing scope's edges and lifted edges, from its last view. */
  const edgesOf = new Map<NodeId | null, readonly GraphEdge[]>();
  const liftsOf = new Map<NodeId | null, readonly Lift[]>();
  /** Every node each stored box holds, its nested boxes' included, relative
   *  to the box's frame: what the port rule reads. Kept only when an edge
   *  crosses a boundary. */
  const locals = new Map<NodeId, Map<NodeId, NodeLayout>>();
  const dissolve = (id: NodeId, detail: string): void => {
    active.delete(id);
    sizes.delete(id);
    stored.delete(id);
    edgesOf.delete(id);
    liftsOf.delete(id);
    locals.delete(id);
    failed.set(id, detail);
  };

  /** The edges whose routing scope is `scope`, lifted, each lifted end on a
   *  boundary port of its box (C16), under an engine that routes and has
   *  ports. An end the rule cannot place, and an edge between a box and a
   *  node inside it, are left to be drawn end to end. Every other end, in
   *  `plain` (the view's own edges) or a lifted edge, on a box that has
   *  boundary ports gets one too, on the box's frame (no leg): ELK puts an
   *  end with no port on a `FIXED_POS` node at its corner
   *  (`spike-ports.test.ts`). A self-loop on a box keeps its ends. */
  const liftsFor = (scope: NodeId | null, engine: LayoutEngine | undefined, opts: Readonly<Record<string, unknown>>, plain: readonly GraphEdge[]): Lift[] => {
    if (crossers.length === 0 || engine === undefined || !engine.capabilities.ports || engine.capabilities.edgeRouting === 'straight') return [];
    const [leaving, entering] = FLOW[String(opts['direction'])] ?? FLOW['down']!;
    interface Pending {
      readonly box: NodeId;
      readonly node: NodeId;
      readonly nodePort: PortId | undefined;
      position: PortPosition;
      port: PortId;
    }
    const pending = (box: NodeId, end: GraphEdge['from'], flow: Side): Pending | null => {
      const local = locals.get(box);
      const size = sizes.get(box);
      const v = local?.get(end.node);
      const node = getOwn(graph.nodes, end.node);
      if (local === undefined || size === undefined || v === undefined || node === undefined) return null;
      const spec = end.port === undefined ? undefined : node.ports.find((p) => p.id === end.port);
      const point = end.port !== undefined && v.ports !== undefined ? getOwn(v.ports, end.port)?.point : undefined;
      const mine = new Set<NodeId>([box, end.node]);
      for (let at = node.parent; at !== null && at !== box; at = getOwn(graph.nodes, at)?.parent ?? null) mine.add(at);
      const obstacles = end.node === box ? [] : [...local].filter(([id]) => !mine.has(id)).map(([, l]) => l.frame);
      const titleId = getOwn(graph.nodes, box)?.labelId;
      const title = end.node === box ? undefined : stored.get(box)?.labels.find((l) => l.labelId === titleId)?.frame;
      if (title !== undefined) obstacles.push(title);
      const port = spec !== undefined && point !== undefined ? { point, side: spec.side } : undefined;
      const position = boundaryPort(size, { shape: node.shape, frame: v.frame, ...(port !== undefined && { port }), flow, obstacles });
      return { box, node: end.node, nodePort: end.port, position, port: '' as PortId };
    };
    // Each edge with the box at each end that gets a port, if any.
    const found: [GraphEdge, NodeId | undefined, NodeId | undefined][] = [];
    for (const e of crossers) {
      if (!crossesNow(e) || routingScope(e) !== scope) continue;
      const from = representative(e.from.node, scope);
      const to = representative(e.to.node, scope);
      if (from !== to) found.push([e, from === e.from.node ? undefined : from, to === e.to.node ? undefined : to]);
    }
    const ported = new Set<NodeId | undefined>(found.flatMap(([, from, to]) => [from, to]));
    const own = (end: GraphEdge['from']): NodeId | undefined => (end.port === undefined && ported.has(end.node) ? end.node : undefined);
    for (const f of found) {
      f[1] ??= own(f[0].from);
      f[2] ??= own(f[0].to);
    }
    for (const e of plain) if (e.from.node !== e.to.node && (own(e.from) ?? own(e.to)) !== undefined) found.push([e, own(e.from), own(e.to)]);
    found.sort((a, b) => edgeAt.get(a[0].id)! - edgeAt.get(b[0].id)!);

    const lifts: [GraphEdge, Pending | undefined, Pending | undefined][] = [];
    const onBox = new Map<NodeId, Pending[]>();
    for (const [e, from, to] of found) {
      const tail = from === undefined ? undefined : pending(from, e.from, leaving);
      const head = to === undefined ? undefined : pending(to, e.to, entering);
      if (tail === null || head === null) continue;
      lifts.push([e, tail, head]);
      for (const p of [tail, head]) if (p !== undefined) onBox.set(p.box, [...(onBox.get(p.box) ?? []), p]);
    }
    // C16 step 5, then each port an id no document can write: `#` is not in
    // a port reference's syntax, and an id the box declares is skipped.
    for (const [box, list] of onBox) {
      const spread = spreadPorts(sizes.get(box)!, list.map((p) => p.position));
      const taken = new Set<string>(getOwn(graph.nodes, box)!.ports.map((p) => p.id));
      let k = 0;
      list.forEach((p, i) => {
        while (taken.has(`#${k}`)) k += 1;
        p.position = spread[i]!;
        p.port = `#${k}` as PortId;
        k += 1;
      });
    }
    const liftEnd = (p: Pending | undefined): LiftEnd | undefined => (p === undefined ? undefined : { box: p.box, port: p.port, position: p.position, node: p.node, nodePort: p.nodePort });
    return lifts.map(([edge, tail, head]) => ({ edge, from: liftEnd(tail), to: liftEnd(head) }));
  };

  /** `view` with `lifts` in it (C17): each lifted edge in `graph.edges` order,
   *  from and to its boundary ports, with no arrowhead (C20: the host reserves
   *  them at the real ends once the legs are joined); each port on its box,
   *  in `portPositions`; each lifted edge's label. */
  const liftedView = (view: LayoutInput, lifts: readonly Lift[]): LayoutInput => {
    if (lifts.length === 0) return view;
    const nodes: Record<NodeId, GraphNode> = { ...view.graph.nodes };
    const positions: Record<NodeId, Record<string, PortPosition>> = {};
    const labels: Record<LabelId, LabelSpec> = { ...view.graph.labels };
    const labelSizes: Record<LabelId, Size> = { ...view.labelSizes };
    const ids = new Set(lifts.map((l) => l.edge.id));
    const edges: GraphEdge[] = view.graph.edges.filter((e) => !ids.has(e.id));
    for (const { edge, from, to } of lifts) {
      for (const end of [from, to]) {
        if (end === undefined) continue;
        const node = getOwn(nodes, end.box)!;
        setOwn(nodes, end.box, { ...node, ports: [...node.ports, { id: end.port, side: end.position.side }] });
        const at = getOwn(positions, end.box) ?? {};
        setOwn(positions, end.box, at);
        setOwn(at, end.port, end.position);
      }
      edges.push({ ...edge, from: from === undefined ? edge.from : { node: from.box, port: from.port }, to: to === undefined ? edge.to : { node: to.box, port: to.port }, directed: 'none' });
      const spec = edge.labelId === null ? undefined : getOwn(graph.labels, edge.labelId);
      if (spec === undefined) continue;
      setOwn(labels, spec.id, spec);
      const size = getOwn(input.labelSizes, spec.id);
      if (size !== undefined) setOwn(labelSizes, spec.id, size);
    }
    edges.sort((a, b) => edgeAt.get(a.id)! - edgeAt.get(b.id)!);
    return { ...view, graph: { ...view.graph, nodes, edges, labels, meta: { ...view.graph.meta, edgeCount: edges.length } }, labelSizes, portPositions: positions };
  };

  /** One scope's view, with its lifted edges. */
  const viewOf = (scope: NodeId | null, engine: LayoutEngine | undefined, opts: Readonly<Record<string, unknown>>) => {
    const boxes = innerBoxes(graph, scope, sizes, active);
    const plain = layoutView(input, scope, boxes, index);
    const lifts = liftsFor(scope, engine, opts, plain.graph.edges);
    return { boxes, lifts, view: liftedView(plain, lifts) };
  };

  /** Runs one scope; a box it placed at another size than its own engine gave
   *  it is dissolved and the scope run again (fix round 1, item 3): a box is
   *  never drawn at a size its parent did not place. */
  const runLayer = async (scope: NodeId | null, engine: LayoutEngine | undefined, opts: Readonly<Record<string, unknown>>): Promise<{ readonly view: LayoutInput; readonly lifts: readonly Lift[]; readonly outcome: ScopeOutcome }> => {
    for (;;) {
      const { boxes, lifts, view } = viewOf(scope, engine, opts);
      const outcome = await runScope(engine, view, opts, ctx, cache);
      if (!outcome.ok) return { view, lifts, outcome };
      const resized = [...boxes].filter(([id, size]) => {
        const f = getOwn(outcome.result.nodes, id)?.frame;
        return f !== undefined && (Math.abs(f.w - size.w) > 1 / 64 || Math.abs(f.h - size.h) > 1 / 64);
      });
      if (resized.length === 0) return { view, lifts, outcome };
      for (const [id] of resized) dissolve(id, "resized by its parent's engine");
    }
  };
  for (let i = boundaries.length - 1; i >= 0; i -= 1) {
    checkAbort(ctx.signal);
    const id = boundaries[i]!;
    const scope = byNode.get(id)!;
    const { view, lifts, outcome } = await runLayer(id, engines(scope.engine), scope.options);
    const frame = outcome.ok ? getOwn(outcome.result.nodes, id)?.frame : undefined;
    if (outcome.ok && frame !== undefined) {
      const local = moved(outcome.result, -frame.x, -frame.y, outcome.determinism === 'quantized');
      stored.set(id, local);
      const own = getOwn(local.nodes, id)!.frame;
      sizes.set(id, { w: own.w, h: own.h });
      edgesOf.set(id, view.graph.edges);
      liftsOf.set(id, lifts);
      if (crossers.length > 0) locals.set(id, localNodes(id, local, locals));
      continue;
    }
    // C28: dissolve. Its layer joins its parent's view; its inner boxes stay.
    dissolve(id, outcome.ok ? 'returned invalid geometry' : outcome.detail);
  }

  // 3. The root. Its own failure is today's: a throw rejects, a bad shape is
  //    returned for the host to reject.
  checkAbort(ctx.signal);
  let rootView: LayoutInput;
  let rootRaw: LayoutResult;
  for (;;) {
    const { boxes, lifts, view } = viewOf(null, root, options);
    rootView = view;
    liftsOf.set(null, lifts);
    rootRaw = await root.layout(rootView, { ...ctx, options });
    if (describeShapeError(rootRaw) !== null) return rootRaw;
    const resized = [...boxes].filter(([id, size]) => {
      const f = getOwn(rootRaw.nodes, id)?.frame;
      return f !== undefined && (Math.abs(f.w - size.w) > 1 / 64 || Math.abs(f.h - size.h) > 1 / 64);
    });
    if (resized.length === 0) break;
    for (const [id] of resized) dissolve(id, "resized by its parent's engine");
  }
  checkAbort(ctx.signal);
  const rootResult = applyHostFallbacks(rootView, rootRaw, root.capabilities, ctx.metrics);
  edgesOf.set(null, rootView.graph.edges);
  const assigned = new Set<EdgeId>();
  for (const list of edgesOf.values()) for (const e of list) assigned.add(e.id);
  const lifted = new Map<EdgeId, Lift>();
  for (const list of liftsOf.values()) for (const l of list) lifted.set(l.edge.id, l);

  // `{parent}` is the engine that really laid each dissolved box out: its
  // nearest enclosing boundary that is still one after every failure (fix
  // round 1, item 1), or the root's.
  const notesOf = new Map<NodeId, EngineNote>();
  for (const [id, detail] of failed) {
    const scope = byNode.get(id)!;
    const parent = enclosing(id);
    notesOf.set(id, {
      code: 'SGL4013',
      span: scope.span ?? graph.nodes[id]!.span,
      params: { id: scope.engine, node: id, detail: workerText(detail), parent: parent === null ? root.id : byNode.get(parent)!.engine },
    });
  }

  // 4. Pre-order: move each box by its place in its (already placed) parent.
  const nodes: Record<NodeId, NodeLayout> = { ...rootResult.nodes };
  const edges: Record<EdgeId, LayoutResult['edges'][EdgeId]> = { ...rootResult.edges };
  const labels: LabelPlacement[] = [...rootResult.labels];
  const notes: EngineNote[] = [...(rootResult.notes ?? [])];
  for (const id of boundaries) {
    const note = notesOf.get(id);
    if (note !== undefined) notes.push(note);
    const local = stored.get(id);
    const placed = getOwn(nodes, id);
    if (local === undefined || placed === undefined) continue;
    const abs = moved(local, placed.frame.x, placed.frame.y, false);
    for (const [nid, layout] of Object.entries(abs.nodes)) setOwn(nodes, nid as NodeId, layout);
    // The box's own ports are its parent's (C22); its boundary ports are the
    // host's, and are not drawn.
    const self = getOwn(abs.nodes, id)!;
    const authored = getOwn(graph.nodes, id)!.ports;
    const ports = placed.ports === undefined || authored.length === 0 ? undefined : Object.fromEntries(Object.entries(placed.ports).filter(([p]) => authored.some((a) => a.id === p)));
    setOwn(nodes, id, ports === undefined ? self : { ...self, ports });
    for (const [eid, layout] of Object.entries(abs.edges)) setOwn(edges, eid as EdgeId, layout);
    labels.push(...abs.labels);
    notes.push(...(abs.notes ?? []));
  }

  let merged: LayoutResult = { bounds: rootResult.bounds, nodes, edges, labels, ...(notes.length > 0 && { notes }) };

  // 5a. Lifted edges: the routing scope's route, joined at each lifted end to
  //     a straight leg from where its port landed (C19), then the arrowheads
  //     reserved at the real ends only (C20), as on any engine's route.
  if (lifted.size > 0) {
    const joined: Record<EdgeId, EdgeLayout> = {};
    const own: GraphEdge[] = [];
    for (const e of graph.edges) {
      const l = lifted.get(e.id);
      const layout = getOwn(edges, e.id);
      if (l === undefined || layout === undefined) continue;
      setOwn(joined, e.id, joinLegs(graph, nodes, layout, l));
      own.push(e);
    }
    const reserved = finishEngineRoutes({ ...input, graph: { ...graph, edges: own } }, { ...merged, edges: joined }, ctx.metrics).edges;
    for (const e of own) setOwn(edges, e.id, getOwn(reserved, e.id)!);
  }

  // 5b. Edges across a boundary that no view holds, end to end (C15), and
  //     their labels (C21).
  const crossing = graph.edges.filter((e) => !e.hidden && !assigned.has(e.id));
  if (crossing.length > 0) {
    merged = routeStraight(input, merged, ctx.metrics);
    const own: Record<LabelId, LabelSpec> = {};
    for (const e of crossing) {
      if (e.labelId === null) continue;
      const spec = getOwn(graph.labels, e.labelId);
      if (spec !== undefined) setOwn(own, e.labelId, spec);
    }
    labels.push(...placeLabels({ ...input, graph: { ...graph, labels: own } }, merged, ctx.metrics).labels);
  }

  // One canonical order, whichever scope placed what: nodes in `graph.order`,
  // edges in `graph.edges` order, labels by id (`placeLabels`' own order). So
  // a `grid` box in a `grid` document gives `grid`'s own result (C31).
  const orderedNodes: Record<NodeId, NodeLayout> = {};
  for (const id of [...graph.order, ...(Object.keys(nodes).sort() as NodeId[])]) {
    const layout = getOwn(nodes, id);
    if (layout !== undefined && !Object.hasOwn(orderedNodes, id)) setOwn(orderedNodes, id, layout);
  }
  const orderedEdges: Record<EdgeId, LayoutResult['edges'][EdgeId]> = {};
  for (const e of graph.edges) {
    const layout = getOwn(merged.edges, e.id);
    if (layout !== undefined) setOwn(orderedEdges, e.id, layout);
  }
  labels.sort((a, b) => (a.labelId < b.labelId ? -1 : a.labelId > b.labelId ? 1 : 0));
  // A request aborted after its last check did not run to the end either
  // (fix round 1, item 3): it ends no generation.
  if (!ctx.signal.aborted) cache?.finish();
  return { ...merged, nodes: orderedNodes, edges: orderedEdges, labels };
}

/** The worker's cache: one per worker, because this module is loaded once per
 *  worker (the lazy `compose` chunk), so a respawned worker starts empty. */
const WORKER_CACHE = new LayoutCache();

/** `composeLayout` with the worker's cache (DD-14 C32): what the worker's
 *  lazy loader hands the runtime (`apps/web/src/layout.worker.ts`). */
export const composeInWorker: typeof composeLayout = (root, input, options, plan, engines, ctx) => composeLayout(root, input, options, plan, engines, ctx, WORKER_CACHE);

/** The active boxes directly inside `scope`'s layer that are laid out, with
 *  their sizes. */
function innerBoxes(graph: SemanticGraph, scope: NodeId | null, sizes: ReadonlyMap<NodeId, Size>, active: ReadonlySet<NodeId>): ReadonlyMap<NodeId, Size> {
  const out = new Map<NodeId, Size>();
  for (const [id, size] of sizes) {
    if (!active.has(id)) continue;
    let at = getOwn(graph.nodes, id)?.parent ?? null;
    while (at !== null && !active.has(at)) at = getOwn(graph.nodes, at)?.parent ?? null;
    if (at === scope) out.set(id, size);
  }
  return out;
}

/** Every node a stored box holds, relative to its frame: its own result's,
 *  and each inner box's (already kept, post-order) moved by that box's place
 *  in it. Frames and ports only: what the port rule reads. */
function localNodes(id: NodeId, local: LayoutResult, kept: ReadonlyMap<NodeId, ReadonlyMap<NodeId, NodeLayout>>): Map<NodeId, NodeLayout> {
  const all = new Map<NodeId, NodeLayout>();
  for (const nid of Object.keys(local.nodes) as NodeId[]) {
    const layout = getOwn(local.nodes, nid)!;
    all.set(nid, layout);
    const inner = nid === id ? undefined : kept.get(nid);
    if (inner === undefined) continue;
    const { x: dx, y: dy } = layout.frame;
    for (const [k, l] of inner) {
      if (k === nid) continue;
      const ports = l.ports === undefined ? undefined : Object.fromEntries(Object.entries(l.ports).map(([p, at]) => [p, { ...at, point: { x: at.point.x + dx, y: at.point.y + dy } }]));
      all.set(k, { frame: { ...l.frame, x: l.frame.x + dx, y: l.frame.y + dy }, ...(ports !== undefined && { ports }) });
    }
  }
  return all;
}

/** A lifted edge's route with a straight leg at each lifted end, from where
 *  its port landed to the real endpoint (C16 step 3, C19), and the normals at
 *  those ends along the legs. */
function joinLegs(graph: SemanticGraph, nodes: Readonly<Record<NodeId, NodeLayout>>, layout: EdgeLayout, lift: Lift): EdgeLayout {
  const leg = (end: LiftEnd | undefined, at: Point): Point | undefined => {
    const v = end === undefined ? undefined : getOwn(nodes, end.node);
    const node = end === undefined ? undefined : getOwn(graph.nodes, end.node);
    if (end === undefined || v === undefined || node === undefined) return undefined;
    const port = end.nodePort !== undefined && v.ports !== undefined ? getOwn(v.ports, end.nodePort)?.point : undefined;
    const to = legEnd(node.shape, v.frame, port, at, end.position.side);
    return to.x === at.x && to.y === at.y ? undefined : to;
  };
  let { start, end, route, startNormal, endNormal } = layout;
  const head = leg(lift.to, layout.end);
  if (head !== undefined) {
    route = [...route, { t: 'L', to: head }];
    endNormal = unit(head.x - end.x, head.y - end.y) ?? endNormal;
    end = head;
  }
  const tail = leg(lift.from, layout.start);
  if (tail !== undefined) {
    route = [{ t: 'L', to: start }, ...route];
    startNormal = unit(tail.x - start.x, tail.y - start.y) ?? startNormal;
    start = tail;
  }
  return { ...layout, start, end, route, ...(startNormal !== undefined && { startNormal }), ...(endNormal !== undefined && { endNormal }) };
}

/** The engine that places each node (DD-14 C3): its innermost enclosing
 *  boundary's, or the root's. For conformance check 3's pin exemption. */
export function placingEngines(graph: SemanticGraph, plan: LayoutPlan, rootEngine: string): (id: NodeId) => string {
  const byNode = new Map<NodeId, string>();
  for (const s of plan) if (!byNode.has(s.node)) byNode.set(s.node, s.engine);
  return (id) => {
    for (let at = getOwn(graph.nodes, id)?.parent ?? null; at !== null; at = getOwn(graph.nodes, at)?.parent ?? null) {
      const e = byNode.get(at);
      if (e !== undefined) return e;
    }
    return rootEngine;
  };
}
