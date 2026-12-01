/**
 * `@sgl/layout-api/conformance` — the harness every engine is held to (DD-06 §8).
 *
 * For each case (a `LayoutInput` the caller built from a corpus document —
 * this package may not import `@sgl/theme`/`@sgl/measure`, so it cannot build
 * one itself), the engine is run through exactly the sequence a real request
 * takes in the worker (`engine.layout -> applyHostFallbacks -> quantize`,
 * `worker-runtime.ts` and `host.ts`), and six checks are made:
 *
 * 1. the result passes `validateResult` (no error; warnings are reported);
 * 2. two runs are byte-identical after quantization (`bitwise` engines also
 *    before it; `best-effort` engines are skipped, ADR-0004);
 * 3. no two sibling frames overlap (a container may enclose its own
 *    descendants; siblings are compared whether leaves or containers). For
 *    an engine that declares `pins`, two siblings that both have a `@pin`
 *    are exempt: the author placed them (F28, DD-12 §17 item 9);
 * 4. the case named `timedCase` (the 1 000-node graph) finishes inside the
 *    engine's timeout;
 * 5. an engine claiming `labelPlacement: true` returns a `LabelPlacement` for
 *    every visible label;
 * 6. every edge end is within `arrowSize` of its node's frame, or its port
 *    (fix round 1, item 11);
 * 7. the engine honours `scope` (DD-14 C35): for every container with a
 *    visible child, the engine run on that container's view (`layoutView`,
 *    `@sgl/layout-api/compose`) with `scope` = the container places exactly
 *    the view's nodes, the container's own frame included, and passes
 *    `validateResult`. This is what makes an engine safe to name on a
 *    container: one that fails it is dissolved there (DD-14 C28).
 *
 * A case may carry a plan (DD-14 C40): it is then run as a request with that
 * plan runs (`composeLayout`, the engines from `ConformanceOptions.engines`),
 * and checks 1–6 are made on the composed result. Check 7 is the engine's
 * own and is made on cases without a plan.
 *
 * Check 1 fails on *error* diagnostics only; a warning such as `SGL4003` is
 * reported in `validation` but passes.
 *
 * Plus one *warning*, not a check (DD-06 §6.3, Stage K decision K4): route
 * segments that cross the frame of a container unrelated to the edge — one
 * that encloses neither endpoint. ELK's orthogonal router across hierarchy
 * boundaries is the known source; the count is collected and reported, not
 * failed, until the rate is known.
 *
 * Pure apart from the injected clock, so it runs the same under Node and in a
 * browser. Design: Architecture §4.6, DD-06 §8. Grows to ~40 graphs; the MVP
 * set is the `corpus/` documents.
 */

import type { EdgeId, GraphNode, LabelId, NodeId, PathSeg, Point, Rect, SemanticGraph, Size } from '@sgl/core';
import type { LayoutContext, LayoutEngine, LayoutInput, LayoutResult, ResolvedThemeMetricsView } from './contract.js';
import { composeLayout, layoutView, placingEngines, type LayoutPlan } from './compose.js';
import { applyHostFallbacks } from './fallbacks.js';
import { pinOf } from './pin.js';
import { DEFAULT_ENGINE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } from './host.js';
import { describeShapeError, quantize, validateResult } from './validate.js';

export interface ConformanceCase {
  readonly name: string;
  readonly input: LayoutInput;
  /** Per-container engines (DD-14 C40): the case is composed, as a request
   *  with this plan is. Needs `ConformanceOptions.engines`. */
  readonly plan?: LayoutPlan;
}

export interface ConformanceOptions {
  readonly metrics: ResolvedThemeMetricsView;
  /** The engine options bag (`ctx.options`). Default `{}`. */
  readonly options?: Readonly<Record<string, unknown>>;
  /** Check 4's budget. Default: the host's own timeout for this engine
   *  (`DEFAULT_ENGINE_TIMEOUT_MS[engine.id] ?? DEFAULT_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
  /** The case check 4 is made on. */
  readonly timedCase?: string;
  /** A millisecond clock for check 4 (injected: `performance.now` is banned
   *  below `apps/web`, DD-00 §3). */
  readonly now: () => number;
  /** Looks up a plan's engines by id (the worker's registry). */
  readonly engines?: (id: string) => LayoutEngine | undefined;
  /** Check 7. Default `true`. */
  readonly scopes?: boolean;
}

