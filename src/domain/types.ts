import type { CardScope } from "./ids.js";

export type CardKind = "note" | "research" | "task";
export type ActorKind = "agent" | "user";
export type RunKind = "research" | "implement" | "canvas";
export type RunStatus =
  | "draft"
  | "queued"
  | "running"
  | "needsInput"
  | "review"
  | "done"
  | "failed"
  | "cancelled";

export type DiagramColorName =
  | "default"
  | "blue"
  | "emerald"
  | "amber"
  | "violet"
  | "rose"
  | "slate";

export type DiagramNodeShape = "box" | "db" | "cloud" | "decision" | "note";

export type DrawioCellKind = "root" | "layer" | "vertex" | "edge";

export type DrawioPresentation =
  | "swimlane"
  | "group"
  | "box"
  | "db"
  | "cloud"
  | "decision"
  | "note"
  | "text"
  | "other";

export interface DrawioGeometry {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  relative?: boolean;
  hasPoints?: boolean;
  hasSourcePoint?: boolean;
  hasTargetPoint?: boolean;
}

export interface DrawioCellSummary {
  id: string;
  kind: DrawioCellKind;
  presentation: DrawioPresentation;
  label: string;
  parent?: string;
  source?: string;
  target?: string;
  cardRef?: string;
  link?: string;
  geometry?: DrawioGeometry;
  wrapperTag?: string;
}

export interface DrawioPageInfo {
  id: string;
  name: string;
  compressed: boolean;
  cellCount: number;
  vertexCount: number;
  edgeCount: number;
  layerCount: number;
  linkedCardRefs: string[];
}

export interface DrawioBoardSummary {
  slug: string;
  title: string;
  filePath: string;
  etag: string;
  updatedAt: number;
  bytes: number;
  pageCount: number;
  cellCount: number;
  edgeCount: number;
  compressed?: boolean;
  corrupt?: boolean;
}

export interface DrawioBoardDocument {
  slug: string;
  title: string;
  filePath: string;
  etag: string;
  updatedAt: number;
  bytes: number;
  xml: string;
  pages: DrawioPageInfo[];
  compressed?: boolean;
  corrupt?: boolean;
  corruptError?: string;
}

export interface DrawioValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  pageId?: string;
  cellId?: string;
}

export interface DrawioValidationResult {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  errors: DrawioValidationIssue[];
  warnings: DrawioValidationIssue[];
  pages: DrawioPageInfo[];
  truncatedDiagnostics?: boolean;
}

export interface CardRunState {
  id: string;
  kind: RunKind;
  status: RunStatus;
  brief: string;
  summary?: string;
  error?: string;
  updatedAt: number;
}

export interface CardDocument {
  id: string;
  scope: CardScope;
  title: string;
  kind: CardKind;
  tags: string[];
  body: string;
  createdAt: number;
  updatedAt: number;
  updatedBy?: ActorKind;
  run?: CardRunState;
  /** Verbatim raw YAML frontmatter lines for unknown/nested fields. */
  extraFrontmatterLines?: string[];
}

export interface CardSummary {
  id: string;
  scope: CardScope;
  ref: string;
  title: string;
  kind: CardKind;
  tags: string[];
  updatedAt: number;
  excerpt: string;
  runStatus?: RunStatus;
}

export interface RunRecord extends CardRunState {
  boardSlug: string;
  pageId?: string;
  boardEtag?: string;
  cardRefs: string[];
}

export function excerptOf(body: string, maxLen = 180): string {
  const clean = body
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function extractWikiLinks(body: string): string[] {
  const links = new Set<string>();
  const re = /\[\[([^\[\]|]+)(?:\|[^\[\]]+)?\]\]/g;
  for (const match of body.matchAll(re)) {
    const target = match[1]?.trim();
    if (target) links.add(target);
  }
  return [...links];
}
