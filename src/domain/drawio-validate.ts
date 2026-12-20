import { parseDrawioDocument, type ParsedDrawioCell } from "./drawio-xml.js";
import type { DrawioValidationIssue, DrawioValidationResult } from "./types.js";
import { XmlParseError } from "./xml-parser.js";

const MAX_ERRORS_DISPLAYED = 100;
const MAX_WARNINGS_DISPLAYED = 100;
const MAX_OVERLAP_SIBLINGS = 200;

export interface DrawioValidateOptions {
  recipe?: "architecture" | "none";
  pageId?: string;
  knownCardRefs?: Set<string>;
}

function boxesOverlapSignificantly(a: ParsedDrawioCell, b: ParsedDrawioCell): boolean {
  const ga = a.geometry;
  const gb = b.geometry;
  if (
    !ga ||
    !gb ||
    ga.relative ||
    gb.relative ||
    ga.x === undefined ||
    ga.y === undefined ||
    ga.w === undefined ||
    ga.h === undefined ||
    gb.x === undefined ||
    gb.y === undefined ||
    gb.w === undefined ||
    gb.h === undefined
  ) {
    return false;
  }
  const ix = Math.min(ga.x + ga.w, gb.x + gb.w) - Math.max(ga.x, gb.x);
  const iy = Math.min(ga.y + ga.h, gb.y + gb.h) - Math.max(ga.y, gb.y);
  if (ix <= 4 || iy <= 4) return false;
  const inter = ix * iy;
  const minArea = Math.min(ga.w * ga.h, gb.w * gb.h);
  return minArea > 0 && inter / minArea >= 0.15;
}

/**
 * Validate a Draw.io XML file independently per page.
 * - Counts errors and warnings independently of display truncation so `ok` can
 *   NEVER falsely return true when warnings overflow.
 * - Rejects duplicate page IDs across <diagram> elements.
 * - Distinguishes compressed diagrams from malformed/corrupt XML.
 * - Supports free-endpoint edges (sourcePoint/targetPoint) and bounded overlap checks.
 */
