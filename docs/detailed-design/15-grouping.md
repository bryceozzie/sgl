# DD-15 - Grouping and placement hints

**Feature:** the human's grouping goal (below), which takes in B13 (rank constraints), B14 (`near`),
the spec's `@order` key (07 §2.1 F30) and "tidier by default"; it builds on B8 (DD-14) and touches
B11 (pins), B16 (stable layout) and I10 (grouping by tag). **Packages:** `@sgl/core` (a shape value,
one compile rule, one diagnostic), `@sgl/theme` (one `byShape` row), `@sgl/render-svg` (draw nothing
for that shape), `@sgl/layout-api` (the hint checks, the plan, the composer's `near` pass, one
optional capability, conformance and a tidiness report), `@sgl/layout-elk` and `@sgl/layout-std`
(native hints), `apps/web` (the pipeline, the help, the build). **Inputs:** the AST, the resolved
`DocumentModel`, `LayoutInput` (DD-06 §2), the plan (DD-14 C8). **Outputs:** one `LayoutResult`, as
today.

**Status: decided (human, 2026-12-01): every ⚑ in §14 accepted as recommended** (design from `main` at
`472a926`; docs only, no code). The decisions are numbered **G1-G48** (G for grouping;
DD-14's are cited as "DD-14 C9", DD-12's as "DD-12 N29"). Each has a recommendation and a one-line
reason in italics. Where this document would change another document, the change is listed in §13
and made by the branch that implements it; the exceptions are the 07 §2 paragraph, a note in 04 and
the DD-00 row, made on this branch.

**The goal, in the human's words:** "I want to be able to create tidier layouts and allow me to
group elements together so they sit near each other and have the layout engine do both per grouping
layouts and whole system layouts so that users can provide more control over the placement of items
without necessarily having to focus on design, just grouping."

**Out of this document:** ports on boundary boxes (`feat/b8-ports`, in flight; DD-14 §4.3). Nothing
here depends on them, and §12 orders the one branch that touches the composer after them.

---

## 1. Summary

| Part | Recommendation |
|---|---|
| A group without a box | **`@shape: none`** on a container: a frameless group. It keeps its members together (it is a container, spec §2), may name its own engine (a B8 boundary), and draws no outline, no fill and no title unless `@label` is written. A faint frame is a one-line class over an ordinary shape (G9). No new key, no new concept (G1-G12) |
| Proximity | Inside a frameless group the built-in engines use `spacing: compact` by default, so members sit closer to each other than to anything outside (G6) |
| `@order` | Made real: among siblings in one rank, cell run or tree level, lower first, then declaration order. Native in all five built-in engines (`elk` through `semiInteractive` crossing minimisation, measured: 0 order inversions on the corpus). New optional capability `order`; an engine without it gives `SGL4032` (G17-G21) |
| Source order | `elk` gains an option `order: free | source`, default `free` (G18; ⚑5). The other engines already keep source order |
| `rank` (B13) | `@layout.rank: same | first | last`, a node hint about its own rank. `elk` honours it natively: `first`/`last` through ELK's layer constraints, `same` through a second, interactive ELK pass. Other engines do not declare it: `SGL4010`, as today (G22-G24) |
| `near` (B14) | `@layout.near: <position>` (legend style, `bottom-left` of its parent's layer) or `near: <sibling>` (beside one sibling). Placed by the **host**, in the composer, for every engine: the engine never sees the node. Honoured on a child of the root or of a boundary; elsewhere `SGL4031` (G25-G31) |
| Spacing presets | `spacing: compact | normal | roomy` (0.6x, 1x, 1.5x the spacing in force): an option at the root and on a boundary, a hint on any other container, native in all five engines (G32) |
| Tidier by default | Measure first (`tidiness()`, `pnpm bench:tidy`). Then two changes: `elk`'s post-compaction (corpus edge length -5.8 %, area -2.5 %, crossings and bends unchanged) and no empty title band on an untitled container. ELK's other knobs were measured and are not worth their cost (§6) |
| Contract | `apiVersion` stays 1. One optional capability, `EngineCapabilities.order?`. No new `LayoutInput` field. `near` is a reserved host hint. Conformance checks 8 (`@order`) and 9 (declared standard hints), and an informative `tidiness()` report (G41-G46) |
| Diagnostics | Proposed: `SGL3008` (an edge ends on a frameless group), `SGL4030` (`near` cannot be met), `SGL4031` (`near` with a position where the host does not compose), `SGL4032` (`@order` not honoured), `SGL4033` (`rank: same` cannot be met). `SGL2011` and `SGL4010` reused (§8) |
| Boot cost | ~0.65-0.85 kB with the page-side checks in a lazy `placement` chunk; ~1.45-1.65 kB all static. Core forecast ~182.1-182.3 of 184 kB lazy, allowing ~0.2 kB for `feat/b8-ports` (§11) |

**No new dependency.** Every claim about ELK in this document was checked against elkjs 0.11.1 in
a scratch spike (§5.7, §6.2); the spike is not committed.

---

## 2. What is true today (found while designing this)

1. **A container is always a box.** `render()` puts every node with children in the
   `L-containers` layer (`packages/render-svg/src/index.ts:504-512`), and `renderNode` always emits
   the shape's `<path>` and, when there is a label, the title (`index.ts:358-385`). There is no shape
   that draws nothing: `SHAPES` (`render-svg/src/shapes.ts:272`) and `DRAWABLE_SHAPES`
   (`packages/core/src/ids.ts:28`) list only outlines.
2. **A container's title defaults to its key.** `compile()` gives every visible container a label
   unless `@label` is the empty string (`packages/core/src/compile.ts:289-290`). A group named `g1`
   shows "g1".
3. **An untitled container still has a title band.** `buildLayoutInput` adds `titleGap` to a
   container's top padding whether or not it has a label (`packages/layout-api/src/sizing.ts:58`,
   `:71-73`): 6 px of empty band under the built-in themes (`theme/src/themes/neutral-light.ts:25`,
   `titleGap: 6`).
4. **"No box" by style alone does not survive the print theme.** `@style: { fill: none, stroke: none }`
   is accepted (`none` is a named colour, `theme/src/cascade.ts:93`), but cascade step 7 forces every
   stroke black under `print` (`cascade.ts:739`; `themes/print.ts:34`), so the box comes back on
   paper. The title band, the padding and the key-as-title stay as well.
5. **Hit-testing is by frame, not by paint.** The canvas picks the smallest node frame containing
   the pointer (`apps/web/src/canvas/hit-test.ts:13-27`) and outlines it in the overlay
   (`apps/web/src/canvas/Canvas.tsx:203-218`). A node with nothing drawn is still found and outlined.
6. **The exported SVG is flat.** A container's `<g>` holds only its own shape and title, not its
   children (`index.ts:390-398`; DD-07 §3), and the `<desc>` counts containers as "groups"
   (`index.ts:524-526`).
7. **`@order` does nothing under `elk`, `grid` and `fixed`.** The key is in the registry
   (`core/src/config-registry.ts:55`, node and edge, number). `tree` and `radial` honour it among
   tree siblings (DD-12 N29; `layout-std/src/forest.ts:83-87`, `:105-107`); `grid` packs children in
   declaration order (`grid.ts`, DD-06 §7); `elk` reads no order at all (`layout-elk/src/mapping.ts`).
   07 §2.1 F30 says "nothing uses" it, which is stale for `tree` and `radial` (§15 item 2).
8. **`elk` declares a `rank: same` hint it never reads.** `hintsSchema` has `rank: { enum: ['same'] }`
   with the note "⟶ B13" (`layout-elk/src/descriptor.ts:111-118`), so `@layout.rank: same` passes
   `SGL4010`; `toElkGraph` reads only `portConstraints` from a node (`mapping.ts:170-176`) and
   `priority` from an edge (`mapping.ts:237-249`). The hint is accepted and silently ignored. So is a
   node's `@layout.priority` (declared, read only on edges), and `grid`'s `span` hint
   (`layout-std/src/descriptor.ts:58-64`, "⟶ v1.x"; `grid.ts:107-129` reads only `columns`).
