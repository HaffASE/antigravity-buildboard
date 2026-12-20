<div align="center">
  <img src="plugin/assets/logo.svg" alt="Buildboard Logo" width="84" height="84" />

  <h1>Buildboard</h1>

  <p>
    <strong>Draw.io Spatial Diagram Whiteboard &amp; Markdown Card Library for Google Antigravity</strong>
  </p>

  <p>
    An open-source <strong>Antigravity Plugin + MCP App</strong> that brings a full Draw.io diagram editor,
    two-scope Markdown cards with <code>[[wiki-links]]</code>, and bidirectional AI agent workflows directly into your side pane and workspace.
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node >= 22" />
    <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.8" />
    <img src="https://img.shields.io/badge/MCP%20Apps-SEP--1865-7C3AED" alt="MCP Apps SEP-1865" />
    <img src="https://img.shields.io/badge/Engine-Draw.io-F08705" alt="Draw.io" />
  </p>
</div>

---

## Why Buildboard?

Architecture discussions with coding agents usually get buried in long chat threads. **Buildboard** gives both you and the agent a shared, Git-friendly visual workspace right next to your conversation:

- **Draw visually** with the full **Draw.io** engine (swimlanes, orthogonal auto-routing arrows, UML / C4 / ER / cloud shapes, ELK layered auto-layout, dark/light theme sync).
- **Keep deep specs in Markdown cards** (`[[wiki-links]]` + automatic backlinks) linked directly to diagram shapes via `<object cardRef="...">`.
- **Collaborate with the agent** — generate architecture maps with `/canvas`, attach bounded diagram summaries + selected cards via **`⊕ Context`**, or launch **`Research`** and **`Implement`** runs in the current or a background chat.
- **Zero lock-in, Git-friendly storage** — plain uncompressed `.drawio` XML and `.md` files stored locally in `<workspace>/.buildboard/`. Open the exact same diagrams in VS Code, draw.io Desktop, or Confluence.

---

## Key Features

| Area | Capabilities |
| :--- | :--- |
| **Draw.io Canvas** | Side pane (`aux_pane`) &amp; fullscreen (`global`), Compact / Full / Sketch UI presets, `✦ Layout` (`elkLayered`), dark/light theme sync, `lockdown=1` privacy mode, offline XML recovery view. |
| **Markdown Card Library** | Project cards (`<workspace>/.buildboard/cards/*.md`) + Global cards (`${PLUGIN_DATA}/cards/*.md`), YAML frontmatter preservation, sanitized live Split/Preview editor, `[[wiki-links]]` &amp; backlinks, `+Diagram` insertion. |
| **Agent Workflows** | `/canvas` skill for structured architecture generation, `⊕ Context` (+ optional `+XML`), `Research` &amp; `Implement` buttons with background chat option, decoupled run ledger (`runs.json`). |
| **Surgical XML &amp; Quality Gate** | Zero-dependency offset-preserving XML parser (rejects `<!DOCTYPE`/`<!ENTITY`), multi-page `pageId` support, lossless updates preserving custom styles/waypoints/comments, preflight `board_validate`. |
| **Safe Multi-Writer Concurrency** | Crash-safe interprocess file locking (`withFileLock`), mandatory SHA-256 `expectedEtag` CAS, isolated per-document editor sessions, and non-destructive conflict recovery (**Reload disk / Save mine as copy / Replace disk**). |

---

## Architecture

```mermaid
flowchart LR
  subgraph UI["1 · MCP App UI (Single-File HTML · ~540 KiB)"]
    Shell["MCP App Shell & Sync<br/>App.tsx · api.ts"]
    Drawio["Draw.io Canvas<br/>DocSession · postMessage"]
    Editor["Markdown Card Editor<br/>CardEditor · Sidebar · [[wiki]]"]
    Shell --> Drawio
    Shell --> Editor
  end

  subgraph Server["2 · Local Stdio MCP Server"]
    MCP["MCP Server & Tools<br/>14 model tools · 14 app_* tools<br/>CSP frameDomains"]
  end

  subgraph App["3 · Application & Locked Storage"]
    Reg[("DiagramRegistry<br/>.buildboard/diagrams/*.drawio<br/>withFileLock + SHA-256 CAS")]
    Cards[("CardLibrary<br/>.buildboard/cards/*.md<br/>+ global PLUGIN_DATA")]
    Runs[("RunService<br/>.buildboard/runs.json")]
  end

  subgraph Domain["4 · Draw.io XML Domain"]
    XML["XML Parser & Surgical Patcher<br/>xml-parser.ts · drawio-xml.ts"]
    Val["Preflight Validator<br/>drawio-validate.ts"]
  end

  Ext(("Draw.io Embed Host<br/>embed.diagrams.net<br/>or BUILDBOARD_DRAWIO_ORIGIN"))

  Shell -->|callServerTool| MCP
  Drawio -.->|iframe proto=json| Ext
  MCP --> Reg
  MCP --> Cards
  MCP --> Runs
  MCP --> XML
  MCP --> Val
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10` (or `12+`)
- **Google Antigravity** (App `v2.34.0+` for interactive MCP Apps)

