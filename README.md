# Buildboard — Draw.io Spatial Whiteboard & Markdown Cards for Antigravity

Open-source (**MIT**; MIT/Apache-2.0 runtime dependencies; Draw.io core Apache-2.0) **Antigravity Plugin + MCP App** combining a live **Draw.io** diagram editor with a two-scope Markdown card library (`[[wiki-links]]` + backlinks) and AI agent workflows (`⊕ Context`, `Research`, `Implement`, `/canvas`).

## Features
- **Full Draw.io Editor in Antigravity (`aux_pane` + `global`):** Swimlanes, orthogonal auto-routing arrows, UML/C4/ER/cloud shapes, ELK auto-layout (`✦ Layout`), Compact/Full/Sketch UI presets, dark/light theme sync, and `lockdown=1` privacy mode.
- **Git-Friendly Local Storage:**
  - Uncompressed `.drawio` XML files in `<workspace>/.buildboard/diagrams/*.drawio` (openable in VS Code, draw.io Desktop, and GitHub/Confluence).
  - Markdown cards with YAML frontmatter and `[[wiki-links]]` in `<workspace>/.buildboard/cards/*.md` (project) and `${PLUGIN_DATA}/cards/*.md` (global).
  - Decoupled agent run journal in `<workspace>/.buildboard/runs.json`.
- **Safe Multi-Writer Concurrency:** Interprocess advisory file locking + mandatory SHA-256 `etag` CAS (`expectedEtag`) + conflict-freeze banner with explicit **Reload disk / Save mine as copy / Replace disk** recovery.
- **Source-Preserving XML Patching & Validation:** Strict offset-preserving XML parser (rejects `<!DOCTYPE`/`<!ENTITY`), multi-page `pageId` support, `<object cardRef="...">` card linking, and per-page quality validation (`board_validate`).

## Privacy & Self-Hosting Draw.io
All files are persisted locally on disk. By default, the embedded editor iframe loads from `https://embed.diagrams.net` (with `lockdown=1` and strict `csp.frameDomains` isolation), which means diagram XML is processed in your browser by that origin.

To run **100% locally / self-hosted**, point `BUILDBOARD_DRAWIO_ORIGIN` (in `plugin/mcp_config.json` `env` or `--drawio-origin`) to your self-hosted Draw.io origin (bare `https://...` or loopback `http://localhost:<port>` / `http://127.0.0.1:<port>`).

## Development
```bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run install-plugin
```
