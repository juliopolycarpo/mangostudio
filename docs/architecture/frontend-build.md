# Frontend Build and Serving

One bundler, one dev server, one topology. `apps/frontend` is built by `Bun.build()` and
served by Elysia — in development, from `dist/` in a normal install, and from bytes embedded
in the standalone binary. There is no second HTTP server and no proxy.

## Why one server

Vite's dev server ran on `:5173` and proxied four path prefixes (`/api/ws`, `/api`,
`/uploads`, `/images`) to Elysia on `:3001`. That made the shape a developer tested different
from the shape the binary ships: proxy timeouts, WebSocket upgrade handling, and same-origin
behaviour all existed only in dev. Serving the bundle from Elysia collapses the two into one
topology, so a deep link, a WebSocket, and a `/uploads/*` fetch behave the same everywhere.

Consequence: the frontend is same-origin with the API. The CORS origin list defaults to the
server's own origin — `http://localhost:<port>`, `http://127.0.0.1:<port>`, and
`http://<server.host>:<port>` when the bind host is neither of those. `FRONTEND_PORT` and
`frontend.port` are deprecated: both still parse, so an existing `~/.mango/config.toml` or
`.env` keeps booting, but they drive nothing and setting either logs one warning at startup.

## Serving the bundle from another origin

A split deployment — the bundle on a CDN or a separate web server, this API somewhere else —
is still supported, and it is what the `MANGO_API_URL` build-time override exists for. Nothing
can derive that origin, so it is named explicitly:

There are two layers, and the runtime one wins:

| Layer                                            | Where                                          | Who it is for                                         |
| ------------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------- |
| `window.__MANGO_CONFIG__.apiUrl` in `/config.js` | emitted unhashed into `dist/`, edited in place | anyone deploying the prebuilt `frontend-dist` tarball |
| `MANGO_API_URL`                                  | `Bun.build()` `define`, baked in               | anyone building the bundle themselves                 |

`/config.js` exists because the build-time variable cannot help the artifact we actually
publish. `mangostudio-<version>-frontend-dist.tar.gz` is built with `MANGO_API_URL` unset, so
the branch reading it is dead-code-eliminated and the bundle's only answer is
`window.location.origin` — serve it from a CDN and every request goes to the CDN instead of
the API. Editing `config.js` repoints it with no rebuild.

It ships with `apiUrl: ""`, which falls through to `window.location.origin`. That is what keeps
the standalone binary unchanged: it embeds the same empty file and stays same-origin, so the
one-binary deployment needs no configuration and no CORS entry.

`build.ts` stitches `/config.js` in as a **classic** script ahead of the module bundle. That
ordering is the guarantee that `window.__MANGO_CONFIG__` is populated before any bundle code
evaluates — a classic script without `defer`/`async` runs where the parser meets it, while
module scripts are deferred. Keep it classic. The API serves it `no-cache` rather than the
`max-age=86400` other unhashed files get, because it is the one file a deployer edits.

