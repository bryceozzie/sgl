import { asEdgeId, asNodeId, NO_SPAN, type GraphEdge, type GraphNode, type NodeId, type SemanticGraph } from '@sgl/core';
import { describe, expect, it } from 'vitest';
import { tidiness } from '../src/conformance.js';
import type { EdgeLayout, LayoutInput, LayoutResult } from '../src/contract.js';

/** G38 (DD-15 §6.1): each measure on a small hand-built layout with a known answer. */

function node(id: string, parent: string | null = null, children: string[] = [], config: Record<string, unknown> = {}): GraphNode {
  return {
    id: asNodeId(id),
    path: id.split('.'),
    parent: parent === null ? null : asNodeId(parent),
    children: children.map(asNodeId),
    depth: parent === null ? 0 : 1,
    shape: 'rect',
    classes: [],
    labelId: null,
    ports: [],
    config,
    hidden: false,
    span: NO_SPAN,
  };
}

function edge(id: string, from: string, to: string): GraphEdge {
  return {
    id: asEdgeId(id),
    from: { node: asNodeId(from) },
    to: { node: asNodeId(to) },
    directed: 'none',
    classes: [],
    labelId: null,
    config: {},
    declaredIn: null,
    hidden: false,
    span: NO_SPAN,
  };
}

type Frame = { x: number; y: number; w: number; h: number };

function scene(nodes: GraphNode[], edges: GraphEdge[], frames: Record<string, Frame>, routes: Record<string, EdgeLayout>, bounds: Frame = { x: 0, y: 0, w: 100, h: 100 }) {
  const graph: SemanticGraph = {
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) as SemanticGraph['nodes'],
    edges,
    rootChildren: nodes.filter((n) => n.parent === null).map((n) => n.id),
    order: nodes.map((n) => n.id),
    labels: {},
    meta: { nodeCount: nodes.length, edgeCount: edges.length, containerCount: nodes.filter((n) => n.children.length > 0).length },
  };
  const input: LayoutInput = { graph, scope: null, sizing: {}, labelSizes: {} };
  const placed: Record<NodeId, { frame: Frame }> = {};
  for (const n of nodes) placed[n.id] = { frame: frames[n.id]! };
  const result: LayoutResult = { bounds, nodes: placed, edges: Object.fromEntries(Object.entries(routes).map(([k, v]) => [asEdgeId(k), v])), labels: [] };
  return { input, result };
}

/** A route through the given points. */
function route(...pts: [number, number][]): EdgeLayout {
  const p = pts.map(([x, y]) => ({ x, y }));
  return { start: p[0]!, end: p[p.length - 1]!, route: p.slice(1).map((to) => ({ t: 'L' as const, to })) };
}

const box = (x: number, y: number, w = 10, h = 10): Frame => ({ x, y, w, h });
const leaves = (...ids: string[]) => ids.map((i) => node(i));
const measure = (s: ReturnType<typeof scene>) => tidiness(s.input, s.result);

const CORNERS = { a: box(0, 0), b: box(90, 90), c: box(90, 0), d: box(0, 90) };

