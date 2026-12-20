import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildRunBrief } from "../application/canvas-brief.js";
import { EtagConflictError } from "../application/diagram-registry.js";
import { resolveDrawioOrigin } from "../application/drawio-origin.js";
import { canonicalDiagramSlug } from "../application/paths.js";
import {
  WorkspacePool,
  type WorkspaceServices,
} from "../application/workspace-pool.js";
import { validateDrawioXml } from "../domain/drawio-validate.js";
import {
  formatDrawioSummaryText,
  parseDrawioDocument,
  resolvePageForRead,
  toCellSummary,
  type DrawioPatchInput,
} from "../domain/drawio-xml.js";
import { createId, parseCardRef, type CardScope } from "../domain/ids.js";
import type {
  CardKind,
  CardSummary,
  DrawioBoardDocument,
  DrawioCellSummary,
  RunKind,
  RunStatus,
} from "../domain/types.js";

export const APP_RESOURCE_URI = "ui://buildboard/app.html";

const COLOR_ENUM = z.enum([
  "default",
  "blue",
  "emerald",
  "amber",
  "violet",
  "rose",
  "slate",
]);

const SHAPE_ENUM = z.enum(["box", "db", "cloud", "decision", "note"]);
const CARD_KIND_ENUM = z.enum(["note", "research", "task"]);
const SCOPE_ENUM = z.enum(["project", "global"]);

/**
 * Total CallToolResult UTF-8 budget for model-visible tools staying safely
 * under Antigravity's 1 MiB trajectory cap (measured on full JSON.stringify).
 */
const MAX_TOOL_RESULT_BYTES = 450_000;

/** Max serialized bytes for app_diagram_get_xml (app-only XML fetch). */
const MAX_APP_XML_RESULT_BYTES = 980_000;

