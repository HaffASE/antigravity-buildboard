import type {
  CardKind,
  DiagramColorName,
  DiagramNodeShape,
  DrawioCellKind,
  DrawioCellSummary,
  DrawioGeometry,
  DrawioPageInfo,
  DrawioPresentation,
} from "./types.js";
import {
  applySourceSpans,
  encodeXmlAttr,
  parseXml,
  stripHtmlToText,
  XmlParseError,
  type SourceSpanEdit,
  type XmlElement,
} from "./xml-parser.js";

export const MAX_CELLS_PER_PAGE = 5_000;
export const MAX_PATCH_OPS = 250;

export interface ParsedDrawioCell {
  id: string;
  kind: DrawioCellKind;
  presentation: DrawioPresentation;
  label: string;
  rawLabel: string;
  parent?: string;
  source?: string;
  target?: string;
  style: string;
  cardRef?: string;
  link?: string;
  geometry?: DrawioGeometry;
  wrapperTag?: string;
  /** Outer XML element in <root> (wrapper if wrapped, else <mxCell>). */
  outerEl: XmlElement;
  /** The underlying <mxCell> element. */
  cellEl: XmlElement;
  /** Optional <mxGeometry> child of <mxCell>. */
  geometryEl?: XmlElement;
}

export interface ParsedDrawioPage {
  id: string;
  name: string;
  compressed: boolean;
  diagramEl: XmlElement;
  modelEl?: XmlElement;
  rootEl?: XmlElement;
  rootCellId?: string;
  defaultLayerId?: string;
  layerIds: string[];
  cells: ParsedDrawioCell[];
  cellsById: Map<string, ParsedDrawioCell>;
  duplicateIds: string[];
  info: DrawioPageInfo;
}

export interface ParsedDrawioDocument {
  rootEl: XmlElement;
  fileCompressedAttr: boolean;
  pages: ParsedDrawioPage[];
}

export interface DrawioLayerUpsert {
  id: string;
  title?: string;
  color?: DiagramColorName;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  parent?: string;
}

export interface DrawioNodeUpsert {
  id: string;
  title?: string;
  subtitle?: string;
  shape?: DiagramNodeShape;
  color?: DiagramColorName;
  parent?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  cardRef?: string;
  link?: string;
}

export interface DrawioEdgeUpsert {
  id: string;
  source?: string;
  target?: string;
  label?: string;
  dashed?: boolean;
  color?: DiagramColorName;
  parent?: string;
}

export interface DrawioPatchInput {
  pageId?: string;
  layers?: DrawioLayerUpsert[];
  nodes?: DrawioNodeUpsert[];
  edges?: DrawioEdgeUpsert[];
  removeIds?: string[];
  cascade?: boolean;
}

interface ColorSwatch {
  layerFill: string;
  layerStroke: string;
  layerFont: string;
  nodeFill: string;
  nodeStroke: string;
  edgeStroke: string;
}

const DRAWIO_PALETTE: Record<DiagramColorName, ColorSwatch> = {
  default: {
    layerFill: "#f8fafc",
    layerStroke: "#64748b",
    layerFont: "#1e293b",
    nodeFill: "#f1f5f9",
    nodeStroke: "#475569",
    edgeStroke: "#475569",
  },
  blue: {
    layerFill: "#eff6ff",
    layerStroke: "#2563eb",
    layerFont: "#1e40af",
    nodeFill: "#dbeafe",
    nodeStroke: "#2563eb",
    edgeStroke: "#2563eb",
  },
  emerald: {
    layerFill: "#ecfdf5",
    layerStroke: "#059669",
    layerFont: "#065f46",
    nodeFill: "#d1fae5",
    nodeStroke: "#059669",
    edgeStroke: "#059669",
  },
  amber: {
    layerFill: "#fff7ed",
    layerStroke: "#ea580c",
    layerFont: "#9a3412",
    nodeFill: "#ffedd5",
    nodeStroke: "#ea580c",
    edgeStroke: "#ea580c",
  },
  violet: {
    layerFill: "#f5f3ff",
    layerStroke: "#7c3aed",
    layerFont: "#5b21b6",
    nodeFill: "#ddd6fe",
    nodeStroke: "#7c3aed",
    edgeStroke: "#7c3aed",
  },
  rose: {
    layerFill: "#fdf2f8",
    layerStroke: "#db2777",
    layerFont: "#9d174d",
    nodeFill: "#fce7f3",
    nodeStroke: "#db2777",
    edgeStroke: "#db2777",
  },
  slate: {
    layerFill: "#f1f5f9",
    layerStroke: "#475569",
    layerFont: "#1e293b",
    nodeFill: "#e2e8f0",
    nodeStroke: "#475569",
    edgeStroke: "#475569",
  },
};

function isSafeCellId(id: string): boolean {
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(id);
}

function parseStyleMap(style: string): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const part of style.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      map.set(trimmed, null);
    } else {
      map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return map;
}

function serializeStyleMap(map: Map<string, string | null>): string {
  const parts: string[] = [];
  for (const [k, v] of map.entries()) {
    parts.push(v === null ? k : `${k}=${v}`);
  }
  return parts.length > 0 ? `${parts.join(";")};` : "";
}

function inferPresentation(style: string, kind: DrawioCellKind): DrawioPresentation {
  if (kind === "root" || kind === "layer" || kind === "edge") return "other";
  const tokens = parseStyleMap(style);
  const shape = (tokens.get("shape") ?? "").toLowerCase();
  if (tokens.has("swimlane") || shape === "swimlane") return "swimlane";
  if (tokens.has("group") || shape === "group") return "group";
  if (shape.includes("cylinder") || shape.includes("datastore")) return "db";
  if (shape === "cloud") return "cloud";
  if (tokens.has("rhombus") || shape === "rhombus") return "decision";
  if (shape === "note" || shape === "note2") return "note";
  if (tokens.has("text")) return "text";
  return "box";
}

