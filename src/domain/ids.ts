import { randomBytes } from "node:crypto";

export type CardScope = "project" | "global";

export function createId(prefix = "id"): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function slugify(input: string, fallback = "board"): string {
  const slug = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || fallback;
}

/** Validate a safe single-segment identifier (no path traversal). */
export function isSafeId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) &&
    !value.includes("..")
  );
}

export function parseCardRef(
  ref: string,
): { scope: CardScope; id: string } | undefined {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const scope = trimmed.slice(0, colonIdx);
    const id = trimmed.slice(colonIdx + 1);
    if ((scope === "project" || scope === "global") && isSafeId(id)) {
      return { scope, id };
    }
    return undefined;
  }
  if (!isSafeId(trimmed)) return undefined;
  return { scope: "project", id: trimmed };
}
