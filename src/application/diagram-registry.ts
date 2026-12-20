import { createHash } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { validateDrawioXml } from "../domain/drawio-validate.js";
import {
  convertLegacyBoardToDrawioXml,
  insertCardCell,
  makeEmptyDrawioXml,
  parseDrawioDocument,
  patchDrawioXml,
  type DrawioPatchInput,
} from "../domain/drawio-xml.js";
import { slugify } from "../domain/ids.js";
import type {
  CardKind,
  DrawioBoardDocument,
  DrawioBoardSummary,
  DrawioPageInfo,
} from "../domain/types.js";
import { MAX_XML_BYTES, XmlParseError } from "../domain/xml-parser.js";
import {
  assertSafeStoragePath,
  atomicWriteText,
  canonicalDiagramSlug,
  ensureSafeStorageDir,
  exclusiveCreateText,
  isEexist,
  isEnoent,
  legacyBoardsDir,
  legacyDrawioDir,
  projectDiagramLockPath,
  projectDiagramPath,
  projectDiagramsDir,
  readBoundedTextFile,
  withFileLock,
} from "./paths.js";

export function etagOfXml(xml: string): string {
  return createHash("sha256").update(xml, "utf8").digest("hex").slice(0, 16);
}

export class EtagConflictError extends Error {
  readonly slug: string;
  readonly expectedEtag: string;
  readonly currentEtag: string;
  readonly bytes: number;

  constructor(input: {
    slug: string;
    expectedEtag: string;
    currentEtag: string;
    bytes: number;
  }) {
    super(
      `etag conflict on board "${input.slug}": expected ${input.expectedEtag}, current is ${input.currentEtag}`,
    );
    this.name = "EtagConflictError";
    this.slug = input.slug;
    this.expectedEtag = input.expectedEtag;
    this.currentEtag = input.currentEtag;
    this.bytes = input.bytes;
  }
}