9. **ELK's spacing options are per level.** The adapter repeats `nodeNode`, `nodeNodeBetweenLayers`
   and `edgeLabel` on every container (`mapping.ts:134-141`, `:195`), so a different spacing inside
   one container is one more string, not a second ELK run.
10. **Where the host composes.** `composeLayout` lays out each boundary on its own view, then the
    root, then moves each box into place and draws every edge no view held straight, end to end
    (`packages/layout-api/src/compose.ts:224-371`; the straight pass at `:356-362`). A plain
    container inside an `elk` scope is part of one ELK run (DD-14 C38): the host cannot move or grow
    it afterwards.
11. **A boundary's `@layout` keys are all its own engine's options.** `layoutConfigDiagnostics`
    checks every key but `engine` on a boundary against its own `optionsSchema`
    (`layout-api/src/layout-config.ts:126-133`), so a hint meant for the parent (`rank`, `priority`)
    written on a boundary is `SGL4010`, although DD-14 C24 says a box keeps its `config` "so its
    `@pin` and hints reach the parent" (§15 item 3).
12. **Hint values are not checked.** `SGL4010` checks key names only (DD-06 §2); an unknown
    `portConstraints` value is skipped silently by the mapping (`mapping.ts:172-176`).
13. **Budget.** Core ~181.2 kB of 184 on `main` (181.14 kB measured after `feat/b8-wire`'s fix round,
    DD-14 §11.2). `feat/b8-ports` is in flight and will take a little of the remainder.

---

## 3. Principles

- **P1. Proximity.** Members of a group sit closer to each other than to anything outside it. This is
  what makes a group read as a group when it has no frame (Gestalt proximity); a frame is one way to
  say "together", spacing is the other.
- **P2. Grouping is containment.** Spec §2: "Nesting has one meaning: containment ... there is no
  separate 'group' concept." This design keeps that sentence true. A group is a container; what is
  new is that a container need not look like a box.
- **P3. A hint is either honoured or reported.** Every hint ends in exactly one of: the engine that
  places the node honours it natively; the host honours it; or a warning says it was ignored and why.
  Never silently ignored (§2 items 8 and 12 are the cases this fixes).
- **P4. The engine that places the node judges it** (DD-14 C3, C10). Hints compose with B8 by that
  one rule.
- **P5. Additive contract.** `apiVersion` stays 1; anything new is optional, with a host fallback or
  a warning (B10).
- **P6. Deterministic** (ADR-0004). Host arithmetic is `+ - x /` and comparisons; sorts are stable
  with the declaration index as the last key; nothing iterates a record keyed by author strings
  (07 §1, "Determinism").

---

## 4. A group without a box

### 4.1 Options

| | Fits the grammar | Fits the cascade | Print theme | Title, padding | Cost |
|---|---|---|---|---|---|
| **(a) `@shape: none`**, a shape value | One enum value in the `@shape` row; classes carry it already | `byShape.none` gives its geometry (step 2, `cascade.ts:734`) | Nothing to force: no path | Per shape (`byShape`), plus one compile rule for the title | Small: a shape that draws nothing |
| (b) A new key, `@frame: none \| faint \| box` | New registry row, canonical order, help, autocomplete | Overlaps `@shape` and `@style` (what does `@frame: box` with `@shape: cylinder` mean?) | Needs a rule | Needs rules | Medium, and a second way to say "outline" |
| (c) `@group: true` | New key | As (b) | As (b) | As (b) | Contradicts spec §2's "no separate group concept" |
| (d) Style only: `@style: { fill: none, stroke: none, padding: 4 }`, `@label: ""` | Works today | Yes | **Fails**: `print` forces the stroke back (§2 item 4) | Title band stays (§2 item 3); the key must be blanked by hand | None, and it is not a feature |
| (e) A built-in class, `Group` | Needs built-in classes, a new concept (`@type: Group` is `SGL2002` today) | Theme `byClass` could style it | As (d) | As (d) | Medium |

- **G1. ⚑ A borderless group is a container with `@shape: none`.** *It is a presentation choice, so
  it belongs in the cascade (shape), not in a new key; classes, themes, `.sgl.json` and the help
  already handle a shape value; spec §2 stays true.* §14 ⚑1.

### 4.2 Semantics

- **G2. `@shape: none` draws nothing for the shape**: no outline, no fill, no shadow, under every
  theme. The renderer emits no `<path>` for it (DD-07 §3). Paint keys on it (`fill`, `stroke`,
  `strokeDash`, `shadow`, `radius`) have no effect; the help says so. *With no path, the `print`
  theme's force has nothing to paint, which is what (d) gets wrong.*
- **G3. ⚑ A frameless container has no title unless `@label` is written** (inline or by a class).
  `compile()` gives it `labelId: null` when no `@label` resolves. A written label is drawn as any
  container title: top-left, in the title band (DD-06 §4.1), so it reads as a caption. *A group's key
  is usually a handle (`g1`, `left`), and a floating "g1" is the opposite of tidy. The leaf rule
  (title = key) is unchanged.* §14 ⚑2.
- **G4. No title, no title band, on any container.** `buildLayoutInput` adds `titleGap` only when
  the container has a label (`sizing.ts:71-73`). *An empty 6 px band is a defect, not a style; no
  corpus document has an untitled container (§6.4), so no golden should move.*
- **G5. Geometry from the theme.** Each built-in theme gets `byShape.none: { padding: [8, 8, 8, 8],
  titleGap: 4, radius: 0 }` (in `neutral-light`, which the others extend). *Half a boxed container's
  padding: enough that a caption clears the first member, small enough that the group's members stay
  near each other (P1).*
- **G6. ⚑ Inside a frameless group, spacing defaults to `compact`** (G32): every built-in engine that
  lays out the group's children uses 0.6x its spacing there, unless the group sets `@layout.spacing`
  or, as a boundary, its own spacing options. The engines read `GraphNode.shape`, which is already in
  the contract (`core/src/graph.ts`, `shape`). *P1: under `elk`, members of a default group would be
  40 px apart and 48 px from the next sibling (padding 8): no visible grouping. Compact makes it 24
  against 48.* A third-party engine that ignores this still draws a correct diagram. §14 ⚑3.
