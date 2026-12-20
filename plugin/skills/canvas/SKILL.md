---
name: canvas
description: Build or update a structured Draw.io architecture diagram in Buildboard (swimlane layers, styled shapes linked to Markdown cards via cardRef, orthogonal labeled edges, and XML validation) for the current project or session topic. Use when the user asks to visualize architecture, map a flow/subsystem on a board, or run /canvas-style board generation.
---

# Buildboard Canvas Workflow (Draw.io)

Build a clean, readable Draw.io architecture diagram in Buildboard instead of writing a wall of text in chat.

## Steps

1. **Determine workspace & board slug.**
   - Use the active project root as `workspace` (absolute path).
   - Pick a concise slug (e.g. `arch-auth-flow`, `session-overview`, or `main` for the primary board). Call `board_create` if creating a new board.

2. **Inspect the codebase, current diagram, and existing cards.**
   - Read relevant project files and call `board_get_state` (to get current `etag`, `pages`, and existing cells) and `card_list` (to reuse existing Markdown cards).

3. **Create/update Markdown cards first.**
   - For each key component, create or update a Markdown card via `card_write` (`scope: "project"`, `kind: "note" | "research" | "task"`) containing:
     - Role & responsibilities
     - Key file paths (e.g. `src/server/create-server.ts`)
     - `[[wiki-links]]` to related cards (gives automatic backlinks)
   - Include a session delta card titled **"What changed in this session"** (or **"Что изменилось в этой сессии"**) summarizing recent changes and next steps.

4. **Build or update the Draw.io diagram.**
   - Use `board_upsert_cells` with `expectedEtag` (and `pageId` on multi-page boards):
     - Define `layers` (swimlanes) for architectural layers/subsystems with non-overlapping coordinates and distinct colors (`amber`, `blue`, `violet`, `emerald`, `slate`, `rose`).
     - Place `nodes` inside layers (`parent: "<layer_id>"`), choosing clear shapes (`box`, `db`, `cloud`, `decision`, `note`), concise titles/subtitles, and `cardRef: "project:<card_id>"` to link each box to its Markdown card.
     - Connect dependencies via `edges` with concise 1–4 word labels (set `dashed: true` for indirect/test/sync dependencies).
   - Ensure generous spacing so sibling shapes do not overlap and orthogonal arrows route cleanly.

5. **Validate and open.**
   - Call `board_validate` with `recipe: "architecture"`. Resolve every error and any overlap, dangling edge, or broken `cardRef` warnings.
   - Call `open_board` with `{ workspace, board: "<slug>" }` so the live Buildboard Draw.io panel opens/refreshes.

6. **Reply concisely in chat.**
   - Give a 3–5 bullet executive summary of the diagram, link the saved `.drawio` file, and suggest next steps (`Research` / `Implement` buttons or `⊕ Context` on the board).