function titleFromSlug(slug: string): string {
  if (slug === "main") return "Main";
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function summarizeParsedXml(
  slug: string,
  filePath: string,
  xml: string,
  bytes: number,
  updatedAt: number,
): DrawioBoardDocument {
  const etag = etagOfXml(xml);
  try {
    const parsed = parseDrawioDocument(xml);
    const pages: DrawioPageInfo[] = parsed.pages.map((p) => p.info);
    const firstTitle = pages[0]?.name;
    const title =
      slug === "main"
        ? "Main"
        : firstTitle && firstTitle !== "Page-1" && firstTitle !== "Architecture"
          ? firstTitle
          : titleFromSlug(slug);
    const compressed = pages.some((p) => p.compressed);
    return {
      slug,
      title,
      filePath,
      etag,
      updatedAt,
      bytes,
      xml,
      pages,
      compressed: compressed || undefined,
    };
  } catch (err) {
    return {
      slug,
      title: titleFromSlug(slug),
      filePath,
      etag,
      updatedAt,
      bytes,
      xml,
      pages: [],
      corrupt: true,
      corruptError: err instanceof Error ? err.message : String(err),
    };
  }
}

function toBoardSummary(doc: DrawioBoardDocument): DrawioBoardSummary {
  let cellCount = 0;
  let edgeCount = 0;
  for (const p of doc.pages) {
    cellCount += p.vertexCount;
    edgeCount += p.edgeCount;
  }
  return {
    slug: doc.slug,
    title: doc.title,
    filePath: doc.filePath,
    etag: doc.etag,
    updatedAt: doc.updatedAt,
    bytes: doc.bytes,
    pageCount: doc.pages.length,
    cellCount,
    edgeCount,
    compressed: doc.compressed,
    corrupt: doc.corrupt,
  };
}

/**
 * Draw.io-first board registry storing uncompressed `.drawio` files in
 * `<workspace>/.buildboard/diagrams/<slug>.drawio`.
 *
 * Concurrency & safety guarantees:
 * - Interprocess advisory file locks across read -> compare expectedEtag -> patch -> validate -> atomicWriteText.
 * - Mandatory `expectedEtag` on existing-document mutations and deletions.
 * - Exclusive creation (`O_CREAT | O_EXCL`) for new boards.
 * - Canonical lowercase slug check protecting `main` on case-insensitive filesystems.
 * - Preserves corrupt `.drawio` files on disk without ever overwriting them automatically.
 * - Idempotent one-time migration from legacy `.buildboard/drawio/` or `.buildboard/boards/main.board.json`.
 */
export class DiagramRegistry {
  readonly #workspace: string;
  #corruptSlugs = new Set<string>();
  #migrated = false;

  constructor(workspace: string) {
    this.#workspace = workspace;
  }

  get corruptSlugs(): string[] {
    return [...this.#corruptSlugs];
  }

  /**
   * Idempotent migration: only runs if `.buildboard/diagrams/main.drawio` does not
   * yet exist. Never overwrites existing diagrams and never modifies legacy sources.
   */
  async migrateLegacyIfNeeded(): Promise<{ migratedSlugs: string[] }> {
    const migratedSlugs: string[] = [];
    if (this.#migrated) return { migratedSlugs };
    this.#migrated = true;

    const mainPath = projectDiagramPath(this.#workspace, "main");
    let mainExists = false;
    try {
      await readBoundedTextFile(this.#workspace, mainPath, MAX_XML_BYTES);
      mainExists = true;
    } catch (err) {
      if (!isEnoent(err)) {
        // Corrupt or unreadable existing main.drawio — preserve it untouched
        mainExists = true;
      }
    }
    if (mainExists) return { migratedSlugs };

    // 1. Copy legacy `.buildboard/drawio/*.drawio` byte-for-byte via exclusive create
    const oldDrawio = legacyDrawioDir(this.#workspace);
    try {
      const safeOld = await assertSafeStoragePath(this.#workspace, oldDrawio);
      const entries = await readdir(safeOld, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".drawio")) continue;
        const rawSlug = entry.name.slice(0, -".drawio".length);
        let slug: string;
        try {
          slug = canonicalDiagramSlug(rawSlug);
        } catch {
          continue;
        }
        try {
          const read = await readBoundedTextFile(
            this.#workspace,
            join(safeOld, entry.name),
            MAX_XML_BYTES,
          );
          const target = projectDiagramPath(this.#workspace, slug);
          await exclusiveCreateText(this.#workspace, target, read.content);
          migratedSlugs.push(slug);
          if (slug === "main") mainExists = true;
        } catch (copyErr) {
          if (isEexist(copyErr)) continue;
          // Ignore invalid/oversized legacy files cleanly
        }
      }
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }

    // 2. Also convert legacy `.buildboard/boards/main.board.json` preserving cardRefs
    //    (into `main.drawio` if not created yet, or `legacy-cards-main.drawio` if `main` came from legacy drawio)
    const oldBoardMain = join(legacyBoardsDir(this.#workspace), "main.board.json");
    try {
      const read = await readBoundedTextFile(
        this.#workspace,
        oldBoardMain,
        MAX_XML_BYTES,
      );
      const parsed = JSON.parse(read.content) as unknown;
      const convertedXml = convertLegacyBoardToDrawioXml(parsed);
      const targetSlug = mainExists ? "legacy-cards-main" : "main";
      const targetPath = projectDiagramPath(this.#workspace, targetSlug);
      await exclusiveCreateText(this.#workspace, targetPath, convertedXml);
      migratedSlugs.push(targetSlug);
    } catch (err) {
      if (!isEnoent(err) && !isEexist(err)) {
        // Keep legacy intact; ensureMainBoard will handle empty main
      }
    }

    return { migratedSlugs };
  }

  async ensureMainBoard(): Promise<DrawioBoardDocument> {
    await this.migrateLegacyIfNeeded();
    const lockPath = projectDiagramLockPath(this.#workspace, "main");
    return withFileLock(this.#workspace, lockPath, async () => {
      const existing = await this.get("main");
      if (existing) return existing;
      const xml = makeEmptyDrawioXml("Main");
      const filePath = projectDiagramPath(this.#workspace, "main");
      try {
        await exclusiveCreateText(this.#workspace, filePath, xml);
      } catch (err) {
        if (!isEexist(err)) throw err;
      }
      const fresh = await this.get("main");
      if (!fresh) throw new Error("Failed to initialize main.drawio");
      return fresh;
    });
  }

  async get(rawSlug: string): Promise<DrawioBoardDocument | undefined> {
    const slug = canonicalDiagramSlug(rawSlug);
    const filePath = projectDiagramPath(this.#workspace, slug);
    try {
      const read = await readBoundedTextFile(
        this.#workspace,
        filePath,
        MAX_XML_BYTES,
      );
      const doc = summarizeParsedXml(
        slug,
        read.safePath,
        read.content,
        read.bytes,
        Math.round(read.mtimeMs),
      );
      if (doc.corrupt) this.#corruptSlugs.add(slug);
      else this.#corruptSlugs.delete(slug);
      return doc;
    } catch (err) {
      if (isEnoent(err)) return undefined;
      throw err;
    }
  }

  async list(): Promise<DrawioBoardSummary[]> {
    const dir = projectDiagramsDir(this.#workspace);
    let entries;
    try {
      const safeDir = await assertSafeStoragePath(this.#workspace, dir);
      entries = await readdir(safeDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }

    const seen = new Set<string>();
    const results: DrawioBoardSummary[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".drawio")) continue;
      const rawSlug = entry.name.slice(0, -".drawio".length);
      let slug: string;
      try {
        slug = canonicalDiagramSlug(rawSlug);
      } catch {
        continue;
      }
      if (seen.has(slug)) continue;
      seen.add(slug);

      try {
        const doc = await this.get(slug);
        if (doc) results.push(toBoardSummary(doc));
      } catch (err) {
        // Oversized or unreadable file: surface as corrupt summary rather than crashing list()
        this.#corruptSlugs.add(slug);
        results.push({
          slug,
          title: titleFromSlug(slug),
          filePath: projectDiagramPath(this.#workspace, slug),
          etag: "",
          updatedAt: 0,
          bytes: 0,
          pageCount: 0,
          cellCount: 0,
          edgeCount: 0,
          corrupt: true,
        });
      }
    }

    return results.sort((a, b) => {
      if (a.slug === "main") return -1;
      if (b.slug === "main") return 1;
      return a.slug.localeCompare(b.slug);
    });
  }

  async create(input: {
    title: string;
    slug?: string;
    xml?: string;
  }): Promise<DrawioBoardDocument> {
    const title = input.title.trim() || "Untitled Board";
    const baseSlug = canonicalDiagramSlug(input.slug?.trim() || slugify(title));
    const xml = input.xml ?? makeEmptyDrawioXml(title);
    this.#assertValidWritableXml(xml);

    await ensureSafeStorageDir(this.#workspace, projectDiagramsDir(this.#workspace));

    // If caller supplied explicit slug, fail if it already exists; otherwise auto-disambiguate
    let candidate = baseSlug;
    for (let attempt = 0; attempt < 20; attempt++) {
      const lockPath = projectDiagramLockPath(this.#workspace, candidate);
      try {
        return await withFileLock(this.#workspace, lockPath, async () => {
          const target = projectDiagramPath(this.#workspace, candidate);
          await exclusiveCreateText(this.#workspace, target, xml);
          const created = await this.get(candidate);
          if (!created) throw new Error(`Failed to read newly created board "${candidate}"`);
          return created;
        });
      } catch (err) {
        if (isEexist(err)) {
          if (input.slug?.trim()) {
            throw new Error(`Board "${candidate}" already exists`);
          }
          candidate = canonicalDiagramSlug(`${baseSlug}-${attempt + 2}`);
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Could not allocate a unique board slug for "${title}"`);
  }

  /**
   * Save full Draw.io XML with mandatory `expectedEtag` CAS under an interprocess lock.
   * Preserves valid Draw.io XML verbatim without lossy re-serialization.
   */
  async saveXml(
    rawSlug: string,
    xml: string,
    options: { expectedEtag: string },
  ): Promise<DrawioBoardDocument> {
    const slug = canonicalDiagramSlug(rawSlug);
    const expectedEtag = options.expectedEtag?.trim();
    if (!expectedEtag) {
      throw new Error(`expectedEtag is required when saving board "${slug}"`);
    }
    this.#assertValidWritableXml(xml);

    const lockPath = projectDiagramLockPath(this.#workspace, slug);
    return withFileLock(this.#workspace, lockPath, async () => {
      const current = await this.get(slug);
      if (!current) {
        throw new Error(`Board not found: "${slug}"`);
      }
      if (current.etag !== expectedEtag) {
        throw new EtagConflictError({
          slug,
          expectedEtag,
          currentEtag: current.etag,
          bytes: current.bytes,
        });
      }
      if (current.xml === xml) {
        return current;
      }
      const filePath = projectDiagramPath(this.#workspace, slug);
      await atomicWriteText(this.#workspace, filePath, xml);
      const saved = await this.get(slug);
      if (!saved) throw new Error(`Failed to reload saved board "${slug}"`);
      return saved;
    });
  }

  /**
   * Apply a structured surgical patch to a `.drawio` board under interprocess lock
   * with mandatory `expectedEtag` CAS.
   */
  async patch(
    rawSlug: string,
    patch: DrawioPatchInput,
    options: { expectedEtag: string },
  ): Promise<{
    board: DrawioBoardDocument;
    pageId: string;
    upsertedIds: string[];
    removedIds: string[];
  }> {
    const slug = canonicalDiagramSlug(rawSlug);
    const expectedEtag = options.expectedEtag?.trim();
    if (!expectedEtag) {
      throw new Error(`expectedEtag is required when patching board "${slug}"`);
    }

    const lockPath = projectDiagramLockPath(this.#workspace, slug);
    return withFileLock(this.#workspace, lockPath, async () => {
      const current = await this.get(slug);
      if (!current) throw new Error(`Board not found: "${slug}"`);
      if (current.corrupt) {
        throw new Error(
          `Board "${slug}" contains corrupt XML (${current.corruptError}); repair or replace via board_write_xml with expectedEtag="${current.etag}".`,
        );
      }
      if (current.etag !== expectedEtag) {
        throw new EtagConflictError({
          slug,
          expectedEtag,
          currentEtag: current.etag,
          bytes: current.bytes,
        });
      }

      const result = patchDrawioXml(current.xml, patch);
      this.#assertValidWritableXml(result.xml);
      const filePath = projectDiagramPath(this.#workspace, slug);
      await atomicWriteText(this.#workspace, filePath, result.xml);
      const saved = await this.get(slug);
      if (!saved) throw new Error(`Failed to reload patched board "${slug}"`);
      return {
        board: saved,
        pageId: result.pageId,
        upsertedIds: result.upsertedIds,
        removedIds: result.removedIds,
      };
    });
  }

  /**
   * Insert a linked Markdown card box (`<object cardRef="...">`) into a `.drawio`
   * board under interprocess lock with mandatory `expectedEtag` CAS.
   */
  async insertCard(
    rawSlug: string,
    input: {
      pageId?: string;
      cardRef: string;
      title: string;
      excerpt?: string;
      kind?: CardKind;
      cellId: string;
      expectedEtag: string;
    },
  ): Promise<{ board: DrawioBoardDocument; pageId: string; cellId: string }> {
    const slug = canonicalDiagramSlug(rawSlug);
    const expectedEtag = input.expectedEtag?.trim();
    if (!expectedEtag) {
      throw new Error(`expectedEtag is required when inserting card onto "${slug}"`);
    }

    const lockPath = projectDiagramLockPath(this.#workspace, slug);
    return withFileLock(this.#workspace, lockPath, async () => {
      const current = await this.get(slug);
      if (!current) throw new Error(`Board not found: "${slug}"`);
      if (current.corrupt) {
        throw new Error(
          `Board "${slug}" contains corrupt XML (${current.corruptError}); repair before inserting cards.`,
        );
      }
      if (current.etag !== expectedEtag) {
        throw new EtagConflictError({
          slug,
          expectedEtag,
          currentEtag: current.etag,
          bytes: current.bytes,
        });
      }

      const res = insertCardCell(current.xml, {
        pageId: input.pageId,
        cardRef: input.cardRef,
        title: input.title,
        excerpt: input.excerpt,
        kind: input.kind,
        cellId: input.cellId,
      });
      this.#assertValidWritableXml(res.xml);
      const filePath = projectDiagramPath(this.#workspace, slug);
      await atomicWriteText(this.#workspace, filePath, res.xml);
      const saved = await this.get(slug);
      if (!saved) throw new Error(`Failed to reload board "${slug}"`);
      return { board: saved, pageId: res.pageId, cellId: res.cellId };
    });
  }

  /**
   * Delete a non-main board under interprocess lock with mandatory `expectedEtag` CAS.
   */
  async delete(
    rawSlug: string,
    options: { expectedEtag: string },
  ): Promise<boolean> {
    const slug = canonicalDiagramSlug(rawSlug);
    if (slug === "main") {
      throw new Error('Cannot delete the primary "main" board');
    }
    const expectedEtag = options.expectedEtag?.trim();
    if (!expectedEtag) {
      throw new Error(`expectedEtag is required when deleting board "${slug}"`);
    }

    const lockPath = projectDiagramLockPath(this.#workspace, slug);
    return withFileLock(this.#workspace, lockPath, async () => {
      const current = await this.get(slug);
      if (!current) return false;
      if (current.etag !== expectedEtag) {
        throw new EtagConflictError({
          slug,
          expectedEtag,
          currentEtag: current.etag,
          bytes: current.bytes,
        });
      }
      const safePath = await assertSafeStoragePath(
        this.#workspace,
        projectDiagramPath(this.#workspace, slug),
      );
      await unlink(safePath);
      this.#corruptSlugs.delete(slug);
      return true;
    });
  }

  #assertValidWritableXml(xml: string): void {
    const bytes = Buffer.byteLength(xml, "utf8");
    if (bytes === 0) {
      throw new XmlParseError("XML_MALFORMED", "Draw.io XML cannot be empty");
    }
    if (bytes > MAX_XML_BYTES) {
      throw new XmlParseError(
        "XML_TOO_LARGE",
        `Draw.io XML is ${bytes} bytes (limit: ${MAX_XML_BYTES} bytes)`,
      );
    }
    // Enforce full XML + Draw.io graph structural validity BEFORE committing to disk
    const val = validateDrawioXml(xml, { recipe: "none" });
    if (!val.ok) {
      const first = val.errors[0];
      throw new XmlParseError(
        "XML_MALFORMED",
        `Invalid Draw.io XML [${first?.code ?? "XML_MALFORMED"}]: ${first?.message ?? "structural error"}`,
      );
    }
  }
}
