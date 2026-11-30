# Zombie — Agent Context

## What This Is

A data explorer for AIND (Allen Institute for Neural Dynamics) data assets. A
**multi-page app** — each page is its own Vite entry + HTML file, not a single
SPA. Vite + plain ES modules, no TypeScript.

**Data engine:** DuckDB-WASM runs **in the browser** (via `@uwdata/vgplot` /
`mosaic-core`, `wasmConnector`) and reads public S3 Parquet directly over HTTPS
— no server-side database. A small Python proxy (`web/docdb_proxy.py`, port
3001) handles the few services that must run server-side (DocDB, S3 listing,
MySQL log server). In production nginx serves the static bundle and forwards
proxy routes, all on port 8000.

**UI framework policy:**
- **Simple pages** (one selector → one query → render): vanilla JS + DOM.
- **Complex stateful pages** (e.g. contributions): **Preact + htm +
  `preact/hooks`** — `import { html } from 'htm/preact'` and `useState`/
  `useEffect` from `preact/hooks`; no build changes.
- **React** is used only for `@xyflow/react` graph views; the React Vite plugin
  is scoped to `.jsx/.tsx` so it never touches the Preact `.js` code.
- Also present: `three` (3D viz), `zarrita` (Zarr/OME), `papaparse`.

Reach for Preact when a page has more than ~3 interdependent state variables or
re-renders cause visible DOM flicker.

**UI copy and descriptions:**
- Keep interface text purposeful and concise. Do not add boilerplate captions,
  helper text, tooltips, `title` attributes, or descriptions to every element
  just because it was created.

## Logging

Before adding or modifying usage tracking, browser UUIDs, bot labels, or
structured log delivery, read the [logging skill](.agents/skills/zombie-logging/SKILL.md).

## How Data Works

`web/src/lib/bootstrap.js:bootstrap(createView, opts)` is the standard page
entry. It:
1. Fetches the metadata registry over HTTPS (no DuckDB needed), while the
   DuckDB-WASM engine downloads in parallel.
2. Wires up the Mosaic coordinator with `wasmConnector`.
3. Registers the **eager tables** (default `['asset_basics']`) as DuckDB
   tables, then mounts the view into `#app`.

**Metadata resolution** (`lib/metadata.js`): fetch `cache_versions.json` from
S3 (`allen-data-views` bucket, `data-asset-cache/` prefix), pick the latest
version, then load the **distributed registry** — each table's definition lives
at `<version>/cache_registry/<table>.json` (folder listed via S3
ListObjectsV2). Entries ("acorns"/"tables") carry `name`, `location`, `type`
(`metadata` | `asset`), and `columns`.

Each acorn registers via `CREATE OR REPLACE TABLE … AS SELECT … FROM
read_parquet(<https url>)`. Query through `coordinator.query(sql)` (returns
Apache Arrow); convert to plain rows with `arrowTableToRows()` from
`lib/arrow.js`.

**Errors:** required tables that fail throw `RequiredTablesError` and block the
page with an error box; optional tables fail into a dismissible warning.
Failures are categorized and error text is sanitized (`sanitizeErrorMessage`)
so raw URLs/tokens are never shown.

**The key table is `asset_basics`** (always loaded). Source of truth for its
columns is its registry JSON on S3 — check it before assuming a column exists.

## Routing & Page Shell — One Source of Truth

`web/build/routes.js` (the `ROUTES` manifest) is the single source of truth for
every page. Each `page({...})` entry drives, with **no other files to edit**:
- `vite.config.js` `rollupOptions.input` (build targets),
- the shared nav (`build/header-template.js` reads `nav`/`header` fields),
- nginx routing (generic resolution — see below).

The shared header and pre-paint theme script are **injected at build/dev time**
by the Vite plugin in `vite.config.js`, replacing `<!--APP_HEADER-->` and
`<!--THEME_INIT-->` placeholders — the markup is not hand-copied into pages.

nginx (`deploy/nginx.conf`) resolves ordinary routes generically: `/foo` →
`foo.html`, else 404 (no SPA fallback). Explicit nginx blocks exist **only**
for proxy routes, legacy redirects (`/subject`, `/project` → `/view`), and `/`.

## Release Channels

Work lands on `dev`; `main` is cut from it on a release cycle. Each `ROUTES`
entry carries `stability`:

- `stable` (the default) — ships on both channels.
- `experimental` — built and linked **only** on the dev channel. Mark a page
  experimental while its data source, URL contract or UI is still expected to
  change under users.

`vite.config.js` filters the manifest through `selectRoutes()` once and uses
the result for **both** `rollupOptions.input` and the nav passed to
`renderHeader()`, so an omitted page is also unlinked from every page that
does ship. nginx has no SPA fallback, so an omitted page simply 404s in
production — there is nothing else to configure.

