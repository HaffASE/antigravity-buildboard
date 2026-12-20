import type { CardScope } from "../domain/ids.js";
import type {
  ActorKind,
  CardDocument,
  CardKind,
} from "../domain/types.js";

const KNOWN_KEYS = new Set([
  "id",
  "title",
  "kind",
  "tags",
  "createdAt",
  "updatedAt",
  "updatedBy",
]);

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function serializeCard(card: CardDocument): string {
  const lines: string[] = [
    "---",
    `id: ${yamlQuote(card.id)}`,
    `title: ${yamlQuote(card.title)}`,
    `kind: ${card.kind}`,
    `tags: [${card.tags.map(yamlQuote).join(", ")}]`,
    `createdAt: ${card.createdAt}`,
    `updatedAt: ${card.updatedAt}`,
  ];
  if (card.updatedBy) {
    lines.push(`updatedBy: ${card.updatedBy}`);
  }
  if (card.extraFrontmatterLines && card.extraFrontmatterLines.length > 0) {
    lines.push(...card.extraFrontmatterLines);
  }
  lines.push("---", "");
  const body = card.body.replace(/\r\n/g, "\n");
  return `${lines.join("\n")}${body}${body.endsWith("\n") || body.length === 0 ? "" : "\n"}`;
}

/**
 * Lossless YAML frontmatter parser:
 * - Parses known Buildboard scalar/array fields.
 * - Preserves ALL unknown top-level keys AND their nested/multiline blocks verbatim
 *   in `extraFrontmatterLines` so user YAML metadata is never flattened or lost.
 * - Always derives `card.id` from the filename (`identity.id`), never frontmatter.
 */
export function parseCard(
  raw: string,
  identity: { id: string; scope: CardScope },
): CardDocument {
  const normalized = raw.replace(/\r\n/g, "\n");
  const meta: Record<string, string> = {};
  const extraFrontmatterLines: string[] = [];
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    const endEof =
      endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
    const fenceEnd = endIdx !== -1 ? endIdx : endEof;
    if (fenceEnd !== -1) {
      const header = normalized.slice(4, fenceEnd);
      body = endIdx !== -1 ? normalized.slice(endIdx + 5) : "";
      if (body.startsWith("\n")) body = body.slice(1);

      const rawLines = header.split("\n");
      let capturingUnknownBlock = false;
      let capturingTagList = false;
      const blockTags: string[] = [];
      for (const line of rawLines) {
        const isTopLevelKey = /^[a-zA-Z0-9_-]+\s*:/.test(line);
        if (isTopLevelKey) {
          const colon = line.indexOf(":");
          const key = line.slice(0, colon).trim();
          const val = line.slice(colon + 1).trim();
          if (KNOWN_KEYS.has(key)) {
            meta[key] = val;
            capturingUnknownBlock = false;
            capturingTagList = key === "tags" && val.length === 0;
          } else {
            extraFrontmatterLines.push(line);
            capturingUnknownBlock = true;
            capturingTagList = false;
          }
        } else if (capturingTagList && /^\s+-\s+/.test(line)) {
          const item = unquote(line.replace(/^\s+-\s+/, "").trim());
          if (item) blockTags.push(item);
        } else if (capturingUnknownBlock || line.trim().startsWith("#")) {
          // Preserve nested/indented lines, multiline YAML scalars, list items, and comments verbatim
          extraFrontmatterLines.push(line);
        }
      }
      if (blockTags.length > 0) {
        meta["tags"] = JSON.stringify(blockTags);
      }
    }
  }

  const now = Date.now();
  const id = identity.id;
  const title = meta["title"] ? unquote(meta["title"]) : identity.id;
  const rawKind = meta["kind"] ? unquote(meta["kind"]) : "note";
  const kind: CardKind =
    rawKind === "research" || rawKind === "task" ? rawKind : "note";

  let tags: string[] = [];
  if (meta["tags"]) {
    const rawTags = meta["tags"].trim();
    if (rawTags.startsWith("[") && rawTags.endsWith("]")) {
      try {
        const parsed = JSON.parse(rawTags) as unknown;
        if (Array.isArray(parsed)) {
          tags = parsed.map((t) => String(t).trim()).filter(Boolean);
        }
      } catch {
        tags = rawTags
          .slice(1, -1)
          .split(",")
          .map((t) => unquote(t).trim())
          .filter(Boolean);
      }
    }
  }

  const createdAt = Number(meta["createdAt"]) || now;
  const updatedAt = Number(meta["updatedAt"]) || createdAt;
  const rawUpdatedBy = meta["updatedBy"] ? unquote(meta["updatedBy"]) : undefined;
  const updatedBy: ActorKind | undefined =
    rawUpdatedBy === "agent" || rawUpdatedBy === "user"
      ? rawUpdatedBy
      : undefined;

  return {
    id,
    scope: identity.scope,
    title,
    kind,
    tags,
    body,
    createdAt,
    updatedAt,
    updatedBy,
    extraFrontmatterLines:
      extraFrontmatterLines.length > 0 ? extraFrontmatterLines : undefined,
  };
}