function parseOptionalNumber(val: string | undefined): number | undefined {
  if (val === undefined || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function parseGeometry(geoEl: XmlElement | undefined): DrawioGeometry | undefined {
  if (!geoEl) return undefined;
  const hasPoints = geoEl.children.some(
    (c) => c.tag === "Array" && c.attrs.as === "points" && c.children.length > 0,
  );
  const hasSourcePoint = geoEl.children.some(
    (c) => c.tag === "mxPoint" && c.attrs.as === "sourcePoint",
  );
  const hasTargetPoint = geoEl.children.some(
    (c) => c.tag === "mxPoint" && c.attrs.as === "targetPoint",
  );
  return {
    x: parseOptionalNumber(geoEl.attrs.x),
    y: parseOptionalNumber(geoEl.attrs.y),
    w: parseOptionalNumber(geoEl.attrs.width),
    h: parseOptionalNumber(geoEl.attrs.height),
    relative: geoEl.attrs.relative === "1" ? true : undefined,
    hasPoints: hasPoints || undefined,
    hasSourcePoint: hasSourcePoint || undefined,
    hasTargetPoint: hasTargetPoint || undefined,
  };
}

function parseDiagramPage(
  diagramEl: XmlElement,
  fallbackIdx: number,
  fileCompressedAttr: boolean,
): ParsedDrawioPage {
  const id = diagramEl.attrs.id?.trim() || `page-${fallbackIdx + 1}`;
  const name = diagramEl.attrs.name?.trim() || `Page-${fallbackIdx + 1}`;
  const modelEl = diagramEl.children.find((c) => c.tag === "mxGraphModel");
  const compressed = !modelEl && (diagramEl.text.trim().length > 0 || fileCompressedAttr);

  if (!modelEl) {
    return {
      id,
      name,
      compressed,
      diagramEl,
      layerIds: [],
      cells: [],
      cellsById: new Map(),
      duplicateIds: [],
      info: {
        id,
        name,
        compressed,
        cellCount: 0,
        vertexCount: 0,
        edgeCount: 0,
        layerCount: 0,
        linkedCardRefs: [],
      },
    };
  }

  const rootEl = modelEl.children.find((c) => c.tag === "root");
  if (!rootEl) {
    return {
      id,
      name,
      compressed: false,
      diagramEl,
      modelEl,
      layerIds: [],
      cells: [],
      cellsById: new Map(),
      duplicateIds: [],
      info: {
        id,
        name,
        compressed: false,
        cellCount: 0,
        vertexCount: 0,
        edgeCount: 0,
        layerCount: 0,
        linkedCardRefs: [],
      },
    };
  }

  // First pass: collect raw cell tuples
  const rawItems: Array<{
    id: string;
    outerEl: XmlElement;
    cellEl: XmlElement;
    wrapperTag?: string;
  }> = [];

  for (const child of rootEl.children) {
    if (child.tag === "mxCell") {
      rawItems.push({
        id: child.attrs.id ?? "",
        outerEl: child,
        cellEl: child,
      });
    } else {
      // Support <object>, <UserObject>, and any arbitrary Draw.io metadata wrapper element containing an <mxCell>
      const innerCell = child.children.find((c) => c.tag === "mxCell");
      if (innerCell) {
        rawItems.push({
          id: child.attrs.id ?? innerCell.attrs.id ?? "",
          outerEl: child,
          cellEl: innerCell,
          wrapperTag: child.tag,
        });
      }
    }
    if (rawItems.length > MAX_CELLS_PER_PAGE) {
      throw new XmlParseError(
        "XML_NODE_LIMIT",
        `Page "${name}" exceeds maximum cell count (${MAX_CELLS_PER_PAGE})`,
      );
    }
  }

  // Determine structural root cell (no parent attribute; prefer id="0" if multiple)
  const rootCandidates = rawItems.filter((item) => !item.cellEl.attrs.parent);
  const rootItem =
    rootCandidates.find((item) => item.id === "0") ?? rootCandidates[0];
  const rootCellId = rootItem?.id;

  const cells: ParsedDrawioCell[] = [];
  const cellsById = new Map<string, ParsedDrawioCell>();
  const duplicateIds: string[] = [];
  const layerIds: string[] = [];
  const linkedCardSet = new Set<string>();
  let vertexCount = 0;
  let edgeCount = 0;

  for (const item of rawItems) {
    const cellEl = item.cellEl;
    const outerEl = item.outerEl;
    const parent = cellEl.attrs.parent;
    const isVertex = cellEl.attrs.vertex === "1";
    const isEdge = cellEl.attrs.edge === "1";
    const style = cellEl.attrs.style ?? "";

    let kind: DrawioCellKind;
    if (rootCellId !== undefined && item.id === rootCellId && !parent) {
      kind = "root";
    } else if (
      rootCellId !== undefined &&
      parent === rootCellId &&
      !isVertex &&
      !isEdge
    ) {
      kind = "layer";
      if (item.id) layerIds.push(item.id);
    } else if (isEdge) {
      kind = "edge";
      edgeCount += 1;
    } else {
      kind = "vertex";
      vertexCount += 1;
    }

    const rawLabel = item.wrapperTag
      ? (outerEl.attrs.label ?? cellEl.attrs.value ?? "")
      : (cellEl.attrs.value ?? "");
    const label = stripHtmlToText(rawLabel);
    const cardRef = item.wrapperTag ? outerEl.attrs.cardRef?.trim() || undefined : undefined;
    const link = item.wrapperTag ? outerEl.attrs.link?.trim() || undefined : undefined;
    if (cardRef) linkedCardSet.add(cardRef);

    const geometryEl = cellEl.children.find((c) => c.tag === "mxGeometry");
    const parsedCell: ParsedDrawioCell = {
      id: item.id,
      kind,
      presentation: inferPresentation(style, kind),
      label,
      rawLabel,
      parent,
      source: cellEl.attrs.source,
      target: cellEl.attrs.target,
      style,
      cardRef,
      link,
      geometry: parseGeometry(geometryEl),
      wrapperTag: item.wrapperTag,
      outerEl,
      cellEl,
      geometryEl,
    };

    cells.push(parsedCell);
    if (item.id) {
      if (cellsById.has(item.id)) {
        duplicateIds.push(item.id);
      } else {
        cellsById.set(item.id, parsedCell);
      }
    }
  }

  const defaultLayerId =
    (layerIds.includes("1") ? "1" : layerIds[0]) ?? undefined;

  return {
    id,
    name,
    compressed: false,
    diagramEl,
    modelEl,
    rootEl,
    rootCellId,
    defaultLayerId,
    layerIds,
    cells,
    cellsById,
    duplicateIds,
    info: {
      id,
      name,
      compressed: false,
      cellCount: cells.length,
      vertexCount,
      edgeCount,
      layerCount: layerIds.length,
      linkedCardRefs: [...linkedCardSet],
    },
  };
}

/**
 * Parse a Draw.io XML document (<mxfile> or standalone <mxGraphModel>) using
 * the strict offset-preserving XML parser.
 */
export function parseDrawioDocument(xml: string): ParsedDrawioDocument {
  const rootEl = parseXml(xml);
  if (rootEl.tag === "mxfile") {
    const fileCompressedAttr = rootEl.attrs.compressed === "true";
    const diagramEls = rootEl.children.filter((c) => c.tag === "diagram");
    const pages = diagramEls.map((d, idx) =>
      parseDiagramPage(d, idx, fileCompressedAttr),
    );
    return { rootEl, fileCompressedAttr, pages };
  }
  if (rootEl.tag === "mxGraphModel") {
    const syntheticDiagram: XmlElement = {
      tag: "diagram",
      attrs: { id: "main", name: "Page-1" },
      rawAttrs: [],
      start: rootEl.start,
      openEnd: rootEl.start,
      end: rootEl.end,
      selfClosing: false,
      children: [rootEl],
      text: "",
    };
    return {
      rootEl,
      fileCompressedAttr: false,
      pages: [parseDiagramPage(syntheticDiagram, 0, false)],
    };
  }
  throw new XmlParseError(
    "XML_MALFORMED",
    `Expected root <mxfile> or <mxGraphModel>, found <${rootEl.tag}>`,
  );
}

export function resolvePageForRead(
  doc: ParsedDrawioDocument,
  pageId?: string,
): ParsedDrawioPage | undefined {
  if (doc.pages.length === 0) return undefined;
  if (!pageId?.trim()) return doc.pages[0];
  const wanted = pageId.trim();
  return (
    doc.pages.find((p) => p.id === wanted) ??
    doc.pages.find((p) => p.name === wanted)
  );
}

export function resolvePageForWrite(
  doc: ParsedDrawioDocument,
  pageId?: string,
): ParsedDrawioPage {
  if (doc.pages.length === 0) {
    throw new Error("Draw.io file contains no <diagram> pages");
  }
  const wanted = pageId?.trim();
  if (!wanted) {
    if (doc.pages.length > 1) {
      const names = doc.pages.map((p) => `${p.id} ("${p.name}")`).join(", ");
      throw new Error(
        `Multi-page Draw.io file requires explicit pageId. Available pages: ${names}`,
      );
    }
    const sole = doc.pages[0]!;
    if (sole.compressed) {
      throw new Error(
        `Page "${sole.id}" uses compressed Draw.io XML. Re-save uncompressed from Draw.io before structured patching.`,
      );
    }
    return sole;
  }
  const match = doc.pages.find((p) => p.id === wanted);
  if (!match) {
    const names = doc.pages.map((p) => `${p.id} ("${p.name}")`).join(", ");
    throw new Error(`Page not found: "${wanted}". Available pages: ${names}`);
  }
  if (match.compressed) {
    throw new Error(
      `Page "${match.id}" uses compressed Draw.io XML. Re-save uncompressed from Draw.io before structured patching.`,
    );
  }
  return match;
}

export function toCellSummary(cell: ParsedDrawioCell): DrawioCellSummary {
  return {
    id: cell.id,
    kind: cell.kind,
    presentation: cell.presentation,
    label: cell.label,
    parent: cell.parent,
    source: cell.source,
    target: cell.target,
    cardRef: cell.cardRef,
    link: cell.link,
    geometry: cell.geometry,
    wrapperTag: cell.wrapperTag,
  };
}

/**
 * Produce a bounded plain-text summary of a Draw.io page for chat context,
 * run briefs, or CLI fallback (never executes HTML; strictly plain text).
 */
export function formatDrawioSummaryText(input: {
  workspace: string;
  boardSlug: string;
  etag: string;
  doc: ParsedDrawioDocument;
  pageId?: string;
  maxCells?: number;
}): string {
  const maxCells = input.maxCells ?? 80;
  const page = resolvePageForRead(input.doc, input.pageId);
  const lines: string[] = [
    `# Draw.io Board: ${input.boardSlug}`,
    `Workspace: ${input.workspace}`,
    `ETag: ${input.etag}`,
    `Pages (${input.doc.pages.length}): ${input.doc.pages.map((p) => `${p.name} [${p.id}]`).join(" | ")}`,
  ];

  if (!page) {
    lines.push("(No diagram pages found)");
    return lines.join("\n");
  }
  if (page.compressed) {
    lines.push(`Page "${page.name}" [${page.id}] is compressed; open in Draw.io to view or re-save uncompressed.`);
    return lines.join("\n");
  }

  lines.push(
    `Active page: ${page.name} [${page.id}] (${page.info.vertexCount} shapes, ${page.info.edgeCount} edges)`,
  );

  const labelOf = (id: string | undefined): string => {
    if (!id) return "(free)";
    const c = page.cellsById.get(id);
    if (!c) return id;
    const clean = c.label.replace(/\s+/g, " ").trim();
    return clean ? `${clean} [${c.id}]` : `[${c.id}]`;
  };

  const containers = page.cells.filter(
    (c) => c.kind === "vertex" && (c.presentation === "swimlane" || c.presentation === "group"),
  );
  const vertices = page.cells.filter(
    (c) => c.kind === "vertex" && c.presentation !== "swimlane" && c.presentation !== "group",
  );
  const edges = page.cells.filter((c) => c.kind === "edge");

  if (containers.length > 0) {
    lines.push("", "## Swimlanes / Groups");
    for (const c of containers.slice(0, maxCells)) {
      lines.push(`- [${c.id}] ${c.label.replace(/\s+/g, " ") || "(untitled)"}`);
    }
  }

  if (vertices.length > 0) {
    lines.push("", "## Nodes");
    for (const v of vertices.slice(0, maxCells)) {
      const parentNote =
        v.parent && v.parent !== page.defaultLayerId ? ` (in ${v.parent})` : "";
      const cardNote = v.cardRef ? ` [cardRef: ${v.cardRef}]` : "";
      const text = v.label.replace(/\s+/g, " ") || "(unlabeled)";
      lines.push(`- [${v.id}] (${v.presentation}) ${text}${parentNote}${cardNote}`);
    }
    if (vertices.length > maxCells) {
      lines.push(`... (${vertices.length - maxCells} more nodes omitted; use board_query)`);
    }
  }

  if (edges.length > 0) {
    lines.push("", "## Connections");
    for (const e of edges.slice(0, maxCells)) {
      const lbl = e.label.replace(/\s+/g, " ").trim();
      lines.push(
        `- [${e.id}] ${labelOf(e.source)} -> ${labelOf(e.target)}${lbl ? ` : ${lbl}` : ""}`,
      );
    }
    if (edges.length > maxCells) {
      lines.push(`... (${edges.length - maxCells} more edges omitted; use board_query)`);
    }
  }

  return lines.join("\n");
}

function buildHtmlLabel(title: string, subtitle?: string): string {
  const safeTitle = encodeXmlAttr(title.trim() || "Untitled");
  if (!subtitle || !subtitle.trim()) {
    return `<b>${safeTitle}</b>`;
  }
  const safeSub = subtitle
    .trim()
    .split(/\r?\n/)
    .map((line) => encodeXmlAttr(line.trim()))
    .join("<br>");
  return `<b>${safeTitle}</b><br><span style="font-size:11px;opacity:0.85;">${safeSub}</span>`;
}

function buildLayerStyle(color: DiagramColorName): string {
  const sw = DRAWIO_PALETTE[color] ?? DRAWIO_PALETTE.slate;
  return `swimlane;whiteSpace=wrap;html=1;rounded=1;arcSize=8;startSize=30;fillColor=${sw.layerFill};strokeColor=${sw.layerStroke};fontColor=${sw.layerFont};fontStyle=1;fontSize=13;dashed=1;dashPattern=6 4;`;
}

function buildNodeStyle(shape: DiagramNodeShape, color: DiagramColorName): string {
  const sw = DRAWIO_PALETTE[color] ?? DRAWIO_PALETTE.blue;
  switch (shape) {
    case "db":
      return `shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=12;fillColor=${sw.nodeFill};strokeColor=${sw.nodeStroke};fontColor=#0f172a;fontSize=12;align=center;verticalAlign=middle;spacing=6;`;
    case "cloud":
      return `ellipse;shape=cloud;whiteSpace=wrap;html=1;fillColor=${sw.nodeFill};strokeColor=${sw.nodeStroke};fontColor=#0f172a;fontSize=12;align=center;verticalAlign=middle;`;
    case "decision":
      return `rhombus;whiteSpace=wrap;html=1;fillColor=${sw.nodeFill};strokeColor=${sw.nodeStroke};fontColor=#0f172a;fontSize=12;align=center;verticalAlign=middle;`;
    case "note":
      return `shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;fillColor=${sw.nodeFill};strokeColor=${sw.nodeStroke};fontColor=#0f172a;fontSize=12;align=left;verticalAlign=top;spacing=8;`;
    default:
      return `rounded=1;whiteSpace=wrap;html=1;arcSize=12;fillColor=${sw.nodeFill};strokeColor=${sw.nodeStroke};fontColor=#0f172a;fontSize=12;align=center;verticalAlign=middle;spacing=6;`;
  }
}

function buildEdgeStyle(color: DiagramColorName, dashed?: boolean): string {
  const sw = DRAWIO_PALETTE[color] ?? DRAWIO_PALETTE.default;
  return (
    `edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;` +
    `strokeColor=${sw.edgeStroke};strokeWidth=1.6;fontColor=default;fontSize=11;labelBackgroundColor=default;` +
    (dashed ? "dashed=1;dashPattern=6 4;" : "")
  );
}

/**
 * Patch selected attributes on a single XML opening tag in source-preserving fashion.
 * Returns a single SourceSpanEdit covering only the opening tag (`[el.start, el.openEnd]`).
 */
function patchOpeningTag(
  source: string,
  el: XmlElement,
  updates: Record<string, string | null | undefined>,
): SourceSpanEdit | null {
  const keys = Object.keys(updates).filter((k) => updates[k] !== undefined);
  if (keys.length === 0) return null;

  const existingByName = new Map(el.rawAttrs.map((a) => [a.name, a]));
  const localEdits: SourceSpanEdit[] = [];
  const toAppend: string[] = [];

  for (const key of keys) {
    const val = updates[key];
    const span = existingByName.get(key);
    if (val === null) {
      if (span) {
        // Also eat one preceding space if present
        const leadStart =
          span.start > el.start && source[span.start - 1] === " "
            ? span.start - 1
            : span.start;
        localEdits.push({
          start: leadStart - el.start,
          end: span.end - el.start,
          replacement: "",
        });
      }
    } else if (typeof val === "string") {
      if (span) {
        localEdits.push({
          start: span.valueStart - el.start,
          end: span.valueEnd - el.start,
          replacement: encodeXmlAttr(val),
        });
      } else {
        toAppend.push(` ${key}="${encodeXmlAttr(val)}"`);
      }
    }
  }

  if (localEdits.length === 0 && toAppend.length === 0) return null;

  const openTagRaw = source.slice(el.start, el.openEnd);
  if (toAppend.length > 0) {
    const suffixLen = el.selfClosing ? 2 : 1; // "/>" vs ">"
    const insertAt = openTagRaw.length - suffixLen;
    localEdits.push({
      start: insertAt,
      end: insertAt,
      replacement: toAppend.join(""),
    });
  }

  return {
    start: el.start,
    end: el.openEnd,
    replacement: applySourceSpans(openTagRaw, localEdits),
  };
}

function expandRemovalSpan(source: string, start: number, end: number): [number, number] {
  let s = start;
  while (s > 0 && (source[s - 1] === " " || source[s - 1] === "\t")) {
    s -= 1;
  }
  // Only trim leading indentation if the element starts on its own line
  if (s > 0 && source[s - 1] !== "\n" && source[s - 1] !== "\r") {
    s = start;
  }
  let e = end;
  if (s === start || source[e] === "\r" || source[e] === "\n") {
    if (source[e] === "\r") e += 1;
    if (source[e] === "\n") e += 1;
  }
  return [s, e];
}

function nextFallbackPosition(
  siblings: ParsedDrawioCell[],
  isInsideContainer: boolean,
): { x: number; y: number } {
  let maxY = isInsideContainer ? 46 : 40;
  let maxX = isInsideContainer ? 20 : 40;
  for (const s of siblings) {
    if (s.geometry?.y !== undefined) {
      const bottom = s.geometry.y + (s.geometry.h ?? 90);
      if (bottom + 24 > maxY) maxY = bottom + 24;
    }
    if (s.geometry?.x !== undefined && maxX < s.geometry.x) {
      maxX = s.geometry.x;
    }
  }
  return { x: isInsideContainer ? 20 : 40, y: Math.round(maxY) };
}

/**
 * Source-preserving surgical patcher for Draw.io XML.
 * - Preserves untouched cells, unknown attributes, custom styles, waypoints,
 *   comments, and extra pages byte-for-byte.
 * - Enforces multi-page pageId, stable IDs, cycle rejection, non-empty container
 *   protection (unless cascade=true), and post-patch structural validation.
 */
export function patchDrawioXml(
  xml: string,
  patch: DrawioPatchInput,
): { xml: string; pageId: string; upsertedIds: string[]; removedIds: string[] } {
  const layers = patch.layers ?? [];
  const nodes = patch.nodes ?? [];
  const edges = patch.edges ?? [];
  const removeIds = patch.removeIds ?? [];

  const opCount = layers.length + nodes.length + edges.length + removeIds.length;
  if (opCount === 0) {
    const parsed = parseDrawioDocument(xml);
    const page = resolvePageForWrite(parsed, patch.pageId);
    return { xml, pageId: page.id, upsertedIds: [], removedIds: [] };
  }
  if (opCount > MAX_PATCH_OPS) {
    throw new Error(`Patch exceeds maximum operations per call (${MAX_PATCH_OPS})`);
  }

  const parsed = parseDrawioDocument(xml);
  const page = resolvePageForWrite(parsed, patch.pageId);
  if (!page.rootEl || !page.defaultLayerId) {
    throw new Error(`Page "${page.id}" is missing <root> or a structural layer cell`);
  }

  // Validate ID uniqueness & no conflicting upsert/remove in the same batch
  const upsertIdSet = new Set<string>();
  const registerUpsertId = (id: string): void => {
    if (!isSafeCellId(id)) {
      throw new Error(`Invalid Draw.io cell id: "${id}"`);
    }
    if (id === page.rootCellId || page.layerIds.includes(id)) {
      throw new Error(`Cannot overwrite structural root/layer cell "${id}"`);
    }
    if (upsertIdSet.has(id)) {
      throw new Error(`Duplicate cell id "${id}" in the same patch batch`);
    }
    upsertIdSet.add(id);
  };

  for (const l of layers) registerUpsertId(l.id);
  for (const n of nodes) registerUpsertId(n.id);
  for (const e of edges) registerUpsertId(e.id);

  const removeSet = new Set<string>();
  for (const rid of removeIds) {
    if (upsertIdSet.has(rid)) {
      throw new Error(`Conflicting patch: cell "${rid}" is both upserted and removed`);
    }
    if (rid === page.rootCellId || page.layerIds.includes(rid)) {
      throw new Error(`Refusing to delete structural root/layer cell "${rid}"`);
    }
    if (page.cellsById.has(rid)) {
      removeSet.add(rid);
    }
  }

  // Expand container deletions & incident edges
  const expandedRemove = new Set<string>(removeSet);
  const childrenOf = (pid: string): ParsedDrawioCell[] =>
    page.cells.filter((c) => c.parent === pid);

  for (const rid of [...removeSet]) {
    const directChildren = childrenOf(rid);
    if (directChildren.length > 0 && !patch.cascade) {
      throw new Error(
        `Refusing to delete non-empty container "${rid}" (children: ${directChildren.map((c) => c.id).slice(0, 8).join(", ")}). Pass cascade=true to delete descendants and incident edges.`,
      );
    }
  }

  if (patch.cascade && expandedRemove.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const cell of page.cells) {
        if (!cell.id || expandedRemove.has(cell.id)) continue;
        if (
          (cell.parent && expandedRemove.has(cell.parent)) ||
          (cell.kind === "edge" &&
            ((cell.source && expandedRemove.has(cell.source)) ||
              (cell.target && expandedRemove.has(cell.target))))
        ) {
          expandedRemove.add(cell.id);
          changed = true;
        }
      }
    }
  } else if (expandedRemove.size > 0) {
    // Also remove edges directly connected to deleted leaf vertices so we don't leave dangling edges
    for (const cell of page.cells) {
      if (
        cell.kind === "edge" &&
        cell.id &&
        ((cell.source && expandedRemove.has(cell.source)) ||
          (cell.target && expandedRemove.has(cell.target)))
      ) {
        expandedRemove.add(cell.id);
      }
    }
  }

  // Verify no upserted cell references a removed cell or creates a parent cycle
  const futureParents = new Map<string, string>();
  for (const cell of page.cells) {
    if (cell.id && !expandedRemove.has(cell.id) && cell.parent) {
      futureParents.set(cell.id, cell.parent);
    }
  }

  const defaultParent = page.defaultLayerId;
  for (const l of layers) {
    const existing = page.cellsById.get(l.id);
    if (existing && existing.kind === "edge") {
      throw new Error(`Incompatible kind change: "${l.id}" is an edge, cannot upsert as layer`);
    }
    const p = l.parent ?? existing?.parent ?? defaultParent;
    futureParents.set(l.id, p);
  }
  for (const n of nodes) {
    const existing = page.cellsById.get(n.id);
    if (existing && existing.kind === "edge") {
      throw new Error(`Incompatible kind change: "${n.id}" is an edge, cannot upsert as node`);
    }
    const p = n.parent ?? existing?.parent ?? defaultParent;
    futureParents.set(n.id, p);
  }
  for (const e of edges) {
    const existing = page.cellsById.get(e.id);
    if (existing && existing.kind !== "edge") {
      throw new Error(`Incompatible kind change: "${e.id}" is a ${existing.kind}, cannot upsert as edge`);
    }
    const p = e.parent ?? existing?.parent ?? defaultParent;
    futureParents.set(e.id, p);
  }

  const futureExists = new Set<string>([
    ...[...page.cellsById.keys()].filter((id) => !expandedRemove.has(id)),
    ...upsertIdSet,
  ]);

  // Check parent existence & cycles
  for (const [cid, pid] of futureParents.entries()) {
    if (!futureExists.has(pid)) {
      throw new Error(`Cell "${cid}" references missing parent "${pid}"`);
    }
    const seen = new Set<string>([cid]);
    let cur: string | undefined = pid;
    while (cur) {
      if (seen.has(cur)) {
        throw new Error(`Parent cycle detected involving cell "${cid}"`);
      }
      seen.add(cur);
      cur = futureParents.get(cur);
    }
  }

  // Check edge source/target existence
  for (const e of edges) {
    const existing = page.cellsById.get(e.id);
    const src = e.source ?? existing?.source;
    const tgt = e.target ?? existing?.target;
    if (src && !futureExists.has(src)) {
      throw new Error(`Edge "${e.id}" references missing source "${src}"`);
    }
    if (tgt && !futureExists.has(tgt)) {
      throw new Error(`Edge "${e.id}" references missing target "${tgt}"`);
    }
  }

  const edits: SourceSpanEdit[] = [];
  const appendSnippets: string[] = [];
  const upsertedIds: string[] = [];

  // 1. Delete spans
  for (const rid of expandedRemove) {
    const cell = page.cellsById.get(rid);
    if (!cell) continue;
    const [s, e] = expandRemovalSpan(xml, cell.outerEl.start, cell.outerEl.end);
    edits.push({ start: s, end: e, replacement: "" });
  }

  // Helper to update an existing cell's <mxGeometry> in place
  const emitGeometryUpdate = (
    cell: ParsedDrawioCell,
    geo: { x?: number; y?: number; w?: number; h?: number },
  ): void => {
    const hasUpdate =
      geo.x !== undefined ||
      geo.y !== undefined ||
      geo.w !== undefined ||
      geo.h !== undefined;
    if (!hasUpdate || !cell.geometryEl) return;
    const edit = patchOpeningTag(xml, cell.geometryEl, {
      x: geo.x !== undefined ? String(Math.round(geo.x)) : undefined,
      y: geo.y !== undefined ? String(Math.round(geo.y)) : undefined,
      width: geo.w !== undefined ? String(Math.max(40, Math.round(geo.w))) : undefined,
      height: geo.h !== undefined ? String(Math.max(30, Math.round(geo.h))) : undefined,
    });
    if (edit) edits.push(edit);
  };

  // Track newly added cells per parent for non-overlapping fallback positions
  const syntheticSiblings = new Map<string, ParsedDrawioCell[]>();
  const getSiblings = (parentId: string): ParsedDrawioCell[] => [
    ...page.cells.filter((c) => c.parent === parentId && !expandedRemove.has(c.id)),
    ...(syntheticSiblings.get(parentId) ?? []),
  ];
  const recordSynthetic = (parentId: string, id: string, x: number, y: number, w: number, h: number): void => {
    const list = syntheticSiblings.get(parentId) ?? [];
    list.push({
      id,
      kind: "vertex",
      presentation: "box",
      label: "",
      rawLabel: "",
      parent: parentId,
      style: "",
      geometry: { x, y, w, h },
      outerEl: page.rootEl!,
      cellEl: page.rootEl!,
    });
    syntheticSiblings.set(parentId, list);
  };

  // 2. Layers (swimlanes)
  for (const l of layers) {
    upsertedIds.push(l.id);
    const existing = page.cellsById.get(l.id);
    if (existing) {
      const styleUpdate = l.color
        ? (() => {
            const m = parseStyleMap(existing.style);
            const sw = DRAWIO_PALETTE[l.color] ?? DRAWIO_PALETTE.slate;
            m.set("fillColor", sw.layerFill);
            m.set("strokeColor", sw.layerStroke);
            m.set("fontColor", sw.layerFont);
            return serializeStyleMap(m);
          })()
        : undefined;

      if (existing.wrapperTag) {
        const wEdit = patchOpeningTag(xml, existing.outerEl, {
          label: l.title !== undefined ? l.title : undefined,
        });
        if (wEdit) edits.push(wEdit);
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          parent: l.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
      } else {
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          value: l.title !== undefined ? l.title : undefined,
          parent: l.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
      }
      emitGeometryUpdate(existing, l);
    } else {
      const parentId = l.parent ?? defaultParent;
      const pos = nextFallbackPosition(getSiblings(parentId), parentId !== defaultParent);
      const x = Math.round(l.x ?? pos.x);
      const y = Math.round(l.y ?? pos.y);
      const w = Math.max(200, Math.round(l.w ?? 620));
      const h = Math.max(120, Math.round(l.h ?? 260));
      const style = buildLayerStyle(l.color ?? "slate");
      const title = l.title?.trim() || "Layer";
      appendSnippets.push(
        `        <mxCell id="${encodeXmlAttr(l.id)}" value="${encodeXmlAttr(title)}" style="${encodeXmlAttr(style)}" vertex="1" parent="${encodeXmlAttr(parentId)}">\n` +
          `          <mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry" />\n` +
          `        </mxCell>`,
      );
      recordSynthetic(parentId, l.id, x, y, w, h);
    }
  }

  // 3. Nodes (vertices, optionally wrapped in <object cardRef="...">)
  for (const n of nodes) {
    upsertedIds.push(n.id);
  const existing = page.cellsById.get(n.id);
    if (existing) {
      const styleUpdate =
        n.color || n.shape
          ? (() => {
              const m = parseStyleMap(existing.style);
              if (n.shape) {
                // Merge target shape tokens while preserving existing custom style keys & colors
                m.delete("rounded");
                m.delete("rhombus");
                m.delete("ellipse");
                m.delete("shape");
                if (n.shape === "db") {
                  m.set("shape", "cylinder3");
                  m.set("boundedLbl", "1");
                  m.set("backgroundOutline", "1");
                  if (!m.has("size")) m.set("size", "12");
                } else if (n.shape === "cloud") {
                  m.set("ellipse", null);
                  m.set("shape", "cloud");
                } else if (n.shape === "decision") {
                  m.set("rhombus", null);
                } else if (n.shape === "note") {
                  m.set("shape", "note");
                  m.set("backgroundOutline", "1");
                  if (!m.has("size")) m.set("size", "14");
                } else {
                  m.set("rounded", "1");
                  if (!m.has("arcSize")) m.set("arcSize", "12");
                }
              }
              if (n.color) {
                const sw = DRAWIO_PALETTE[n.color] ?? DRAWIO_PALETTE.blue;
                m.set("fillColor", sw.nodeFill);
                m.set("strokeColor", sw.nodeStroke);
              }
              return serializeStyleMap(m);
            })()
          : undefined;
      const existingLines = existing.label.split("\n");
      const existingTitle = existingLines[0] || "Node";
      const existingSubtitle = existingLines.length > 1 ? existingLines.slice(1).join("\n") : undefined;
      const newLabel =
        n.title !== undefined || n.subtitle !== undefined
          ? buildHtmlLabel(
              n.title ?? existingTitle,
              n.subtitle !== undefined ? n.subtitle : existingSubtitle,
            )
          : undefined;

      const needsWrapperUpgrade =
        !existing.wrapperTag && (n.cardRef !== undefined || n.link !== undefined);

      if (needsWrapperUpgrade) {
        // Wrap bare <mxCell> cleanly in <object>, preserving inner children & untouched attrs
        const cellRaw = xml.slice(existing.cellEl.start, existing.cellEl.end);
        const relOpenEdit = patchOpeningTag(cellRaw, {
          ...existing.cellEl,
          start: 0,
          openEnd: existing.cellEl.openEnd - existing.cellEl.start,
          end: existing.cellEl.end - existing.cellEl.start,
          rawAttrs: existing.cellEl.rawAttrs.map((a) => ({
            ...a,
            start: a.start - existing.cellEl.start,
            end: a.end - existing.cellEl.start,
            valueStart: a.valueStart - existing.cellEl.start,
            valueEnd: a.valueEnd - existing.cellEl.start,
          })),
        }, {
          id: null,
          value: null,
          parent: n.parent,
          style: styleUpdate,
        });
        let updatedCellRaw = relOpenEdit
          ? applySourceSpans(cellRaw, [relOpenEdit])
          : cellRaw;
        if (existing.geometryEl && (n.x !== undefined || n.y !== undefined || n.w !== undefined || n.h !== undefined)) {
          const offsetDelta = updatedCellRaw.length - cellRaw.length;
          const relGeoEl: XmlElement = {
            ...existing.geometryEl,
            start: existing.geometryEl.start - existing.cellEl.start + offsetDelta,
            openEnd: existing.geometryEl.openEnd - existing.cellEl.start + offsetDelta,
            end: existing.geometryEl.end - existing.cellEl.start + offsetDelta,
            rawAttrs: existing.geometryEl.rawAttrs.map((a) => ({
              ...a,
              start: a.start - existing.cellEl.start + offsetDelta,
              end: a.end - existing.cellEl.start + offsetDelta,
              valueStart: a.valueStart - existing.cellEl.start + offsetDelta,
              valueEnd: a.valueEnd - existing.cellEl.start + offsetDelta,
            })),
          };
          const geoEdit = patchOpeningTag(updatedCellRaw, relGeoEl, {
            x: n.x !== undefined ? String(Math.round(n.x)) : undefined,
            y: n.y !== undefined ? String(Math.round(n.y)) : undefined,
            width: n.w !== undefined ? String(Math.max(40, Math.round(n.w))) : undefined,
            height: n.h !== undefined ? String(Math.max(30, Math.round(n.h))) : undefined,
          });
          if (geoEdit) updatedCellRaw = applySourceSpans(updatedCellRaw, [geoEdit]);
        }

        const objAttrs = [
          `id="${encodeXmlAttr(existing.id)}"`,
          `label="${encodeXmlAttr(newLabel ?? existing.rawLabel)}"`,
        ];
        if (n.cardRef) objAttrs.push(`cardRef="${encodeXmlAttr(n.cardRef)}"`);
        if (n.link) objAttrs.push(`link="${encodeXmlAttr(n.link)}"`);

        edits.push({
          start: existing.outerEl.start,
          end: existing.outerEl.end,
          replacement: `<object ${objAttrs.join(" ")}>\n          ${updatedCellRaw}\n        </object>`,
        });
      } else if (existing.wrapperTag) {
        const wEdit = patchOpeningTag(xml, existing.outerEl, {
          label: newLabel,
          cardRef: n.cardRef === "" ? null : n.cardRef,
          link: n.link === "" ? null : n.link,
        });
        if (wEdit) edits.push(wEdit);
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          parent: n.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
        emitGeometryUpdate(existing, n);
      } else {
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          value: newLabel,
          parent: n.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
        emitGeometryUpdate(existing, n);
      }
    } else {
      const parentId = n.parent ?? defaultParent;
      const pos = nextFallbackPosition(getSiblings(parentId), parentId !== defaultParent);
      const x = Math.round(n.x ?? pos.x);
      const y = Math.round(n.y ?? pos.y);
      const w = Math.max(80, Math.round(n.w ?? 240));
      const h = Math.max(50, Math.round(n.h ?? 88));
      const style = buildNodeStyle(n.shape ?? "box", n.color ?? "blue");
      const label = buildHtmlLabel(n.title ?? n.id, n.subtitle);

      if (n.cardRef || n.link) {
        const objAttrs = [
          `id="${encodeXmlAttr(n.id)}"`,
          `label="${encodeXmlAttr(label)}"`,
        ];
        if (n.cardRef) objAttrs.push(`cardRef="${encodeXmlAttr(n.cardRef)}"`);
        if (n.link) objAttrs.push(`link="${encodeXmlAttr(n.link)}"`);
        appendSnippets.push(
          `        <object ${objAttrs.join(" ")}>\n` +
            `          <mxCell style="${encodeXmlAttr(style)}" vertex="1" parent="${encodeXmlAttr(parentId)}">\n` +
            `            <mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry" />\n` +
            `          </mxCell>\n` +
            `        </object>`,
        );
      } else {
        appendSnippets.push(
          `        <mxCell id="${encodeXmlAttr(n.id)}" value="${encodeXmlAttr(label)}" style="${encodeXmlAttr(style)}" vertex="1" parent="${encodeXmlAttr(parentId)}">\n` +
            `          <mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry" />\n` +
            `        </mxCell>`,
        );
      }
      recordSynthetic(parentId, n.id, x, y, w, h);
    }
  }

  // 4. Edges
  for (const e of edges) {
    upsertedIds.push(e.id);
    const existing = page.cellsById.get(e.id);
    if (existing) {
      const styleUpdate =
        e.color !== undefined || e.dashed !== undefined
          ? (() => {
              const m = parseStyleMap(existing.style);
              if (e.color) {
                const sw = DRAWIO_PALETTE[e.color] ?? DRAWIO_PALETTE.default;
                m.set("strokeColor", sw.edgeStroke);
              }
              if (e.dashed === true) {
                m.set("dashed", "1");
                if (!m.has("dashPattern")) m.set("dashPattern", "6 4");
              } else if (e.dashed === false) {
                m.delete("dashed");
                m.delete("dashPattern");
              }
              return serializeStyleMap(m);
            })()
          : undefined;

      if (existing.wrapperTag) {
        const wEdit = patchOpeningTag(xml, existing.outerEl, {
          label: e.label,
        });
        if (wEdit) edits.push(wEdit);
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          source: e.source,
          target: e.target,
          parent: e.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
      } else {
        const cEdit = patchOpeningTag(xml, existing.cellEl, {
          value: e.label,
          source: e.source,
          target: e.target,
          parent: e.parent,
          style: styleUpdate,
        });
        if (cEdit) edits.push(cEdit);
      }
    } else {
      const parentId = e.parent ?? defaultParent;
      const style = buildEdgeStyle(e.color ?? "default", e.dashed);
      const attrs = [
        `id="${encodeXmlAttr(e.id)}"`,
        `value="${encodeXmlAttr(e.label ?? "")}"`,
        `style="${encodeXmlAttr(style)}"`,
        `edge="1"`,
        `parent="${encodeXmlAttr(parentId)}"`,
      ];
      if (e.source) attrs.push(`source="${encodeXmlAttr(e.source)}"`);
      if (e.target) attrs.push(`target="${encodeXmlAttr(e.target)}"`);
      appendSnippets.push(
        `        <mxCell ${attrs.join(" ")}>\n` +
          `          <mxGeometry relative="1" as="geometry" />\n` +
          `        </mxCell>`,
      );
    }
  }

  // Insert all newly appended cells cleanly right before </root>
  if (appendSnippets.length > 0) {
    const closeRootTag = "</root>";
    const closeIdx = xml.lastIndexOf(closeRootTag, page.rootEl.end);
    if (closeIdx === -1 || closeIdx < page.rootEl.openEnd) {
      throw new Error(`Could not locate </root> closing tag for page "${page.id}"`);
    }
    const prefix = xml[closeIdx - 1] === "\n" ? "" : "\n";
    edits.push({
      start: closeIdx,
      end: closeIdx,
      replacement: `${prefix}${appendSnippets.join("\n")}\n      `,
    });
  }

  const nextXml = applySourceSpans(xml, edits);

  // Atomically re-parse & verify structural integrity before returning
  const recheck = parseDrawioDocument(nextXml);
  const recheckPage = resolvePageForWrite(recheck, page.id);
  if (recheckPage.duplicateIds.length > 0) {
    throw new Error(
      `Patched XML would contain duplicate cell IDs: ${recheckPage.duplicateIds.join(", ")}`,
    );
  }

  return {
    xml: nextXml,
    pageId: page.id,
    upsertedIds,
    removedIds: [...expandedRemove],
  };
}