The dev server (`npm run dev`) always serves everything. `npm run build`
produces the stable bundle; `npm run build:dev` (or `ZOMBIE_EXPERIMENTAL=1`)
produces the dev-channel bundle. The Dockerfile takes the same flag as a
build-arg, defaulting to off, and `.github/workflows/publish_dev.yml` passes
`ZOMBIE_EXPERIMENTAL=1`. The default is deliberately the safe direction: a
missed flag under-ships rather than leaking an unfinished page to production.

Currently experimental: `/analysis-framework`, `/record-consistency`, `/size`,
`/swdb`, `/swdb/set`, `/timeline`.

## Adding a New Page — Checklist

1. `web/src/<page>/view.js` — export a view factory returning the root element.
2. `web/<page>-entry.js` — call `bootstrap((coord, metadata) => create…View(coord))`.
3. `web/<page>.html` — copy an existing page; keep `<!--THEME_INIT-->` in
   `<head>` and the `<!--APP_HEADER-->` placeholder; point `<script>` at the entry.
4. **Add one entry to `web/build/routes.js`** (`route`, `html`, `inputKey`,
   optional `header`/`nav`/`stability`). This is the only wiring step — build
   input, nav, and nginx routing all derive from it. No nginx edit needed if
   the route matches the HTML filename. New pages should normally start as
   `stability: 'experimental'`.
5. Add styles as a new `web/styles/partials/NN-*.css` and `@import` it in
   `web/styles/app.css`.

## File Map — Read These First

| File | Why |
|------|-----|
| `web/build/routes.js` | Route/nav manifest — source of truth for all pages |
| `web/build/header-template.js` | `renderHeader`, `renderThemeInit` (shared shell) |
| `web/src/constants.js` | `VERSIONS_URL`, `S3_BUCKET`, API bases, colours |
| `web/src/lib/bootstrap.js` | Standard page entry (DuckDB + metadata + mount) |
| `web/src/lib/metadata.js` | Registry fetch/register, table SQL, error handling |
| `web/src/lib/registry.js` | Lazy table loading: `setMetadata`, `ensureTable`, `getAcorn` |
| `web/src/lib/arrow.js` | `arrowTableToRows` (Arrow → plain JS rows) |
| `web/src/lib/assets-table.js` | `buildAssetsTable` (grouped raw/derived assets) |
| `web/src/lib/docdb.js` | Direct-from-browser DocDB queries |
| `web/src/lib/utils.js` | `formatDate/Datetime`, `escHtml`, `sortRows`, `downloadCsv` |
| `web/src/subject/view.js` | Reference full page (selector → query → DOM) |
| `web/src/swdb/` | SWDB curated-set dashboard — isolated, see below |
| `web/docdb_proxy.py` | Server-side proxy (:3001): DocDB, S3 listing, log server |
| `deploy/nginx.conf`, `deploy/supervisord.conf` | Container serving / process mgmt |
| `web/styles/app.css` | `@import`s numbered partials in `styles/partials/` |

## Patterns

**Dev server:** `cd web && npm start` runs the docdb proxy + Vite together;
`npm run dev` is Vite only (proxy features disabled).

**URL param sync:**
```js
const val = new URLSearchParams(window.location.search).get('key') ?? '';
```

**DuckDB query → rows:**
```js
const result = await coordinator.query(`SELECT … FROM asset_basics WHERE …`);
const rows = arrowTableToRows(result); // from lib/arrow.js
```

**Abort on re-render:** Use `AbortController`; check `signal?.aborted` after
every `await`. See `subject/view.js`.

## SWDB Dashboard (`/swdb`, `/swdb/set`)

Experimental — dev channel only (see Release Channels).

A deliberately **isolated** dashboard for small curated sets of *merged NWB*
assets (behavior + DLC eye tracking + RF mapping + optotagging + units in one
file). All of its code lives under `web/src/swdb/` — keep it there; only reuse
flows *inward*, nothing else imports from `swdb/`.

Two things make it different from every other page:

- **Its source assets are true HDF5** `.nwb` (~3.7 GB each), not `.nwb.zarr`, so
  they are unreadable in-browser. The `swdb` job in **biodata-cache** flattens
  them into six `platform_swdb_*` parquet tables. `swdb/data.js` is the only
  place that knows those URLs.
- **It does not use eager tables.** Both entries call
  `bootstrap(view, { requiredTables: [] })` — bootstrap is used purely to bring up
  DuckDB and resolve the cache version. Every read targets one explicit
  partition URL (`…/platform_swdb_trials/asset_name=<asset>/data.pqt`), which
  sidesteps DuckDB-WASM's inability to glob virtual-hosted HTTPS URLs and lets
  parquet column pruning keep the wide tables cheap.