export interface HierarchyCrossing {
  readonly edge: EdgeId;
  readonly container: NodeId;
}

export interface CaseReport {
  readonly name: string;
  /** Check 1: every diagnostic `validateResult` gave (errors fail). */
  readonly validation: ReturnType<typeof validateResult>;
  /** Check 2; `null` for a `best-effort` engine (not checked). */
  readonly deterministic: boolean | null;
  /** Check 3. */
  readonly siblingOverlaps: readonly (readonly [NodeId, NodeId])[];
  /** Check 4: the first run's wall time; `withinTimeout` only on `timedCase`. */
  readonly ms: number;
  readonly withinTimeout: boolean | null;
  /** Check 5; empty for an engine with `labelPlacement: false`. */
  readonly missingLabels: readonly LabelId[];
  /** Check 6: edge ends further than `arrowSize` from their node. */
  readonly detached: readonly DetachedEnd[];
  /** Check 7: the containers it was made on (none for a case with a plan). */
  readonly scopes: readonly NodeId[];
  /** The K4 warning (not a failure). */
  readonly crossings: readonly HierarchyCrossing[];
  /** The quantized result of the first run, for callers that assert more. */
  readonly result: LayoutResult;
}

export interface ConformanceReport {
  readonly engine: string;
  readonly cases: readonly CaseReport[];
  /** Human-readable failures of checks 1–6; empty means the engine passes. */
  readonly failures: readonly string[];
  /** Crossings per case (only cases with any). */
  readonly crossingCounts: Readonly<Record<string, number>>;
}

const SEED = 1;

/** A `LayoutContext` for an in-process run: seeded `random` (mulberry32, the
 *  worker runtime's generator), no measure RPC (an engine that needs one is
 *  outside the MVP corpus), no `sublayout`. */
export function conformanceContext(options: Readonly<Record<string, unknown>>, metrics: ResolvedThemeMetricsView): LayoutContext {
  return {
    options,
    metrics,
    measure: {
      layoutRuns(): never {
        throw new Error('conformance: ctx.measure is not available in-process.');
      },
      layoutRunsAsync(): Promise<never> {
        return Promise.reject(new Error('conformance: ctx.measure is not available in-process.'));
      },
    },
    random: seeded(SEED),
    signal: new AbortController().signal,
    log: () => {},
    sublayout: () => Promise.reject(new Error('sublayout is reserved, not implemented (DD-06 §2).')),
  };
}

/** What a real request produces: `engine.layout -> applyHostFallbacks ->
 *  quantize(…, 64)` — `worker-runtime.ts` then `host.ts`, in one process.
 *  `raw` is the engine's own output, before any fallback.
 *
 *  With a non-empty plan (DD-14 C40), what a request with that plan
 *  produces: `composeLayout` (which applies the fallbacks per view), then
 *  `quantize`; `raw` is the composed result. An empty plan is today's path. */
export async function runHostSequence(
  engine: LayoutEngine,
  input: LayoutInput,
  options: Readonly<Record<string, unknown>>,
  metrics: ResolvedThemeMetricsView,
  compose?: { readonly plan: LayoutPlan; readonly engines: (id: string) => LayoutEngine | undefined },
): Promise<{ readonly raw: LayoutResult; readonly result: LayoutResult }> {
  if (compose !== undefined && compose.plan.length > 0) {
    const composed = await composeLayout(engine, input, options, compose.plan, compose.engines, conformanceContext(options, metrics));
    return { raw: composed, result: describeShapeError(composed) === null ? quantize(composed, 64) : composed };
  }
  const raw = await engine.layout(input, conformanceContext(options, metrics));
  if (describeShapeError(raw) !== null) return { raw, result: raw };
  return { raw, result: quantize(applyHostFallbacks(input, raw, engine.capabilities, metrics), 64) };
}