/**
 * Convenience helper to insert a Markdown card as a Draw.io <object cardRef="..."> cell.
 */
export function insertCardCell(
  xml: string,
  input: {
    pageId?: string;
    cardRef: string;
    title: string;
    excerpt?: string;
    kind?: CardKind;
    cellId: string;
  },
): { xml: string; pageId: string; cellId: string } {
  const color: DiagramColorName =
    input.kind === "task"
      ? "emerald"
      : input.kind === "research"
        ? "violet"
        : "blue";
  const res = patchDrawioXml(xml, {
    pageId: input.pageId,
    nodes: [
      {
        id: input.cellId,
        title: input.title,
        subtitle: input.excerpt ? input.excerpt.slice(0, 120) : undefined,
        shape: "box",
        color,
        cardRef: input.cardRef,
      },
    ],
  });
  return { xml: res.xml, pageId: res.pageId, cellId: input.cellId };
}

export function makeEmptyDrawioXml(title = "Architecture"): string {
  const safeName = encodeXmlAttr(title.trim() || "Architecture");
  return `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="Buildboard" modified="${new Date().toISOString()}" agent="Buildboard" version="24.0.0" type="device" compressed="false">
  <diagram id="main" name="${safeName}">
    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1400" pageHeight="900" math="0" shadow="0">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`;
}