export interface BuildboardServerOptions {
  dataDir: string;
  htmlPath?: string;
  drawioOrigin?: string;
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function jsonText(data: unknown): { type: "text"; text: string } {
  return { type: "text", text: JSON.stringify(data) };
}

function resolveDefaultHtmlPath(): string {
  const candidates = [
    process.env.BUILDBOARD_APP_HTML,
    resolve(import.meta.dirname, "app.html"),
    resolve(import.meta.dirname, "..", "..", "app.html"),
    resolve(import.meta.dirname, "..", "..", "..", "dist", "app.html"),
    resolve(import.meta.dirname, "..", "..", "..", "dist", "index.html"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? resolve(process.cwd(), "dist", "app.html");
}

function decorateCardsWithRunStatus(
  cards: CardSummary[],
  ws: WorkspaceServices,
): CardSummary[] {
  return cards.map((c) => {
    const latest = ws.runs.latestForCard(c.ref);
    return latest ? { ...c, runStatus: latest.status } : c;
  });
}

function paginateCells(
  cells: DrawioCellSummary[],
  offset: number,
  limit: number,
  byteBudget: number,
): {
  cells: DrawioCellSummary[];
  totalCells: number;
  returnedCells: number;
  truncated: boolean;
  nextOffset?: number;
} {
  const slice = cells.slice(offset, offset + limit);
  const picked: DrawioCellSummary[] = [];
  let bytes = 0;
  for (const cell of slice) {
    const cost = utf8Bytes(cell) + 16;
    if (picked.length > 0 && bytes + cost > byteBudget) break;
    picked.push(cell);
    bytes += cost;
  }
  const nextIdx = offset + picked.length;
  const truncated = nextIdx < cells.length;
  return {
    cells: picked,
    totalCells: cells.length,
    returnedCells: picked.length,
    truncated,
    nextOffset: truncated ? nextIdx : undefined,
  };
}

function knownCardRefSet(ws: WorkspaceServices): Set<string> {
  return new Set(ws.cards.list().map((c) => c.ref));
}

function formatBoardTextFallback(
  board: DrawioBoardDocument,
  workspace: string,
  pageId?: string,
): string {
  if (board.corrupt) {
    return [
      `Buildboard "${board.title}" (slug: ${board.slug}, etag: ${board.etag})`,
      `Workspace: ${workspace}`,
      `WARNING: Corrupt Draw.io XML (${board.corruptError ?? "parse error"})`,
    ].join("\n");
  }
  try {
    const parsed = parseDrawioDocument(board.xml);
    return formatDrawioSummaryText({
      workspace,
      boardSlug: board.slug,
      etag: board.etag,
      doc: parsed,
      pageId,
      maxCells: 40,
    });
  } catch {
    return `Buildboard "${board.title}" (slug: ${board.slug}, etag: ${board.etag})\nWorkspace: ${workspace}`;
  }
}

export function createBuildboardServer(options: BuildboardServerOptions): {
  server: McpServer;
  pool: WorkspacePool;
  drawioOrigin: string;
} {
  const drawioOrigin = resolveDrawioOrigin(
    options.drawioOrigin ?? process.env.BUILDBOARD_DRAWIO_ORIGIN,
  );
  const pool = new WorkspacePool(options.dataDir);

  const server = new McpServer(
    {
      name: "buildboard",
      version: "0.2.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  const resolveWs = async (
    workspace?: string,
    rememberActive = false,
  ): Promise<WorkspaceServices> => {
    return pool.resolve(workspace, { rememberActive });
  };

  const resolveBoard = async (
    ws: WorkspaceServices,
    rawSlug?: string,
  ): Promise<DrawioBoardDocument> => {
    const slug = rawSlug?.trim() ? canonicalDiagramSlug(rawSlug) : "main";
    let doc = await ws.diagrams.get(slug);
    if (!doc && slug === "main") {
      doc = await ws.diagrams.ensureMainBoard();
    }
    if (!doc) throw new Error(`Board not found: "${slug}"`);
    return doc;
  };

  const resolveCard = (ws: WorkspaceServices, ref: string) => {
    const parsed = parseCardRef(ref);
    if (parsed) {
      const direct = ws.cards.get(parsed.scope, parsed.id);
      if (direct) return direct;
      if (!ref.includes(":")) {
        return ws.cards.resolveByWikiTarget(ref);
      }
      return undefined;
    }
    return ws.cards.resolveByWikiTarget(ref);
  };

  const buildCompactBootstrap = async (
    ws: WorkspaceServices,
    board: DrawioBoardDocument,
  ) => {
    const state = await pool.getState();
    const boards = await ws.diagrams.list();
    const cards = decorateCardsWithRunStatus(ws.cards.list(), ws);
    const runs = ws.runs.list().slice(0, 30);
    return {
      workspace: ws.workspace,
      recentWorkspaces: state.recentWorkspaces,
      drawioOrigin,
      boardSlug: board.slug,
      boardTitle: board.title,
      etag: board.etag,
      bytes: board.bytes,
      updatedAt: board.updatedAt,
      pages: board.pages,
      compressed: board.compressed,
      corrupt: board.corrupt,
      corruptError: board.corruptError,
      libraryRevision: ws.cards.revision,
      boards,
      cards,
      runs,
    };
  };

  // ---------------------------------------------------------------------------
  // 1. UI Resource (MCP App HTML — CSP locked to single validated drawioOrigin)
  // ---------------------------------------------------------------------------
  registerAppResource(
    server,
    "Buildboard Draw.io UI",
    APP_RESOURCE_URI,
    {
      description:
        "Interactive Draw.io diagram whiteboard and Markdown card library.",
    },
    async () => {
      const targetHtml = options.htmlPath ?? resolveDefaultHtmlPath();
      const html = await readFile(targetHtml, "utf8");
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
                csp: {
                  frameDomains: [drawioOrigin],
                },
              },
            },
          },
        ],
      };
    },
  );

  // ---------------------------------------------------------------------------
  // 2. Model-Visible Tools (14)
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "open_board",
    {
      title: "Buildboard",
      description:
        "Open or refresh the interactive Draw.io Buildboard in the side pane or full screen. All arguments are optional; omit them to open the active workspace's main board.",
      inputSchema: z.object({
        workspace: z
          .string()
          .optional()
          .describe(
            "Absolute project workspace path (stores diagrams & cards in <workspace>/.buildboard)",
          ),
        board: z
          .string()
          .optional()
          .describe("Board slug (default: main)"),
      }),
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            {
              type: "aux_pane",
              title: "Buildboard",
              hideFloatingComposer: true,
            },
            {
              type: "global",
              title: "Buildboard",
            },
          ],
        },
      },
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, Boolean(args?.workspace));
      const board = await resolveBoard(ws, args?.board);
      const textSummary = formatBoardTextFallback(board, ws.workspace);
      const fullBootstrap = await buildCompactBootstrap(ws, board);

      const candidateResult = {
        content: [{ type: "text" as const, text: textSummary }],
        structuredContent: fullBootstrap,
      };
      if (utf8Bytes(candidateResult) <= MAX_TOOL_RESULT_BYTES) {
        return candidateResult;
      }

      // Trim cards/runs lists if huge; UI will fetch via app_get_bootstrap
      return {
        content: [{ type: "text" as const, text: textSummary.slice(0, 16_000) }],
        structuredContent: {
          workspace: fullBootstrap.workspace,
          recentWorkspaces: fullBootstrap.recentWorkspaces,
          drawioOrigin: fullBootstrap.drawioOrigin,
          boardSlug: fullBootstrap.boardSlug,
          boardTitle: fullBootstrap.boardTitle,
          etag: fullBootstrap.etag,
          bytes: fullBootstrap.bytes,
          updatedAt: fullBootstrap.updatedAt,
          pages: fullBootstrap.pages,
          libraryRevision: fullBootstrap.libraryRevision,
          deferred: true,
        },
      };
    },
  );

  server.registerTool(
    "board_list",
    {
      description:
        "List all Draw.io boards in <workspace>/.buildboard/diagrams/.",
      inputSchema: z.object({
        workspace: z.string().optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      await ws.diagrams.ensureMainBoard();
      const boards = await ws.diagrams.list();
      const payload = { workspace: ws.workspace, boards };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "board_create",
    {
      description:
        "Create a new uncompressed Draw.io board in <workspace>/.buildboard/diagrams/<slug>.drawio.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        title: z.string().min(1),
        slug: z.string().optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const created = await ws.enqueue(() =>
        ws.diagrams.create({ title: args.title, slug: args.slug }),
      );
      const payload = {
        workspace: ws.workspace,
        slug: created.slug,
        title: created.title,
        filePath: created.filePath,
        etag: created.etag,
        pages: created.pages,
      };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "board_delete",
    {
      description:
        'Delete a non-main Draw.io board. Requires expectedEtag from board_get_state/board_list. Refuses deleting "main".',
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().min(1),
        expectedEtag: z.string().min(1),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      try {
        const deleted = await ws.enqueue(() =>
          ws.diagrams.delete(args.board, { expectedEtag: args.expectedEtag }),
        );
        const payload = { workspace: ws.workspace, board: args.board, deleted };
        return { content: [jsonText(payload)], structuredContent: payload };
      } catch (err) {
        if (err instanceof EtagConflictError) {
          const payload = {
            conflict: true,
            board: err.slug,
            expectedEtag: err.expectedEtag,
            currentEtag: err.currentEtag,
            bytes: err.bytes,
          };
          return {
            isError: true,
            content: [jsonText(payload)],
            structuredContent: payload,
          };
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "board_get_state",
    {
      description:
        "Read the current Draw.io board's etag, pages, linkedCardRefs, and paginated structured cells (layers, vertices, edges). Set includeXml=true only when you need raw XML (never returns misleading truncated XML).",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
        pageId: z.string().optional(),
        includeXml: z.boolean().optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      const board = await resolveBoard(ws, args?.board);

      if (board.corrupt) {
        const payload = {
          workspace: ws.workspace,
          slug: board.slug,
          title: board.title,
          filePath: board.filePath,
          etag: board.etag,
          bytes: board.bytes,
          corrupt: true,
          corruptError: board.corruptError,
        };
        return { content: [jsonText(payload)], structuredContent: payload };
      }

      const parsed = parseDrawioDocument(board.xml);
      const page = resolvePageForRead(parsed, args?.pageId);
      const allCells = page ? page.cells.map(toCellSummary) : [];
      const pageSlice = paginateCells(
        allCells,
        args?.offset ?? 0,
        args?.limit ?? 200,
        240_000,
      );

      const basePayload: Record<string, unknown> = {
        workspace: ws.workspace,
        slug: board.slug,
        title: board.title,
        filePath: board.filePath,
        etag: board.etag,
        bytes: board.bytes,
        updatedAt: board.updatedAt,
        pages: board.pages,
        pageId: page?.id,
        compressed: page?.compressed || undefined,
        linkedCardRefs: page?.info.linkedCardRefs ?? [],
        cells: pageSlice.cells,
        totalCells: pageSlice.totalCells,
        returnedCells: pageSlice.returnedCells,
        truncated: pageSlice.truncated,
        nextOffset: pageSlice.nextOffset,
      };

      if (args?.includeXml) {
        const withXml = { ...basePayload, xml: board.xml };
        const textOut = formatDrawioSummaryText({
          workspace: ws.workspace,
          boardSlug: board.slug,
          etag: board.etag,
          doc: parsed,
          pageId: page?.id,
        });
        const candidate = {
          content: [{ type: "text" as const, text: `${textOut}\n\n${board.xml}` }],
          structuredContent: withXml,
        };
        if (utf8Bytes(candidate) <= MAX_TOOL_RESULT_BYTES) {
          return candidate;
        }
        // Check if returning XML only once in content (without duplicating in structuredContent) fits
        const singleCopy = {
          content: [{ type: "text" as const, text: JSON.stringify(withXml) }],
        };
        if (utf8Bytes(singleCopy) <= MAX_TOOL_RESULT_BYTES) {
          return singleCopy;
        }
        basePayload.xmlOmittedTooLarge = true;
      }

      return {
        content: [jsonText(basePayload)],
        structuredContent: basePayload,
      };
    },
  );

  server.registerTool(
    "board_query",
    {
      description:
        "Search cells in a Draw.io board by label, id, parent swimlane/layer, cardRef, or structural kind.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
        pageId: z.string().optional(),
        query: z.string().optional(),
        parentId: z.string().optional(),
        kind: z.enum(["root", "layer", "vertex", "edge"]).optional(),
        cardRef: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      const board = await resolveBoard(ws, args?.board);
      if (board.corrupt) {
        throw new Error(`Board "${board.slug}" has corrupt XML: ${board.corruptError}`);
      }
      const parsed = parseDrawioDocument(board.xml);
      const page = resolvePageForRead(parsed, args?.pageId);
      const q = args?.query?.trim().toLowerCase();
      const filtered = (page?.cells ?? [])
        .filter((c) => {
          if (args?.kind && c.kind !== args.kind) return false;
          if (args?.parentId && c.parent !== args.parentId) return false;
          if (args?.cardRef && c.cardRef !== args.cardRef) return false;
          if (q) {
            const hay = `${c.id} ${c.label} ${c.cardRef ?? ""} ${c.presentation}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .map(toCellSummary);

      const pageSlice = paginateCells(filtered, 0, args?.limit ?? 100, 220_000);
      const payload = {
        workspace: ws.workspace,
        board: board.slug,
        etag: board.etag,
        pageId: page?.id,
        count: pageSlice.returnedCells,
        totalMatches: pageSlice.totalCells,
        truncated: pageSlice.truncated,
        cells: pageSlice.cells,
      };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "board_write_xml",
    {
      description:
        "Replace a Draw.io board's full uncompressed XML with mandatory optimistic CAS (expectedEtag from board_get_state). Rejects DTD/XXE and malformed XML.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
        expectedEtag: z.string().min(1),
        xml: z.string().min(1),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const slug = args.board?.trim() || "main";
      await resolveBoard(ws, slug);
      try {
        const saved = await ws.enqueue(() =>
          ws.diagrams.saveXml(slug, args.xml, { expectedEtag: args.expectedEtag }),
        );
        const validation = validateDrawioXml(saved.xml, {
          knownCardRefs: knownCardRefSet(ws),
        });
        const payload = {
          ok: true,
          workspace: ws.workspace,
          board: saved.slug,
          filePath: saved.filePath,
          etag: saved.etag,
          bytes: saved.bytes,
          pages: saved.pages,
          validationOk: validation.ok,
          errorCount: validation.errors.length,
          warningCount: validation.warnings.length,
        };
        return { content: [jsonText(payload)], structuredContent: payload };
      } catch (err) {
        if (err instanceof EtagConflictError) {
          const payload = {
            conflict: true,
            board: err.slug,
            expectedEtag: err.expectedEtag,
            currentEtag: err.currentEtag,
            bytes: err.bytes,
          };
          return {
            isError: true,
            content: [jsonText(payload)],
            structuredContent: payload,
          };
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "board_upsert_cells",
    {
      description:
        "Surgically create, update, or remove Draw.io swimlane layers, styled nodes (with optional cardRef), and orthogonal labeled edges while preserving untouched XML verbatim. Requires expectedEtag (from board_get_state) and explicit pageId on multi-page boards.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
        expectedEtag: z.string().min(1),
        pageId: z.string().optional(),
        cascade: z
          .boolean()
          .optional()
          .describe("Set true to cascade-delete children & incident edges when removing a non-empty container"),
        layers: z
          .array(
            z.object({
              id: z.string().min(1),
              title: z.string().optional(),
              color: COLOR_ENUM.optional(),
              x: z.number().optional(),
              y: z.number().optional(),
              w: z.number().optional(),
              h: z.number().optional(),
              parent: z.string().optional(),
            }),
          )
          .optional(),
        nodes: z
          .array(
            z.object({
              id: z.string().min(1),
              title: z.string().optional(),
              subtitle: z.string().optional(),
              shape: SHAPE_ENUM.optional(),
              color: COLOR_ENUM.optional(),
              parent: z.string().optional(),
              x: z.number().optional(),
              y: z.number().optional(),
              w: z.number().optional(),
              h: z.number().optional(),
              cardRef: z.string().optional(),
              link: z.string().optional(),
            }),
          )
          .optional(),
        edges: z
          .array(
            z.object({
              id: z.string().min(1),
              source: z.string().optional(),
              target: z.string().optional(),
              label: z.string().optional(),
              dashed: z.boolean().optional(),
              color: COLOR_ENUM.optional(),
              parent: z.string().optional(),
            }),
          )
          .optional(),
        removeIds: z.array(z.string().min(1)).optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const slug = args.board?.trim() || "main";
      await resolveBoard(ws, slug);
      const patch: DrawioPatchInput = {
        pageId: args.pageId,
        cascade: args.cascade,
        layers: args.layers,
        nodes: args.nodes,
        edges: args.edges,
        removeIds: args.removeIds,
      };
      try {
        const res = await ws.enqueue(() =>
          ws.diagrams.patch(slug, patch, { expectedEtag: args.expectedEtag }),
        );
        const payload = {
          ok: true,
          workspace: ws.workspace,
          board: res.board.slug,
          pageId: res.pageId,
          etag: res.board.etag,
          bytes: res.board.bytes,
          upsertedIds: res.upsertedIds,
          removedIds: res.removedIds,
          pages: res.board.pages,
        };
        return { content: [jsonText(payload)], structuredContent: payload };
      } catch (err) {
        if (err instanceof EtagConflictError) {
          const payload = {
            conflict: true,
            board: err.slug,
            expectedEtag: err.expectedEtag,
            currentEtag: err.currentEtag,
            bytes: err.bytes,
          };
          return {
            isError: true,
            content: [jsonText(payload)],
            structuredContent: payload,
          };
        }
        throw err;
      }
    },
  );

  server.registerTool(
    "board_validate",
    {
      description:
        "Preflight quality gate for a Draw.io board: validates XML safety, per-page IDs, parents, edges, sibling overlaps, uncompressed format, architecture recipe checks, and cardRef integrity.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
        pageId: z.string().optional(),
        recipe: z.enum(["architecture", "none"]).optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      const board = await resolveBoard(ws, args?.board);
      const result = validateDrawioXml(board.xml, {
        recipe: args?.recipe ?? "none",
        pageId: args?.pageId,
        knownCardRefs: knownCardRefSet(ws),
      });
      const payload = {
        workspace: ws.workspace,
        board: board.slug,
        etag: board.etag,
        ...result,
      };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "card_list",
    {
      description:
        "List Markdown cards from project (<workspace>/.buildboard/cards/) and/or global (${PLUGIN_DATA}/cards/) libraries.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        scope: SCOPE_ENUM.optional(),
        kind: CARD_KIND_ENUM.optional(),
        tag: z.string().optional(),
        query: z.string().optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      await ws.cards.reloadGlobal();
      const cards = decorateCardsWithRunStatus(
        ws.cards.list({
          scope: args?.scope as CardScope | undefined,
          kind: args?.kind as CardKind | undefined,
          tag: args?.tag,
          query: args?.query,
        }),
        ws,
      );
      const bounded: CardSummary[] = [];
      let bytes = 0;
      for (const c of cards) {
        const cost = utf8Bytes(c) + 16;
        if (bounded.length > 0 && bytes + cost > 220_000) break;
        bounded.push(c);
        bytes += cost;
      }
      const payload = {
        workspace: ws.workspace,
        count: bounded.length,
        totalCount: cards.length,
        truncated: bounded.length < cards.length,
        cards: bounded,
      };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "card_read",
    {
      description:
        'Read a full Markdown card and its [[wiki-links]] backlinks by ref ("project:<id>", "global:<id>") or title.',
      inputSchema: z.object({
        workspace: z.string().optional(),
        ref: z.string().min(1),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const card = resolveCard(ws, args.ref);
      if (!card) throw new Error(`Card not found: "${args.ref}"`);
      const canonicalRef = `${card.scope}:${card.id}`;
      const latestRun = ws.runs.latestForCard(canonicalRef);
      const decorated = latestRun ? { ...card, run: latestRun } : card;
      const backlinks = ws.cards.backlinksTo(card);
      const payload = { ref: canonicalRef, card: decorated, backlinks };
      const fullRes = { content: [jsonText(payload)], structuredContent: payload };
      if (utf8Bytes(fullRes) <= MAX_TOOL_RESULT_BYTES) {
        return fullRes;
      }
      // Avoid duplicating large card bodies across content and structuredContent
      const compactSummary = `Card "${card.title}" (${canonicalRef}, ${Buffer.byteLength(card.body, "utf8")} bytes)`;
      const singleCopy = {
        content: [{ type: "text" as const, text: compactSummary }],
        structuredContent: payload,
      };
      if (utf8Bytes(singleCopy) <= MAX_TOOL_RESULT_BYTES) {
        return singleCopy;
      }
      const truncatedCard = {
        ...decorated,
        body: `${decorated.body.slice(0, 120_000)}\n\n<!-- card body truncated for trajectory budget -->`,
      };
      const truncatedPayload = { ref: canonicalRef, card: truncatedCard, backlinks, truncated: true };
      return {
        content: [{ type: "text" as const, text: compactSummary }],
        structuredContent: truncatedPayload,
      };
    },
  );

  server.registerTool(
    "card_search",
    {
      description:
        "Full-text search across project and global Markdown cards (titles, tags, and bodies).",
      inputSchema: z.object({
        workspace: z.string().optional(),
        query: z.string().min(1),
        scope: SCOPE_ENUM.optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const results = decorateCardsWithRunStatus(
        ws.cards.list({
          query: args.query,
          scope: args.scope as CardScope | undefined,
        }),
        ws,
      );
      const bounded: CardSummary[] = [];
      let bytes = 0;
      for (const c of results) {
        const cost = utf8Bytes(c) + 16;
        if (bounded.length > 0 && bytes + cost > 220_000) break;
        bounded.push(c);
        bytes += cost;
      }
      const payload = {
        workspace: ws.workspace,
        query: args.query,
        count: bounded.length,
        totalMatches: results.length,
        truncated: bounded.length < results.length,
        cards: bounded,
      };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  server.registerTool(
    "card_write",
    {
      description:
        "Create or update a Markdown card (supports [[wiki-links]], tags, kind) in project or global scope.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        ref: z.string().optional(),
        scope: SCOPE_ENUM.optional(),
        title: z.string().min(1),
        body: z.string().optional(),
        kind: CARD_KIND_ENUM.optional(),
        tags: z.array(z.string()).optional(),
      }),
    },
    async (args) => {
      if (args.body && Buffer.byteLength(args.body, "utf8") > 350_000) {
        throw new Error("Card body exceeds 350,000 byte limit");
      }
      const ws = await resolveWs(args.workspace, false);
      const card = await ws.enqueue(async () => {
        const parsedRef = args.ref ? parseCardRef(args.ref) : undefined;
        return ws.cards.write({
          id: parsedRef?.id,
          scope: parsedRef?.scope ?? (args.scope as CardScope | undefined) ?? "project",
          title: args.title,
          body: args.body,
          kind: args.kind as CardKind | undefined,
          tags: args.tags,
          updatedBy: "agent",
        });
      });
      const ref = `${card.scope}:${card.id}`;
      const payload = { ref, card, backlinks: ws.cards.backlinksTo(card) };
      const fullRes = { content: [jsonText(payload)], structuredContent: payload };
      if (utf8Bytes(fullRes) <= MAX_TOOL_RESULT_BYTES) {
        return fullRes;
      }
      return {
        content: [{ type: "text" as const, text: `Saved card "${card.title}" (${ref})` }],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    "run_report",
    {
      description:
        "Report completion or status update for a Research/Implement run launched from Buildboard.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        runId: z.string().min(1),
        ok: z.boolean(),
        summary: z.string().min(1),
        error: z.string().optional(),
        status: z
          .enum(["running", "needsInput", "review", "done", "failed", "cancelled"])
          .optional(),
      }),
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const run = await ws.enqueue(() =>
        ws.runs.report(args.runId, {
          ok: args.ok,
          summary: args.summary,
          error: args.error,
          status: args.status as RunStatus | undefined,
        }),
      );
      const payload = { workspace: ws.workspace, run };
      return { content: [jsonText(payload)], structuredContent: payload };
    },
  );

  // ---------------------------------------------------------------------------
  // 3. App-Only Tools (visibility: ["app"] — identical server-side enforcement)
  // ---------------------------------------------------------------------------
  const APP_ONLY_META = { ui: { visibility: ["app" as const] } };

  registerAppTool(
    server,
    "app_get_bootstrap",
    {
      description: "Fetch workspace metadata, board list, cards, and runs for the MCP App UI.",
      inputSchema: z.object({
        workspace: z.string().optional(),
        board: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args?.workspace, false);
      await ws.cards.reloadGlobal();
      const board = await resolveBoard(ws, args?.board);
      const payload = await buildCompactBootstrap(ws, board);
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_set_workspace",
    {
      description: "Switch the active workspace explicitly from the UI sidebar.",
      inputSchema: z.object({
        workspace: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await pool.setActiveWorkspace(args.workspace);
      await ws.cards.reloadGlobal();
      const board = await resolveBoard(ws, "main");
      const payload = await buildCompactBootstrap(ws, board);
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_diagram_get_xml",
    {
      description: "Fetch a Draw.io board's full XML and etag for the MCP App iframe.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const board = await resolveBoard(ws, args.board);
      const structured = {
        workspace: ws.workspace,
        slug: board.slug,
        title: board.title,
        filePath: board.filePath,
        etag: board.etag,
        bytes: board.bytes,
        updatedAt: board.updatedAt,
        pages: board.pages,
        compressed: board.compressed,
        corrupt: board.corrupt,
        corruptError: board.corruptError,
        xml: board.xml,
      };
      const result = {
        content: [jsonText({ ok: true, etag: board.etag, bytes: board.bytes })],
        structuredContent: structured,
      };
      if (utf8Bytes(result) > MAX_APP_XML_RESULT_BYTES) {
        throw new Error(
          `Board "${board.slug}" serialized XML exceeds MCP App transfer limit (${board.bytes} bytes)`,
        );
      }
      return result;
    },
  );

  registerAppTool(
    server,
    "app_pull_state",
    {
      description: "Lightweight polling check returning etag & libraryRevision deltas without full XML.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        sinceEtag: z.string().optional(),
        sinceLibraryRevision: z.number().int().min(0).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const board = await resolveBoard(ws, args.board);
      const libRev = ws.cards.revision;
      const unchanged = Boolean(args.sinceEtag && board.etag === args.sinceEtag);
      const libChanged =
        args.sinceLibraryRevision === undefined || libRev !== args.sinceLibraryRevision;

      const payload = {
        workspace: ws.workspace,
        boardSlug: board.slug,
        unchanged,
        etag: board.etag,
        bytes: board.bytes,
        updatedAt: board.updatedAt,
        pages: board.pages,
        compressed: board.compressed,
        corrupt: board.corrupt,
        corruptError: board.corruptError,
        libraryRevision: libRev,
        boards: await ws.diagrams.list(),
        cards: libChanged ? decorateCardsWithRunStatus(ws.cards.list(), ws) : undefined,
        runs: ws.runs.list().slice(0, 30),
      };
      return { content: [jsonText({ unchanged, etag: board.etag })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_save_xml",
    {
      description:
        "Persist Draw.io XML from the MCP App iframe with mandatory expectedEtag CAS. Returns compact conflict metadata without full XML on mismatch.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        expectedEtag: z.string().min(1),
        xml: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      try {
        const saved = await ws.enqueue(() =>
          ws.diagrams.saveXml(args.board, args.xml, {
            expectedEtag: args.expectedEtag,
          }),
        );
        const payload = {
          conflict: false,
          workspace: ws.workspace,
          slug: saved.slug,
          etag: saved.etag,
          bytes: saved.bytes,
          updatedAt: saved.updatedAt,
          pages: saved.pages,
          boards: await ws.diagrams.list(),
        };
        return { content: [jsonText({ ok: true, etag: saved.etag })], structuredContent: payload };
      } catch (err) {
        if (err instanceof EtagConflictError) {
          const payload = {
            conflict: true,
            workspace: ws.workspace,
            slug: err.slug,
            expectedEtag: err.expectedEtag,
            currentEtag: err.currentEtag,
            bytes: err.bytes,
          };
          return { content: [jsonText({ conflict: true })], structuredContent: payload };
        }
        throw err;
      }
    },
  );

  registerAppTool(
    server,
    "app_board_create",
    {
      description: "Create a new Draw.io board from the UI (supports saving conflict copy with initial xml).",
      inputSchema: z.object({
        workspace: z.string().min(1),
        title: z.string().min(1),
        slug: z.string().optional(),
        xml: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const created = await ws.enqueue(() =>
        ws.diagrams.create({
          title: args.title,
          slug: args.slug,
          xml: args.xml,
        }),
      );
      const payload = {
        workspace: ws.workspace,
        board: {
          slug: created.slug,
          title: created.title,
          filePath: created.filePath,
          etag: created.etag,
          bytes: created.bytes,
          updatedAt: created.updatedAt,
          pages: created.pages,
        },
        boards: await ws.diagrams.list(),
      };
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_board_delete",
    {
      description: "Delete a non-main Draw.io board from the UI with mandatory expectedEtag.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        expectedEtag: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.enqueue(() =>
        ws.diagrams.delete(args.board, { expectedEtag: args.expectedEtag }),
      );
      const main = await resolveBoard(ws, "main");
      const payload = {
        workspace: ws.workspace,
        activeSlug: main.slug,
        boards: await ws.diagrams.list(),
      };
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_board_validate",
    {
      description: "Validate the active Draw.io board from the UI.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        pageId: z.string().optional(),
        recipe: z.enum(["architecture", "none"]).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const board = await resolveBoard(ws, args.board);
      const validation = validateDrawioXml(board.xml, {
        recipe: args.recipe ?? "architecture",
        pageId: args.pageId,
        knownCardRefs: knownCardRefSet(ws),
      });
      return {
        content: [jsonText({ ok: validation.ok })],
        structuredContent: {
          workspace: ws.workspace,
          slug: board.slug,
          etag: board.etag,
          validation,
        },
      };
    },
  );

  registerAppTool(
    server,
    "app_insert_card_cell",
    {
      description:
        "Insert a Markdown card as a linked Draw.io <object cardRef='...'> shape on the active board with mandatory expectedEtag.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        expectedEtag: z.string().min(1),
        cardRef: z.string().min(1),
        pageId: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const card = resolveCard(ws, args.cardRef);
      if (!card) throw new Error(`Card not found: "${args.cardRef}"`);
      const canonicalRef = `${card.scope}:${card.id}`;
      const excerpt = card.body
        .replace(/^#+\s+/gm, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 110);
      const cellId = createId("cell");

      try {
        const res = await ws.enqueue(() =>
          ws.diagrams.insertCard(args.board, {
            pageId: args.pageId,
            cardRef: canonicalRef,
            title: card.title,
            excerpt,
            kind: card.kind,
            cellId,
            expectedEtag: args.expectedEtag,
          }),
        );
        const payload = {
          conflict: false,
          workspace: ws.workspace,
          slug: res.board.slug,
          pageId: res.pageId,
          cellId: res.cellId,
          etag: res.board.etag,
          bytes: res.board.bytes,
          pages: res.board.pages,
          boards: await ws.diagrams.list(),
        };
        return { content: [jsonText({ ok: true })], structuredContent: payload };
      } catch (err) {
        if (err instanceof EtagConflictError) {
          return {
            content: [jsonText({ conflict: true })],
            structuredContent: {
              conflict: true,
              workspace: ws.workspace,
              slug: err.slug,
              expectedEtag: err.expectedEtag,
              currentEtag: err.currentEtag,
              bytes: err.bytes,
            },
          };
        }
        throw err;
      }
    },
  );

  registerAppTool(
    server,
    "app_card_read",
    {
      description: "Read a full Markdown card for the right-hand CardEditor.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        ref: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const card = resolveCard(ws, args.ref);
      if (!card) {
        return {
          content: [jsonText({ found: false, notFound: true })],
          structuredContent: { found: false, notFound: true, ref: args.ref },
        };
      }
      const ref = `${card.scope}:${card.id}`;
      const latestRun = ws.runs.latestForCard(ref);
      const decorated = latestRun ? { ...card, run: latestRun } : card;
      return {
        content: [jsonText({ found: true })],
        structuredContent: {
          found: true,
          ref,
          card: decorated,
          backlinks: ws.cards.backlinksTo(card),
        },
      };
    },
  );

  registerAppTool(
    server,
    "app_card_save",
    {
      description: "Save a Markdown card from the CardEditor.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        ref: z.string().optional(),
        scope: SCOPE_ENUM.optional(),
        title: z.string().min(1),
        body: z.string(),
        kind: CARD_KIND_ENUM.optional(),
        tags: z.array(z.string()).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const payload = await ws.enqueue(async () => {
        const parsedRef = args.ref ? parseCardRef(args.ref) : undefined;
        const card = await ws.cards.write({
          id: parsedRef?.id,
          scope: parsedRef?.scope ?? (args.scope as CardScope | undefined) ?? "project",
          title: args.title,
          body: args.body,
          kind: args.kind as CardKind | undefined,
          tags: args.tags,
          updatedBy: "user",
        });
        const ref = `${card.scope}:${card.id}`;
        const latestRun = ws.runs.latestForCard(ref);
        return {
          ref,
          libraryRevision: ws.cards.revision,
          card: latestRun ? { ...card, run: latestRun } : card,
          backlinks: ws.cards.backlinksTo(card),
          cards: decorateCardsWithRunStatus(ws.cards.list(), ws),
        };
      });
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_card_delete",
    {
      description: "Delete a Markdown card from the UI.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        ref: z.string().min(1),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const payload = await ws.enqueue(async () => {
        const parsed = parseCardRef(args.ref);
        if (!parsed) throw new Error(`Invalid card ref: ${args.ref}`);
        const deleted = await ws.cards.delete(parsed.scope, parsed.id);
        return {
          deleted,
          libraryRevision: ws.cards.revision,
          cards: decorateCardsWithRunStatus(ws.cards.list(), ws),
        };
      });
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_start_run",
    {
      description:
        "Create an idempotent draft Research/Implement run record using active Draw.io diagram summary + explicitly selected Markdown cards.",
      inputSchema: z.object({
        workspace: z.string().min(1),
        board: z.string().min(1),
        pageId: z.string().optional(),
        kind: z.enum(["research", "implement"]),
        runId: z.string().optional(),
        cardRefs: z.array(z.string()).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      await ws.cards.reloadGlobal();
      const payload = await ws.enqueue(async () => {
        const board = await resolveBoard(ws, args.board);
        const resolvedPageId = args.pageId?.trim() || board.pages[0]?.id;
        const diagramSummary = formatBoardTextFallback(board, ws.workspace, resolvedPageId);

        const canonicalRefs: string[] = [];
        const cardItems: Array<{ ref: string; title: string; body: string }> = [];
        // Attach ONLY explicitly selected canonical scoped cardRefs (never auto-expand global cards)
        for (const rawRef of (args.cardRefs ?? []).slice(0, 12)) {
          if (!rawRef.includes(":")) continue;
          const parsed = parseCardRef(rawRef);
          if (!parsed) continue;
          const card = ws.cards.get(parsed.scope, parsed.id);
          if (!card) continue;
          const ref = `${card.scope}:${card.id}`;
          canonicalRefs.push(ref);
          cardItems.push({ ref, title: card.title, body: card.body });
        }

        const runId = args.runId?.trim() || createId("run");
        const brief = buildRunBrief({
          kind: args.kind,
          runId,
          boardSlug: board.slug,
          pageId: args.pageId ?? board.pages[0]?.id,
          boardEtag: board.etag,
          workspace: ws.workspace,
          diagramSummary,
          cards: cardItems,
        });
        const run = await ws.runs.create({
          id: runId,
          kind: args.kind as RunKind,
          boardSlug: board.slug,
          pageId: args.pageId ?? board.pages[0]?.id,
          boardEtag: board.etag,
          brief,
          cardRefs: canonicalRefs,
          status: "draft",
        });
        return { run, brief, runs: ws.runs.list().slice(0, 30) };
      });
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  registerAppTool(
    server,
    "app_confirm_run",
    {
      description:
        "Idempotently transition a draft run to running (on sendMessage ack) or failed (on dispatch rejection).",
      inputSchema: z.object({
        workspace: z.string().min(1),
        runId: z.string().min(1),
        ok: z.boolean(),
        error: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const ws = await resolveWs(args.workspace, false);
      const payload = await ws.enqueue(async () => {
        const run = await ws.runs.transition(
          args.runId,
          args.ok ? "running" : "failed",
          args.ok ? undefined : { error: args.error ?? "dispatch failed" },
        );
        return { run, runs: ws.runs.list().slice(0, 30) };
      });
      return { content: [jsonText({ ok: true })], structuredContent: payload };
    },
  );

  return { server, pool, drawioOrigin };
}
