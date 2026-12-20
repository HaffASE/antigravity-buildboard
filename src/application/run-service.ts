import { readFile } from "node:fs/promises";
import { createId } from "../domain/ids.js";
import type { CardRunState, RunKind, RunRecord, RunStatus } from "../domain/types.js";
import {
  assertSafeStoragePath,
  atomicWriteText,
  isEnoent,
  projectRunsLockPath,
  projectRunsPath,
  withFileLock,
} from "./paths.js";

const VALID_TRANSITIONS: Record<RunStatus, Set<RunStatus>> = {
  // Allow draft -> done/failed directly if agent reports completion before UI ack arrives
  draft: new Set(["queued", "running", "review", "done", "failed", "cancelled"]),
  queued: new Set(["running", "review", "done", "cancelled", "failed"]),
  running: new Set(["needsInput", "review", "done", "failed", "cancelled"]),
  needsInput: new Set(["running", "review", "done", "failed", "cancelled"]),
  review: new Set(["done", "running", "failed", "cancelled"]),
  done: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

const TERMINAL_STATUSES = new Set<RunStatus>(["done", "failed", "cancelled"]);

/**
 * Separate run-state ledger stored in `<workspace>/.buildboard/runs.json`.
 * - Never mutates card Markdown files on disk (prevents clobbering external MD edits).
 * - Preserves corrupt `runs.json` files without overwriting them.
 * - Retains ALL active runs plus the latest 50 terminal runs.
 */
export class RunService {
  readonly #workspace: string;
  #runs = new Map<string, RunRecord>();
  #corruptLedger = false;

  constructor(workspace: string) {
    this.#workspace = workspace;
  }

  get isCorrupt(): boolean {
    return this.#corruptLedger;
  }

  async load(): Promise<void> {
    this.#runs.clear();
    this.#corruptLedger = false;
    const filePath = projectRunsPath(this.#workspace);
    try {
      const safePath = await assertSafeStoragePath(this.#workspace, filePath);
      const raw = await readFile(safePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        this.#corruptLedger = true;
        return;
      }
      for (const r of parsed) {
        if (r && typeof r === "object" && typeof (r as RunRecord).id === "string") {
          this.#runs.set((r as RunRecord).id, r as RunRecord);
        }
      }
    } catch (err) {
      if (isEnoent(err)) return;
      if (err instanceof Error && err.message.includes("symlink rejected")) {
        throw err;
      }
      this.#corruptLedger = true;
    }
  }

  list(): RunRecord[] {
    const all = [...this.#runs.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const active = all.filter((r) => !TERMINAL_STATUSES.has(r.status));
    const terminal = all.filter((r) => TERMINAL_STATUSES.has(r.status)).slice(0, 50);
    return [...active, ...terminal].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): RunRecord | undefined {
    const r = this.#runs.get(id);
    return r ? structuredClone(r) : undefined;
  }

  /** Derive the latest run metadata for a given card ref without mutating card Markdown. */
  latestForCard(ref: string): CardRunState | undefined {
    let best: RunRecord | undefined;
    for (const run of this.#runs.values()) {
      if (!run.cardRefs.includes(ref)) continue;
      if (!best || run.updatedAt > best.updatedAt) best = run;
    }
    if (!best) return undefined;
    return {
      id: best.id,
      kind: best.kind,
      status: best.status,
      brief: best.brief,
      summary: best.summary,
      error: best.error,
      updatedAt: best.updatedAt,
    };
  }

  async create(input: {
    id?: string;
    kind: RunKind;
    boardSlug: string;
    pageId?: string;
    boardEtag?: string;
    brief: string;
    cardRefs?: string[];
    status?: RunStatus;
  }): Promise<RunRecord> {
    return withFileLock(this.#workspace, projectRunsLockPath(this.#workspace), async () => {
      await this.load();
      this.#assertHealthy();
      const id = input.id ?? createId("run");
      // Idempotency: if client retries with the same run id, return existing run
      const dup = this.#runs.get(id);
      if (dup) return structuredClone(dup);

      // Store compact brief preview only (never persist full raw XML or large card bodies in runs.json)
      const storedBrief = input.brief.slice(0, 600);
      const run: RunRecord = {
        id,
        kind: input.kind,
        status: input.status ?? "draft",
        boardSlug: input.boardSlug,
        pageId: input.pageId,
        boardEtag: input.boardEtag,
        cardRefs: [...new Set(input.cardRefs ?? [])],
        brief: storedBrief,
        updatedAt: Date.now(),
      };
      const nextMap = new Map(this.#runs);
      nextMap.set(run.id, run);
      await this.#persistLedger(nextMap);
      this.#runs = nextMap;
      return structuredClone(run);
    });
  }

  async transition(
    id: string,
    targetStatus: RunStatus,
    patch?: { brief?: string; summary?: string; error?: string },
  ): Promise<RunRecord> {
    return withFileLock(this.#workspace, projectRunsLockPath(this.#workspace), async () => {
      await this.load();
      this.#assertHealthy();
      const existing = this.#runs.get(id);
      if (!existing) throw new Error(`run not found: ${id}`);
      // Idempotent no-op if already in terminal state and late confirmation arrives
      if (
        TERMINAL_STATUSES.has(existing.status) &&
        targetStatus === "running"
      ) {
        return structuredClone(existing);
      }
      if (
        existing.status !== targetStatus &&
        !VALID_TRANSITIONS[existing.status].has(targetStatus)
      ) {
        throw new Error(
          `illegal run transition: ${existing.status} -> ${targetStatus}`,
        );
      }
      const next: RunRecord = {
        ...existing,
        status: targetStatus,
        brief: patch?.brief ?? existing.brief,
        summary: patch?.summary ?? existing.summary,
        error: patch?.error !== undefined ? patch.error : existing.error,
        updatedAt: Date.now(),
      };
      const nextMap = new Map(this.#runs);
      nextMap.set(id, next);
      await this.#persistLedger(nextMap);
      this.#runs = nextMap;
      return structuredClone(next);
    });
  }

  async report(
    id: string,
    input: { ok: boolean; summary: string; error?: string; status?: RunStatus },
  ): Promise<RunRecord> {
    const targetStatus: RunStatus =
      input.status ?? (input.ok ? "done" : "failed");
    return this.transition(id, targetStatus, {
      summary: input.summary,
      error: input.ok ? undefined : (input.error ?? input.summary),
    });
  }

  #assertHealthy(): void {
    if (this.#corruptLedger) {
      throw new Error(
        `corrupt runs ledger preserved at ${projectRunsPath(this.#workspace)}; repair or move it before creating new runs`,
      );
    }
  }

  async #persistLedger(map: Map<string, RunRecord>): Promise<void> {
    const all = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const active = all.filter((r) => !TERMINAL_STATUSES.has(r.status));
    const terminal = all.filter((r) => TERMINAL_STATUSES.has(r.status)).slice(0, 50);
    const persisted = [...active, ...terminal].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    await atomicWriteText(
      this.#workspace,
      projectRunsPath(this.#workspace),
      `${JSON.stringify(persisted, null, 2)}\n`,
    );
  }
}
