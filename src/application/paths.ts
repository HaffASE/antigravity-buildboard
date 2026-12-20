import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSafeId } from "../domain/ids.js";

const FORBIDDEN_ROOTS = new Set([
  "/",
  "/etc",
  "/private/etc",
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/var",
  "/private/var",
  "/dev",
  "/proc",
  "/sys",
]);

export function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function isEexist(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

/** Ensure childPath stays lexically within baseDir. */
export function assertInside(baseDir: string, childPath: string): string {
  const base = resolve(baseDir);
  const full = resolve(childPath);
  if (full !== base && !full.startsWith(`${base}${sep}`)) {
    throw new Error(`path escapes base directory: ${childPath}`);
  }
  return full;
}

/**
 * Validate EVERY existing path segment from baseRoot down to targetPath BEFORE
 * creating directories or writing files. Rejects any symlink along the chain.
 */
export async function assertSafeStoragePath(
  baseRoot: string,
  targetPath: string,
): Promise<string> {
  const realBase = await realpath(baseRoot);
  const resolvedBase = resolve(baseRoot);
  const resolvedTarget = resolve(targetPath);

  let rel: string;
  if (resolvedTarget === realBase || resolvedTarget.startsWith(`${realBase}${sep}`)) {
    rel = relative(realBase, resolvedTarget);
  } else {
    const safeLex = assertInside(resolvedBase, resolvedTarget);
    rel = relative(resolvedBase, safeLex);
  }
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`path escapes base directory: ${targetPath}`);
  }

  let cursor = realBase;
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  for (const seg of segments) {
    cursor = join(cursor, seg);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink rejected in storage path: ${cursor}`);
      }
    } catch (err) {
      if (isEnoent(err)) break;
      throw err;
    }
  }

  return assertInside(realBase, join(realBase, rel));
}

/**
 * Safely create storage directory only AFTER validating ancestry under baseRoot.
 */
export async function ensureSafeStorageDir(
  baseRoot: string,
  dirPath: string,
): Promise<string> {
  const safeDir = await assertSafeStoragePath(baseRoot, dirPath);
  await mkdir(safeDir, { recursive: true });
  return assertSafeStoragePath(baseRoot, safeDir);
}

/**
 * Bounded regular-file UTF-8 read: validates ancestry against symlinks,
 * ensures target is a regular file, and enforces maxBytes BEFORE reading.
 */
export async function readBoundedTextFile(
  baseRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; bytes: number; mtimeMs: number; safePath: string }> {
  const safePath = await assertSafeStoragePath(baseRoot, filePath);
  const st = await lstat(safePath);
  if (st.isSymbolicLink()) {
    throw new Error(`symlink rejected in storage path: ${safePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`storage target is not a regular file: ${safePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(
      `file exceeds size limit (${st.size} bytes; max ${maxBytes} bytes): ${safePath}`,
    );
  }
  const buf = await readFile(safePath);
  if (buf.byteLength > maxBytes) {
    throw new Error(
      `file exceeds size limit (${buf.byteLength} bytes; max ${maxBytes} bytes): ${safePath}`,
    );
  }
  const content = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  return {
    content,
    bytes: buf.byteLength,
    mtimeMs: st.mtimeMs,
    safePath,
  };
}

/**
 * Atomic exclusive write: validates ancestry against baseRoot BEFORE mkdir,
 * creates a unique temporary file with O_CREAT|O_EXCL, fsyncs, then renames.
 */
export async function atomicWriteText(
  baseRoot: string,
  filePath: string,
  content: string,
): Promise<void> {
  await assertSafeStoragePath(baseRoot, filePath);
  await ensureSafeStorageDir(baseRoot, dirname(filePath));
  const safePath = await assertSafeStoragePath(baseRoot, filePath);
  const tmpPath = `${safePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, safePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Exclusive file creation (O_CREAT | O_EXCL): atomically creates a new file only
 * if it does not already exist, throwing EEXIST otherwise.
 */
export async function exclusiveCreateText(
  baseRoot: string,
  filePath: string,
  content: string,
): Promise<void> {
  await assertSafeStoragePath(baseRoot, filePath);
  await ensureSafeStorageDir(baseRoot, dirname(filePath));
  const safePath = await assertSafeStoragePath(baseRoot, filePath);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(safePath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(safePath).catch(() => {});
    }
    throw err;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Interprocess advisory file lock using atomic O_CREAT|O_EXCL lockfiles.
 * - NEVER steals a lock held by a live PID (eliminates live-writer expiry races).
 * - Serializes dead-PID / corrupt-lock reclamation via an atomic `.reclaim` guard
 *   so competing reclaimers cannot unlink a successor's lock.
 */
export async function withFileLock<T>(
  baseRoot: string,
  lockPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; corruptGraceMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const corruptGraceMs = options.corruptGraceMs ?? 2_000;
  await assertSafeStoragePath(baseRoot, lockPath);
  await ensureSafeStorageDir(baseRoot, dirname(lockPath));
  const safeLock = await assertSafeStoragePath(baseRoot, lockPath);
  const reclaimGuard = `${safeLock}.reclaim`;

  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  const tryReclaimDeadLock = async (): Promise<void> => {
    let guardHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      guardHandle = await open(reclaimGuard, "wx", 0o600);
      await guardHandle.writeFile(String(process.pid), "utf8");
      await guardHandle.close();
      guardHandle = undefined;
    } catch {
      if (guardHandle) await guardHandle.close().catch(() => {});
      // Reclaim guard held by another reclaimer (or stale from dead pid)
      try {
        const gst = await lstat(reclaimGuard);
        if (Date.now() - gst.mtimeMs > corruptGraceMs) {
          const gpid = Number((await readFile(reclaimGuard, "utf8")).trim());
          if (!isPidAlive(gpid)) await unlink(reclaimGuard).catch(() => {});
        }
      } catch {
        // ignore
      }
      return;
    }

    try {
      const st = await lstat(safeLock);
      const ageMs = Date.now() - st.mtimeMs;
      let parsedPid: number | undefined;
      try {
        const raw = await readFile(safeLock, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number") parsedPid = parsed.pid;
      } catch {
        // Lock file may be mid-write or corrupted; only reclaim after corruptGraceMs
      }

      if (parsedPid !== undefined) {
        if (!isPidAlive(parsedPid)) {
          await unlink(safeLock).catch(() => {});
        }
        // Live PID: NEVER steal lock regardless of age!
      } else if (ageMs > corruptGraceMs) {
        await unlink(safeLock).catch(() => {});
      }
    } catch {
      // Lock disappeared naturally
    } finally {
      await unlink(reclaimGuard).catch(() => {});
    }
  };

  while (!acquired) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(safeLock, "wx", 0o600);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      acquired = true;
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (!isEexist(err)) throw err;

      await tryReclaimDeadLock();

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for interprocess lock: ${safeLock}`);
      }
      await sleep(15 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await readFile(safeLock, "utf8");
      const parsed = JSON.parse(raw) as { token?: string };
      if (parsed.token === token) {
        await unlink(safeLock).catch(() => {});
      }
    } catch {
      // already removed
    }
  }
}

export function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("workspace path cannot be empty");
  const withoutScheme = trimmed.startsWith("file://")
    ? decodeURIComponent(new URL(trimmed).pathname)
    : trimmed;
  if (!isAbsolute(withoutScheme)) {
    throw new Error(`workspace must be an absolute path: ${raw}`);
  }
  return resolve(withoutScheme);
}

/**
 * Canonicalize an existing workspace directory (or create only the dedicated
 * fallback workspace under dataDir). Rejects non-directories and OS system roots.
 */
export async function resolveExistingWorkspace(
  raw: string,
  dataDir: string,
): Promise<string> {
  const normalized = normalizeWorkspacePath(raw);
  const fallback = resolve(fallbackWorkspaceDir(dataDir));
  if (normalized === fallback) {
    await mkdir(fallback, { recursive: true });
    return realpath(fallback);
  }
  let st;
  try {
    st = await lstat(normalized);
  } catch (err) {
    if (isEnoent(err)) {
      throw new Error(`workspace directory does not exist: ${normalized}`);
    }
    throw err;
  }
  const canonical = await realpath(normalized);
  const realSt = st.isSymbolicLink() ? await lstat(canonical) : st;
  if (!realSt.isDirectory()) {
    throw new Error(`workspace path is not a directory: ${normalized}`);
  }
  if (FORBIDDEN_ROOTS.has(canonical)) {
    throw new Error(`refusing to use system root as workspace: ${canonical}`);
  }
  return canonical;
}

/** Canonicalize board slugs to lowercase safe IDs to prevent case-insensitive FS aliases of "main". */
export function canonicalDiagramSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!isSafeId(slug)) {
    throw new Error(`invalid board slug: "${raw}"`);
  }
  return slug;
}

export function projectRootDir(workspace: string): string {
  return join(workspace, ".buildboard");
}

export function projectDiagramsDir(workspace: string): string {
  return join(projectRootDir(workspace), "diagrams");
}

export function projectDiagramPath(workspace: string, rawSlug: string): string {
  const slug = canonicalDiagramSlug(rawSlug);
  const dir = projectDiagramsDir(workspace);
  return assertInside(dir, join(dir, `${slug}.drawio`));
}

export function projectDiagramLockPath(workspace: string, rawSlug: string): string {
  const slug = canonicalDiagramSlug(rawSlug);
  const dir = projectDiagramsDir(workspace);
  return assertInside(dir, join(dir, `.${slug}.lock`));
}

/** Legacy read-only paths used strictly for idempotent one-time migration. */
export function legacyDrawioDir(workspace: string): string {
  return join(projectRootDir(workspace), "drawio");
}

export function legacyBoardsDir(workspace: string): string {
  return join(projectRootDir(workspace), "boards");
}

export function projectCardsDir(workspace: string): string {
  return join(projectRootDir(workspace), "cards");
}

export function projectCardPath(workspace: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`invalid card id: ${id}`);
  const dir = projectCardsDir(workspace);
  return assertInside(dir, join(dir, `${id}.md`));
}

export function projectRunsPath(workspace: string): string {
  return join(projectRootDir(workspace), "runs.json");
}

export function projectRunsLockPath(workspace: string): string {
  return join(projectRootDir(workspace), ".runs.lock");
}

export function globalCardsDir(dataDir: string): string {
  return join(dataDir, "cards");
}

export function globalCardPath(dataDir: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`invalid card id: ${id}`);
  const dir = globalCardsDir(dataDir);
  return assertInside(dir, join(dir, `${id}.md`));
}

export function fallbackWorkspaceDir(dataDir: string): string {
  return join(dataDir, "workspace");
}

export function workspaceStatePath(dataDir: string): string {
  return join(dataDir, "state.json");
}