/**
 * Idempotent one-time converter from legacy React Flow `.board.json` to
 * uncompressed Draw.io XML preserving frames (swimlanes), cards (with `cardRef`),
 * notes, and labeled edges.
 */
export function convertLegacyBoardToDrawioXml(legacyRaw: unknown): string {
  const board = legacyRaw as {
    title?: string;
    nodes?: Record<
      string,
      {
        id: string;
        kind?: string;
        title?: string;
        excerpt?: string;
        cardRef?: string;
        parentId?: string;
        color?: DiagramColorName;
        x?: number;
        y?: number;
        w?: number;
        h?: number;
      }
    >;
    edges?: Record<
      string,
      {
        id: string;
        source: string;
        target: string;
        label?: string;
        dashed?: boolean;
      }
    >;
  };

  const baseXml = makeEmptyDrawioXml(board.title || "Main");
  const allNodes = Object.values(board.nodes ?? {});
  const frames = allNodes.filter((n) => n.kind === "frame");
  const others = allNodes.filter((n) => n.kind !== "frame");
  const frameIds = new Set(frames.map((f) => f.id));

  const layers: DrawioLayerUpsert[] = frames.map((f) => ({
    id: f.id,
    title: f.title || "Layer",
    color: f.color ?? "slate",
    x: f.x ?? 40,
    y: f.y ?? 40,
    w: f.w ?? 600,
    h: f.h ?? 360,
  }));

  const nodes: DrawioNodeUpsert[] = others.map((n) => ({
    id: n.id,
    title: n.title || "Card",
    subtitle: n.excerpt ? n.excerpt.slice(0, 120) : undefined,
    shape: n.kind === "note" ? "note" : "box",
    color: n.color ?? (n.kind === "note" ? "amber" : "blue"),
    parent: n.parentId && frameIds.has(n.parentId) ? n.parentId : undefined,
    x: n.x ?? 30,
    y: n.y ?? 60,
    w: n.w ?? 260,
    h: n.h ?? 110,
    cardRef: n.cardRef || undefined,
  }));

  const nodeIdSet = new Set([...frames.map((f) => f.id), ...others.map((n) => n.id)]);
  const edges: DrawioEdgeUpsert[] = Object.values(board.edges ?? {})
    .filter((e) => nodeIdSet.has(e.source) && nodeIdSet.has(e.target))
    .map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.label ?? "",
      dashed: Boolean(e.dashed),
    }));

  if (layers.length === 0 && nodes.length === 0 && edges.length === 0) {
    return baseXml;
  }

  return patchDrawioXml(baseXml, { layers, nodes, edges }).xml;
}
