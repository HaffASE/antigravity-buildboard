import type { App } from "@modelcontextprotocol/ext-apps";
import type {
  CardDocument,
  CardKind,
  CardSummary,
  DrawioBoardSummary,
  DrawioPageInfo,
  DrawioValidationResult,
  RunRecord,
} from "../domain/types";

export interface BootstrapPayload {
  workspace: string;
  recentWorkspaces: string[];
  drawioOrigin: string;
  boardSlug: string;
  boardTitle: string;
  etag: string;
  bytes: number;
  updatedAt: number;
  pages: DrawioPageInfo[];
  compressed?: boolean;
  corrupt?: boolean;
  corruptError?: string;
  libraryRevision: number;
  boards: DrawioBoardSummary[];
  cards: CardSummary[];
  runs: RunRecord[];
}

export interface DiagramXmlPayload {
  workspace: string;
  slug: string;
  title: string;
  filePath: string;
  etag: string;
  bytes: number;
  updatedAt: number;
  pages: DrawioPageInfo[];
  compressed?: boolean;
  corrupt?: boolean;
  corruptError?: string;
  xml: string;
}

export interface PullStatePayload {
  workspace: string;
  boardSlug: string;
  unchanged: boolean;
  etag: string;
  bytes: number;
  updatedAt: number;
  pages: DrawioPageInfo[];
  compressed?: boolean;
  corrupt?: boolean;
  corruptError?: string;
  libraryRevision: number;
  boards: DrawioBoardSummary[];
  cards?: CardSummary[];
  runs: RunRecord[];
}

export type SaveXmlPayload =
  | {
      conflict: false;
      workspace: string;
      slug: string;
      etag: string;
      bytes: number;
      updatedAt: number;
      pages: DrawioPageInfo[];
      boards: DrawioBoardSummary[];
    }
  | {
      conflict: true;
      workspace: string;
      slug: string;
      expectedEtag: string;
      currentEtag: string;
      bytes: number;
    };

export type InsertCardCellPayload =
  | {
      conflict: false;
      workspace: string;
      slug: string;
      pageId: string;
      cellId: string;
      etag: string;
      bytes: number;
      pages: DrawioPageInfo[];
      boards: DrawioBoardSummary[];
    }
  | {
      conflict: true;
      workspace: string;
      slug: string;
      expectedEtag: string;
      currentEtag: string;
      bytes: number;
    };

export type CardReadPayload =
  | {
      found: true;
      ref: string;
      card: CardDocument;
      backlinks: Array<{ ref: string; title: string }>;
    }
  | {
      found: false;
      notFound: true;
      ref: string;
    };

export interface CardSavePayload {
  ref: string;
  libraryRevision: number;
  card: CardDocument;
  backlinks: Array<{ ref: string; title: string }>;
  cards: CardSummary[];
}

interface QueuedTask {
  priority: number;
  run: () => void;
}

/**
 * Bounded concurrency scheduler respecting Antigravity's per-view in-flight tool
 * call budget (max 3 concurrent calls, prioritizing saves ahead of polls).
 */
export class BuildboardApi {
  readonly #app: App;
  readonly #maxInFlight = 3;
  #inFlight = 0;
  #queue: QueuedTask[] = [];

  constructor(app: App) {
    this.#app = app;
  }