export async function runConformance(
  engine: LayoutEngine,
  cases: readonly ConformanceCase[],
  opts: ConformanceOptions,
): Promise<ConformanceReport> {
  const options = opts.options ?? {};
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ENGINE_TIMEOUT_MS[engine.id] ?? DEFAULT_TIMEOUT_MS;
  const failures: string[] = [];
  const reports: CaseReport[] = [];
  const crossingCounts: Record<string, number> = {};

  for (const c of cases) {
    const compose = c.plan === undefined ? undefined : { plan: c.plan, engines: opts.engines ?? (() => undefined) };
    const t0 = opts.now();
    const first = await runHostSequence(engine, c.input, options, opts.metrics, compose);
    const ms = opts.now() - t0;
    const second = await runHostSequence(engine, c.input, options, opts.metrics, compose);

    const validation = validateResult(first.result, c.input.graph, engine.id);
    for (const d of validation) if (d.severity === 'error') failures.push(`${c.name}: check 1 (validateResult): ${d.message}`);

    let deterministic: boolean | null = null;
    if (engine.capabilities.determinism !== 'best-effort') {
      deterministic = JSON.stringify(first.result) === JSON.stringify(second.result);
      if (engine.capabilities.determinism === 'bitwise') deterministic &&= JSON.stringify(first.raw) === JSON.stringify(second.raw);
      if (!deterministic) failures.push(`${c.name}: check 2 (two runs differ after quantization)`);
    }

    // F28 (DD-12 §17 item 9): an engine that places nodes at their `@pin`
    // may put two of them on top of each other, because the author did.
    // Under a plan, the engine that placed the node is the one asked (DD-14 C10).
    const placer = c.plan === undefined ? () => engine.id : placingEngines(c.input.graph, c.plan, engine.id);
    const pinsOf = (id: string): boolean => (id === engine.id ? engine : opts.engines?.(id))?.capabilities.pins === true;
    const pinned =
      c.plan === undefined
        ? engine.capabilities.pins === true
          ? (id: NodeId) => pinnedNode(c.input.graph, id)
          : undefined
        : (id: NodeId) => pinsOf(placer(id)) && pinnedNode(c.input.graph, id);
    const siblingOverlaps = describeShapeError(first.result) === null ? siblingLeafOverlaps(c.input.graph, first.result, pinned) : [];
    for (const [a, b] of siblingOverlaps) failures.push(`${c.name}: check 3 (siblings '${a}' and '${b}' overlap)`);

    const withinTimeout = c.name === opts.timedCase ? ms <= timeoutMs : null;
    if (withinTimeout === false) failures.push(`${c.name}: check 4 (${Math.round(ms)} ms, over the ${timeoutMs} ms timeout)`);

    const missingLabels = engine.capabilities.labelPlacement ? missingLabelPlacements(c.input.graph, first.raw) : [];
    for (const id of missingLabels) failures.push(`${c.name}: check 5 (no LabelPlacement for '${id}')`);

    const detached = describeShapeError(first.result) === null ? detachedEdges(c.input.graph, first.result, opts.metrics.arrowSize) : [];
    for (const d of detached) failures.push(`${c.name}: check 6 (edge '${d.edge}' ${d.end} is ${d.distance.toFixed(2)} px from its node)`);

    const crossings = describeShapeError(first.result) === null ? hierarchyCrossings(c.input.graph, first.result) : [];
    if (crossings.length > 0) crossingCounts[c.name] = crossings.length;

    const scopes = c.plan === undefined && opts.scopes !== false ? scopeContainers(c.input.graph) : [];
    for (const scope of scopes) {
      const problem = await scopeProblem(engine, c.input, scope, options, opts.metrics);
      if (problem !== null) failures.push(`${c.name}: check 7 (scope '${scope}': ${problem})`);
    }

    reports.push({ name: c.name, validation, deterministic, siblingOverlaps, ms, withinTimeout, missingLabels, detached, scopes, crossings, result: first.result });
  }

  if (opts.timedCase !== undefined && !cases.some((c) => c.name === opts.timedCase)) {
    failures.push(`check 4: no case named '${opts.timedCase}'`);
  }
  return { engine: engine.id, cases: reports, failures, crossingCounts };
}

/** Check 3: no two sibling frames overlap, at every level including the
 *  root — leaves and containers alike (fix round 1, item 18: it compared leaf
 *  pairs only). Siblings are never each other's ancestors; a container
 *  enclosing its own descendants is not an overlap. Touching edges are not an
 *  overlap. Kept under its original name; `siblingOverlaps` is the same.
 *
 *  `exempt` (F28): a pair is skipped when both of its nodes are exempt. The
 *  suite passes the nodes with a `@pin` for an engine that declares `pins`:
 *  two nodes the author placed may overlap on purpose, but a node the engine
 *  placed may not overlap anything. */
