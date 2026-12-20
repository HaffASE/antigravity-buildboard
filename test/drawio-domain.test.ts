import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateDrawioXml } from "../src/domain/drawio-validate.js";
import {
  convertLegacyBoardToDrawioXml,
  formatDrawioSummaryText,
  insertCardCell,
  makeEmptyDrawioXml,
  parseDrawioDocument,
  patchDrawioXml,
} from "../src/domain/drawio-xml.js";
import { parseXml, XmlParseError } from "../src/domain/xml-parser.js";

describe("Draw.io XML parser, patcher, and validator", () => {
  it("parses single/double quotes, quoted '>', comments, CDATA, and entities while rejecting DOCTYPE/XXE", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- keep this comment -->
<mxfile host='Buildboard' compressed="false">
  <diagram id="p1" name="Page 1">
    <mxGraphModel>
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <UserObject id="u1" label="A &gt; B &amp; &#39;C&#39;" link="https://example.com" cardRef="project:card_1" customAttr="keep-me">
          <mxCell style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
            <mxGeometry x="40" y="50" width="200" height="80" as="geometry" />
          </mxCell>
        </UserObject>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

    const doc = parseDrawioDocument(xml);
    assert.equal(doc.pages.length, 1);
    const cell = doc.pages[0]!.cellsById.get("u1");
    assert.ok(cell);
    assert.equal(cell.wrapperTag, "UserObject");
    assert.equal(cell.label, "A > B & 'C'");
    assert.equal(cell.cardRef, "project:card_1");
    assert.equal(cell.link, "https://example.com");

    // Reject DOCTYPE / ENTITY
    assert.throws(
      () => parseXml(`<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><mxfile/>`),
      (err: unknown) => err instanceof XmlParseError && err.code === "XML_FORBIDDEN_DOCTYPE",
    );

    // Reject excessive nesting depth
    const deep = `${"<a>".repeat(70)}x${"</a>".repeat(70)}`;
    assert.throws(
      () => parseXml(deep),
      (err: unknown) => err instanceof XmlParseError && err.code === "XML_DEPTH_EXCEEDED",
    );

    // Reject mismatched tags
    assert.throws(
      () => parseXml(`<mxfile><diagram></mxfile>`),
      (err: unknown) => err instanceof XmlParseError && err.code === "XML_MALFORMED",
    );
  });

  it("patches multi-page XML surgically, preserving comments, waypoints, unknown attrs, and untouched pages byte-for-byte", () => {
    const page2Body = `  <diagram id="page-2" name="Secondary">
    <mxGraphModel>
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <mxCell id="svc" value="Same ID on Page 2" style="rounded=1;" vertex="1" parent="1">
          <mxGeometry x="10" y="10" width="120" height="60" as="geometry" />
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>`;

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="Buildboard" compressed="false">
  <!-- preserve user comment -->
  <diagram id="page-1" name="Primary">
    <mxGraphModel>
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <object id="svc" label="Old Service" customTag="stay-intact" link="https://docs.example.com">
          <mxCell style="rounded=1;fillColor=#dae8fc;strokeColor=#6c8ebf;shadow=1;" vertex="1" parent="1">
            <mxGeometry x="100" y="100" width="180" height="70" as="geometry">
              <mxRectangle width="180" height="30" as="alternateBounds" />
            </mxGeometry>
          </mxCell>
        </object>
        <mxCell id="e_free" value="free endpoint" style="edgeStyle=orthogonalEdgeStyle;" edge="1" parent="1" source="svc">
          <mxGeometry relative="1" as="geometry">
            <mxPoint x="400" y="135" as="targetPoint" />
            <Array as="points">
              <mxPoint x="340" y="135" />
            </Array>
          </mxGeometry>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
${page2Body}
</mxfile>`;

    // Multi-page write without explicit pageId must fail
    assert.throws(
      () => patchDrawioXml(xml, { nodes: [{ id: "svc", title: "Ambiguous" }] }),
      /Multi-page Draw\.io file requires explicit pageId/,
    );

    // Patch ONLY page-1: update svc title & add cardRef while preserving customTag, shadow=1, alternateBounds, comment, and page-2 verbatim
    const patched = patchDrawioXml(xml, {
      pageId: "page-1",
      nodes: [
        { id: "svc", title: "Auth Service", cardRef: "project:card_auth" },
        { id: "db", title: "Postgres", shape: "db", color: "emerald", x: 420, y: 100 },
      ],
      edges: [{ id: "e_db", source: "svc", target: "db", label: "SQL" }],
    });

    assert.ok(patched.xml.includes("<!-- preserve user comment -->"));
    assert.ok(patched.xml.includes('customTag="stay-intact"'));
    assert.ok(patched.xml.includes('link="https://docs.example.com"'));
    assert.ok(patched.xml.includes("shadow=1;"));
    assert.ok(patched.xml.includes('as="alternateBounds"'));
    assert.ok(patched.xml.includes('<mxPoint x="340" y="135" />'));
    assert.ok(patched.xml.includes(page2Body));

    const reparsed = parseDrawioDocument(patched.xml);
    const p1Svc = reparsed.pages[0]!.cellsById.get("svc")!;
    assert.equal(p1Svc.label, "Auth Service");
    assert.equal(p1Svc.cardRef, "project:card_auth");
    assert.equal(reparsed.pages[1]!.cellsById.get("svc")!.label, "Same ID on Page 2");

    // Validation passes cleanly (free-endpoint edge e_free is valid!)
    const val = validateDrawioXml(patched.xml, {
      knownCardRefs: new Set(["project:card_auth"]),
    });
    assert.equal(val.ok, true);
    assert.equal(val.errors.length, 0);
  });

  it("enforces cascade delete protection, cycle rejection, incompatible kind checks, and overlap/cardRef warnings", () => {
    const base = makeEmptyDrawioXml("Arch");
    const step1 = patchDrawioXml(base, {
      layers: [{ id: "layer_api", title: "API Layer", color: "blue", x: 40, y: 40, w: 600, h: 240 }],
      nodes: [
        { id: "n1", title: "Gateway", parent: "layer_api", x: 20, y: 50, w: 200, h: 80, cardRef: "project:missing_card" },
        { id: "n2", title: "Overlapping", parent: "layer_api", x: 40, y: 60, w: 200, h: 80 },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2", label: "" }],
    });

    // Deleting non-empty container without cascade=true must fail
    assert.throws(
      () => patchDrawioXml(step1.xml, { removeIds: ["layer_api"] }),
      /Refusing to delete non-empty container/,
    );

    // Deleting structural root/layer cell must fail
    assert.throws(
      () => patchDrawioXml(step1.xml, { removeIds: ["1"] }),
      /Refusing to delete structural root\/layer/,
    );

    // Incompatible kind change (edge -> node) must fail
    assert.throws(
      () => patchDrawioXml(step1.xml, { nodes: [{ id: "e1", title: "Now a node" }] }),
      /Incompatible kind change/,
    );

    // Parent cycle must fail
    assert.throws(
      () => patchDrawioXml(step1.xml, { layers: [{ id: "layer_api", parent: "n1" }] }),
      /Parent cycle detected/,
    );

    // Validation catches sibling overlap, broken cardRef, and unlabeled edge in architecture recipe
    const val = validateDrawioXml(step1.xml, {
      recipe: "architecture",
      knownCardRefs: new Set(),
    });
    assert.equal(val.ok, true);
    assert.ok(val.warnings.some((w) => w.code === "SIBLING_OVERLAP"));
    assert.ok(val.warnings.some((w) => w.code === "BROKEN_CARD_REF"));
    assert.ok(val.warnings.some((w) => w.code === "UNLABELED_EDGE"));

    // Cascade delete cleanly removes layer_api, n1, n2, and e1
    const deleted = patchDrawioXml(step1.xml, {
      removeIds: ["layer_api"],
      cascade: true,
    });
    const after = parseDrawioDocument(deleted.xml);
    assert.equal(after.pages[0]!.info.vertexCount, 0);
    assert.equal(after.pages[0]!.info.edgeCount, 0);
  });

  it("distinguishes compressed pages from corrupt XML and converts legacy React Flow boards preserving cardRefs", () => {
    const compressedXml = `<mxfile compressed="true"><diagram id="d1" name="Compressed">7Z1Lb9swEMc/</diagram></mxfile>`;
    const val = validateDrawioXml(compressedXml);
    assert.equal(val.ok, true);
    assert.ok(val.warnings.some((w) => w.code === "XML_COMPRESSED"));
    assert.throws(
      () => patchDrawioXml(compressedXml, { nodes: [{ id: "a", title: "X" }] }),
      /compressed Draw\.io XML/,
    );

    const legacy = {
      title: "Legacy Main",
      nodes: {
        f1: { id: "f1", kind: "frame", title: "Backend", color: "emerald", x: 20, y: 20, w: 500, h: 300 },
        c1: { id: "c1", kind: "card", title: "API", excerpt: "Handles HTTP", parentId: "f1", cardRef: "project:card_api", x: 30, y: 60, w: 220, h: 100 },
      },
      edges: {
        e1: { id: "e1", source: "c1", target: "c1", label: "loop" },
      },
    };
    const converted = convertLegacyBoardToDrawioXml(legacy);
    const parsed = parseDrawioDocument(converted);
    assert.equal(parsed.pages[0]!.cellsById.get("c1")?.cardRef, "project:card_api");

    const inserted = insertCardCell(converted, {
      cardRef: "project:card_new",
      title: "Worker",
      excerpt: "Async queue consumer",
      kind: "task",
      cellId: "cell_worker",
    });
    const summary = formatDrawioSummaryText({
      workspace: "/tmp/ws",
      boardSlug: "main",
      etag: "abc123",
      doc: parseDrawioDocument(inserted.xml),
    });
    assert.match(summary, /Worker/);
    assert.match(summary, /project:card_new/);
  });

  it("never masks errors behind 100+ warnings, rejects malformed attrs & duplicate page IDs, and preserves subtitles/colors on partial updates", () => {
    // Malformed adjacent attributes without space & unescaped '<' in attr
    assert.throws(
      () => parseXml(`<mxfile><diagram id="p1"name="bad"/></mxfile>`),
      /Missing whitespace/,
    );
    assert.throws(
      () => parseXml(`<mxfile><diagram id="p1" name="a<b"/></mxfile>`),
      /Unescaped '<'/,
    );

    // 115 unlabeled vertices (warnings) + 1 dangling parent (error) -> ok MUST be false
    const manyUnlabeled = Array.from(
      { length: 115 },
      (_, idx) => `<mxCell id="w${idx}" value="" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="${idx * 40}" y="10" width="20" height="20" as="geometry"/></mxCell>`,
    ).join("\n");
    const brokenWithManyWarnings = `<mxfile><diagram id="p1" name="P1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${manyUnlabeled}<mxCell id="bad" value="Broken" vertex="1" parent="missing_parent"><mxGeometry x="0" y="90" width="40" height="40" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`;
    const val = validateDrawioXml(brokenWithManyWarnings);
    assert.equal(val.ok, false);
    assert.equal(val.errorCount, 1);
    assert.ok(val.warningCount >= 115);
    assert.ok(val.errors.some((e) => e.code === "DANGLING_PARENT"));

    // Duplicate page IDs -> error
    const dupPages = `<mxfile><diagram id="same" name="A"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram><diagram id="same" name="B"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`;
    const dupVal = validateDrawioXml(dupPages);
    assert.equal(dupVal.ok, false);
    assert.ok(dupVal.errors.some((e) => e.code === "DUPLICATE_PAGE_ID"));

    // Partial title update preserves subtitle; partial shape update preserves custom fillColor
    const seeded = patchDrawioXml(makeEmptyDrawioXml("P"), {
      nodes: [{ id: "n1", title: "Old Title", subtitle: "Keep Subtitle", color: "emerald", x: 20, y: 20 }],
    });
    const titleOnly = patchDrawioXml(seeded.xml, {
      nodes: [{ id: "n1", title: "New Title" }],
    });
    const afterTitle = parseDrawioDocument(titleOnly.xml).pages[0]!.cellsById.get("n1")!;
    assert.match(afterTitle.label, /New Title/);
    assert.match(afterTitle.label, /Keep Subtitle/);

    const shapeOnly = patchDrawioXml(titleOnly.xml, {
      nodes: [{ id: "n1", shape: "db" }],
    });
    const afterShape = parseDrawioDocument(shapeOnly.xml).pages[0]!.cellsById.get("n1")!;
    assert.equal(afterShape.presentation, "db");
    assert.ok(afterShape.style.includes("fillColor=#d1fae5"));
  });
});