export function validateDrawioXml(
  xml: string,
  options: DrawioValidateOptions = {},
): DrawioValidationResult {
  const errors: DrawioValidationIssue[] = [];
  const warnings: DrawioValidationIssue[] = [];
  let errorCount = 0;
  let warningCount = 0;
  let truncatedDiagnostics = false;

  const pushIssue = (issue: DrawioValidationIssue): void => {
    if (issue.severity === "error") {
      errorCount += 1;
      if (errors.length < MAX_ERRORS_DISPLAYED) errors.push(issue);
      else truncatedDiagnostics = true;
    } else {
      warningCount += 1;
      if (warnings.length < MAX_WARNINGS_DISPLAYED) warnings.push(issue);
      else truncatedDiagnostics = true;
    }
  };

  let parsed;
  try {
    parsed = parseDrawioDocument(xml);
  } catch (err) {
    const code = err instanceof XmlParseError ? err.code : "XML_MALFORMED";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCount: 1,
      warningCount: 0,
      errors: [{ severity: "error", code, message: msg }],
      warnings: [],
      pages: [],
    };
  }

  const pageInfos = parsed.pages.map((p) => p.info);
  if (parsed.pages.length === 0) {
    pushIssue({
      severity: "error",
      code: "XML_MALFORMED",
      message: "Draw.io <mxfile> contains no <diagram> pages.",
    });
    return { ok: false, errorCount, warningCount, errors, warnings, pages: pageInfos };
  }

  // Reject duplicate page IDs across pages in the same <mxfile>
  const seenPageIds = new Set<string>();
  for (const page of parsed.pages) {
    if (seenPageIds.has(page.id)) {
      pushIssue({
        severity: "error",
        code: "DUPLICATE_PAGE_ID",
        pageId: page.id,
        message: `Duplicate <diagram> page id "${page.id}".`,
      });
    } else {
      seenPageIds.add(page.id);
    }
  }

  const targetPages = options.pageId?.trim()
    ? parsed.pages.filter((p) => p.id === options.pageId!.trim())
    : parsed.pages;

  if (options.pageId?.trim() && targetPages.length === 0) {
    pushIssue({
      severity: "error",
      code: "PAGE_NOT_FOUND",
      message: `Requested pageId "${options.pageId}" not found.`,
    });
    return { ok: false, errorCount, warningCount, errors, warnings, pages: pageInfos };
  }

  for (const page of targetPages) {
    if (page.compressed) {
      pushIssue({
        severity: "warning",
        code: "XML_COMPRESSED",
        pageId: page.id,
        message: `Page "${page.name}" (${page.id}) uses compressed Draw.io XML; re-save uncompressed for Git diffs and structured agent patching.`,
      });
      continue;
    }

    if (!page.modelEl || !page.rootEl) {
      pushIssue({
        severity: "error",
        code: "XML_MALFORMED",
        pageId: page.id,
        message: `Page "${page.name}" (${page.id}) is missing <mxGraphModel> or <root>.`,
      });
      continue;
    }

    if (!page.rootCellId || page.layerIds.length === 0) {
      pushIssue({
        severity: "error",
        code: "MISSING_ROOT_CELLS",
        pageId: page.id,
        message: `Page "${page.name}" (${page.id}) must have a root cell and at least one structural layer cell.`,
      });
    }

    for (const dupId of page.duplicateIds) {
      pushIssue({
        severity: "error",
        code: "DUPLICATE_CELL_ID",
        pageId: page.id,
        cellId: dupId,
        message: `Duplicate cell id "${dupId}" on page "${page.name}".`,
      });
    }

    const byParent = new Map<string, ParsedDrawioCell[]>();
    let containerCount = 0;

    for (const cell of page.cells) {
      if (!cell.id) {
        pushIssue({
          severity: "error",
          code: "MISSING_CELL_ID",
          pageId: page.id,
          message: `Cell without id attribute on page "${page.name}".`,
        });
        continue;
      }

      if (cell.kind !== "root") {
        if (!cell.parent || !page.cellsById.has(cell.parent)) {
          pushIssue({
            severity: "error",
            code: "DANGLING_PARENT",
            pageId: page.id,
            cellId: cell.id,
            message: `Cell "${cell.id}" references missing parent "${cell.parent ?? ""}".`,
          });
        }
      }

      if (cell.kind === "edge") {
        if (cell.source && !page.cellsById.has(cell.source)) {
          pushIssue({
            severity: "error",
            code: "DANGLING_EDGE",
            pageId: page.id,
            cellId: cell.id,
            message: `Edge "${cell.id}" references missing source "${cell.source}".`,
          });
        }
        if (cell.target && !page.cellsById.has(cell.target)) {
          pushIssue({
            severity: "error",
            code: "DANGLING_EDGE",
            pageId: page.id,
            cellId: cell.id,
            message: `Edge "${cell.id}" references missing target "${cell.target}".`,
          });
        }
        if (options.recipe === "architecture" && !cell.label.trim()) {
          pushIssue({
            severity: "warning",
            code: "UNLABELED_EDGE",
            pageId: page.id,
            cellId: cell.id,
            message: `Edge "${cell.id}" has no label (architecture boards should label dependencies).`,
          });
        }
      }

      if (cell.kind === "vertex") {
        if (cell.presentation === "swimlane" || cell.presentation === "group") {
          containerCount += 1;
        }
        if (!cell.label.trim() && cell.presentation !== "group") {
          pushIssue({
            severity: "warning",
            code: "EMPTY_VERTEX_LABEL",
            pageId: page.id,
            cellId: cell.id,
            message: `Shape "${cell.id}" has an empty label.`,
          });
        }
        if (cell.parent) {
          const list = byParent.get(cell.parent) ?? [];
          list.push(cell);
          byParent.set(cell.parent, list);
        }
      }

      if (cell.cardRef && options.knownCardRefs && !options.knownCardRefs.has(cell.cardRef)) {
        pushIssue({
          severity: "warning",
          code: "BROKEN_CARD_REF",
          pageId: page.id,
          cellId: cell.id,
          message: `Cell "${cell.id}" references missing Markdown card "${cell.cardRef}".`,
        });
      }
    }

    for (const [parentId, siblings] of byParent.entries()) {
      const checkable = siblings.filter((s) => s.presentation !== "text");
      if (checkable.length > MAX_OVERLAP_SIBLINGS) continue;
      for (let i = 0; i < checkable.length; i++) {
        for (let j = i + 1; j < checkable.length; j++) {
          if (boxesOverlapSignificantly(checkable[i]!, checkable[j]!)) {
            pushIssue({
              severity: "warning",
              code: "SIBLING_OVERLAP",
              pageId: page.id,
              cellId: checkable[i]!.id,
              message: `Shapes "${checkable[i]!.id}" and "${checkable[j]!.id}" overlap inside parent "${parentId}".`,
            });
          }
        }
      }
    }

    if (
      options.recipe === "architecture" &&
      page.info.vertexCount > 0 &&
      containerCount === 0 &&
      page.layerIds.length <= 1
    ) {
      pushIssue({
        severity: "warning",
        code: "NO_LAYERS",
        pageId: page.id,
        message: `Architecture page "${page.name}" has no swimlane/layer containers grouping components.`,
      });
    }
  }

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    errors,
    warnings,
    pages: pageInfos,
    truncatedDiagnostics: truncatedDiagnostics || undefined,
  };
}