describe('tidiness (G38)', () => {
  it('counts a proper crossing, not a shared end or a touch', () => {
    const nodes = leaves('a', 'b', 'c', 'd');
    const x = scene(nodes, [edge('ab', 'a', 'b'), edge('cd', 'c', 'd')], CORNERS, { ab: route([5, 5], [95, 95]), cd: route([95, 5], [5, 95]) });
    expect(measure(x).crossings).toBe(1);
    // Two edges leaving one point, and one ending on another's route: no proper crossing.
    const y = scene(nodes, [edge('ab', 'a', 'b'), edge('ac', 'a', 'c'), edge('dc', 'd', 'c')], CORNERS, {
      ab: route([5, 5], [95, 95]),
      ac: route([5, 5], [95, 5]),
      dc: route([50, 50], [95, 5]),
    });
    expect(measure(y).crossings).toBe(0);
  });

  it('counts bends as interior route vertices, and the share of straight edges', () => {
    const s = scene(leaves('a', 'b', 'c', 'd'), [edge('ab', 'a', 'b'), edge('cd', 'c', 'd')], CORNERS, {
      ab: route([5, 5], [5, 50], [95, 50], [95, 95]),
      cd: route([95, 5], [5, 95]),
    });
    const t = measure(s);
    expect(t.edges).toBe(2);
    expect(t.bends).toBe(2);
    expect(t.straight).toBe(1);
    expect(t.straightShare).toBe(0.5);
  });

  it('sums route length, curves sampled', () => {
    const nodes = leaves('a', 'b');
    const frames = { a: box(0, 0), b: box(90, 0) };
    const s = scene(nodes, [edge('ab', 'a', 'b')], frames, { ab: route([0, 0], [30, 0], [30, 40]) });
    expect(measure(s).length).toBeCloseTo(70, 9);
    const curve: EdgeLayout = { start: { x: 0, y: 0 }, end: { x: 99, y: 0 }, route: [{ t: 'C', c1: { x: 33, y: 0 }, c2: { x: 66, y: 0 }, to: { x: 99, y: 0 } }] };
    const c = scene(nodes, [edge('ab', 'a', 'b')], frames, { ab: curve });
    expect(measure(c).length).toBeCloseTo(99, 6);
    expect(measure(c).bends).toBe(0);
  });

  it('reports area and aspect of the bounds', () => {
    const s = scene(leaves('a'), [], { a: box(0, 0) }, {}, { x: -5, y: -5, w: 200, h: 50 });
    const t = measure(s);
    expect(t.area).toBe(10000);
    expect(t.aspect).toBe(4);
    const empty = scene([], [], {}, {}, { x: 0, y: 0, w: 0, h: 0 });
    expect(measure(empty)).toMatchObject({ edges: 0, straightShare: 1, area: 0, aspect: 0, crossings: 0 });
  });

  it('counts sibling inversions against declaration order, and against @order, within one rank only', () => {
    const plain = [node('p'), node('q'), node('r'), node('s')];
    // p, q, r share a row; s is alone on another.
    const reversed = scene(plain, [], { p: box(200, 0), q: box(100, 0), r: box(0, 0), s: box(0, 100) }, {});
    expect(measure(reversed).inversions).toBe(3);
    const inOrder = scene(plain, [], { p: box(0, 0), q: box(100, 0), r: box(200, 0), s: box(0, 100) }, {});
    expect(measure(inOrder).inversions).toBe(0);
    // @order puts q first: p, q, r left to right has one inversion (p, q).
    const ordered = [node('p'), node('q', null, [], { order: 1 }), node('r'), node('s')];
    const o = scene(ordered, [], { p: box(0, 0), q: box(100, 0), r: box(200, 0), s: box(0, 100) }, {});
    expect(measure(o).inversions).toBe(1);
  });

  it('measures a column-ranked layout along the other axis', () => {
    const s = scene(leaves('p', 'q'), [], { p: box(0, 100), q: box(0, 0) }, {});
    expect(measure(s).inversions).toBe(1);
  });

  it('counts an edge through a leaf that is not an end, and an edge through an unrelated container', () => {
    const nodes = leaves('a', 'b', 'm');
    const frames = { a: box(0, 0), b: box(90, 0), m: box(40, 0) };
    const s = scene(nodes, [edge('ab', 'a', 'b'), edge('am', 'a', 'm')], frames, { ab: route([10, 5], [90, 5]), am: route([10, 5], [40, 5]) });
    expect(measure(s).throughLeaves).toBe(1);

    const cn = [node('x'), node('c', null, ['c.k']), node('c.k', 'c'), node('y')];
    const cf = { x: box(0, 0), c: { x: 40, y: -20, w: 30, h: 60 }, 'c.k': box(50, 30, 10, 5), y: box(100, 0) };
    const c = scene(cn, [edge('xy', 'x', 'y')], cf, { xy: route([10, 5], [100, 5]) });
    const t = measure(c);
    expect(t.hierarchyCrossings).toBe(1);
    expect(t.throughLeaves).toBe(0);
  });

  it('is pure: the same answer twice, and the inputs untouched', () => {
    const s = scene(leaves('a', 'b', 'c', 'd'), [edge('ab', 'a', 'b'), edge('cd', 'c', 'd')], CORNERS, { ab: route([5, 5], [95, 95]), cd: route([95, 5], [5, 95]) });
    const before = JSON.stringify(s);
    expect(measure(s)).toEqual(measure(s));
    expect(JSON.stringify(s)).toBe(before);
  });
});
