import { writeSync } from 'node:fs';
import { runHostSequence, tidiness, type Tidiness } from '@sgl/layout-api/conformance';
import type { LayoutEngine } from '@sgl/layout-api';
import { fixedEngine, gridEngine, radialEngine, treeEngine } from '@sgl/layout-std';
import { it } from 'vitest';
import { CLEAN_DOCS } from '../../core/test/corpus-docs.js';
import { elkEngine } from '../src/index.js';
import { documentOptionsFor, layoutInputFor, METRICS } from './corpus-input.js';

/**
 * `pnpm bench:tidy` (DD-15 §6.1, G38): `tidiness()` for every corpus document
 * and the bench documents (`n50`, `n500`) under each engine. Informative: the
 * run never fails on a number. It lives under `test/` so the type-checker and
 * the linter cover it, and it is a vitest project of its own (`tidy`, run only
 * by name) because it needs the TypeScript corpus helpers and the real elkjs.
 */

/** The generated scale documents: reported on their own rows, and kept out of the
 *  corpus totals (`CLEAN_DOCS`, the documents the elk goldens and DD-15 §6.2 use). */
const BENCH = ['n50.sgl', 'n500.sgl'] as const;
const isGenerated = (doc: string): boolean => (BENCH as readonly string[]).includes(doc);

const ENGINES: readonly LayoutEngine[] = [elkEngine, gridEngine, fixedEngine, treeEngine, radialEngine];

const out = (line = ''): void => void writeSync(1, `${line}\n`);

const COLS: readonly (keyof Tidiness)[] = ['edges', 'crossings', 'bends', 'straight', 'length', 'area', 'inversions', 'titleCrossings', 'hierarchyCrossings', 'throughLeaves'];

function fmt(key: keyof Tidiness, value: number): string {
  if (key === 'length' || key === 'area') return String(Math.round(value));
  return String(value);
}

function row(label: string, t: Tidiness | string): string {
  const cells = typeof t === 'string' ? [t] : [...COLS.map((c) => fmt(c, t[c])), t.aspect.toFixed(2)];
  return [label.padEnd(24), ...cells.map((c) => c.padStart(9))].join(' ');
}

function sum(all: readonly Tidiness[]): Tidiness {
  const total = Object.fromEntries((Object.keys(all[0]!) as (keyof Tidiness)[]).map((k) => [k, all.reduce((n, t) => n + t[k], 0)])) as { -readonly [K in keyof Tidiness]: number };
  total.straightShare = total.edges === 0 ? 1 : total.straight / total.edges;
  // The mean, not the sum, of the aspect ratios.
  total.aspect = all.reduce((n, t) => n + t.aspect, 0) / all.length;
  return total;
}

it('prints tidiness() per document and engine', async () => {
  const corpus = [...CLEAN_DOCS].sort();
  const failures: string[] = [];
  out(`columns: ${[...COLS, 'aspect'].join(' ')}`);
  for (const engine of ENGINES) {
    out();
    out(`== ${engine.id}`);
    const measured: Tidiness[] = [];
    const rows: string[] = [];
    for (const doc of [...corpus, ...BENCH]) {
      const bench = isGenerated(doc);
      try {
        const input = layoutInputFor(doc);
        if (input.graph.meta.nodeCount === 0) continue;
        const options = engine === elkEngine ? documentOptionsFor(doc) : {};
        const { result } = await runHostSequence(engine, input, options, METRICS);
        const t = tidiness(input, result, options);
        if (!bench) measured.push(t);
        rows.push(row(doc, t));
      } catch (e) {
        const message = e instanceof Error ? e.message.split('\n')[0] : String(e);
        rows.push(row(doc, `error: ${message}`));
        if (engine === elkEngine) failures.push(`${doc}: ${message}`);
      }
    }
    for (const r of rows) out(r);
    if (measured.length > 0) out(row(`corpus total (${measured.length} docs)`, sum(measured)));
  }
  // The other engines may legitimately refuse a document; elk, the default, may not.
  if (failures.length > 0) throw new Error(`elk failed on ${failures.length} document(s):\n${failures.join('\n')}`);
}, 600_000);