  #schedule<T>(priority: number, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        priority,
        run: () => {
          this.#inFlight += 1;
          void fn()
            .then(resolve, reject)
            .finally(() => {
              this.#inFlight -= 1;
              this.#pump();
            });
        },
      };
      this.#queue.push(task);
      this.#queue.sort((a, b) => b.priority - a.priority);
      this.#pump();
    });
  }

  #pump(): void {
    while (this.#inFlight < this.#maxInFlight && this.#queue.length > 0) {
      const next = this.#queue.shift();
      next?.run();
    }
  }

  async #call<T>(
    name: string,
    args: Record<string, unknown>,
    priority = 5,
  ): Promise<T> {
    return this.#schedule(priority, async () => {
      const res = await this.#app.callServerTool({
        name,
        arguments: args,
      });
      if (res.isError) {
        const msg =
          res.content
            ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("\n") || `Tool ${name} failed`;
        throw new Error(msg);
      }
      if (res.structuredContent && typeof res.structuredContent === "object") {
        return res.structuredContent as T;
      }
      throw new Error(`Tool ${name} returned no structuredContent`);
    });
  }

  getBootstrap(params: { workspace?: string; board?: string }): Promise<BootstrapPayload> {
    return this.#call("app_get_bootstrap", params, 8);
  }

  setWorkspace(workspace: string): Promise<BootstrapPayload> {
    return this.#call("app_set_workspace", { workspace }, 9);
  }

  getDiagramXml(params: { workspace: string; board: string }): Promise<DiagramXmlPayload> {
    return this.#call("app_diagram_get_xml", params, 8);
  }

  pullState(params: {
    workspace: string;
    board: string;
    sinceEtag?: string;
    sinceLibraryRevision?: number;
  }): Promise<PullStatePayload> {
    return this.#call("app_pull_state", params, 1);
  }

  saveXml(params: {
    workspace: string;
    board: string;
    expectedEtag: string;
    xml: string;
  }): Promise<SaveXmlPayload> {
    return this.#call("app_save_xml", params, 10);
  }

  createBoard(params: {
    workspace: string;
    title: string;
    slug?: string;
    xml?: string;
  }): Promise<{
    workspace: string;
    board: {
      slug: string;
      title: string;
      filePath: string;
      etag: string;
      bytes: number;
      updatedAt: number;
      pages: DrawioPageInfo[];
    };
    boards: DrawioBoardSummary[];
  }> {
    return this.#call("app_board_create", params, 9);
  }

  deleteBoard(params: {
    workspace: string;
    board: string;
    expectedEtag: string;
  }): Promise<{
    workspace: string;
    activeSlug: string;
    boards: DrawioBoardSummary[];
  }> {
    return this.#call("app_board_delete", params, 9);
  }

  validateBoard(params: {
    workspace: string;
    board: string;
    pageId?: string;
    recipe?: "architecture" | "none";
  }): Promise<{
    workspace: string;
    slug: string;
    etag: string;
    validation: DrawioValidationResult;
  }> {
    return this.#call("app_board_validate", params, 6);
  }

  insertCardCell(params: {
    workspace: string;
    board: string;
    expectedEtag: string;
    cardRef: string;
    pageId?: string;
  }): Promise<InsertCardCellPayload> {
    return this.#call("app_insert_card_cell", params, 9);
  }

  readCard(params: { workspace: string; ref: string }): Promise<CardReadPayload> {
    return this.#call("app_card_read", params, 6);
  }

  saveCard(params: {
    workspace: string;
    ref?: string;
    scope?: "project" | "global";
    title: string;
    body: string;
    kind?: CardKind;
    tags?: string[];
  }): Promise<CardSavePayload> {
    return this.#call("app_card_save", params, 9);
  }

  deleteCard(params: {
    workspace: string;
    ref: string;
  }): Promise<{ deleted: boolean; libraryRevision: number; cards: CardSummary[] }> {
    return this.#call("app_card_delete", params, 8);
  }

  startRun(params: {
    workspace: string;
    board: string;
    pageId?: string;
    kind: "research" | "implement";
    runId?: string;
    cardRefs: string[];
  }): Promise<{ run: RunRecord; brief: string; runs: RunRecord[] }> {
    return this.#call("app_start_run", params, 8);
  }

  confirmRun(params: {
    workspace: string;
    runId: string;
    ok: boolean;
    error?: string;
  }): Promise<{ run: RunRecord; runs: RunRecord[] }> {
    return this.#call("app_confirm_run", params, 9);
  }
}
