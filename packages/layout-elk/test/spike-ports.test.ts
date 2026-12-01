import { describe, expect, it } from 'vitest';
import { loadElk } from '../src/load-elk.js';
import type { ElkEdge, ElkNode, ElkPort } from '../src/mapping.js';

/**
 * DD-14 §11 item 3, the first commit of `feat/b8-ports`: the spike, recorded
 * as a test, of what elkjs 0.11 does with the two things branch 3 leans on.
 *
 * 1. **`FIXED_POS` ports on a leaf under `INCLUDE_CHILDREN`** (C13, C17): a
 *    box is a leaf in its parent's view, sometimes inside a plain container
 *    of the same ELK run. ELK keeps each port exactly where it was given
 *    (`x`/`y`, relative to the node), and routes each edge to that point, at
 *    the top level and inside a plain container alike, the edge declared on
 *    the root (a hierarchy-crossing edge) or on the container. So C13's
 *    design stands; its fallback (`FIXED_SIDE`, a diagonal leg) is not needed.
 * 2. **A per-container `elk.direction` under `INCLUDE_CHILDREN`** (C38): ELK
 *    ignores it, as reported. A plain container's children follow the root's
 *    direction. So the only way to turn an `elk` container is a boundary of
 *    its own (C2), which is what B8 does; C2 never depended on this.
 *
 * The graphs are raw ELK JSON, laid out by the same elkjs the engine loads,
 * so the test pins ELK's behaviour, not the adapter's.
 */

const ROOT_OPTIONS = {
  'elk.algorithm': 'layered',
  'elk.direction': 'DOWN',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.randomSeed': '1',
  'elk.edgeRouting': 'ORTHOGONAL',
};

