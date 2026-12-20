import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createId, isSafeId, type CardScope } from "../domain/ids.js";
import {
  excerptOf,
  extractWikiLinks,
  type ActorKind,
  type CardDocument,
  type CardKind,
  type CardSummary,
} from "../domain/types.js";
import { parseCard, serializeCard } from "./markdown.js";
import {
  assertSafeStoragePath,
  atomicWriteText,
  ensureSafeStorageDir,
  globalCardPath,
  globalCardsDir,
  isEnoent,
  projectCardPath,
  projectCardsDir,
} from "./paths.js";

/**
 * Shared global card store owned once by WorkspacePool so multiple workspaces
 * never hold conflicting copies or overwrite each other's global card bodies.
 */
export class GlobalCardStore {
  readonly #dataDir: string;
  #cache = new Map<string, CardDocument>();
  #loaded = false;
  #revision = 1;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.#dataDir = dataDir;
  }

  get revision(): number {
    return this.#revision;
  }

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn, fn);
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    await this.reload();
    this.#loaded = true;
  }

  async reload(): Promise<void> {
    const dir = await ensureSafeStorageDir(
      this.#dataDir,
      globalCardsDir(this.#dataDir),
    );
    this.#cache.clear();
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (isEnoent(err)) return;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const id = name.slice(0, -3);
      if (!isSafeId(id)) continue;
      const card = await this.#readOneFromDisk(id);
      if (card) this.#cache.set(id, card);
    }
  }

  values(): CardDocument[] {
    return [...this.#cache.values()];
  }

  get(id: string): CardDocument | undefined {
    const c = this.#cache.get(id);
    return c ? structuredClone(c) : undefined;
  }

  async write(input: {
    id?: string;
    title: string;
    body?: string;
    kind?: CardKind;
    tags?: string[];
    updatedBy?: ActorKind;
    maxCards: number;
  }): Promise<CardDocument> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (input.id && !isSafeId(input.id)) {
        throw new Error(`invalid card id: ${input.id}`);
      }
      const id = input.id ?? createId("card");
      // Re-read from disk before updating so partial/title-only writes never erase newer body edits
      const onDisk = input.id ? await this.#readOneFromDisk(id) : undefined;
      const existing = onDisk ?? this.#cache.get(id);
      if (!existing && this.#cache.size >= input.maxCards) {
        throw new Error(`maxCards limit (${input.maxCards}) reached`);
      }
      const now = Date.now();
      const card: CardDocument = {
        id,
        scope: "global",
        title: input.title.trim() || existing?.title || "Untitled Card",
        kind: input.kind ?? existing?.kind ?? "note",
        tags: input.tags
          ? [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))]
          : [...(existing?.tags ?? [])],
        body: input.body !== undefined ? input.body : (existing?.body ?? ""),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        updatedBy: input.updatedBy ?? existing?.updatedBy,
        extraFrontmatterLines: existing?.extraFrontmatterLines
          ? [...existing.extraFrontmatterLines]
          : undefined,
      };
      const filePath = globalCardPath(this.#dataDir, card.id);
      await atomicWriteText(this.#dataDir, filePath, serializeCard(card));
      this.#cache.set(card.id, card);
      this.#revision += 1;
      return structuredClone(card);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!isSafeId(id) || !this.#cache.has(id)) return false;
      const filePath = globalCardPath(this.#dataDir, id);
      const safePath = await assertSafeStoragePath(this.#dataDir, filePath);
      try {
        await unlink(safePath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
      this.#cache.delete(id);
      this.#revision += 1;
      return true;
    });
  }

  async #readOneFromDisk(id: string): Promise<CardDocument | undefined> {
    const filePath = globalCardPath(this.#dataDir, id);
    const safePath = await assertSafeStoragePath(this.#dataDir, filePath);
    try {
      const st = await lstat(safePath);
      if (!st.isFile()) return undefined;
      const raw = await readFile(safePath, "utf8");
      return parseCard(raw, { id, scope: "global" });
    } catch (err) {
      if (isEnoent(err)) return undefined;
      if (err instanceof Error && err.message.includes("symlink rejected")) {
        throw err;
      }
      return undefined;
    }
  }
}

/**
 * Immutable workspace-scoped project card library paired with a shared GlobalCardStore.
 */
export class CardLibrary {
  readonly #workspace: string;
  readonly #globalStore: GlobalCardStore;
  readonly #maxCards: number;
  #projectCache = new Map<string, CardDocument>();
  #libraryRevision = 1;

  constructor(options: {
    workspace: string;
    dataDir: string;
    globalStore?: GlobalCardStore;
    maxCards?: number;
  }) {
    this.#workspace = options.workspace;
    this.#globalStore = options.globalStore ?? new GlobalCardStore(options.dataDir);
    this.#maxCards = options.maxCards ?? 10_000;
  }

  get revision(): number {
    return this.#libraryRevision + this.#globalStore.revision;
  }

  async load(): Promise<void> {
    await this.#globalStore.ensureLoaded();
    const dir = await ensureSafeStorageDir(
      this.#workspace,
      projectCardsDir(this.#workspace),
    );
    this.#projectCache.clear();
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (isEnoent(err)) return;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const id = name.slice(0, -3);
      if (!isSafeId(id)) continue;
      const card = await this.#readProjectFromDisk(id);
      if (card) this.#projectCache.set(id, card);
    }
  }

  async reloadGlobal(): Promise<void> {
    await this.#globalStore.ensureLoaded();
  }

  #allCards(): CardDocument[] {
    return [...this.#projectCache.values(), ...this.#globalStore.values()];
  }

  list(filter?: {
    scope?: CardScope;
    query?: string;
    tag?: string;
    kind?: CardKind;
  }): CardSummary[] {
    const q = filter?.query?.trim().toLowerCase();
    const rows: CardSummary[] = [];
    for (const card of this.#allCards()) {
      if (filter?.scope && card.scope !== filter.scope) continue;
      if (filter?.kind && card.kind !== filter.kind) continue;
      if (filter?.tag && !card.tags.includes(filter.tag)) continue;
      if (
        q &&
        !card.title.toLowerCase().includes(q) &&
        !card.body.toLowerCase().includes(q) &&
        !card.tags.some((t) => t.toLowerCase().includes(q)) &&
        !card.id.toLowerCase().includes(q)
      ) {
        continue;
      }
      rows.push({
        id: card.id,
        scope: card.scope,
        ref: `${card.scope}:${card.id}`,
        title: card.title,
        kind: card.kind,
        tags: [...card.tags],
        updatedAt: card.updatedAt,
        excerpt: excerptOf(card.body),
      });
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(scope: CardScope, id: string): CardDocument | undefined {
    if (scope === "global") return this.#globalStore.get(id);
    const card = this.#projectCache.get(id);
    return card ? structuredClone(card) : undefined;
  }

  resolveByWikiTarget(target: string): CardDocument | undefined {
    const trimmed = target.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("project:") || trimmed.startsWith("global:")) {
      const idx = trimmed.indexOf(":");
      const scope = trimmed.slice(0, idx) as CardScope;
      const id = trimmed.slice(idx + 1);
      if (isSafeId(id)) return this.get(scope, id);
      return undefined;
    }
    if (isSafeId(trimmed)) {
      const directProject = this.get("project", trimmed);
      if (directProject) return directProject;
      const directGlobal = this.get("global", trimmed);
      if (directGlobal) return directGlobal;
    }
    const lower = trimmed.toLowerCase();
    for (const card of this.#allCards()) {
      if (card.title.toLowerCase() === lower) return structuredClone(card);
    }
    return undefined;
  }

  backlinksTo(card: CardDocument): Array<{ ref: string; title: string }> {
    const selfRef = `${card.scope}:${card.id}`;
    const targets = new Set([
      card.id.toLowerCase(),
      selfRef.toLowerCase(),
      card.title.toLowerCase(),
    ]);
    const results: Array<{ ref: string; title: string }> = [];
    for (const other of this.#allCards()) {
      const ref = `${other.scope}:${other.id}`;
      if (ref === selfRef) continue;
      const links = extractWikiLinks(other.body);
      if (links.some((l) => targets.has(l.toLowerCase()))) {
        results.push({ ref, title: other.title });
      }
    }
    return results.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  async write(input: {
    id?: string;
    scope: CardScope;
    title: string;
    body?: string;
    kind?: CardKind;
    tags?: string[];
    updatedBy?: ActorKind;
  }): Promise<CardDocument> {
    if (input.scope === "global") {
      const saved = await this.#globalStore.write({
        ...input,
        maxCards: this.#maxCards,
      });
      this.#libraryRevision += 1;
      return saved;
    }

    if (input.id && !isSafeId(input.id)) {
      throw new Error(`invalid card id: ${input.id}`);
    }
    const id = input.id ?? createId("card");
    // Re-read from disk so external edits to Markdown body are never erased by partial writes
    const onDisk = input.id ? await this.#readProjectFromDisk(id) : undefined;
    const existing = onDisk ?? this.#projectCache.get(id);
    if (!existing && this.#projectCache.size >= this.#maxCards) {
      throw new Error(`maxCards limit (${this.#maxCards}) reached`);
    }
    const now = Date.now();
    const card: CardDocument = {
      id,
      scope: "project",
      title: input.title.trim() || existing?.title || "Untitled Card",
      kind: input.kind ?? existing?.kind ?? "note",
      tags: input.tags
        ? [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))]
        : [...(existing?.tags ?? [])],
      body: input.body !== undefined ? input.body : (existing?.body ?? ""),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      updatedBy: input.updatedBy ?? existing?.updatedBy,
      extraFrontmatterLines: existing?.extraFrontmatterLines
        ? [...existing.extraFrontmatterLines]
        : undefined,
    };
    const filePath = projectCardPath(this.#workspace, card.id);
    await atomicWriteText(this.#workspace, filePath, serializeCard(card));
    this.#projectCache.set(card.id, card);
    this.#libraryRevision += 1;
    return structuredClone(card);
  }

  async delete(scope: CardScope, id: string): Promise<boolean> {
    if (scope === "global") {
      const ok = await this.#globalStore.delete(id);
      if (ok) this.#libraryRevision += 1;
      return ok;
    }
    if (!isSafeId(id) || !this.#projectCache.has(id)) return false;
    const filePath = projectCardPath(this.#workspace, id);
    const safePath = await assertSafeStoragePath(this.#workspace, filePath);
    try {
      await unlink(safePath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    this.#projectCache.delete(id);
    this.#libraryRevision += 1;
    return true;
  }

  async #readProjectFromDisk(id: string): Promise<CardDocument | undefined> {
    const filePath = projectCardPath(this.#workspace, id);
    const safePath = await assertSafeStoragePath(this.#workspace, filePath);
    try {
      const st = await lstat(safePath);
      if (!st.isFile()) return undefined;
      const raw = await readFile(safePath, "utf8");
      return parseCard(raw, { id, scope: "project" });
    } catch (err) {
      if (isEnoent(err)) return undefined;
      if (err instanceof Error && err.message.includes("symlink rejected")) {
        throw err;
      }
      return undefined;
    }
  }
}