Upgrade the API before the bundle. The bundle sends the `x-mangostudio-writer-id` request
header on app-settings writes, and an API from before that header was allowed answers the CORS
preflight without it, so the browser refuses the save (see
[Writer identity](realtime.md#writer-identity)).

`VITE_API_URL` is accepted as a deprecated alias of `MANGO_API_URL` for one release and warns
at build time; it is named after a bundler this repo no longer uses.

```toml
[server]
allowedOrigins = ["https://studio.example.com"]
```

or `ALLOWED_ORIGINS=https://studio.example.com,https://staging.example.com` in the
environment (comma-separated; the env value replaces the TOML list). Each entry must be a
bare `scheme://host[:port]` origin: no path, no trailing slash, no explicit default port. All
three gates that guard a browser request — the CORS middleware in `apps/api/src/app.ts`,
Better Auth's `trustedOrigins`, and the realtime WebSocket handshake — compare the `Origin`
header by exact string, so an entry that is merely close would match nothing. Startup fails
with the canonical form rather than accepting one silently.

Configured origins are added to the server's own, never substituted for them, so a local
browser session keeps working alongside them.

## Development

`bun run dev` starts one process. Before it listens, `apps/api/src/server/dev-frontend.ts`
runs the production build script as a subprocess — but only when `dist/` is older than the
frontend or shared inputs, the root `package.json`, or `bun.lock`. The root dependency files
matter because a lockfile-only transitive update changes the bytes the bundler resolves without
touching frontend source. `bun --watch` restarts this process on every `apps/api/src` save, and
each restart would otherwise rebuild from scratch. Serving is the ordinary directory mode
below — dev and production share both the build and the route table, so there is no dev-only
serving path to drift.

Mtimes cannot see the one input that is not a file. Every build — dev and production alike —
stamps `dist/.build-state.json` with the `MANGO_API_URL` it compiled in and the mode it ran
in, and the freshness check rebuilds when that URL differs from the running server's, or when
the stamp is missing or unreadable. Tailwind inputs additionally use the content manifest described below. The mode is not part of the comparison: a production
bundle answers `bun run dev` perfectly well. It is only reported, because a dev rebuild
replaces a production bundle with an unminified one and that should not happen quietly.

The stamp lives inside `dist/` so the rename that publishes a build publishes it too, which
means the directory's wholesale consumers have to skip it: `listDistFiles` drops it (keeping it
out of the embedded manifest, where it would become a route the shipped binary answers, and
out of the bundle reports), `archive-assets.ts` excludes it from the `frontend-dist` tarball,
and `frontend-static.ts` refuses to serve its path from a live `dist/`.

That rename is a transaction: the live bundle moves aside to `.dist-backup-<uuid>` first, because
POSIX cannot rename a directory over a non-empty one. Both renames are synchronous, so a Ctrl-C
cannot land between them. A build that fails _after_ the backup is taken unwinds through the CLI
entrypoint, which restores `dist/` rather than leaving the only copy of the previous bundle
stranded under a dotted name — the one exception being a rollback that could not remove the
failed bundle, where the backup is kept on disk instead of deleted.

**Nothing watches the frontend.** After editing a frontend file, run
`bun run --filter @mangostudio/frontend build` and refresh. A watcher used to do this on save;
it was never hot reload, so a refresh was needed either way, and what it bought — saving one
command — cost a hand-maintained input allowlist that mistook a turbo log for a source change,
a debounce-and-coalesce state machine, and a rebuild that removes `dist/` out from under the
running server.

**There is no HMR, and this is not a temporary omission.** Bun's HTML-bundle dev server
(`Bun.serve({ routes: { '/': htmlBundle } })`) silently drops a nested transitive import from
this app's dependency graph, which renders a blank page. So does `Bun.build()` when handed
`index.html` as the entrypoint. Only a **TS entrypoint** (`src/main.tsx`) bundles this app
correctly, and the HTML is stitched afterwards — see `apps/frontend/build.ts`. A rebuild takes
about 1.5s; the browser needs a manual refresh.

## Production build

`apps/frontend/build.ts`, run by `bun run --filter @mangostudio/frontend build`. `Bun.build()`
in a script, not the `bun build` CLI — the CLI has no plugin flag, and Tailwind v4 needs one.
The script builds and checks a staging directory first, then replaces `dist/`. A failed build
leaves the previous bundle available to the dev server. The build produces the layout the rest
of the repo already expects:

```text
apps/frontend/dist/
  index.html
  assets/<name>-<hash>.js
  assets/<name>-<hash>.css
  fonts/<family>-latin-wght.woff2
```

Six things in that build are load-bearing:

- **The entrypoint is `src/main.tsx`, never `index.html`.** Bun's HTML loader drops a nested
  transitive import from this graph. `build.ts` stitches the built `<script>`/`<link>` tags
  into `index.html` itself.
- **`naming`** reproduces the `index.html` + `assets/*-[hash].*` layout, and gives chunks a
  `chunk-` prefix so they cannot collide with the entry. Under `splitting: true` Bun names a
  dynamic-import chunk after the entry that reaches it, so a shared pattern yields eighteen
  files called `assets/main-<hash>.js`.
- **The stitched `<script>` is resolved by `kind === 'entry-point'`**, never by filename. Pick
  a chunk by mistake and the page renders blank with no console error at all.
- **`publicPath: '/'`** forces absolute asset URLs. Bun defaults to relative (`./assets/…`),
  which resolves correctly at `/` and 404s on every deep link — a blank page with no
  server-side error. `build.ts` asserts on this; nothing in CI catches it otherwise.
- **The `NODE_ENV` define.** Nothing in this repo sets `NODE_ENV`, and `Bun.build()` then
  resolves `process.env.NODE_ENV` to `'development'` — so React, its scheduler, and every
  dev-gated dependency selected their _development_ builds in a minified production bundle
  (+78 kB gzip eager, plus React's dev-mode runtime checks). Vite inlined `'production'`;
  the explicit `define` in `build.ts` restores that.
- **`external: ['/fonts/*']`.** The self-hosted fonts are copied verbatim from `public/fonts/`
  into `dist/`, so the `@font-face` `url("/fonts/…")` in `src/index.css` and the
  `<link rel="preload">` tags in `index.html` name one stable, un-hashed path. Without the
  `external` entry the CSS bundler tries to resolve that absolute URL against the filesystem
  at build time and the build fails.

Route generation runs in-process through `@tanstack/router-generator`, pinned to the same
version previously used by the CLI. `build.ts` and the manual
`bun run --filter @mangostudio/frontend routes` command share `apps/frontend/scripts/routes.ts`. The helper
resolves `tsr.config.json`, route paths and temporary files from the frontend root. Production
builds always regenerate. Dev builds skip when the generated tree is newer than the route
files, their directories, the config and `apps/frontend/scripts/routes.ts`. The API's dev startup also
includes that helper when deciding whether to reuse `dist/`; a missing helper invalidates
both checks. The Tailwind helper and source declaration are also exact required inputs. Other scripts and their directory mtime are ignored, so test and artifact churn
keeps a clean build current. After an unchanged dev generation, the helper updates the
output's mtime so the next build can skip. Directory mtimes also catch route deletions and
renames. The route-generation test compares a temporary generated tree byte for byte with the
checked-in file and reports the first differing line.

### Tailwind compiler and source inputs

The owned `scripts/tailwind.ts` loader uses the public `@tailwindcss/node` compiler and
`@tailwindcss/oxide` scanner. Both and `tailwindcss` are pinned to the same exact release;
update all three together and regenerate `bun.lock`. The dependency policy rejects declaration
or resolved-version drift. Bun performs the final CSS optimization and asset resolution. Plain
CSS, including the eagerly imported xterm stylesheet, stays on Bun's normal loader.

`tailwind-inputs.json` declares candidate sources. The defaults are `src/**/*` and `index.html`,
including generated route content and excluding tests, scripts, logs and build output. An imported
module outside those defaults that produces utility classes needs all three declarations:

1. A CSS `@source` or `source(...)` directive.
2. A matching file or directory in `additionalRoots`, relative to the frontend workspace.
3. Matching explicit build inputs in `apps/frontend/turbo.json`.

Additional roots permit sibling workspaces and package sources inside this repository. Absolute
paths, repository escapes and nested repository markers are rejected. Authored imported CSS and
its local image/font assets also need declared source-root coverage, even when they produce no
utility candidates. An exact additional file root is enough for one imported stylesheet; declare
its local assets as well, or use their containing directory. Installed package CSS/assets may use
the resolved registry graph when the owning package name/version has integrity in `bun.lock`.
This assumes installed dependencies remain immutable between installs, as Bun's JavaScript cache
inputs do; editing installed package bytes requires reinstalling or an explicit source declaration. Negative and inline sources
retain Tailwind's semantics. The loader uses a fresh compiler/scanner for each build, so removing a
source also removes its otherwise unused utilities.

The private build stamp also records a versioned content manifest of declared trees, imported
stylesheets, the source declaration, exact helpers and ignore controls. Ignored and untracked
source bytes count; optional ignore files have missing sentinels. Changed bytes invalidate reuse
even with an unchanged mtime. Identical generated-route bytes remain reusable after generation
updates their mtime. Discovery precedes the compile snapshot, and inputs are checked again before
publication; changing an input during the build preserves the previous bundle rather than stamping
new metadata onto stale output.

Use `bun run build` or `bun run build:turbo` for cached builds. Both run the source/input coverage
guard before Turbo lookup and park the previous frontend outputs before restoring a cacheable build.
`build:turbo` uses Turbo's dry-run task plan to detect whether the frontend is selected and forwards
the original build arguments. Explicit inputs cover ignored/untracked sources and repository ignore
controls. The `.git` directory itself is not a Turbo input: Turbo hashes every file under a
directory input, so the index, refs and logs would change the task hash on every `git status` or
`git fetch`. `.git/info/exclude` stays an input, and the marker's kind decides cacheability as
described next. A normal checkout with hashable controls remains cacheable. A linked-worktree `.git`
pointer, absent repository marker or present inherited ignore control outside the repository
disables both cache providers for the invocation and marks the stamp non-reusable. Such a dev
checkout rebuilds on every API boot. Outside-control absence is recorded, so creating one also
invalidates a previously reusable stamp. A restored stamp with a different ancestor-control inventory
is stale in its destination checkout, even if every source byte is identical. Raw Turbo build commands are supported only in a fully
declared checkout with hashable controls.

The Native Bun qualification workflow builds the complete frontend on its Linux, macOS and Windows
candidate hosts after the full native suite. Its artifact records the tested SHA, build log and
native oxide/Lightning CSS module hashes. A Linux cross-compiled application binary does not
qualify executing the compiler on Windows, macOS, ARM64 or musl hosts.

Chunking is Bun's automatic splitting; there is no `manualChunks` equivalent and none is
reintroduced. What decides eager versus lazy is the import graph, and the route files are
where that decision is made: every leaf route keeps its `component` in a `.lazy.tsx` sibling —
the route generator turns the sibling into a dynamic import the splitter breaks out, while `loader`,
`beforeLoad` and `validateSearch` stay in the route file so prefetching and redirects run
before the chunk loads. Two kinds of route file have no `.lazy.tsx` sibling, for two different
reasons. Eager on purpose: `__root.tsx` and `_authenticated.tsx` are the shells every page
renders inside, and `_authenticated/index.tsx` is the chat surface, which is the first paint.
No component at all: a redirect-only route (`settings/index.tsx`) and a pass-through layout
that only nests its children (`settings/providers.tsx`) — TanStack renders `<Outlet />` when a
route declares no component, so a `.lazy.tsx` that returns one is a chunk and a round-trip for
the default. A new route whose component is imported statically from the route file rides in
the entry chunk on every page. Bundle size is tracked instead of controlled:

```bash
# On the base commit, after building the frontend:
bun ./scripts/ci/frontend-bundle-report.ts --out /tmp/base-bundle.json
# On your branch, after building it again:
bun ./scripts/ci/frontend-bundle-report.ts --baseline /tmp/base-bundle.json
```

Rows are keyed by hash-stripped chunk name, so
a rebuild is not reported as wholesale churn. The report splits the bundle into **eager**
(what a first paint downloads: `index.html`, its stylesheet and script tags, and the
static-import closure of those scripts) and **lazy**, because a totals-only diff cannot tell
"we shipped more code" apart from "lazy code went eager". The build also writes
`apps/frontend/dist-metafile.json` (gitignored), which the report reads to flag any module
bundled into more than one chunk.

### First-load graph and budget

```bash
bun ./scripts/ci/frontend-load-graph.ts --budget scripts/ci/frontend-bundle-budget.json
```

`scripts/ci/frontend-load-graph.ts` reads the build output and prints what a first load costs:
the eager files with raw, gzip and Brotli sizes (Brotli is the quality-11 copy the hub
serves), the images and fonts they reference, the largest eager modules and packages, the
lazy chunk count, and for each first use of a feature (terminal, first fenced code block,
Git and GitHub panels) how many rounds of requests and how many chunk requests it needs.
`--budget` makes the Brotli total of the eager files a gate; `.github/workflows/build.yml`
runs it as the last step of the build job, so a miss still leaves the uploaded frontend to
inspect. The limit lives in `scripts/ci/frontend-bundle-budget.json`, 1 to 2% above the
build it was set from. Rebuilding one commit with five Bun revisions (canaries from 5 to 16
November and stable 1.4.4) moved the eager Brotli total by 276 B (429,761 to 430,037), so
the slack is room for growth, not for bundler drift. The gate is for a large accidental
eager import, not for policing a few KB.

Whoever lands the change that grows the first load raises `eagerBrotliBytes` in that file in
the same PR (a dependency bump, a feature that belongs in the first load); whoever lands a
saving lowers it, so the gap stays small. The failure message prints the measured total,
the limit, the overage, the Bun revision and both options. When growth was not intended, run
the script without `--budget` and read "Largest eager modules": the usual cause is a static
import that pulled a lazy module into the entry. A scenario that names a renamed module
shows as a warning row under `--budget` instead of failing the build; update
`LOAD_SCENARIOS` in the script.

Traps the numbers above exposed (Bun 1.4.5-canary, measured in Chromium against a production
build):

- **A dynamic import is one round, whatever the chunk graph looks like.** Bun writes a
  chunk-dependency table into the entry, so an `import()` fetches the target's whole
  static closure in parallel. The 75-byte stub chunks Bun emits for a module that is both a
  dynamic-import target and shared by another chunk therefore cost a request but not a
  round trip, and merging a stub into its target saves nothing on the wire. A cold
  `import(stub)` written by hand, outside that table, is sequential.
- **`minChunkSize` does not pay.** At 4 KiB, 16 KiB and 64 KiB it cut the 130 lazy chunks to
  107, 100 and 105, but folded the small ones into the entry (+1.8, +2.0 and +6.3 KB Brotli
  eager), removed no round from any first use, and took the first code block from 22
  requests to 21, 21 and 20.
- **TypeBox's check engine stays in the entry; the rest of TypeBox does not.** TypeBox's
  `package.json` has no `sideEffects` field, so Bun kept every module its barrels re-export, and
  `Value.Check` brought the convert, clean, codec, repair and diff code along. The build's
  `createTypeBoxTreeShakingPlugin` answers for it: a TypeBox module nothing uses is dropped. That
  took TypeBox from 107 KB to 80 KB of the entry and the eager total from 367,750 to 361,785 B
  Brotli (-6.0 KB). The format table is filled by the one statement TypeBox runs at load, in a
  module that stays because the engine reads it.
  `scripts/tests/typebox-side-effects.unit.test.ts` fails when a release adds another, and when
  TypeBox declares the field itself and the plugin can go. The engine cannot leave without a
  replacement: the eager importers (onboarding defaults, tool subject keys and turn checkpoints)
  validate synchronously, and a lazy load would make a first
  `isTurnCheckpointPart` answer wrongly. The options are validators generated at build time or a
  hand-written subset checker proven equal to `Value.Check` by differential tests. Stubbing
  `typebox/value` out in a throwaway build, before the plugin, put the most either could save at
  about 15 KB.
- **`@mangostudio/shared` declares `sideEffects`, and Bun honours it.** A frontend import of one
  name from a shared barrel used to keep every module the barrel re-exports, along with the
  TypeBox objects each one builds at load. The package now lists the one module that runs code at
  load (`library/registry.ts`); every other module is dropped whole when nothing it exports is
  used. That took the eager total from 384,516 to 381,238 B Brotli (-3.3 KB; 25 of the 110 shared
  modules in the entry left). What it cannot do is drop a schema inside a module the frontend still
  uses, so a constant that lives beside schemas goes in a `limits` or `values` subpath:
  `GIT_BATCH_STATE_MAX_CHAT_IDS` moved to `git/limits` (about 1.1 KB more, 380,226 B). What is left of
  shared in the entry is mostly `i18n/en` (113 KB raw, the English dictionary), then the settings
  defaults (9.7 KB) and schemas the frontend validates with at runtime. The
  `shared-barrel-eager-guard` test and `scripts/tests/shared-side-effects-declaration.unit.test.ts`
  keep both halves honest. The first terminal use fetches about 1.7 KB more raw, because the wire
  parser left the entry for the terminal chunk.
- **The first fenced code block loads one grammar and one theme.** The highlighter starts
  empty; `preloadCodeLanguages(languages, theme)` loads the fence's own grammar and the active
  theme, and a theme switch loads just the new theme. A `md` block is the one grammar that
  highlights other languages inside it, so the renderer also reads the fences written inside
  a markdown block and asks for those grammars. A fence counts only once its info line is
  complete: while a reply streams, a fence opening of "ts" can be all that has arrived of "tsx", and
  loading the wrong grammar is a wasted download. The highlighter used to start from four themes and eight common grammars, so one `ts` block fetched about
  1.2 MB raw in 22 requests. Shiki already runs on its JavaScript regex engine, so no
  Oniguruma WASM is involved. `MarkdownContent` also asks for the highlighter core as soon
  as the source holds a fence with a complete info line that names a supported language (a
  bare fence or an unsupported language never fetches it), in parallel with the renderer
  chunk, which takes the first block from three rounds to two. The load report models it the
  same way: renderer and highlighter in one round, then grammar and theme. `vue` and `svelte`
  are the costly first uses, because their grammars import the html, css, javascript and
  typescript grammars they embed: about 50 KB Brotli cold for `vue` and 39 KB for `svelte`,
  and 4 to 5 KB once those are loaded. They are lazy chunks like the rest; each adds only its
  stub to the eager chunk table.
- **A long code block is coloured in slices, not in one task.** The first draw colours about
  20 ms of the block's lines (`HIGHLIGHT_FIRST_SLICE_MS`) and shows the rest as plain text;
  once the message has settled, `continueHighlightsInSlices` (`src/lib/highlight-slices.ts`)
  colours about 20 ms more per slice, one slice per task with at most a millisecond's wait for
  an idle moment, and swaps only those lines in the block, so the message around it is not
  drawn again. The slices resume the highlighter's session for the block (the finished lines
  and Shiki's grammar state), so no line is tokenized twice. A block of 64 lines or fewer is
  coloured in one go. Slices stop on unmount and on a content change, wait for the message to
  stop streaming, and a slice the tokenizer stops on its time limit gets the same single retry
  as the first draw.
- **A block over 64 lines is drawn in groups of 16 lines.** Replacing lines inside one flat
  `<code>` lays out the whole block again (10 to 25 ms for 2,000 lines, growing as more of it
  is coloured). `groupedLinesHtml` wraps each group in a `display: block; contain: layout style`
  element (`.code-line-group`), so a slice lays out the groups it touched. The text is the flat
  block's: each group but the last ends with the line break the flat block has between its
  lines, so `textContent` and the copy button's text are the same (unit tests pin both), and
  so were a selection across groups and Ctrl+C in Chromium (checked by hand, not in CI). The
  line break at the end of a group does not draw an empty line: the block's height is the same.
- **A streaming reply is lexed and rendered per block, not per chunk.** `markdown-blocks.ts`
  keeps the tokens of the settled prefix (everything before the last blank line that no list,
  indented code, open fence or HTML block can continue across), re-lexes only the tail with
  marked's own lexer, and renders only tokens it has not rendered before. `BlockDomMirror`
  writes the changed middle range of the container, so settled blocks keep their DOM nodes
  (selection, copy-button state). A chunk falls back to a full lex when the text is not an
  append, when the tail changes the link reference definitions (footnote-style `[^1]:` counts),
  when a top-level `text` token appears, or when the token raws do not add up to the source.
  The property test in `markdown-blocks.test.ts` pins every streamed prefix to the
  from-scratch render. `bun scripts/bench/markdown-stream.ts` measures it.

**Rail panel bodies are lazy.** `rail/panel-registry.ts` is imported by the command palette and
the chat page, so the Git, GitHub, Todo and Terminal bodies load through `retryableLazy`
(`src/lib/retryable-lazy.ts`) instead of a static import: that took 117 KB raw (27 KB
Brotli) out of the entry, and the Terminal body (tab strip and close dialog, in front of the
already lazy xterm view) another 3.3 KB Brotli. `tests/unit/lazy-entry-modules.test.ts`
walks the entry's static imports and names the importer if one of them comes back. The rail starts those imports on hover or focus of the dock
button and, once the page is idle, for every available panel (`src/lib/idle-preload.ts`;
skipped under `saveData`; hover and focus still start the chunk), so a click rarely waits.
A switch on an open rail keeps the previous body up while the new chunk arrives (a React
transition) and marks the dock button `aria-busy`; after one second it shows the spinner
instead, so a slow fetch is visible. Opening a collapsed rail or the mobile drawer shows the
requested panel at once, never the previous one first. React holds a Suspense reveal back up
to 300 ms after it commits a fallback, so a spinner flash made a cold click on a fast network
about 300 ms slower than the fetch.

**Dialogs and popover bodies are lazy.** Anything shown only after a click or a chord is a
chunk, not entry weight: the command palette's results and registry, the capability inspector
and MCP menu bodies, the native-session picker and the machine upgrade dialog together took
about 11.6 KB Brotli out of the entry. The chip or button that opens one stays eager and warms
the chunk on hover or focus (the palette on the chord's modifier key). `createLazyOverlay`
(`components/layout/LazyOverlay.tsx`) is the pattern: the owner keeps its `open` state and
mounts `Overlay` only while open, `onLoadFailed` closes it, and a chunk that cannot be fetched
raises a toast instead of a dead click. The chat page's folder picker is one of them (3.9 KB
Brotli). It opens on its own for a chat with no folder, so that chat asks for the chunk when
the page mounts, and every other chat warms it once the page is idle (`preloadWhenIdle`), so
the folder chip opens it from cache. Two things stay eager on purpose. The third-party notice
costs about 1.2 KB Brotli, and its send-time gate has no sensible answer to a failed fetch:
declining silently would drop a send the person asked for. And the palette's frame (`PaletteFrame`: backdrop, panel and the search input, about 1.3 KB)
owns focus and the keys from the first commit, so characters typed while the results chunk is
in flight stay in the input and become the results' initial query rather than reaching the
composer. Until the results mount, Enter and the navigation keys are swallowed; Escape closes.

**The update notice is lazy.** The shell asks the hub for a newer release on every page, and most
answers are no. `UpdateBanner` keeps the question and the dismissal; `UpdateNotice` (the callout,
the upgrade action, the refusal text and all of `environments.machine`) is fetched once there is a
release to announce, which took 3.1 KB Brotli out of the entry. The notice always arrived after the
page, because its answer is a request; it now takes one more round, and only then.

**English strings of lazy features ride with their chunk.** The Environments, Library, Git,
GitHub, Settings and Onboarding namespaces are split by key: what the first paint reads stays in
`en.ts` (nothing, for the last two), the rest is
`en-<name>.ts`, which the feature's own components import statically and pass to
`useI18n(libraryMessages)`. The bundler places it in the feature's chunk (a chunk shared by several
routes when more than one imports it), so the strings arrive in the same round as the code and
no Suspense is added. A shared chunk is one more request in that round (the Library page makes
two more, the Environments page one), never one more round; the Git, GitHub and Settings panels
keep their request counts. Moving them out of the entry took 9.8 KB Brotli, 47 KB raw (see
[i18n](i18n.md#feature-namespaces)); splitting `environments.entities` and `environments.machine`
one level down took another 4.6 KB Brotli, 16.8 KB raw, with no new chunk and the same rounds. The eager lists had kept keys that only
the Environments and Library pages still read (`findings`, `runtimes`, `matrix`, `wizard` and ten more);
moving them, and splitting `tool-display-name.ts` from `environments/format.ts`, took 4.0 KB Brotli,
14 KB raw. One static import of a feature module from anything the
entry reaches puts them back; `tests/unit/i18n-feature-namespaces.test.ts` walks the entry's
static imports and names the importer.

**Lazy chunk failures stay local.** `LazyChunkBoundary` keeps a failed chunk where it sits,
with Retry and Reload; a plain `React.lazy` would cache the rejection and take the whole
page down through the route's error component. These go through `retryableLazy` and that
boundary: the rail panels, the terminal view, the diff viewer, the markdown renderer
(which degrades to its plain text instead of a panel) and the lazy overlays above (a toast
and a closed overlay). Not through it:

- Route `.lazy()` chunks (and the pop-out terminal, which imports `TerminalView` inside its
  route chunk). A failure reaches the route's error component, `BootstrapErrorPanel`, which
  probes for a stale build when the error is a chunk fetch failure, so the notice below
  appears there too.
- The pt-BR dictionary (`locale-dictionaries.ts`). A failed load already rendered English;
  it now also probes for a stale build.
- The optional WebGL renderer of the terminal (`terminal-webgl.ts`): a failed load keeps the
  default renderer and shows nothing.

Only a chunk that could not be fetched counts (the `TypeError` each browser raises:
"Failed to fetch dynamically imported module", "error loading dynamically imported module",
"Importing a module script failed"). A chunk that arrived and threw while it evaluated is a
bug in that code and keeps its own error, which reaches the route's error component. A failed
import is forgotten after a backoff (1 s, doubling to 30 s), so a view that mounts later
heals without a click and a dead connection is not hammered; Retry asks at once.

A failed `import()` does not say whether the network dropped or the hub was upgraded under
the open tab (the hashed name now answers 404 for good). `staleBuildMonitor`
(`src/lib/stale-build.ts`) compares the entry bundle the tab loaded with the one the hub's
`index.html` names now, once for the whole page: failing surfaces share one probe.
A probe has three outcomes. `current` is reused for 30 s or until a chunk loads. `unknown` (the
hub did not answer within 5 s, or answered with a shell that names no entry) is never
reused: during an upgrade restart the chunk fetch and the probe both fail while the hub is
down, so the next failure probes again, and so does the hub coming back (the realtime
socket's `subscribed` ack after a reconnect, or the browser's `online` event), which is how
a tab that only shows messages and has no Retry to press still learns about the new build.
When the build is `stale`, retries stop (the files are gone), the failing surfaces say so,
and one page-level notice (`HubNotice`) carries the single Reload. The same notice says that the hub
does not answer, for as long as it does not (see [realtime.md](realtime.md#degradation-and-recovery)). Nothing ever
reloads by itself. Reloading keeps the composer draft (it is mirrored to `sessionStorage` on
every change; other text fields, such as the commit message, are not kept), but it clears
attachments that were not sent yet, and it stops a MangoStudio response that is streaming:
the browser closing the stream aborts the turn with `client_disconnect`, and the reloaded
page offers to resume the interrupted turn. An external agent's turn is not stopped: the hub
keeps running and persisting it when the live stream goes away. The notice says both.

`tests/browser-smoke/load-waterfall.spec.ts` watches the same first uses in a real browser
(opt-in: `MANGO_LOAD_WATERFALL=1`, and `MANGO_LOAD_PROFILE=slow-4g` for a CDP throttle) and prints
`LOAD_WATERFALL` lines from the page's Resource Timing entries.

## Serving a built frontend

`apps/api/src/server/frontend-static.ts` picks one of three modes at boot:

| Mode      | When                                       | Behaviour                                                           |
| --------- | ------------------------------------------ | ------------------------------------------------------------------- |
| Embedded  | the binary registered an embedded manifest | manifest lookup in the NotFound fallback, with precompressed copies |
| Directory | `dist/index.html` exists on disk           | disk lookup per request in the same fallback                        |
| API-only  | neither                                    | a plain 404 for non-`/api` paths                                    |

Two shapes there are deliberate and must survive any change:

- **No root wildcard.** A root `GET /*` shadows every `.all('/*')` route once `.listen()`
  promotes routes into Bun's native table — at the root, inside a `.group()` and inside a
  mounted prefixed instance alike. Literal routes and `.get('/*')` wildcards are unaffected,
  which is why `/images/*` and `/uploads/*` kept working and Better Auth (mounted as
  `.all('/*')` in `routes/auth.ts`) did not: sign-in, sign-up and get-session answered 404
  while `/api/auth/ok` worked. So neither mode registers a frontend route:
  the shell and every asset are answered in the NotFound fallback, after all API routes have
  declined. Directory mode reads `dist/` per request because a dev rebuild renames every bundle
  file.
- **The SPA fallback returns a `Response`**, built from `Bun.file(indexPath)`, never an
  imported `HTMLBundle`. An `HTMLBundle` returned from an error handler gets JSON-serialized.

The directory mode resolves hashed assets and unhashed files (favicon, icons, manifest,
build-info) inside that same fallback, per request. Enumerating them into routes at boot looked safe — the names are
fixed — but the _set_ is not: a dev rebuild lands while the server runs, so a file added to
`public/` afterwards had no route, fell through to the fallback and came back as `index.html`
at 200 `text/html`. `isSpaRoute()` therefore stops claiming root-level paths that carry a file
extension, so a missing one is a 404 instead of an HTML document handed to an `<img>`. The
rule is anchored to a single segment: `/library/my-skill.md` is a real SPA deep link. Ownership
checks decode the pathname first, so encoded API roots and file extensions cannot fall through
to the shell; malformed escapes and decoded traversal forms also fail with a 404.

Disk resolution checks the current canonical frontend directory on every request, so an
atomic rebuild or deployment-link switch can add filenames and directories without
restarting the server. A request resolves that directory once and reuses it for every lookup it
makes, including the shell served for a dotted deep link, and it stats the private build state
only for a file with more than one hard link, since a hardlink alias cannot have fewer. Files
that escape that directory or alias private build state through symbolic links or hardlinks
return 404. The shell uses the same eligibility checks for `/`,
`/index.html` and deep links. File identity retains bigint device and inode values, since NTFS
IDs can exceed JavaScript's safe integer range; cache validators retain their numeric size
and millisecond contract. A volume that reports no file ID (inode 0, as exFAT/FAT and some
SMB or FUSE mounts do) has no identity to compare, so that check is skipped there: the
realpath check still hides the build state and its symbolic links, but a hardlink to it is not
detected. Those volumes generally do not support hardlinks. The build state is also refused by
name before any filesystem access, in every letter case and percent-encoding, and the resolved
path is compared case-insensitively: a case-insensitive volume (APFS, casefold ext4, vfat) opens
`/.BUILD-STATE.json` and keeps that spelling through `realpathSync`, so an exact-name check alone
would serve it.

Hashed assets use `public, max-age=31536000, immutable`. Unhashed root files use
`public, max-age=86400` with ETag revalidation; `/config.js` and the shell use `no-cache`.
Conditional requests return 304. Directory mode serves identity bytes; precompressed
representation negotiation below belongs to embedded mode.

`app.handle()` resolves both correctly, so an in-process test cannot see either failure. The
`over a listening server` suite in `apps/api/tests/unit/server/frontend-static.test.ts` binds
a real port; extend it rather than adding another `handle()`-driven case.

### Precompressed representations (embedded mode only)

The binary ships a gzip and a Brotli copy of every compressible text asset, and the server
picks one from `Accept-Encoding`. It never compresses an asset response (API JSON is a separate case, see `hub-runtime.md`): the CPU cost is paid once, at
build time, by `scripts/lib/precompress-assets.ts` (gzip level 9, Brotli quality 11 in generic
mode, both deterministic). A file gets a copy only if it is a text format (`.js`, `.css`,
`.html`, `.json`, `.svg`, `.webmanifest`, `.txt`, `.xml`), is at least 256 B, and the copy saves
at least 128 B and 5 %; fonts and images are never tried.

- **Storage.** `writeEmbedModules` writes the copies under `.mango/out/embed/variants/`, never
  into `dist/`: `dist/` also feeds the `frontend-dist` tarball and the bundle report. The
  manifest's second export, `embeddedFrontendEncodings`, maps an identity URL path to its
  copies. They are deliberately not keys of `embeddedFrontend`: every key there is a public
  route and a line in `doctor`'s file count.
- **No identity copy for hashed assets.** A file under `/assets/` that has a gzip copy is not
  embedded uncompressed: its `embeddedFrontend` value is `null`, and a request that accepts no
  stored coding inflates the gzip copy with `Bun.gunzipSync` (never `node:zlib`, which adds 184 KB
  to the binary). The manifest's third export, `embeddedFrontendIdentity`, records each such
  file's decoded length and its `ETag` (the hash of the original bytes, the tag a build that
  embedded them would send), so HEAD and `If-None-Match` never inflate. A GET inflates once and
  keeps the body in a cache shared by all assets and sized from the build to the total decoded
  size of the dropped files (5.86 MB today). Identity-only clients (`curl` without
  `--compressed`, health checkers) therefore cost one inflation per asset, and the memory
  ceiling is that total however many requests arrive. A single `bytes=` `Range` is answered from
  the decoded buffer (206, `Content-Range`, 416 when unsatisfiable) exactly as Bun answers it
  over a stored file; anything else gets the whole body. Every gzip and Brotli copy is decoded
  back to the original when it is produced, so a broken copy fails the build. Root files keep
  their identity copy: the doctor reads `/build-info.json` from the manifest. Brotli-only files
  and files without any copy keep identity too, because there is nothing to inflate. A manifest
  that names a `null` file with no gzip copy or no recorded measurement is refused at
  registration with a warning.
- **Compression cache.** Brotli 11 on the bundle takes about 10 s, and the step runs on every
  build, `--reuse-frontend` included. `writeEmbedModules` therefore keeps the compressed bytes
  under `.mango/out/embed/compression-cache/`, one file per coding and input, named by a SHA-256
  of the encoder parameters, the running Bun revision and the input bytes. A hit is used only
  after it decodes back to the input, so a damaged entry is recompressed. After each build,
  entries it did not use are deleted, so the directory holds one bundle's worth. The cache
  stores the encoder's output before the "worth shipping" decision, so it does not depend on
  which copies end up embedded. `bun run clean` removes it with the rest of `.mango/out`. CI jobs
  start from a fresh checkout and upload only `.mango/out/<platform>`, so the cache starts empty
  there and changes nothing; it speeds up repeated local builds.
- **Negotiation.** `apps/api/src/server/accept-encoding.ts` implements RFC 9110 §12.5.3: weights,
  `q=0`, `*`, `x-gzip`, case-insensitivity. No header or an empty one means identity. Highest
  weight wins and a tie goes to Brotli. An implicit identity never outranks a coding the client
  asked for. A client that refuses identity and everything on offer (`identity;q=0`, `*;q=0`)
  still gets identity, never a `406`: the RFC lets a server ignore the header, and those
  requests were answered before copies existed. A malformed member (bad token or weight) is
  ignored, not a `400`, and a coding listed twice keeps its first weight. A variant that was
  never built falls back to identity.
- **Headers.** An asset that has copies always sends `Vary: Accept-Encoding`, folded into the
  `Vary` Elysia already holds so CORS's `Vary: Origin` survives (a `Response` carrying its own
  `Vary` replaces it). Every representation advertises the original `Content-Type` (the copy's
  own extension would map to an opaque type), its own length, and its own strong content-hash
  `ETag`, so a validator for one never revalidates another. Hashed assets without copies stay
  validator-free; with copies they carry one, because two representations need telling apart.
  Cache policy is unchanged: hashed assets `immutable`, the shell and `/config.js` `no-cache`.
- **HEAD** is answered wherever GET serves a static file, with the status and headers GET would
  send and no body: embedded assets and the SPA shell, directory-mode files and shell, and
  `/uploads/*`. The frontend answers it in the not-found fallback, like GET; API paths decline
  there, as does a missing or private file. `/uploads/*` has its own `HEAD` route beside the `GET`
  one, with the same `ETag`, `Last-Modified` and 304 handling.
- **Range** is Bun's: over the stored bytes of the selected representation. Bun ignores
  `If-Range`, for identity files too, so the per-copy `ETag` does not protect a resume. Bun does
  not slice the virtual files of a compiled binary, which answers `200` with the whole
  representation.
- **Directory mode** has no copies (`dist/` carries none) and reads each file per request, so
  it answers identity whatever the client asks for, with no `Vary`.
- **Smoke.** `scripts/test-build.ts` asks the compiled binary for the shell and one hashed script
  and stylesheet with `gzip`, `br`, `identity` and `identity;q=0`, through
  `scripts/lib/content-encoding-smoke.ts`. `fetch` negotiates and decodes transparently, so it
  cannot see any of this; that client is `node:http`, which returns the bytes as sent. It asserts
  `Content-Encoding`, `Vary`, a `Content-Length` equal to the bytes received, a distinct strong
  `ETag` per representation, decoded copies byte-identical to identity, and `200` identity for a
  refusal. It runs in CI's `Smoke — Binary` job on every target the host can execute.
- **Cost.** About 2.5 MB of copies (198 files) grow the executable and the release archive by
  roughly the same amount; the `Base`/`Head` table in the PR that introduced this holds the
  measured numbers.

`/assets/*` is immutable (`max-age=31536000`) in both modes because its filenames are
content-hashed; unhashed root files get `max-age=86400` with an ETag, matching what the static
plugin used to add for them. `index.html` is `no-cache` — it must revalidate so an upgraded
install stops serving a stale shell — and carries an ETag derived from its stat, without which
`no-cache` degenerates into re-sending the whole document on every navigation. Inside a
compiled binary there is no inode to stat, so the shell ships there without a validator; its
content cannot change within one binary anyway.

## The standalone binary

`scripts/lib/embed-frontend.ts` generates two throwaway modules under `.mango/out/embed/`
(gitignored): a manifest that imports every file in `dist/` — and each precompressed copy, see
above — with Bun's `type: 'file'` loader, and an entry that registers the manifest before
booting the real CLI. `bun build --compile`
embeds the bytes and rewrites each import to an embedded path that `Bun.file()` can serve.

This is why the dev-mode build sits behind a **module boundary**, not a runtime
`if`. `apps/api/src/dev.ts` is a separate entrypoint that `index.ts` — the binary entry —
never imports, so nothing in `dev-frontend.ts` reaches `bun build --compile`. A binary must
never shell out to a bundler; it already carries the built output. `dev-frontend-dir.ts` is
the seam that lets `start-server.ts` read the dev directory without depending on the dev
module, the same shape `frontend-fallback.ts` uses.

`bun scripts/test-build.ts` is the only gate that runs the compiled binary. `bun run check`,
`bun run test` and `bun run verify` are all blind to binary-only breakage.

## Testing

`bun test` with happy-dom, which Bun installs for each file (`environment` in `bunfig.toml`)
before the preloads run. The first preload, `dom-setup.ts`, sets the window's URL. It imports
nothing at run time, because a file's imports load before its body and would see Bun's default
URL.

Module aliasing (`@/…`, `motion/react`) is resolver-level — `tsconfig.json` `paths` — not
`mock.module`. A module mock is not undone by `mock.restore()` and leaks across files in the
shared module graph.

## CI production frontend handoff

The existing CI Build job produces one clean production frontend for Build, distribution packaging, QA
and production browser smoke. The immutable artifact includes `dist/`, its
metafile, and a versioned file inventory. Consumers verify the checked-out
source, lockfile digest, build URL inputs, clean production build stamp and
all output digests before using those bytes. QA verifies before downloading
its metric inputs so unrelated input directories do not masquerade as dirty
application source.

The producer exports its full Bun commit separately from the artifact. Each
consumer supplies that expected commit to verification; a missing or different
commit fails. This identifies the compiler that produced the frontend. A hub
host may embed those browser assets with another Bun compiler, whose identity
remains recorded separately in its hub build record. No consumer substitutes
its own current Bun revision for the frontend producer's revision.

Standalone distribution and browser dispatch paths retain their fresh build
route when no shared artifact is supplied. Reuse refuses mismatched or
incomplete output instead of rebuilding silently.

The frontend upload precedes the API ESM build. An API build failure retains
frontend bytes for inspection, but blocks downstream consumers: they require a
successful reusable Build workflow and do not assume failed-workflow outputs
remain available. CI Gate also fails. No separate frontend setup job is added.

Frontend Turbo build keys include `MANGOSTUDIO_FRONTEND_BUN_REVISION`. Both
maintained build entrypoints set this value from the executing `Bun.revision`
before Turbo lookup, overriding inherited values. A moving Bun channel cannot
restore outputs compiled by another Bun commit and relabel them with a new
producer identity. Existing cache entries without this input also miss.
Direct workspace builds bypass Turbo and compile afresh.