The behavior viewer is **not** a fork: `swdb/dr-session.js` adapts the cached
tables into the exact data shape `dynamic_routing/`'s `DrAnimation` and
`createEventPlot` already consume, so the animation, event plot and
`playback-harness` transport are reused as-is. The one upgrade is that these
NWBs carry a real lick stream, so `responses` holds actual licks rather than the
one-per-responding-trial proxy the DR parquet cache is limited to.

Times in the cache are in the NWB session clock (t=0 = `session_start_time`);
the adapter shifts to "first trial at zero" on read.

## `js:` QC References

A QC metric reference of the form `js:<type>?<params>` is rendered by a JS
function instead of being treated as a file or URL. `resolveReference`
(`qc/data.js`) detects the prefix before any S3/HTTP handling, and
`renderMedia` (`qc/media.js`) hands it to `renderJsReference`
(`qc/js-references.js`). These references are never presigned, so any data they
point at must be publicly readable.

- `<type>` must be a key in the explicit `RENDERERS` whitelist in
  `qc/js-references.js`. Renderers live in `qc/js-renderers/` and take
  `(params: URLSearchParams, ctx) => HTMLElement`. Unknown types or renderer
  errors render an inline `.qc-media-error`.
- `neuroglancer`: `image` (s3:// OME-Zarr), `skeleton` (s3:// precomputed),
  either of which may instead be a path relative to the asset's S3 location
  (an error if the asset has none), optional `segments` (comma-separated IDs; default: all IDs in
  `segment_properties`) and `range` (`lo,hi` contrast; default: 5–95th
  percentile of non-zero voxels sampled at a coarse level). The initial view
  fits the skeleton bounds. Embeds the vendored `/ng/index.html?chrome` (stock
  Neuroglancer UI; without `?chrome` the embed hides all chrome, as ExaSPIM uses it)
  with a pop-out to neuroglancer-demo. Optional `showAtlas` (bare,
  `showAtlas=true`, or `showAtlas=false`) adds the CCFv3 Atlas overlay
  when enabled: the root mesh in 3D and every structure in the 2D cross
  sections (`notSelectedAlpha`); the input image or skeleton must already be
  CCF-aligned. Its colors come from the same public morphology API as ExaSPIM,
  fetched in parallel with the other data, and the layer is built once they
  arrive. If they cannot be loaded, the viewer remains available with a
  visible warning and Neuroglancer's default colors.

- `action` is reserved on every `js:` reference: `action=<name>:<args>` (repeatable)
  is stripped before rendering/grouping, so metrics differing only by action share
  one accordion pane and one render. Each such metric card gets a button that calls
  `el.qcActions[name](args)` on the rendered element (`runJsAction`); standalone
  renders (dialog/hover) apply the actions immediately. Neuroglancer supports
  `segments:<id,id>` (select + fit) and `goto:<x,y,z>` (µm; centers a 1000 µm view and
  selects the worst-status `qc_errors` point there in the opened selection panel). Any renderer can opt in
  by attaching `qcActions`.
- A renderer may also attach `qcAnnotate(name, args, { metric, status })`, which records
  an action's data without running it. Every rendered group view (accordion pane, table
  dialog) calls it for each grouped metric's actions. Neuroglancer turns each `goto` into a
  point in an editable local `qc_errors` annotation layer, tagged with its metric and status
  (a port of neuron-ng's `review_layer`, in `neuroglancer-review.js`). The table dialog
  then runs the clicked metric's actions. No `js:` reference gets a table hover preview.

The vendored Neuroglancer in `web/public/ng/` must include every lazy chunk and
`.wasm` asset its bundle references; Vite's dev server masks missing ones with
an HTML 200, and a missing blosc chunk silently blanks zarr image layers.

## Plotting

**Never hand-roll SVG for charts.** Query DuckDB, convert to plain rows with
`arrowTableToRows()`, then plot with `@observablehq/plot`. Do not pass Arrow
tables to vgplot's array wrappers — they break on columnar mismatch.

`@uwdata/vgplot` is imported only for the DuckDB-WASM engine (`coordinator`,
`wasmConnector`); no page uses its `from(table, { filterBy })` cross-filtering
marks any more.

```js
import * as Plot from '@observablehq/plot';
const el = Plot.plot({
  color: { scheme: 'tableau10', legend: true },
  style: { background: 'transparent', fontFamily: 'inherit' },
  marks: [Plot.barY(rows, { x: 'week', y: 'n', fill: 'modality' })],
});
```

## Tests

`cd web && npm test` — Vitest. Default `node` environment (pure-function unit
tests); DOM tests use `happy-dom` and mock `coordinator.query`. Don't break them.
`npm run lint` runs ESLint over `src`.
