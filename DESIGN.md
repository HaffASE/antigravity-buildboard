# Buildboard v2 Architecture Plan — Draw.io-First Antigravity Plugin + MCP App

## 1. Decision & Goals
Buildboard standardizes on **Draw.io** as its sole spatial diagramming engine while removing **React Flow (`@xyflow/react`)** and **Excalidraw (`@excalidraw/excalidraw`)** completely.

Core goals:
- **Best-in-class diagramming UX:** Full Draw.io editor (orthogonal auto-routing arrows, swimlanes, UML/C4/ER/cloud shapes, Undo/Redo, smart guides, alignment, dark/light themes, Compact/Full/Sketch UI presets).
- **100% local, Git-friendly persistence:** Every board is an uncompressed standard `.drawio` XML file in `<workspace>/.buildboard/diagrams/<slug>.drawio`, paired with a two-scope lossless Markdown card library (`<workspace>/.buildboard/cards/*.md` and `${PLUGIN_DATA}/cards/*.md`) and decoupled agent run log (`<workspace>/.buildboard/runs.json`).
- **First-class AI Agent collaboration:** Agents can read compact structured graph summaries (`board_get_state`, `board_query`), build or incrementally patch diagrams via typed structured tools (`board_upsert_cells`), write full `.drawio` XML (`board_write_xml`), validate diagram integrity (`board_validate`), manage Markdown cards with `[[wiki-links]]`, and execute `Research` / `Implement` runs with `run_report`.
- **Tiny single-file MCP App:** Dropping React Flow and Excalidraw shrinks `dist/app.html` from ~4.3 MiB to ~200–300 KiB (well below Antigravity's 10 MiB limit).
- **Open-source licensing & self-hostable option:** Plugin code is MIT; runtime MCP SDK deps are Apache-2.0/MIT; Draw.io core is Apache-2.0. The iframe defaults to `https://embed.diagrams.net` via `_meta.ui.csp.frameDomains`, with optional `BUILDBOARD_DRAWIO_ORIGIN` env override for self-hosted Draw.io deployments.

---

## 2. Removals (Clean Cut)
- **Removed npm dependencies:** `@xyflow/react`, `@excalidraw/excalidraw` (and all ~220 transitive deps).
- **Removed source files:**
  - `src/ui/components/BoardCanvas.tsx`, `CardNode.tsx`, `FrameNode.tsx`, `NoteNode.tsx`, `ExcalidrawCanvas.tsx`, `src/ui/excalidraw-fonts.css`
  - `src/domain/board-prettify.ts`, `src/domain/board-underlays.ts`, `src/domain/board-validate.ts`, `src/domain/contrast.ts`
  - `src/application/board-registry.ts`, `src/application/diagram-store.ts`
- **Removed Vite chunk-pruning workaround:** `vite.config.ts` returns to clean minimal `react() + viteSingleFile()`.

---

## 3. Canonical Storage Layout
```text
<workspace>/.buildboard/
├── diagrams/
│   ├── main.drawio           # Protected primary board (uncompressed <mxfile> XML)
│   └── <slug>.drawio         # Additional boards (validated via isSafeId)
├── cards/
│   └── <card-id>.md          # Lossless YAML frontmatter + Markdown + [[wiki-links]]
└── runs.json                 # Agent Research/Implement run journal (decoupled from cards)

${PLUGIN_DATA}/
├── state.json                # Active workspace + recent workspaces
└── cards/
    └── <card-id>.md          # Global reusable cards across projects
```

### Persistence & Concurrency Guarantees
- All writes go through `atomicWriteText(baseRoot, filePath, content)` (ancestry symlink rejection before `mkdir`, `O_CREAT | O_EXCL` temp file, `fsync`, `rename`).
- **Content-addressed CAS (`etag`):** `DiagramRegistry` computes `etag = sha256(xml).slice(0, 16)` on fresh disk read inside `ws.enqueue()`.
  - Every UI or agent mutation may pass `expectedEtag`. Mismatch returns `{ conflict: true, etag, xml }` without overwriting newer disk state.
  - Corrupt `.drawio` files on disk (invalid XML / missing `<mxGraphModel>`) are tracked in `corruptSlugs` and never silently overwritten on startup.
  - `main` board cannot be deleted (enforced canonically by slug inside `DiagramRegistry.delete()`).
- **Payload budget:** `MAX_DIAGRAM_BYTES = 850_000` UTF-8 bytes so all `CallToolResult` payloads stay safely below Antigravity's 1 MiB trajectory cap; `board_get_state` respects `MAX_TOOL_RESULT_BYTES = 450_000` and truncates raw XML only when requested and oversized, always returning the structured summary.

---

## 4. Domain Layer (`src/domain/`)

### `src/domain/drawio-xml.ts`
Zero-dependency, security-hardened Draw.io XML parser, summarizer, and surgical patcher:
- **Security guard:** Rejects `<!DOCTYPE` / `<!ENTITY` (XXE / entity-expansion attacks) and detects compressed (base64/deflated) `<diagram>` bodies.
- **Lossless user XML policy:** User saves from Draw.io (`app_save_xml`) and raw agent saves (`board_write_xml`) persist verbatim XML — never lossily re-serialized.
- **Structured graph extraction (`parseDrawioGraph(xml)`):**
  - Parses `<mxCell>` and `<object cardRef="..." label="...">` elements inside the active `<diagram>` (and lists page names if multi-page).
  - Extracts `id`, plain-text `label` (HTML decoded/stripped cleanly), `kind` (`layer` for swimlanes/groups, `vertex`, `edge`), `parent`, `source`, `target`, `cardRef`, `style`, and `geometry` (`x, y, w, h`).
  - Generates concise Markdown/JSON summaries for `board_get_state`, `board_query`, and `⊕ Context`.
- **Surgical XML patching (`patchDrawioXml(xml, patch)`):**
  - Supports `layers` (swimlanes), `nodes` (`box | db | cloud | decision | note`, color presets `blue | emerald | violet | amber | rose | slate | default`, optional `cardRef` stored on `<object cardRef="...">` wrapper!), `edges` (`source`, `target`, `label`, `dashed`, orthogonal style with dark/light-adaptive `fontColor=default;labelBackgroundColor=default`), and `removeIds`.
  - Computes sensible non-overlapping fallback positions when `x`/`y` are omitted, escapes XML and inner HTML safely (no double-escaping), updates existing cells in place by ID, removes deleted cells and any edges attached to removed cells, and preserves all untouched cells and extra `<diagram>` pages verbatim.
  - Also exposes `insertCardCell(xml, card)` used by the UI's `+Diagram` button.

### `src/domain/drawio-validate.ts`
Preflight quality gate (`validateDrawioXml(xml, { recipe, knownCardRefs })`):
- **Errors:**
  - `XML_FORBIDDEN_DOCTYPE`: contains `<!DOCTYPE` or `<!ENTITY`.
  - `XML_MALFORMED`: missing `<mxfile>`, `<diagram>`, `<mxGraphModel>`, or `<root>`, or unbalanced tags.
  - `XML_COMPRESSED`: `<diagram>` contains compressed payload instead of readable `<mxGraphModel>` XML.
  - `MISSING_ROOT_CELLS`: missing `id="0"` or `id="1" parent="0"`.
  - `DUPLICATE_CELL_ID`: duplicate `id` across `<mxCell>` / `<object>`.
  - `DANGLING_PARENT`: cell references non-existent `parent`.
  - `DANGLING_EDGE`: edge references missing `source` or `target`.
- **Warnings:**
  - `SIBLING_OVERLAP`: two sibling vertices inside the same parent overlap significantly.
  - `EMPTY_VERTEX_LABEL`: vertex has empty label.
  - `UNLABELED_EDGE` (in `architecture` recipe): edge without label.
  - `NO_LAYERS` (in `architecture` recipe): architecture board has no swimlane/layer containers.
  - `BROKEN_CARD_REF`: `<object cardRef="...">` points to a non-existent card in `CardLibrary`.

---

## 5. MCP Server Contract (`src/server/create-server.ts`)

### Resource
- `ui://buildboard/app.html` (`text/html;profile=mcp-app`)
- `_meta.ui`:
  - `prefersBorder: false`
  - `csp: { frameDomains: [drawioOrigin] }` (default `https://embed.diagrams.net`, configurable via validated `BUILDBOARD_DRAWIO_ORIGIN` env var).

### Model-Visible Tools (14)
1. `open_board` (`{ workspace?, board? }`) — `aux_pane` (`hideFloatingComposer: true`) + `global` entrypoints.
2. `board_list` (`{ workspace? }`)
3. `board_create` (`{ workspace?, title, slug? }`)
4. `board_delete` (`{ workspace?, board }`) — refuses `main`.
5. `board_get_state` (`{ workspace?, board?, includeXml? }`) — structured graph summary + `etag` (+ optional XML within byte budget).
6. `board_query` (`{ workspace?, board?, query?, parentId?, kind? }`)
7. `board_write_xml` (`{ workspace?, board?, xml, expectedEtag? }`)
8. `board_upsert_cells` (`{ workspace?, board?, expectedEtag?, layers?, nodes?, edges?, removeIds? }`)
9. `board_validate` (`{ workspace?, board?, recipe? }`)
10. `card_list`, `card_read`, `card_search`, `card_write`
11. `run_report`

### App-Only Tools (`visibility: ["app"]`, 13)
- `app_get_bootstrap`, `app_set_workspace`, `app_pull_state` (lightweight `etag` + `libraryRevision` polling), `app_save_xml` (optimistic CAS via `expectedEtag`), `app_board_create`, `app_board_delete`, `app_board_validate`, `app_insert_card_cell`, `app_card_read`, `app_card_save`, `app_card_delete`, `app_start_run`, `app_confirm_run`.

---

## 6. MCP App UI (`src/ui/`)

### Layout & Controls
- **Toolbar:**
  - `☰` Library sidebar toggle (auto-collapsed on narrow `< 900px` side pane)
  - Board selector (`Main`, …)
  - Draw.io UI Preset (`Compact (min)` / `Full (classic)` / `Sketch`)
  - `✦ Layout` (`mxHierarchicalLayout` via Draw.io `postMessage`)
  - `✓ Validate` (runs `app_board_validate` and renders diagnostics banner)
  - `↻ Reload` (manual pull from disk)
  - `⊕ Context` (attaches structured Draw.io graph summary + selected/linked cards + XML via `updateModelContext`; gated on `caps.updateModelContext`) + `Clear`
  - `Research` / `Implement` + `New chat` checkbox (creates draft run, dispatches fenced `<diagram_data>` + `<card_data>` brief via `sendMessage`, confirms via `app_confirm_run`; gated on `caps.message`)
  - Status pill (`Saved`, `Saving…`, `Synced external edit`, `Save error`)
- **DrawioCanvas (`src/ui/components/DrawioCanvas.tsx`):**
  - Remounts `<iframe>` cleanly on `(workspace, boardSlug, uiMode, theme)` change so delayed `autosave` events from a previous board can **never** bleed into the newly selected board.
  - Same-board external updates (agent calling `board_upsert_cells` / `board_write_xml` detected via 2s `etag` poll while idle) reload directly in-place via `postMessage({ action: "load", autosave: 1, xml })` without blinking the iframe.
  - Strict origin (`evt.origin === drawioOrigin`) and source (`evt.source === iframe.contentWindow`) verification on all `postMessage` frames.
  - Per-document serialized save queue in `App.tsx` with `expectedEtag` CAS and unmount flush.
  - Configure payload enforces `compressXml: false`.
- **Sidebar & CardEditor:**
  - Sidebar keeps `Boards` (`.drawio` list/create/delete), `Cards` (two-scope library + checkboxes to select cards for `⊕ Context` / `Research` / `Implement` + `+Diagram` button to insert card cell into Draw.io), and `Runs` (agent run history).
  - Right drawer `CardEditor` preserves lossless Markdown editing + sanitized split/preview + `[[wiki-links]]` + backlinks.

---

## 7. Plugin Assets, Rules & `/canvas` Skill
- Update `plugin/plugin.json` description & suggested prompts for Draw.io + Markdown cards.
- Update `plugin/rules/AGENTS.md` to instruct agents on Draw.io-first workflow (`board_get_state`, `board_upsert_cells` / `board_write_xml`, `card_write`, `board_validate`, `open_board`, `run_report`).
- Update `plugin/skills/canvas/SKILL.md` for `/canvas` Draw.io architecture generation (layers/swimlanes, linked Markdown cards via `cardRef`, orthogonal labeled arrows, `board_validate`, `open_board`).
- Update `THIRD-PARTY-NOTICES.txt` and `README.md` cleanly.

---

## 8. Verification Plan
1. `pnpm run typecheck` (both `tsconfig.json` and `tsconfig.server.json`) — 0 errors.
2. `pnpm test` — comprehensive unit & integration suites:
   - `test/drawio-domain.test.ts`: XML parsing, `<object cardRef>`, surgical patching, HTML/XML escaping, XXE rejection, overlap & dangling-edge validation, multi-page preservation.
   - `test/application.test.ts`: `DiagramRegistry` CAS (`expectedEtag`), corrupt `.drawio` preservation, `main` delete protection, symlinks, `CardLibrary`, `RunService`, workspace isolation.
   - `test/markdown-preview.test.ts`: XSS sanitization & `[[wiki-links]]`.
   - `test/mcp-server.test.ts`: `ui://` CSP `frameDomains`, `BUILDBOARD_DRAWIO_ORIGIN` override, `open_board({})`, `board_upsert_cells`, `board_write_xml`, `board_validate`, `app_insert_card_cell`, `app_save_xml` conflict detection, byte-budget caps.
3. Build & size check: verify `dist/app.html` is small (~200–350 KiB) and `pnpm run install-plugin` succeeds atomically.
4. Second **Codex `gpt-6.3-astra` (`xhigh`)** code review after implementation, fixing all P0/P1 findings.
5. Refresh `buildboard_buildboard` MCP server and draw the final Draw.io-only architecture onto `.buildboard/diagrams/main.drawio`, validate (0 errors, 0 warnings), and `open_board`.