export function siblingLeafOverlaps(
  graph: SemanticGraph,
  result: LayoutResult,
  exempt?: (id: NodeId) => boolean,
): readonly (readonly [NodeId, NodeId])[] {
  const violations: (readonly [NodeId, NodeId])[] = [];
  const EPS = 1e-6;
  const overlaps = (a: Rect, b: Rect): boolean =>
    a.x + EPS < b.x + b.w && b.x + EPS < a.x + a.w && a.y + EPS < b.y + b.h && b.y + EPS < a.y + a.h;
  const check = (ids: readonly NodeId[]): void => {
    const visible = ids.filter((id) => graph.nodes[id]?.hidden === false);
    for (let i = 0; i < visible.length; i += 1) {
      for (let j = i + 1; j < visible.length; j += 1) {
        const a = result.nodes[visible[i]!];
        const b = result.nodes[visible[j]!];
        if (exempt !== undefined && exempt(visible[i]!) && exempt(visible[j]!)) continue;
        if (a !== undefined && b !== undefined && overlaps(a.frame, b.frame)) violations.push([visible[i]!, visible[j]!]);
      }
    }
  };
  check(graph.rootChildren);
  for (const id of graph.order) {
    const n = graph.nodes[id];
    if (n !== undefined && !n.hidden && n.children.length > 0) check(n.children);
  }
  return violations;
}

export const siblingOverlaps = siblingLeafOverlaps;

/** Check 7's containers: every visible node with a visible child, in
 *  `graph.order`. */
function scopeContainers(graph: SemanticGraph): readonly NodeId[] {
  return graph.order.filter((id) => graph.nodes[id]?.children.some((k) => graph.nodes[k]?.hidden === false) === true);
}

/** Check 7's box size: odd, on the 1/64 grid, and unlike any sizing an
 *  engine could arrive at by itself. */
export const SCOPE_CHECK_BOX: Size = { w: 37.25, h: 23.5 };

/**
 * Check 7 (DD-14 C35; fix round 1, item 2) for one container, two runs:
 *
 * 1. **As the composer runs a boundary.** The container's view (`layoutView`),
 *    `scope` = the container, the inner containers directly in its layer
 *    given as boxes: leaves whose `sizing.fixed` is `SCOPE_CHECK_BOX` and whose
 *    `intrinsic` is 1 x 1. Through the host fallbacks, the result places
 *    exactly the view's visible nodes, the container's own frame included,
 *    each box at exactly `SCOPE_CHECK_BOX`, and passes `validateResult`.
 * 2. **On the whole graph.** The document's own input with `scope` = the
 *    container, the engine alone: it places exactly the container and its
 *    visible descendants. This is what tells a scoped layout from a
 *    whole-graph one, since a view holds nothing outside its scope.
 *
 * `null` when both hold; otherwise what went wrong.
 */