### Install Plugin
```bash
git clone https://github.com/HaffASE/antigravity-buildboard.git
cd antigravity-buildboard
pnpm install
pnpm run install-plugin
```

The installer bundles `dist/server.mjs` (`esbuild`) and `dist/app.html` (`vite-plugin-singlefile`, ~540 KiB) and installs the plugin atomically into:
```text
~/.gemini/config/plugins/buildboard/
```

Antigravity discovers plugins in `~/.gemini/config/plugins/` automatically. Open **Buildboard** from the side pane **`+`** menu or left sidebar, or ask the agent:

```text
/canvas map the current project architecture
```

---

## Local Storage Layout

All project artifacts live inside your repository in standard, diffable formats:

```text
<workspace>/.buildboard/
├── diagrams/
│   ├── main.drawio        # Protected primary board (uncompressed <mxfile> XML)
│   └── <slug>.drawio      # Additional boards (e.g. auth-flow.drawio)
├── cards/
│   └── <card-id>.md       # Project Markdown cards with YAML frontmatter & [[wiki-links]]
└── runs.json              # Research / Implement agent run history

${PLUGIN_DATA}/
├── state.json             # Active & recent workspace registry
└── cards/
    └── <card-id>.md       # Global cards reusable across projects
```

---

## MCP Tools Reference

### Model-Visible Tools (14)

| Tool | Purpose |
| :--- | :--- |
| `open_board` | Open or refresh Buildboard in Antigravity (`aux_pane` / `global`). |
| `board_list` | List all `.drawio` boards in `<workspace>/.buildboard/diagrams/`. |
| `board_create` | Exclusively create a new uncompressed `.drawio` board. |
| `board_delete` | Delete a non-`main` board (requires `expectedEtag`). |
| `board_get_state` | Read `etag`, `pages`, `linkedCardRefs`, and paginated structured cells (+ optional XML within byte budget). |
| `board_query` | Search cells by label, ID, parent swimlane, `cardRef`, or kind. |
| `board_upsert_cells` | Surgically upsert/remove swimlanes (`layers`), styled shapes (`nodes`), and orthogonal `edges` while preserving untouched XML verbatim (requires `expectedEtag` and `pageId` on multi-page files). |
| `board_write_xml` | Replace full uncompressed `<mxfile>` XML with mandatory `expectedEtag` CAS and pre-commit validation. |
| `board_validate` | Run preflight checks (XXE/DTD ban, per-page IDs, dangling edges/parents, overlaps, `architecture` recipe, `cardRef` integrity). |
| `card_list` / `card_read` / `card_search` / `card_write` | Manage project &amp; global Markdown cards with `[[wiki-links]]` and automatic backlinks. |
| `run_report` | Report completion or status updates for board-launched `Research` / `Implement` runs. |

> **App-Only Tools (14):** Internal `app_*` tools (`visibility: ["app"]`) power UI bootstrap, lightweight `etag` polling, CAS saves, card insertion, and run dispatch—enforcing the exact same server-side validation and locking invariants.

---

## Privacy &amp; Self-Hosting Draw.io

- **Local persistence:** All `.drawio` diagrams, Markdown cards, and runs are stored strictly on your local disk.
- **Hosted default editor:** By default, the embedded iframe loads from `https://embed.diagrams.net` with `lockdown=1`, `suppressNewWindows: true`, and strict MCP App CSP (`frameDomains`). In this mode, diagram XML is processed in your browser by that origin.
- **100% Local / Self-Hosted Mode:** Point `BUILDBOARD_DRAWIO_ORIGIN` (or `--drawio-origin`) to your own self-hosted Draw.io instance (bare `https://...` or loopback `http://localhost:<port>` / `http://127.0.0.1:<port>`):

```json
{
  "mcpServers": {
    "buildboard": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"],
      "env": {
        "BUILDBOARD_DRAWIO_ORIGIN": "http://127.0.0.1:8080"
      }
    }
  }
}
```

---

## Development &amp; Verification

```bash
pnpm install              # Install dependencies
pnpm run typecheck        # Type-check UI and server (0 errors)
pnpm test                 # Run unit, 2-process CAS lock, XML, XSS, and MCP integration tests
pnpm run build            # Clean build of server + single-file MCP App HTML
pnpm run install-plugin   # Build & atomically install into ~/.gemini/config/plugins/buildboard/
```

See [DESIGN.md](DESIGN.md) for the full technical design, concurrency model, and XML preservation contract.

---

## License

- **Buildboard:** [MIT License](LICENSE)
- **Runtime dependencies:** Permissive open-source licenses (MIT &amp; Apache-2.0) — see [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
- **Draw.io core:** Apache-2.0 (`jgraph/drawio`).