- **G7. ⚑ An edge to or from a frameless container is allowed and warned: `SGL3008`** (warning, at
  the edge's endpoint, from `compile()`): "`{node}` draws no frame (`@shape: none`); the edge ends at
  its invisible edge. Point it at a node inside, or give `{node}` a shape." Layout is unchanged: the
  edge attaches to the frame (spec §3, "Edges to containers"), anchored as `rect`. *An arrow into
  empty space is almost always a mistake, but it is a valid document, and B8 boxes keep edges to
  containers meaningful.* Not for a leaf (G8). §14 ⚑4.
- **G8. A leaf with `@shape: none` is a label with no box**: an annotation, a legend line, a title
  over a column. Its frame is its label box plus padding; edges end at the frame (no `SGL3008`: the
  text is there). *The same value means "no box" on a leaf and on a container; D2's `shape: text`.*
- **G9. A faint frame is a class, not a value.** The help gives the recipe:
  `Zone: { @shape: round, @style: { fill: transparent, strokeDash: dotted } }`, with `@label: ""`
  where a title is not wanted. Under `print` the fill is forced white and the stroke black, dotted:
  still faint. *A second value (`faint`) would be a theme-dependent look with its own rules; the
  cascade already expresses it.* Part of ⚑1.
- **G10. Hit-testing and selection are unchanged.** The canvas hit-tests by frame (§2 item 5), so the
  pointer over a group's empty area finds the group and the hover overlay outlines its frame: the
  overlay is how an author sees an invisible group while editing. The overlay is app chrome and never
  exported (D5).
- **G11. Export and accessibility.** The group keeps its `<g id>` (D3: stable, content-derived) in
  `L-containers`, with no `<path>`. With a title, or `@a11y.label`, it is announced as any container
  (`role="group"`, `aria-label`). Without either, it gets `aria-hidden="true"` and no `role`. *The SVG
  is flat (§2 item 6): an unlabelled frameless group's `<g>` contains nothing, so announcing "g1, group"
  is noise. The `<desc>` count of groups stays the count of containers.*
- **G12. A frameless group composes with everything a container has.** It may name an engine
  (`@shape: none` + `@layout: { engine: grid, columns: 3 }` is a borderless grid inside an `elk`
  document: the per-group layout of the goal), carry `@pin`, `@ports` (G7 applies to edges reaching
  them too), `@hidden`, classes and selectors. `@shape: none` in a class makes every member of the
  class a frameless group.

### 4.3 What each stage does

| Stage | Change |
|---|---|
| `core` | `none` in the `@shape` enum and `DRAWABLE_SHAPES`; `contentInsets('none')` = `rect`'s (zero); G3 in `compile()`; G7 (`SGL3008`) beside the existing edge checks |
| `theme` | `byShape.none` (G5) |
| `layout-api` | G4 in `sizing.ts` |
| engines | G6 (read `shape === 'none'` for the default spacing inside) |
| `render-svg` | `SHAPES.none`: no path, `rect`'s anchor; `renderNode` skips the `<path>`; G11's attributes |
| `apps/web` | none (G10); the help (`@shape`, a "Groups" topic, `SGL3008`) |

---

## 5. Placement hints

### 5.1 Vocabulary

| Hint | Written on | Meaning | Judged by |
|---|---|---|---|
| `@order: n` (existing key) | a node | Its place among its siblings in one rank (layered), one cell run (grid, fixed's packing) or one tree level: lower first; then declaration order | the engine that places the node |
| `@layout.order: free \| source` | root, boundary (`elk` option) | `source`: every level keeps declaration order (with `@order` first). `free`: only levels where some child has `@order` | `elk` |
| `@layout.rank: same \| first \| last` | a node | `same`: shares one rank with every sibling also marked `same`. `first` / `last`: in the first / last rank of its parent's layer | the engine that places the node |
| `@layout.near: <position> \| <sibling>` | a node | Placed by the host at that side or corner of its parent's layer, or beside that sibling, outside the engine's flow | the host |
| `@layout.spacing: compact \| normal \| roomy` | root, boundary (option); any other container (hint) | Scales the spacing in force inside it by 0.6, 1 or 1.5 | the engine that lays out its children |

- **G13. Four hints, all spelled where the spec already puts layout hints** (`@layout.*`, plus the
  existing `@order`). *Spec §4's `@layout.*` row is "engine hints and options", and spec §7's example
  already writes `@layout.rank: same`. No new top-level key.*
- **G14. Every hint is judged by the engine that places the node** (P4; DD-14 C3, C10), except `near`,
  which the host judges. A hint inside a boundary is its engine's; a hint on a boundary box is about
  the box's place in its parent, judged by the parent's engine (G15).
- **G15. On a boundary, a `@layout` key is read in this order:** an option of its own engine (DD-14
  C6); otherwise a hint about the box's own place, checked against the hints of the engine around it
  and the host hints (G43); otherwise `SGL4010`, naming both ("is not an option of `{own}` or a hint of
  `{parent}`"). *Fixes §2 item 11: `@layout: { engine: grid, rank: first }` means "a grid box, in the
  first rank of its `elk` parent", as DD-14 C24 intended.* `spacing` is an option of every built-in
  engine, so on a boundary it is always about the inside.
- **G16. Hint values are checked against the declared enum.** A value outside a hint's `enum` is
  `SGL2011` at the key ("`@layout.rank` expects same, first or last; ignored."), as an option's value
  is since DD-12 H6. *Closes §2 item 12; no new code.*

### 5.2 `@order` and source order

- **G17. `@order` means: among siblings that share a rank (a layered engine), a cell run (`grid`,
  `fixed`'s packing of unpinned nodes) or a tree level (`tree`, `radial`), a node with a lower
  `@order` comes first; equal or absent values keep declaration order; a node without `@order` comes
  after every sibling with one.** That is `forest.ts`'s existing key (`:83-87`), made the rule for all
  engines. It orders; it does not move a node to another rank. On edges it keeps its spec meaning
  (message order for sequence engines, I3).
- **G18. ⚑ `elk` gains an option, `order: free | source`, default `free`.** `source` gives every
  level declaration order (with G17's `@order` first). The other built-in engines declare the same
  option with `source` as the only value and default, so switching engines never gives `SGL4010` for
  it. *Measured on the corpus (§6.2): `source` takes order inversions from 74 to 0, at +6 crossings
  (48 to 54, +12.5 %), +6 bends (+1.9 %) and +5.9 % edge length. Order is what the author wrote;
  crossings are what the reader sees. Keep `free` as the default and let a document ask.* §14 ⚑5.
- **G19. `elk` honours order with semi-interactive crossing minimisation.** For a level (the root or a
  container) where some child has `@order`, or every level under `order: source`, the adapter sets
  `elk.layered.crossingMinimization.semiInteractive: true` on that level and gives each child an
  `elk.position` whose in-layer coordinate is its G17 rank times 1 000 (x under `down`/`up`, y under
  `left`/`right`). Spike: 0 inversions on all 20 corpus documents, any depth, no throw, a double run
  identical (§5.7). *`considerModelOrder` is the obvious option and the wrong one: on a container it
  throws (8 corpus documents, DD-06 §6.3; the spike reproduced it on a nested fixture), and on the root alone it leaves 49 of 74
  inversions.*
- **G20. `grid` and `fixed` sort a container's children by G17's key before packing**
  (`packCells`, DD-06 §7). Without `@order` the sort is the identity: no golden changes.
- **G21. ⚑ A new optional capability, `EngineCapabilities.order?: boolean`**: the engine places
  siblings in G17's order. Absent means `false`; then a node's `@order` is **`SGL4032`** (warning) at
  its first `@order` key, once per node, and ignored: "`@order` is not honoured by engine `{id}`;
  ignored." All five built-in engines declare it once G19 and G20 are built. *The same shape as
  `pins` and `SGL4021` (DD-12 N6): a key that is not a `@layout` key cannot be checked against a hints
  schema.* §14 ⚑10.

### 5.3 `rank` (B13)

- **G22. `@layout.rank` is a node hint about the node's own rank.** `same`: the node shares one rank
  with every sibling also marked `same` (one such set per parent; for two sets, use two frameless
  groups). `first` / `last`: the node is in the first / last rank of its parent's layer (in a layered
  engine's flow direction). *Per node, as spec §7's `"platform.*": { @layout.rank: same }` already
  implies; a set of siblings needs no wrapper.*
- **G23. `elk` honours all three values natively.**
  - `first` / `last` map to `elk.layered.layering.layerConstraint: FIRST | LAST` on the node, leaf or
    container, at any depth (spike: a leaf at the root, a leaf inside a container and a container all
    moved to the first or last layer). An edge into a `first` node (or out of a `last` one) then runs
    against the flow; ELK draws it so, and that is what the author asked for, so no diagnostic.
  - `same` takes a **second ELK pass**: pass 1 as today; the adapter then gives every node its
    pass-1 position, moves each `same` set to the set's furthest rank (along the flow), pushes each
    successor of a moved node that would otherwise share or precede its rank by the same amount (one
    longest-path sweep in pass-1 rank order), and runs pass 2 with
    `elk.layered.layering.strategy: INTERACTIVE` and `semiInteractive` on every level. Spike: a node
    moved to another node's rank stays there, at the root and inside a container. ELK time doubles for
    a document that uses `same`, and only for it.
  - **Two members joined by an edge cannot share a rank** in a layered drawing: the spike put them in
    one rank and ELK split them again. The adapter leaves such a member in its pass-1 rank and returns
    **`SGL4033`** (warning, a note, at the member's `rank` key): "`{node}` cannot share a rank with
    `{other}`: an edge joins them." (P3).
  - The in-layer order of pass 1 is not guaranteed to survive pass 2 (spike: one swap in five
    nodes); G19's positions keep it where `@order` or `order: source` asks.
- **G24. `grid`, `fixed`, `tree` and `radial` do not declare `rank`**, so it is `SGL4010` under them
  ("not a hint of engine `sgl.grid`"), as today. *`grid` has no ranks (a row is `columns`); `fixed` is
  pins; a tree's ranks are its depths. Honest refusal beats an approximation.* `elk`'s declared and
  unread `rank` (§2 item 8) is cleared by G23; `grid`'s `span` and a node's `priority` under `elk` are
  removed from the schemas until built (§15 item 1).

### 5.4 `near` (B14)

- **G25. `@layout.near: <position>` places the node at that side or corner of its parent's layer.**
  Positions: `top-left`, `top`, `top-right`, `left`, `right`, `bottom-left`, `bottom`,
  `bottom-right`. Let C be the union of the frames the parent's engine placed in that layer (its
  children that are not `near`), and g the theme's node spacing (`ctx.metrics.spacing.node`, 40):
  - `bottom-left`: below C at `y = C.bottom + g`, left-aligned with C; `bottom` centred under C;
    `bottom-right` right-aligned. `top-*` likewise above C, bottom-aligned at `C.top - g`.
  - `left` / `right`: beside C at `x = C.left - g` (right-aligned to it) or `C.right + g`, centred on C
    vertically.
  - Several nodes at one position form a row (top and bottom) or a column (left and right) in G17's
    order, `g` apart. On one side, the left, centre and right rows are laid out in that order and a
    later one starts no nearer than `g` after an earlier one, so they never overlap.
  - The layer then grows to hold them: at the root, the drawing's bounds (`quantize` recomputes them,
    DD-06 §5); in a boundary, the box's frame is the union of its contents and the `near` frames, plus
    its padding, moved so its title band stays on top, before its parent sees its size (DD-14 C4).

  *D2's legend positions, minus the centre, which is the flow's place. Host arithmetic only: `bitwise`.*
- **G26. `@layout.near: <sibling>` places the node beside that sibling**, outside the flow (a note,
  a callout). The value is a sibling's key (a name in the same container, as an edge endpoint's
  first segment is). Sides are tried in order: east, west, south, north when the layer's flow is
  `down` or `up` (or has no direction), else south, north, east, west; on each side the node is
  centred on the target's side, `g / 2` away. The first side where the node's frame (shrunk 0.5 px)
  meets no frame in the layer (the placed siblings and the `near` nodes already placed) wins. If none
  does, the first side, pushed outward in steps of the node's size plus `g / 2` until it is clear
  (bounded by the number of frames in the layer). Then the layer grows as in G25. *The side away from
  the flow first, so a note does not sit on the main path.*
- **G27. ⚑ `near` is honoured on a child of the root or of a boundary**, the layers the host composes
  (§2 item 10). On a node deeper inside a plain container it is **`SGL4031`** (warning, at the key):
  "`@layout.near` is honoured only on a child of the root or of a container with its own engine;
  `{node}` is laid out where its engine puts it." The help gives the remedy: give the container an
  engine (`@layout.engine: elk`), which makes it a boundary (with the B8 cost: edges crossing it are
  drawn by DD-14 §4). *Inside one ELK run the host cannot grow a container after the fact without
  moving its siblings; an implicit boundary would change the container's edges without the author
  asking (DD-14 ⚑3's reasoning).* §14 ⚑6.
- **G28. A `near` container is laid out as a box by the engine around it** (with that engine's
  options, DD-14 C6's inheritance), then placed by G25 or G26. A `near` leaf is sized as any leaf
  (`fixed ?? clamp(intrinsic, min, max)`, DD-06 §6.1). The parent's engine never sees a `near` node:
  it is removed from its parent's view, as an inner box is replaced in DD-14 C24.
- **G29. Edges to and from a `near` node are drawn by the host, straight, end to end** (DD-14 C15),
  and labelled after composition (C21). *No engine saw the node, so no engine can route to it.
  Legends and notes rarely have edges.*
- **G30. `near` with `@pin`.** Under an engine that honours pins (the one that would place the node,
  G14), the pin wins and `near` is **`SGL4030`** ("... `{node}` has a `@pin`"). Under any other engine
  `near` wins and the pin is `SGL4021`, as today.
- **G31. `SGL4030`** (warning, at the `near` key): "`@layout.near: {value}` on `{node}` is ignored:
  {reason}." Reasons: "it is neither a position nor a sibling", "`{target}` is itself placed by
  `near`" (no chains), "`{node}` has a `@pin`" (G30), "it names `{node}` itself". The node is then laid
  out by its engine as if it had no `near`. *One code, a reason, as `SGL4013`'s `{detail}`.*

### 5.5 Spacing presets

- **G32. `spacing: compact | normal | roomy` scales the spacing in force by 0.6, 1 or 1.5.** At the
  root and on a boundary it is an option of every built-in engine; on any other container it is a hint
  for the engine around it, about the container's inside. Native in all five engines: `elk` multiplies
  that level's `nodeNode`, `nodeNodeBetweenLayers` (and edge spacings) (§2 item 9); `grid` its `gap`
  for that container; `fixed` its packing gap; `tree` and `radial` their `nodeSpacing` and
  `rankSpacing` for that container (they lay out each container on its own, DD-12 N24). A preset
  multiplies whatever is in force, so it composes with numbers from the toolbar's form or the
  document: `nodeSpacing: 50, spacing: compact` is 30. *A word an author can use without knowing an
  engine's option names; a multiplier needs no table of numbers per engine on the page, and the F11
  forms need no new field (the preset is document-only).* Unset, a frameless group's inside is
  `compact` (G6), anything else `normal`.

### 5.6 Who honours what

| Hint | `elk` | `grid` | `fixed` | `tree` | `radial` | Host | Otherwise |
|---|---|---|---|---|---|---|---|
| `@order` | native (G19) | native (G20) | native, unpinned (G20) | native (N29) | native (N29) | - | `SGL4032` (no `order` capability) |
| `order: source` | option (G18) | always | always | always | always | - | - |
| `rank: first \| last` | native, layer constraint (G23) | - | - | - | - | - | `SGL4010` |
| `rank: same` | native, two passes (G23); `SGL4033` when an edge forbids it | - | - | - | - | - | `SGL4010` |
| `near: <position>` | - | - | - | - | - | composer (G25) | `SGL4031` below a plain container |
| `near: <sibling>` | - | - | - | - | - | composer (G26) | `SGL4030` (bad target, pin) |
| `spacing` | native, per level | native | native | native | native | - | `SGL4010` under an engine without it |

A third-party engine gets `near` for nothing, `@order` if it declares the capability, and `rank` or
`spacing` if it declares them as hints (and then conformance checks them, G44).

### 5.7 What ELK can express (spike, elkjs 0.11.1, `INCLUDE_CHILDREN`)

| Option | Effect | At depth | Throws |
|---|---|---|---|
| `layering.layerConstraint: FIRST / LAST` (and `_SEPARATE`) on a node | Node in the first / last layer (`_SEPARATE`: a layer of its own) | Yes, leaf and container | No |
| `layering.layerChoiceConstraint`, `crossingMinimization.positionChoiceConstraint`, `inLayerPredOf` / `inLayerSuccOf` | **None** through `layout()` (spike); ELK documents them as read by its interactive layout visitor | - | No |
| `crossingMinimization.semiInteractive` + `elk.position` per child | In-layer order follows the given positions | Yes, **per level** (set on the root alone it orders only the root's children) | No |
| `layering.strategy: INTERACTIVE` + positions | Layers follow the given positions: two unconnected nodes forced into one rank | Yes | No; an edge between the two splits them again |
| `considerModelOrder.strategy: PREFER_NODES / NODES_AND_EDGES` | In-layer order follows declaration (`NODES_AND_EDGES` follows the edges' order) | **Root only** | **Yes** on a container (`TypeError`), as DD-06 §6.3 found |
| `considerModelOrder.groupModelOrder.crossingMinimizationId` + `cmGroupOrderStrategy: ENFORCED` | Members of one group id kept together in a layer | Root tested | No |
| `compaction.postCompaction.strategy: EDGE_LENGTH` | Shorter edges, smaller area (§6.2) | Root only | **Yes** on a container (5 of 21 corpus documents) |

Every option above that does not throw gave identical output on a double run (with ELK's `$`-prefixed
bookkeeping removed, as the adapter's goldens already are).

### 5.8 Hints and boundaries

- **G33. Inside a boundary, hints are its engine's; across one, the parent's.** `@order`, `rank` and
  `near: <sibling>` relate siblings, and siblings always share one placing engine (P4). A hint on a
  boundary box (`rank: first`, `@order`, `near`) is about the box in its parent's layer (G15). A
  `near` target must be a sibling, so it never crosses a boundary (`SGL4030` otherwise: "neither a
  position nor a sibling"). `rank: same` across two boxes works: each box is a leaf in the parent's
  view.
- **G34. A dissolved boundary keeps its hints' meaning.** When a box degrades to its parent's engine
  (DD-14 C28, `SGL4013`), its children's hints are judged by that engine; a hint it does not declare
  is not re-reported (the page cannot know a worker-side failure in advance; the `SGL4013` says why
  the box looks different).

### 5.9 Determinism, ports, stability

- **G35. Every hint is deterministic.** G17's sort is stable with the declaration index last; G23's
  push is one sweep in pass-1 rank order, ties by `graph.order`; G25-G26 are additions, comparisons and
  halvings, `bitwise`; the composed class is the least of its engines', as today (DD-14 C30). `elk`
  stays `quantized`: its two passes are each the same run on every platform.
- **G36. No hint touches ports** (`feat/b8-ports`). G29's straight edges are the composer's
  end-to-end pass, which ports leave in place for nodes no engine saw.
- **G37. B16 seam, recorded only.** G19's mechanism (positions plus semi-interactive minimisation) is
  the one B16 would use with `ctx.previous` to keep a layout stable across edits. Not designed here.

---

## 6. Tidier by default

### 6.1 Measuring tidiness

- **G38. Measure before changing a default.** `@sgl/layout-api/conformance` gains
  `tidiness(input, result)`, informative, never a gate, returning per document:
  - **crossings**: proper intersections between segments of two different edges;
  - **bends**: interior route vertices, and the share of edges with none (**straight**);
  - **length**: total route length;
  - **area** and **aspect** (`max(w, h) / min(w, h)`) of the bounds;
  - **inversions**: pairs of siblings in one rank whose along-rank order contradicts G17's;
  - the existing `titleCrossings` and `hierarchyCrossings` (DD-06 §6.3), and edges through a leaf
    that is not their end (F34's count).

  `pnpm bench:tidy` prints them for the corpus and the bench documents (n50, n500) under each engine;
  `elk.test.ts` pins crossings and bends per document as it pins title crossings: they may only go
  down. *Tidiness is a set of numbers a reviewer can compare, not a feeling; the spike's numbers
  below are this report's first rows.*

**As built (`feat/tidy-metrics`).** `tidiness()` is in `conformance.ts` (so in `@sgl/layout-api/conformance`
and in no app chunk) and returns `edges`, `crossings`, `bends`, `straight` (a count) and `straightShare`,
`length`, `area`, `aspect`, `inversions`, `titleCrossings`, `hierarchyCrossings` and `throughLeaves`.
Where it settles what the design left open: a *crossing* is counted once per contact between two routes
(a point, or a stretch they share), when the first arrives on one side of the second and leaves on the other,
the side taken against the second's own bend there; so a pass through another route's vertex or a swap
along a shared trunk counts, while a shared end, a T-junction, or a touch that returns to the same side does
not (curves are sampled as `hierarchyCrossings` does); a *bend* is a joint of the route after repeated points
and redundant collinear points (sine within 1e-9, same heading) are dropped; `aspect` is 0 for empty bounds.
`inversions` takes the rank axis from the engine's `direction` (the optional third argument, `down` when
absent; `left` and `right` rank along x): siblings are compared when they share a rank, meaning their start
edge, centre or end edge on the rank axis agree within 1 px (so siblings of different sizes meet), and only
the root's direction is read. `throughLeaves` counts (edge, leaf) pairs, the leaf shrunk by 0.5 px, the
edge's own ends and anything inside them excluded. It is a function of `(input, result, options)` only: the report line in
the conformance run (G41-G46) is not added yet. `pnpm bench:tidy` is a `tidy` Vitest project
(`packages/layout-elk/test/tidy-report.ts`) over `CLEAN_DOCS`, `n50` and `n500` for `elk`, `grid`, `fixed`,
`tree` and `radial`. The `elk.test.ts` ratchet pins crossings and bends per document (never above the
line; the line is lowered by hand when they improve) over the 20 non-empty `CLEAN_DOCS` with each
document's own root options, after the host fallbacks: 48 crossings and 338 bends (the spike's 317 bends
were ELK's raw output). The numbers are in 07 §2.

### 6.2 What the spike measured

The spike fed `layout-elk`'s 20 non-empty `input/` goldens (exactly what `toElkGraph` sends) to elkjs
with one change at a time. Totals over the 20 documents (154 edges, 154 same-rank sibling pairs):

| Variant | Crossings | Bends | Straight | Length | Area | Aspect | Inversions | Throws |
|---|---|---|---|---|---|---|---|---|
| **Today** | 48 | 317 | 56 | 68 434 | 7.41 M | 2.18 | 74 | 0 |
| `nodeSpacing 30, rankSpacing 50` | 48 | 317 | 56 | 63 004 (-7.9 %) | 6.33 M (-14.5 %) | 2.03 | 74 | 0 |
| Post-compaction `EDGE_LENGTH` (root) | 48 | 317 | 56 | 64 488 (-5.8 %) | 7.22 M (-2.5 %) | 2.19 | 71 | 0 |
| Thoroughness 30 (default 7) | 46 | 315 | 57 | 67 367 | 7.39 M | 2.18 | 77 | 0 |
| `NETWORK_SIMPLEX` placement | 48 | 360 (+14 %) | 46 | 56 973 (-17 %) | 7.37 M | 2.19 | 74 | 0 |
| BK `BALANCED` alignment | 48 | 373 (+18 %) | 42 | 59 385 | 7.39 M | 2.19 | 74 | 0 |
| Model order `PREFER_NODES` (root) | 56 | 317 | 53 | 69 115 | 7.09 M | 2.18 | 49 | 0 |
| Source order, G19 (`order: source`) | 54 | 323 | 56 | 72 479 (+5.9 %) | 7.15 M | 2.15 | **0** | 0 |
| `highDegreeNodes`, `favorStraightEdges`, `LONGEST_PATH` layering, wider edge spacing | no better on any column that matters | | | | | | | 0 |

The crossings are almost all in two dense cross-product documents (`wildcards` 26, `wildcard-globs`
18): inherent, not a tuning matter. **ELK's defaults are already near a local optimum on this corpus;
the large gains in tidiness come from the author's intent (groups, order, ranks), which no default
can guess.**

### 6.3 Proposed default changes

- **G39. ⚑ `elk`: post-compaction `EDGE_LENGTH` on the root** (never on a container: it throws).
  -5.8 % edge length, -2.5 % area, the same crossings and bends. The branch times it at n500 and n2000
  in Chromium (F15) and drops it if it costs more than 10 %. §14 ⚑7.
- **G40. Not proposed as defaults:** a higher thoroughness (-2 crossings in one document, for up to
  ~4x crossing-minimisation time at n2000, where F15 already misses the budget); `NETWORK_SIMPLEX` or
  `BALANCED` (shorter or more balanced, but more bends and fewer straight edges); tighter default
  spacing (smaller, not tidier: it is `spacing: compact`, G32, for a document that wants it); source
  order (G18). Each is one option away.
- **G41. The other defaults already in this design**: no empty title band (G4), compact frameless
  groups (G6). `grid`, `fixed`, `tree` and `radial` have no tidiness default worth changing: their
  drawings are fixed by their algorithms, and their crossings are the host's straight edges (F34, F36).

### 6.4 Goldens

| Change | Goldens that move |
|---|---|
| G39 post-compaction | `layout-elk` `result/` goldens: node frames move in **15 of 20** documents (spike, translation removed); routes in more. `composed/` goldens with an `elk` scope. Render goldens with an `elk` box (`engine-*` fixtures, DD-14 §11.2 deviation 2). Any e2e reading `elk` positions |
| G4 no empty band | None expected: no corpus container has an empty label. Any that does moves up by `titleGap` |
| G3, G5, G6 (`none`) | None: no corpus document uses `@shape: none`; new fixtures get new goldens |
| `@order`, `rank`, `near`, `spacing` | None: no corpus document uses them (tree's `@order` fixtures, `layout/tree-order.sgl`, are unchanged) |
| G18 if `source` were the default | Every `elk` golden with an inversion: 7 of 20 documents |

**Re-baselining goldens is the human's decision** (§14 ⚑7). The branch that does it lists each moved
golden and its tidiness numbers before and after.

---

## 7. The engine contract

- **G42. `apiVersion` stays 1.** One optional capability, `EngineCapabilities.order?: boolean` (G21).
  No new `LayoutInput` field: `@order` and every hint reach an engine in `GraphNode.config` as today,
  `near` nodes are removed from views by the host, and `rank: same`'s two passes are inside the `elk`
  adapter. `LayoutResult` is unchanged.
- **G43. `near` is a reserved host hint.** `layout-api` exports `HOST_HINTS = ['near']`: valid under
  every engine (G15's third step), checked by the host. An engine that declares `near` in its
  `hintsSchema` has that entry ignored, and the registry's check (B18's guide) says why. *Third-party
  engines (Stage M) must not be able to shadow a host behaviour.*
- **G44. A declared hint is a promise.** Conformance gains:
  - **check 8, "honours `@order`"**, for an engine declaring `order: true`: in fixtures with
    `@order` (and without), siblings that share a rank coordinate (centres equal within 1 px on one
    axis) appear along the other axis in G17's order. Generic: it holds for rows, columns and tree
    levels alike.
  - **check 9, "honours its declared standard hints"**: for each hint in a fixed table of standard
    hints the engine declares, its fixture: `rank: same` (the marked siblings' centres share one axis
    coordinate), `rank: first` / `last` (the node's rank coordinate is the least / greatest in its
    layer), `spacing` (the mean gap between siblings is ordered `compact < normal < roomy`). An engine
    that declares a standard hint and fails its check is reported; a hint outside the table is not
    checked.
  - `tidiness()` (G38) in the report, informative.

  *§2 item 8 (a declared hint nobody reads) is exactly what check 9 catches. F28's lesson applies: the
  B18 guide must say the same before third parties rely on it.*
- **G45. The plan carries `near`** (internal protocol, as DD-14 C36): `LayoutScope` gains an optional
  `near: { position } | { to }`. The page puts a scope in the plan for every `near` node it accepts
  (engine and options those of the engine around it, G28), so the worker composes what the page
  checked. `wellFormedPlan` checks the new field. A document with `near` and no boundary still loads
  the lazy `compose` chunk.
- **G46. The composer's order of work gains one step**: after a layer's engine runs and before the
  layer's result is stored (a boundary) or merged (the root), its `near` nodes are placed (G25-G26)
  and the layer grown. Everything else in DD-14 C23 is unchanged.

---

## 8. Diagnostics

| Code | Severity | Message | Emitted by |
|---|---|---|---|
| **`SGL3008`** (new) | warning | `{node}` draws no frame (`@shape: none`); the edge ends at its invisible edge. Point it at a node inside, or give `{node}` a shape. | `compile()`, at the edge's endpoint (G7) |
| **`SGL4030`** (new) | warning | `@layout.near: {value}` on `{node}` is ignored: {reason}. | the page's `@layout` check (G31) |
| **`SGL4031`** (new) | warning | `@layout.near` is honoured only on a child of the root or of a container with its own engine; `{node}` is laid out where its engine puts it. | the page's `@layout` check (G27) |
| **`SGL4032`** (new) | warning | `@order` is not honoured by engine `{id}`; ignored. | the page's `@layout` check, once per node (G21) |
| **`SGL4033`** (new) | warning | `{node}` cannot share a rank with `{other}`: an edge joins them. | the `elk` engine, as a note (G23) |
| `SGL2011` | warning | unchanged | also a hint value outside its enum (G16) |
| `SGL4010` | warning | on a boundary, "is not an option of `{own}` or a hint of `{parent}`" (G15) | unchanged otherwise |
| `SGL4021` | warning | unchanged | also `near` winning over a pin under a non-pin engine (G30) |

**Numbering.** `SGL3008` is the next free semantic code (`SGL3001`-`SGL3007` are taken,
`core/src/diagnostics.ts:67-73`). The layout codes open a new decade, `SGL403x` for placement hints,
beside `SGL401x` (engines and options) and `SGL402x` (pins) (`core/src/layout-diagnostics.ts:29-38`).
Each new row needs a corpus fixture that emits it (07 §1, "Errors are values"): `SGL4033` is the one
only an engine emits, and a fixture with an edge between two `same` siblings under `elk` reaches it.
**New codes are the human's decision** (§14 ⚑8).

---

## 9. Proposed spec text (to be approved)

Spec §2, **Nesting**, after the paragraph:

> A container need not look like a box. With `@shape: none` it draws no frame, and no title unless
> it has a `@label`, so a set of nodes can be kept together, and laid out by an engine of its own,
> without a visible boundary (§4).

Spec §3, **Edges to containers**, a new last sentence:

> An edge to a container with `@shape: none` ends at its invisible frame and is a warning
> (`SGL3008`): point it at a node inside.

Spec §4, the **`@shape`** row, Notes: add `none` to the list, and:

> `none` draws no outline or fill: on a container, a group without a frame and without a title
> unless `@label` is written; on a node, a label on its own.

Spec §4, the **`@order`** row, Notes:

> Its place among its siblings: in one rank, one row of cells or one tree level, a lower `@order`
> comes first, then declaration order; a node without one comes after those with one. It does not
> move a node to another rank. An engine that does not honour it warns (`SGL4032`). **On edges it
> fixes message order** - required by sequence-style layout engines (I3), where declaration order
> alone is too fragile.

Spec §4, after "A container's own engine", a new paragraph:

> **Placement hints.** Three `@layout` keys say where a node goes without saying where exactly.
> `rank: same` puts it in one rank with every sibling also marked `same`; `rank: first` and
> `rank: last` put it in the first or last rank of its container. `near` places it outside the flow,
> at a side or corner of its container's contents (`top-left`, `top`, `top-right`, `left`, `right`,
> `bottom-left`, `bottom`, `bottom-right`) or beside a sibling (`near: api`); it is honoured on a child
> of the root or of a container with its own engine (`SGL4031` elsewhere). `spacing: compact`,
> `normal` or `roomy` scales the spacing inside a container (inside a container with `@shape: none`
> it is `compact` unless set). A hint is judged by the engine that places the node, `near` by the
> host; a hint an engine does not honour is a warning, never silently ignored. On a container with
> its own engine, a key that is not one of that engine's options is a hint about the container's own
> place in its parent.

---

## 10. Tests

1. **Units, `core`:** `@shape: none` resolves (inline, by class, in `.sgl.json`), G3's title rule
   (key ignored; inline `@label`; class `@label`; `@label: ""`), `SGL3008` (container yes, leaf no,
   a port on the group yes, a hidden edge no).
2. **Units, `theme` and `layout-api`:** `byShape.none` in all four themes, `print` forcing nothing on
   it; G4's band (a titled container unchanged, an untitled one without `titleGap`); the hint checks
   (G15's three steps, G16's values, `SGL4030`-`SGL4032` at their keys, quiet subtrees and imports as
   DD-14 §3.7); the plan's `near` scopes; the composer's `near` pass (each position, several per side,
   overlap avoidance on one side, each sibling side, the push, a boundary growing with its title on
   top, a `near` container laid out as a box, edges to `near` nodes straight, abort between steps).
3. **Engines:** `grid` and `fixed` order (a permutation property: with `@order` the cells follow the
   key; without it the output is byte-identical to today's goldens); `elk` order (the spike's cases,
   nested, under `order: source`), `rank: first/last` (leaf, container, depth), `rank: same` (two
   unconnected siblings share a rank; with an edge, `SGL4033`); `spacing` (each engine, each preset,
   composed with a numeric option); G6's compact default.
4. **Conformance:** checks 8 and 9 for every built-in engine; a stub engine that declares `rank` and
   ignores it fails check 9; `tidiness()` over the corpus.
5. **Goldens:** new fixtures `corpus/group/frameless.sgl`, `frameless-engine.sgl` (a frameless
   `grid` boundary in an `elk` document), `frameless-edge.sgl` (`SGL3008`), `order.sgl`,
   `rank.sgl`, `rank-edge.sgl` (`SGL4033`), `near-legend.sgl`, `near-sibling.sgl`,
   `near-nested.sgl` (`SGL4031`), `near-bad.sgl` (`SGL4030`), `order-fixed-pin.sgl`, `spacing.sgl`,
   `order-unhonoured.sgl` (`SGL4032`, under a stub engine in the coverage gate, as `SGL4013` is). The
   render goldens for the frameless fixtures show no `<path>` for the group under all four themes.
6. **Determinism:** a double run of every new fixture, raw and quantized; `near` is compared raw
   under `grid` (`bitwise`); a Chromium worker equals Node for `near-legend.sgl` under `elk`.
7. **E2E:** a legend `near: bottom-left` renders below the diagram's left edge under `elk` and `grid`;
   hovering a frameless group's empty area outlines it; an exported SVG has the group's `<g id>` and no
   `<path>` for it; offline, a document with `near` and no boundary renders (the `compose` chunk).
8. **Help** (DD-13 P17-P19): `@shape: none`, a "Groups" topic, `@order`, `@layout` (rank, near,
   spacing), the five codes; examples proved by `help-examples`.
9. **Bench:** `pnpm bench:tidy` (G38); G23's second pass and G39 timed at n500 and n2000.

---

## 11. Size and performance

### 11.1 Boot cost

Estimates, gzipped and marginal, from like code (a catalogue row ~0.08 kB on the page;
`rootLayoutOptions` 0.31 kB; DD-14 §8.1).

| Item | Page (boot) | Worker (boot) | Lazy chunk |
|---|---|---|---|
| `none`: registry enum, `DRAWABLE_SHAPES`, insets, G3 in `compile()`, `SHAPES.none`, `renderNode`, G11 | 0.20 | - | - |
| `byShape.none` (one theme row) | 0.04 | - | - |
| G4 in `sizing.ts` | - | 0.02 | - |
| `SGL3008` check and row | 0.15 | - | - |
| Hint checks (G15, G16, `near` validation, `SGL4032`) and rows `SGL4030`-`SGL4032` | 0.55-0.75 | - | in `placement` if lazy |
| The plan's `near` scopes | 0.10 | - | - |
| `order` and `spacing` in the five descriptors, `order` capability | 0.15 | - | - |
| `grid`/`fixed` order and spacing | - | 0.10 | - |
| `elk` order, rank, spacing, the second pass | - | - | 0.6-0.8 in the lazy elkjs chunk |
| `tree`/`radial` spacing | - | - | 0.05 in `std-trees` |
| The composer's `near` pass | - | 0.02 (the check) | 0.8-1.0 in `compose` |
| `SGL4033` row | 0.08 | - | - |
| **Total, all static on the page** | **~1.3-1.5** | **~0.15** | |
| **Total, page checks in a lazy `placement` chunk** | **~0.5-0.7** (a detector of ~0.1 stays) | **~0.15** | `placement` ~0.7 |

- **G47. The `elk` adapter's new mapping goes in the lazy chunk that already loads elkjs**, not on
  the worker's boot path where `mapping.ts` sits today (F16 measured +823 B there). A module the
  engine imports dynamically beside elkjs costs nothing at boot.
- **G48. ⚑ The page-side placement checks go in a lazy `placement` chunk if the static cost exceeds
  0.8 kB**, loaded when a document's AST has a `near`, `rank`, `spacing`, `order` or `@order` key (the
  pipeline awaits it as it awaits the `imports` chunk, A9). Otherwise static. Forecast: ~181.2 (today)
  + ~0.2 (`feat/b8-ports`, assumed) + 0.65-0.85 ≈ **182.1-182.3 kB of 184** lazy, or ~182.7-182.9
  static. The branch measures and stops at 50 % over its line (DD-12 §11's rule). §14 ⚑9.

### 11.2 Time

- `rank: same` doubles ELK's time for a document that uses it (G23); nothing else does.
- G19's ordering cost nothing measurable in the spike (850 ms against 868 ms for the 20 documents,
  noise).
- `near` placement is O(near nodes x frames in their layer): microseconds for a legend, linear in
  the layer for a pushed note.
- G39 is timed by its branch (n500, n2000, Chromium) and dropped above +10 %.

---

## 12. Implementation plan

Each branch is from `main`, has its own gate (07 §4), is reviewed, and merges `--no-ff` before the
next begins, except where noted.

1. **`feat/tidy-metrics`** (`layout-api` conformance, a bench script; nothing user-visible, no boot
   cost). `tidiness()`, `pnpm bench:tidy`, `elk.test.ts`'s ratchet on crossings and bends, the
   numbers for the corpus and n50/n500 recorded in 07 §2. **~1 day.**
2. **`feat/group-frameless`**. G1-G12: `@shape: none` through `core`, `theme`, `layout-api` (G4),
   `render-svg`; `SGL3008` with its fixture; G6's compact default in the engines (needs G32's
   multiplier in each engine: the multiplier lands here, the `spacing` key in branch 5); the help.
   **~2-2.5 days.**
3. **`feat/order`**. G17-G21: `@order` in `grid` and `fixed`, `elk`'s semi-interactive levels and
   `order` option (in the lazy elkjs chunk, G47), the `order` capability and `SGL4032`, G15 and G16 in
   `layoutConfigDiagnostics`, conformance check 8; narrows 07 §2.1 F30 to `@tooltip` and
   `@size.aspectRatio`. **~2.5-3 days.**
4. **`feat/rank`**. First commit: the spike as a test (G23's cases, `INTERACTIVE` at depth, an edge
   splitting a set). Then `rank: first/last/same` in `elk`, `SGL4033`, check 9 for `rank`; `elk`'s
   node `priority` and `grid`'s `span` out of the schemas (§15 item 1). **~2.5-3 days.**
5. **`feat/spacing`**. G32: the `spacing` option and hint in five engines, check 9 for `spacing`, the
   help. **~1.5 days.**
6. **`feat/near`**, **after `feat/b8-ports` is merged** (both change `compose.ts`). G25-G31, G45-G46:
   the plan's `near` scopes, the composer's pass, `SGL4030`/`SGL4031`, the `placement` chunk if G48
   applies, e2e (a legend under `elk` and `grid`, offline). **~3-4 days.**
7. **`feat/tidy-defaults`** (only after ⚑7). G39, the golden re-baseline with before/after tidiness
   numbers per golden, the n500/n2000 timing. **~1 day**, plus review.

**Total ~13.5-16 days.** Branches 2-5 are independent of each other after 1; 6 waits for ports; 7
waits for 1 and the human.

---

## 13. Changes to other documents (made by the implementing branches)

- **Language spec** §2, §3, §4: §9's text, once approved (⚑11), by branch 2 (`@shape`, §2, §3),
  branch 3 (`@order`) and branch 6 (the placement paragraph).
- **DD-02/DD-03**: `none` in the shape set; G3's label rule; `SGL3008`.
- **DD-04**: `byShape.none`; `none` has no paint. **DD-07** §3/§4/§8: no `<path>`, G11.
- **DD-06** §2 (G4; G15-G16; the `order` capability), §4a (the `near` pass), §6.1 (order, rank,
  spacing, the second pass), §7/§7a (order, spacing), §8 (checks 8 and 9), §9 (the codes).
- **DD-12** N29 (order now in every engine). **DD-14** C6 and C24 (G15), C23 (G46).
- **DD-08** (the `placement` chunk if G48), **DD-09** §2 (the bench), **DD-10** §2 (chunks),
  **DD-13** (the help topics).
- **07** §2.1: F30 narrowed by branch 3.

**Made on this branch:** the 07 §2 paragraph, a note in 04 (B13 and B14 scope), and DD-00's row.

---

## 14. ⚑ Decisions for the human (all accepted as recommended, 2026-12-01)

**Human decision, 2026-12-01:** ⚑1 `@shape: none`; ⚑5 `elk` order `free` by default; ⚑7 post-compaction on the
root, with the re-baseline of the moved `elk` goldens approved (if the timing budget holds, G39); ⚑2-4, ⚑6, ⚑8 (the
five codes `SGL3008`, `SGL4030`-`SGL4033`), ⚑9, ⚑10 and ⚑11 (the §9 spec text) accepted as recommended.

**⚑1 (G1, G9): how to write a group without a box.**

| Option | For | Against |
|---|---|---|
| **(a) `@shape: none`; a faint frame is a class over an ordinary shape. Recommended** | No new key or concept (spec §2 holds); classes, themes and `.sgl.json` already carry shapes; survives `print`; also gives a label without a box | Paint keys on it do nothing; "faint" is a recipe, not a word |
| (b) A new key `@frame: none \| faint \| box` | Reads directly; "faint" is one word | Overlaps `@shape` and `@style`; a registry row, help and autocomplete; `faint` needs per-theme rules |
| (c) `@group: true` | Obvious to a newcomer | Contradicts spec §2 ("no separate group concept") |
| (d) Document today's style recipe | Free | Breaks under `print`; key as title; empty title band |

**⚑2 (G3): a frameless container's title.** **(a) None unless `@label` is written. Recommended.**
(b) The key, as every container: the author writes `@label: ""` on every group.

**⚑3 (G6): spacing inside a frameless group.** **(a) `compact` by default (0.6x). Recommended:**
P1, members closer to each other than to anything outside. (b) The same spacing as outside: the group
is invisible and reads as no group.

**⚑4 (G7): an edge to a frameless container.** **(a) Allowed, warned (`SGL3008`). Recommended.**
(b) Allowed silently. (c) An error, the edge dropped: too strong for a valid document.

**⚑5 (G18): `elk`'s default order.** **(a) `free`, with `order: source` available and `@order`
always honoured. Recommended:** 6 fewer crossings on the corpus than `source`, at the price of 74 order inversions, and no golden churn.
(b) `source`: every level keeps declaration order (0 inversions), +12.5 % crossings, 7 of 20 `elk`
goldens re-baselined.

**⚑6 (G27): positional `near` below a plain container.** **(a) Honoured only on a child of the root or
of a boundary; `SGL4031` elsewhere, with the remedy (give the container an engine). Recommended.**
(b) An implicit boundary: the parent becomes a box laid out by the engine around it, and its crossing
edges change without the author asking.

**⚑7 (G39, §6.4): tidier defaults and the golden re-baseline.** **(a) Adopt `elk` post-compaction
`EDGE_LENGTH` (root) and G4, re-baseline the goldens §6.4 lists in one branch, with before/after
numbers. Recommended**, if the branch's timing holds. (b) G4 only (no golden expected to move). (c)
Neither.

**⚑8 (§8): five new codes.** `SGL3008`, `SGL4030`, `SGL4031`, `SGL4032`, `SGL4033`, with the
messages in §8, and the `SGL403x` decade for placement hints. **Recommended: allocate all five.**

**⚑9 (G48): the budget.** **(a) Lazy `placement` chunk if the static cost exceeds 0.8 kB (forecast
~182.1-182.3 of 184). Recommended.** (b) All static (~182.7-182.9), leaving ~1.1 kB for the rest of
Stage L.

**⚑10 (G21): a capability for `@order`.** **(a) `EngineCapabilities.order?`, optional, with
`SGL4032`. Recommended**, the `pins` precedent. (b) Treat `@order` as an engine hint (`hintsSchema`):
it is not a `@layout` key, so the check would need a special case.

**⚑11 (§9): the spec text.** **Recommended: approve §9's text, applied by branches 2, 3 and 6.**

**Not a decision but worth a word:** B13 is a Could in 04. This design builds it (`rank`) because it
is cheap in `elk` and it is how "these sit in a row" is said without a box. If the human prefers to
keep B13 at Could, branch 4 is the one to drop; nothing else depends on it.

---

## 15. Contradictions found while designing this

1. **Declared hints nobody reads.** `elk` declares `rank: same` (`descriptor.ts:114`) and reads it
   nowhere; a node's `@layout.priority` is declared (one schema for nodes and edges) and read only on
   edges (`mapping.ts:239`); `grid` declares `span` "⟶ v1.x" (`layout-std/src/descriptor.ts:62`) and
   reads only `columns`. Each passes `SGL4010` and does nothing: P3's opposite. Branch 4 implements
   `rank` and removes the other two from the schemas until they are built; check 9 keeps it so.
2. **07 §2.1 F30 says nothing uses `@order`.** `tree` and `radial` honour it among tree siblings
   since `feat/b5-tree` (DD-12 N29, `forest.ts:83-107`). Branch 3 makes it true for all five engines
   and narrows F30 to `@tooltip` and `@size.aspectRatio`.
3. **DD-14 C24 vs C6.** C24 keeps a box's `config` in its parent's view "so its `@pin` and hints reach
   the parent", but C6 (as built, `layout-config.ts:126-133`) checks every key on a boundary as an
   option of its own engine, so a parent hint on a boundary is `SGL4010`. G15 resolves it.
4. **DD-06 §2's sizing recipe adds `titleGap` with no title** (`sizing.ts:71-73`), which the recipe
   states and the code follows: consistent, but it gives every untitled container an empty band. G4
   changes the recipe.
5. **DD-06 §6.3 records `considerModelOrder` throwing on containers.** The spike found the same for
   `postCompaction` (5 of 21 documents) and that `semiInteractive` and `INTERACTIVE` layering do not
   throw at depth. DD-06 §6.3 gains these rows with branch 3.
6. **Spec §4's `@order` ("sort hint within a container") has no engine-independent meaning.** §9's
   text gives it one.

---

## 16. Not in scope

- **I10, grouping and filtering by tag at render time.** Grouping here is by containment, written in
  the source. Grouping by a tag without restructuring the document is a view (I1), not a layout hint;
  it would build virtual containers, and these hints would then apply to them unchanged.
- **Selectors** (A13, spec §7): a hint written once for many nodes. Every hint here is per node, so
  §7 can apply them when it exists.
- **Alignment across ranks** (a column of nodes in different ranks lined up): ELK's node placement
  already straightens chains; a hint for it was not found to be needed.
- **Drag to group** (E15's cousin): writing a group back from the canvas.
- **Ports on boxes and B16**: `feat/b8-ports` and a later design; G36 and G37 record the seams.