export async function scopeProblem(
  engine: LayoutEngine,
  input: LayoutInput,
  scope: NodeId,
  options: Readonly<Record<string, unknown>>,
  metrics: ResolvedThemeMetricsView,
): Promise<string | null> {
  const { graph } = input;
  const quote = (ids: readonly string[]): string => ids.map((id) => `'${id}'`).join(', ');
  const nodeSet = (want: readonly NodeId[], got: LayoutResult): string[] => {
    const wanted = new Set<string>(want);
    const missing = want.filter((id) => got.nodes[id] === undefined);
    const extra = Object.keys(got.nodes)
      .filter((id) => !wanted.has(id))
      .sort();
    return [...(missing.length > 0 ? [`missing ${quote(missing)}`] : []), ...(extra.length > 0 ? [`extra ${quote(extra)}`] : [])];
  };

  // 1. The view, with its inner containers as boxes.
  const boxes = new Map<NodeId, Size>();
  const stack = [...(graph.nodes[scope]?.children ?? [])].reverse();
  while (stack.length > 0) {
    const id = stack.pop()!;
    const node = graph.nodes[id];
    if (node === undefined || node.hidden) continue;
    if (node.children.some((k) => graph.nodes[k]?.hidden === false)) boxes.set(id, SCOPE_CHECK_BOX);
    else for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
  }
  const base = layoutView(input, scope, boxes);
  const sizing = { ...base.sizing };
  for (const id of boxes.keys()) sizing[id] = { ...sizing[id]!, intrinsic: { w: 1, h: 1 } };
  const view: LayoutInput = { ...base, sizing };
  const parts: string[] = [];
  let result: LayoutResult;
  try {
    result = (await runHostSequence(engine, view, options, metrics)).result;
  } catch (err) {
    return `threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  const shape = describeShapeError(result);
  if (shape !== null) return shape;
  parts.push(...nodeSet(view.graph.order, result));
  for (const id of boxes.keys()) {
    const f = result.nodes[id]?.frame;
    if (f !== undefined && (f.w !== SCOPE_CHECK_BOX.w || f.h !== SCOPE_CHECK_BOX.h)) parts.push(`box '${id}' is ${f.w}x${f.h}, not ${SCOPE_CHECK_BOX.w}x${SCOPE_CHECK_BOX.h}`);
  }
  if (parts.length === 0) {
    const error = validateResult(result, view.graph, engine.id).find((d) => d.severity === 'error');
    if (error !== undefined) parts.push(error.message);
  }

  // 2. The whole graph, with `scope` set.
  const subtree = graph.order.filter((id) => {
    for (let at: NodeId | null = id; at !== null; at = graph.nodes[at]?.parent ?? null) if (at === scope) return true;
    return false;
  });
  try {
    const raw = await engine.layout({ ...input, scope }, conformanceContext(options, metrics));
    const whole = describeShapeError(raw) ?? nodeSet(subtree, raw).join('; ');
    if (whole !== '') parts.push(`whole graph: ${whole}`);
  } catch (err) {
    parts.push(`whole graph: threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parts.length === 0 ? null : parts.join('; ');
}

function pinnedNode(graph: SemanticGraph, id: NodeId): boolean {
  const node = graph.nodes[id];
  return node !== undefined && pinOf(node.config) !== undefined;
}

export interface DetachedEnd {
  readonly edge: EdgeId;
  readonly end: 'start' | 'end';
  readonly distance: number;
}

/**
 * Check 6 (fix round 1, item 11): every routed edge is attached to its nodes.
 * Its `start` lies within `arrowSize + ε` of its source's frame (or, for a
 * port-terminated end, of the port's point), and its `end` likewise of its
 * target's — `arrowSize` because the host pulls a directed end back by exactly
 * that (DD-06 §4.4), `ε` (1 px) for quantization. A frame counts as distance
 * 0 from any point on or inside it. An edge whose route sits in the wrong
 * coordinate system (a container offset lost, or applied twice) fails this;
 * nothing else in the suite noticed.
 */
export function detachedEdges(graph: SemanticGraph, result: LayoutResult, arrowSize: number, eps = 1): readonly DetachedEnd[] {
  const out: DetachedEnd[] = [];
  const toFrame = (p: Point, r: Rect): number =>
    Math.hypot(Math.max(r.x - p.x, 0, p.x - (r.x + r.w)), Math.max(r.y - p.y, 0, p.y - (r.y + r.h)));
  for (const edge of graph.edges) {
    const layout = result.edges[edge.id];
    if (edge.hidden || layout === undefined) continue;
    for (const [which, endpoint, point] of [
      ['start', edge.from, layout.start],
      ['end', edge.to, layout.end],
    ] as const) {
      const node = result.nodes[endpoint.node];
      if (node === undefined) continue;
      const port = endpoint.port === undefined ? undefined : node.ports?.[endpoint.port];
      const distance = port !== undefined ? Math.hypot(point.x - port.point.x, point.y - port.point.y) : toFrame(point, node.frame);
      if (!(distance <= arrowSize + eps)) out.push({ edge: edge.id, end: which, distance });
    }
  }
  return out;
}

/** Check 5: visible labels (a visible node's, or a visible edge's) with no
 *  placement in the engine's own output. */
export function missingLabelPlacements(graph: SemanticGraph, raw: LayoutResult): readonly LabelId[] {
  const placed = new Set<LabelId>(raw.labels.map((l) => l.labelId));
  const visibleEdges = new Set<string>(graph.edges.filter((e) => !e.hidden).map((e) => e.id));
  const missing: LabelId[] = [];
  for (const id of Object.keys(graph.labels).sort() as LabelId[]) {
    const spec = graph.labels[id];
    if (spec === undefined) continue;
    const visible = spec.owner.kind === 'node' ? graph.nodes[spec.owner.id]?.hidden === false : visibleEdges.has(spec.owner.id);
    if (visible && !placed.has(id)) missing.push(id);
  }
  return missing;
}

/**
 * The K4 warning (DD-06 §6.3): each (edge, container) pair where a segment of
 * the edge's route passes through the frame of a container that is neither
 * endpoint nor an ancestor of one. The frame is shrunk by half a pixel first,
 * so a route running along a border does not count. Curves are sampled.
 */
export function hierarchyCrossings(graph: SemanticGraph, result: LayoutResult): readonly HierarchyCrossing[] {
  const containers = graph.order.filter((id) => {
    const n = graph.nodes[id];
    return n !== undefined && !n.hidden && n.children.some((c) => graph.nodes[c]?.hidden === false);
  });
  const out: HierarchyCrossing[] = [];
  for (const edge of graph.edges) {
    const layout = result.edges[edge.id];
    if (edge.hidden || layout === undefined) continue;
    const related = new Set<NodeId>([...lineage(graph, edge.from.node), ...lineage(graph, edge.to.node)]);
    const polyline = flatten(layout.start, layout.route);
    for (const id of containers) {
      if (related.has(id)) continue;
      const frame = result.nodes[id]?.frame;
      if (frame === undefined) continue;
      const box = { x: frame.x + 0.5, y: frame.y + 0.5, w: frame.w - 1, h: frame.h - 1 };
      if (box.w <= 0 || box.h <= 0) continue;
      for (let i = 1; i < polyline.length; i += 1) {
        if (segmentHitsRect(polyline[i - 1]!, polyline[i]!, box)) {
          out.push({ edge: edge.id, container: id });
          break;
        }
      }
    }
  }
  return out;
}

export interface TitleCrossing {
  readonly edge: EdgeId;
  readonly container: NodeId;
}

/**
 * Stage K fix round 1, item 2: each (edge, container) pair where a segment of
 * the edge's route passes through the container's *title text* — any
 * container, including an ancestor of an endpoint, which `hierarchyCrossings`
 * deliberately skips. The rectangle tested is the text itself: the measured
 * label size (`input.labelSizes`) placed inside the `LabelPlacement` frame by
 * its `align`/`baseline`, shrunk by half a pixel. A warning, like
 * `hierarchyCrossings`: counted and pinned, never a conformance failure.
 */
export function titleCrossings(input: LayoutInput, result: LayoutResult): readonly TitleCrossing[] {
  const { graph } = input;
  const byLabel = new Map(result.labels.map((l) => [l.labelId, l]));
  const titles: { readonly id: NodeId; readonly rect: Rect }[] = [];
  for (const id of graph.order) {
    const node = graph.nodes[id];
    if (node === undefined || node.hidden || node.labelId === null) continue;
    if (!node.children.some((c) => graph.nodes[c]?.hidden === false)) continue;
    const placement = byLabel.get(node.labelId);
    const size = input.labelSizes[node.labelId];
    if (placement === undefined || size === undefined) continue;
    const f = placement.frame;
    const w = Math.min(size.w, f.w);
    const h = Math.min(size.h, f.h);
    const x = placement.align === 'start' ? f.x : placement.align === 'end' ? f.x + f.w - w : f.x + (f.w - w) / 2;
    const y = placement.baseline === 'top' ? f.y : placement.baseline === 'bottom' ? f.y + f.h - h : f.y + (f.h - h) / 2;
    const rect = { x: x + 0.5, y: y + 0.5, w: w - 1, h: h - 1 };
    if (rect.w > 0 && rect.h > 0) titles.push({ id, rect });
  }
  const out: TitleCrossing[] = [];
  for (const edge of graph.edges) {
    const layout = result.edges[edge.id];
    if (edge.hidden || layout === undefined) continue;
    const polyline = flatten(layout.start, layout.route);
    for (const t of titles) {
      for (let i = 1; i < polyline.length; i += 1) {
        if (segmentHitsRect(polyline[i - 1]!, polyline[i]!, t.rect)) {
          out.push({ edge: edge.id, container: t.id });
          break;
        }
      }
    }
  }
  return out;
}

/** The node and every ancestor. */
function lineage(graph: SemanticGraph, id: NodeId): NodeId[] {
  const out: NodeId[] = [];
  let at: GraphNode | undefined = graph.nodes[id];
  while (at !== undefined) {
    out.push(at.id);
    at = at.parent === null ? undefined : graph.nodes[at.parent];
  }
  return out;
}

function flatten(start: Point, route: readonly PathSeg[]): Point[] {
  const pts: Point[] = [start];
  let prev = start;
  for (const seg of route) {
    if (seg.t === 'C' || seg.t === 'Q') {
      const c1 = seg.t === 'C' ? seg.c1 : seg.c;
      const c2 = seg.t === 'C' ? seg.c2 : seg.c;
      for (let k = 1; k <= 16; k += 1) {
        const t = k / 16;
        const u = 1 - t;
        pts.push({
          x: u * u * u * prev.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * seg.to.x,
          y: u * u * u * prev.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * seg.to.y,
        });
      }
    } else {
      pts.push(seg.to);
    }
    prev = seg.to;
  }
  return pts;
}

/** Liang–Barsky: does segment `a`–`b` meet the (closed) rectangle? */
function segmentHitsRect(a: Point, b: Point, r: Rect): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  return clip(-dx, a.x - r.x) && clip(dx, r.x + r.w - a.x) && clip(-dy, a.y - r.y) && clip(dy, r.y + r.h - a.y) && t0 <= t1;
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** G38's per-document numbers. */
export interface Tidiness {
  /** Visible edges that have a route. */
  readonly edges: number;
  /** Proper intersections between segments of two different edges. */
  readonly crossings: number;
  /** Interior route vertices, summed over edges. */
  readonly bends: number;
  /** Edges with no bend, and their share of `edges` (1 when there are none). */
  readonly straight: number;
  readonly straightShare: number;
  /** Total route length (curves sampled). */
  readonly length: number;
  /** Of `result.bounds`. */
  readonly area: number;
  /** `max(w, h) / min(w, h)`; 0 when either side is 0. */
  readonly aspect: number;
  /** Pairs of siblings in one rank whose along-rank order contradicts G17's. */
  readonly inversions: number;
  readonly titleCrossings: number;
  readonly hierarchyCrossings: number;
  /** (edge, leaf) pairs where the route passes through a leaf that is neither end (F34). */
  readonly throughLeaves: number;
}

/**
 * DD-15 G38: the numbers a reviewer compares before a default changes.
 * Informative, never a gate; pure and deterministic. `inversions` infers each
 * level's rank axis from the result (siblings whose centres share a y are a
 * row, ranked along y; failing that, a column), so it needs no direction.
 */
export function tidiness(input: LayoutInput, result: LayoutResult): Tidiness {
  const { graph } = input;
  const routes: { readonly id: EdgeId; readonly pts: Point[]; readonly bends: number }[] = [];
  for (const edge of graph.edges) {
    const layout = result.edges[edge.id];
    if (edge.hidden || layout === undefined) continue;
    routes.push({ id: edge.id, pts: flatten(layout.start, layout.route), bends: Math.max(0, layout.route.length - 1) });
  }
  let length = 0;
  let bends = 0;
  let straight = 0;
  for (const r of routes) {
    bends += r.bends;
    if (r.bends === 0) straight += 1;
    for (let i = 1; i < r.pts.length; i += 1) length += Math.hypot(r.pts[i]!.x - r.pts[i - 1]!.x, r.pts[i]!.y - r.pts[i - 1]!.y);
  }
  let crossings = 0;
  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) crossings += polylineCrossings(routes[i]!.pts, routes[j]!.pts);
  }
  const { w, h } = result.bounds;
  return {
    edges: routes.length,
    crossings,
    bends,
    straight,
    straightShare: routes.length === 0 ? 1 : straight / routes.length,
    length,
    area: w * h,
    aspect: Math.min(w, h) > 0 ? Math.max(w, h) / Math.min(w, h) : 0,
    inversions: siblingInversions(input, result),
    titleCrossings: titleCrossings(input, result).length,
    hierarchyCrossings: hierarchyCrossings(graph, result).length,
    throughLeaves: leafCrossings(graph, result, routes),
  };
}