const rootOf = (children: ElkNode[], edges: ElkEdge[]): ElkNode => ({ id: 'root', layoutOptions: ROOT_OPTIONS, children, edges });
const leaf = (id: string, width = 60, height = 40): ElkNode => ({ id, width, height });
const port = (id: string, side: string, x: number, y: number): ElkPort => ({ id, width: 0, height: 0, x, y, layoutOptions: { 'elk.port.side': side } });
/** A 200 × 100 box with fixed ports, as a boundary is in its parent's view. */
const box = (id: string, ports: ElkPort[]): ElkNode => ({ id, width: 200, height: 100, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' }, ports });
const edge = (id: string, from: string, to: string): ElkEdge => ({ id, sources: [from], targets: [to] });

type Pt = { readonly x: number; readonly y: number };
const ends = (out: ElkNode, id: string): { start: Pt; end: Pt; container: string | undefined } => {
  const e = out.edges!.find((x) => x.id === id)!;
  const sections = e.sections!;
  return { start: sections[0]!.startPoint, end: sections[sections.length - 1]!.endPoint, container: e.container };
};
/** Each port's `[id, x, y]`. ELK writes a coordinate of a port on the
 *  node's border as `-0` (it subtracts the port's zero size), so `+ 0` makes
 *  it `0`; the adapter only ever adds it to the node's position. */
const portsOf = (node: ElkNode): [string, number, number][] => node.ports!.map((p) => [p.id, p.x! + 0, p.y! + 0]);

describe('spike: FIXED_POS ports on a leaf under INCLUDE_CHILDREN (DD-14 C13, C17)', () => {
  it('a top-level leaf keeps its ports where they were given, and each edge ends on its port', async () => {
    const graph = rootOf(
      [leaf('a'), box('b', [port('b#n', 'NORTH', 30, 0), port('b#s', 'SOUTH', 150, 100), port('b#w', 'WEST', 0, 70)]), leaf('c')],
      [edge('e1', 'a', 'b#n'), edge('e2', 'b#s', 'c'), edge('e3', 'a', 'b#w')],
    );
    const out = await (await loadElk()).layout(graph);
    const b = out.children!.find((c) => c.id === 'b')!;
    expect(portsOf(b)).toEqual([
      ['b#n', 30, 0],
      ['b#s', 150, 100],
      ['b#w', 0, 70],
    ]);
    const at = (x: number, y: number): Pt => ({ x: b.x! + x, y: b.y! + y });
    expect(ends(out, 'e1').end).toEqual(at(30, 0));
    expect(ends(out, 'e2').start).toEqual(at(150, 100));
    // Into the west side of a box below its source: ELK routes round to it.
    expect(ends(out, 'e3').end).toEqual(at(0, 70));
  });

  it('a leaf inside a plain container (one ELK run) does too, for an edge across the container and one inside it', async () => {
    const graph = rootOf(
      [
        leaf('a'),
        { id: 'k', layoutOptions: { 'elk.padding': '[top=30,left=10,bottom=10,right=10]' }, children: [leaf('q', 50, 30), box('b', [port('b#n', 'NORTH', 30, 0), port('b#s', 'SOUTH', 150, 100)])] },
        leaf('c'),
      ],
      [edge('e1', 'a', 'b#n'), edge('e2', 'b#s', 'c'), edge('e3', 'q', 'b#n')],
    );
    const out = await (await loadElk()).layout(graph);
    const k = out.children!.find((c) => c.id === 'k')!;
    const b = k.children!.find((c) => c.id === 'b')!;
    expect(portsOf(b)).toEqual([
      ['b#n', 30, 0],
      ['b#s', 150, 100],
    ]);
    // Edge coordinates are relative to the edge's `container` (DD-06 §6.1).
    const abs = (x: number, y: number): Pt => ({ x: k.x! + b.x! + x, y: k.y! + b.y! + y });
    expect(ends(out, 'e1')).toEqual({ start: expect.anything(), end: abs(30, 0), container: 'root' });
    expect(ends(out, 'e2')).toEqual({ start: abs(150, 100), end: expect.anything(), container: 'root' });
    expect(ends(out, 'e3')).toEqual({ start: expect.anything(), end: { x: b.x! + 30, y: b.y! }, container: 'k' });
  });
});

describe('spike, found while building: a FIXED_POS node and an edge with no port', () => {
  it("attaches the edge at the node's corner, so every edge end on a box with boundary ports needs a port of its own", async () => {
    const graph = rootOf([leaf('a'), box('b', [port('b#n', 'NORTH', 30, 0)]), leaf('c')], [edge('e1', 'a', 'b#n'), edge('e2', 'b', 'c')]);
    const out = await (await loadElk()).layout(graph);
    const b = out.children!.find((c) => c.id === 'b')!;
    // `b -> c` leaves `b` at its bottom-left corner, not the middle of a side.
    expect(ends(out, 'e2').start).toEqual({ x: b.x!, y: b.y! + 100 });
  });
});

describe('spike: a per-container elk.direction under INCLUDE_CHILDREN (DD-14 C38)', () => {
  it("is ignored: a plain container's children follow the root's direction", async () => {
    const graph = rootOf(
      [leaf('t'), { id: 'k', layoutOptions: { 'elk.direction': 'RIGHT' }, children: [leaf('x', 50, 30), leaf('y', 50, 30), leaf('z', 50, 30)] }],
      [edge('e1', 'x', 'y'), edge('e2', 'y', 'z'), edge('e0', 't', 'k')],
    );
    const out = await (await loadElk()).layout(graph);
    const kids = out.children!.find((c) => c.id === 'k')!.children!;
    const [x, y, z] = ['x', 'y', 'z'].map((id) => kids.find((c) => c.id === id)!);
    // One column, top to bottom (DOWN), not one row (RIGHT).
    expect(new Set([x!.x, y!.x, z!.x]).size).toBe(1);
    expect(y!.y!).toBeGreaterThan(x!.y! + 30);
    expect(z!.y!).toBeGreaterThan(y!.y! + 30);
  });
});