const cross = (o: Point, a: Point, b: Point): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** Strict crossings between two polylines: a touch, a shared end or a
 *  collinear overlap is not one. */
function polylineCrossings(p: readonly Point[], q: readonly Point[]): number {
  let n = 0;
  for (let i = 1; i < p.length; i += 1) {
    const a = p[i - 1]!;
    const b = p[i]!;
    for (let j = 1; j < q.length; j += 1) {
      const c = q[j - 1]!;
      const d = q[j]!;
      const d1 = cross(a, b, c);
      const d2 = cross(a, b, d);
      const d3 = cross(c, d, a);
      const d4 = cross(c, d, b);
      if (((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) n += 1;
    }
  }
  return n;
}

/** F34: (edge, leaf) pairs, the leaf shrunk by half a pixel and neither end. */
function leafCrossings(graph: SemanticGraph, result: LayoutResult, routes: readonly { readonly id: EdgeId; readonly pts: readonly Point[] }[]): number {
  const leaves: { readonly id: NodeId; readonly box: Rect }[] = [];
  for (const id of graph.order) {
    const node = graph.nodes[id];
    const frame = result.nodes[id]?.frame;
    if (node === undefined || node.hidden || frame === undefined || node.children.some((c) => graph.nodes[c]?.hidden === false)) continue;
    const box = { x: frame.x + 0.5, y: frame.y + 0.5, w: frame.w - 1, h: frame.h - 1 };
    if (box.w > 0 && box.h > 0) leaves.push({ id, box });
  }
  const ends = new Map(graph.edges.map((e) => [e.id, [e.from.node, e.to.node] as const]));
  let n = 0;
  for (const r of routes) {
    const [from, to] = ends.get(r.id)!;
    for (const leaf of leaves) {
      if (leaf.id === from || leaf.id === to) continue;
      for (let i = 1; i < r.pts.length; i += 1) {
        if (segmentHitsRect(r.pts[i - 1]!, r.pts[i]!, leaf.box)) {
          n += 1;
          break;
        }
      }
    }
  }
  return n;
}

/** G17's key: `@order` (finite) first, then declaration order. */
function siblingInversions(input: LayoutInput, result: LayoutResult): number {
  const { graph } = input;
  const levels: (readonly NodeId[])[] = [graph.rootChildren, ...graph.order.map((id) => graph.nodes[id]!.children)];
  let n = 0;
  for (const level of levels) {
    const kids = level.flatMap((id, index) => {
      const node = graph.nodes[id];
      const frame = result.nodes[id]?.frame;
      if (node === undefined || node.hidden || frame === undefined) return [];
      const o = node.config['order'];
      return [{ index, order: typeof o === 'number' && Number.isFinite(o) ? o : Number.POSITIVE_INFINITY, cx: frame.x + frame.w / 2, cy: frame.y + frame.h / 2 }];
    });
    const sameY = (a: { cy: number }, b: { cy: number }): boolean => Math.abs(a.cy - b.cy) <= 1;
    const sameX = (a: { cx: number }, b: { cx: number }): boolean => Math.abs(a.cx - b.cx) <= 1;
    let rows = 0;
    let columns = 0;
    for (let i = 0; i < kids.length; i += 1) {
      for (let j = i + 1; j < kids.length; j += 1) {
        if (sameY(kids[i]!, kids[j]!)) rows += 1;
        if (sameX(kids[i]!, kids[j]!)) columns += 1;
      }
    }
    const byRow = rows >= columns;
    for (let i = 0; i < kids.length; i += 1) {
      for (let j = i + 1; j < kids.length; j += 1) {
        const a = kids[i]!;
        const b = kids[j]!;
        if (!(byRow ? sameY(a, b) : sameX(a, b))) continue;
        // `a` precedes `b` in declaration order; G17 puts the lower key first.
        const aFirst = a.order === b.order ? true : a.order < b.order;
        const along = byRow ? a.cx - b.cx : a.cy - b.cy;
        if (aFirst ? along > 0 : along < 0) n += 1;
      }
    }
  }
  return n;
}
