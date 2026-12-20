import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { makeEmptyDrawioXml, patchDrawioXml } from "../src/domain/drawio-xml.js";
import { APP_RESOURCE_URI, createBuildboardServer } from "../src/server/create-server.js";

describe("Draw.io-first MCP server & MCP App contract", () => {
  it("enforces CSP frameDomains, mandatory etag CAS, surgical patching, card linking, runs, and byte budgets", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-mcp-"));
    const dataDir = join(root, "data");
    const wsDir = join(root, "project");
    const htmlPath = join(root, "app.html");
    await mkdir(wsDir, { recursive: true });
    await writeFile(htmlPath, "<!doctype html><html><body>Buildboard Draw.io UI</body></html>", "utf8");

    const customOrigin = "http://127.0.0.1:8088";
    const { server } = createBuildboardServer({
      dataDir,
      htmlPath,
      drawioOrigin: customOrigin,
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // 1. UI resource exposes single validated drawioOrigin in CSP frameDomains
      const res = await client.readResource({ uri: APP_RESOURCE_URI });
      assert.equal(res.contents.length, 1);
      assert.equal(res.contents[0]!.mimeType, RESOURCE_MIME_TYPE);
      const resMeta = (res.contents[0] as { _meta?: { ui?: { csp?: { frameDomains?: string[] } } } })._meta;
      assert.deepEqual(resMeta?.ui?.csp?.frameDomains, [customOrigin]);

      // 2. Zero-arg open_board({}) succeeds & returns drawioOrigin
      const emptyOpen = await client.callTool({ name: "open_board", arguments: {} });
      assert.equal(emptyOpen.isError, undefined);
      const emptySc = emptyOpen.structuredContent as { boardSlug: string; drawioOrigin: string };
      assert.equal(emptySc.boardSlug, "main");
      assert.equal(emptySc.drawioOrigin, customOrigin);

      // 3. Create Markdown card, read board_get_state etag, upsert Draw.io layers/nodes/edges
      const cardRes = await client.callTool({
        name: "card_write",
        arguments: {
          workspace: wsDir,
          title: "Auth Gateway",
          body: "Handles JWT validation and links [[Session Store]].",
          kind: "note",
          tags: ["auth"],
        },
      });
      const cardRef = (cardRes.structuredContent as { ref: string }).ref;
      assert.ok(cardRef.startsWith("project:"));

      const state1 = await client.callTool({
        name: "board_get_state",
        arguments: { workspace: wsDir, board: "main" },
      });
      const etag1 = (state1.structuredContent as { etag: string }).etag;
      assert.ok(etag1.length === 16);

      const patch1 = await client.callTool({
        name: "board_upsert_cells",
        arguments: {
          workspace: wsDir,
          board: "main",
          expectedEtag: etag1,
          layers: [
            { id: "layer_api", title: "1 · API Layer", color: "blue", x: 40, y: 40, w: 620, h: 240 },
          ],
          nodes: [
            {
              id: "node_auth",
              title: "Auth Gateway",
              subtitle: "JWT + OAuth",
              parent: "layer_api",
              cardRef,
              x: 24,
              y: 54,
              w: 220,
              h: 90,
            },
            {
              id: "node_db",
              title: "Session DB",
              shape: "db",
              color: "emerald",
              parent: "layer_api",
              x: 340,
              y: 54,
              w: 220,
              h: 90,
            },
          ],
          edges: [
            { id: "e_auth_db", source: "node_auth", target: "node_db", label: "reads sessions" },
          ],
        },
      });
      assert.equal(patch1.isError, undefined);
      const etag2 = (patch1.structuredContent as { etag: string }).etag;
      assert.notEqual(etag2, etag1);

      // 4. Stale expectedEtag returns conflict cleanly without embedding full XML
      const staleSave = await client.callTool({
        name: "app_save_xml",
        arguments: {
          workspace: wsDir,
          board: "main",
          expectedEtag: etag1,
          xml: makeEmptyDrawioXml("Stale"),
        },
      });
      const staleSc = staleSave.structuredContent as {
        conflict: boolean;
        currentEtag: string;
        xml?: string;
      };
      assert.equal(staleSc.conflict, true);
      assert.equal(staleSc.currentEtag, etag2);
      assert.equal(staleSc.xml, undefined);

      // 5. Validation passes cleanly (architecture recipe: 0 errors, 0 warnings)
      const val = await client.callTool({
        name: "board_validate",
        arguments: { workspace: wsDir, board: "main", recipe: "architecture" },
      });
      const valSc = val.structuredContent as { ok: boolean; errors: unknown[]; warnings: unknown[] };
      assert.equal(valSc.ok, true);
      assert.equal(valSc.errors.length, 0);
      assert.equal(valSc.warnings.length, 0);

      // 6. app_insert_card_cell inserts linked <object cardRef="..."> shape & updates etag
      const ins = await client.callTool({
        name: "app_insert_card_cell",
        arguments: {
          workspace: wsDir,
          board: "main",
          expectedEtag: etag2,
          cardRef,
        },
      });
      const insSc = ins.structuredContent as { conflict: boolean; etag: string; cellId: string };
      assert.equal(insSc.conflict, false);
      assert.notEqual(insSc.etag, etag2);

      // 7. Create & delete non-main board with mandatory expectedEtag
      const created = await client.callTool({
        name: "board_create",
        arguments: { workspace: wsDir, title: "Scratch Flow" },
      });
      const createdSc = created.structuredContent as { slug: string; etag: string };
      assert.equal(createdSc.slug, "scratch-flow");

      const del = await client.callTool({
        name: "board_delete",
        arguments: { workspace: wsDir, board: "scratch-flow", expectedEtag: createdSc.etag },
      });
      assert.equal((del.structuredContent as { deleted: boolean }).deleted, true);

      // 8. Large multilingual XML stays strictly under trajectory byte budget (omits XML rather than truncating)
      const bigLabel = "Архитектура_".repeat(1200); // ~28 KB UTF-8 per node
      const bigPatch = patchDrawioXml(makeEmptyDrawioXml("Huge"), {
        nodes: Array.from({ length: 16 }, (_, idx) => ({
          id: `big_${idx}`,
          title: `Node ${idx}`,
          subtitle: bigLabel,
          x: 40,
          y: 40 + idx * 120,
          w: 220,
          h: 80,
        })),
      });
      const hugeBoard = await client.callTool({
        name: "board_create",
        arguments: { workspace: wsDir, title: "Huge Board" },
      });
      const hugeEtag = (hugeBoard.structuredContent as { etag: string }).etag;
      await client.callTool({
        name: "board_write_xml",
        arguments: {
          workspace: wsDir,
          board: "huge-board",
          expectedEtag: hugeEtag,
          xml: bigPatch.xml,
        },
      });
      const hugeState = await client.callTool({
        name: "board_get_state",
        arguments: { workspace: wsDir, board: "huge-board", includeXml: true },
      });
      const serializedBytes = Buffer.byteLength(JSON.stringify(hugeState), "utf8");
      assert.ok(
        serializedBytes < 500_000,
        `board_get_state exceeded safe trajectory budget: ${serializedBytes} bytes`,
      );
      const hugeSc = hugeState.structuredContent as { xml?: string; xmlOmittedTooLarge?: boolean };
      assert.equal(hugeSc.xml, undefined);
      assert.equal(hugeSc.xmlOmittedTooLarge, true);

      // 9. Run lifecycle (strictly canonical cardRefs + Draw.io brief + run_report)
      const draft = await client.callTool({
        name: "app_start_run",
        arguments: {
          workspace: wsDir,
          board: "main",
          kind: "implement",
          cardRefs: [cardRef, "unscoped_ignored"],
        },
      });
      const draftSc = draft.structuredContent as { run: { id: string; cardRefs: string[] }; brief: string };
      assert.deepEqual(draftSc.run.cardRefs, [cardRef]);
      assert.match(draftSc.brief, /<diagram_data>/);
      assert.match(draftSc.brief, /board_upsert_cells/);

      await client.callTool({
        name: "app_confirm_run",
        arguments: { workspace: wsDir, runId: draftSc.run.id, ok: true },
      });
      const rep = await client.callTool({
        name: "run_report",
        arguments: { workspace: wsDir, runId: draftSc.run.id, ok: true, summary: "Done" },
      });
      assert.equal((rep.structuredContent as { run: { status: string } }).run.status, "done");

      // 10. Large card read stays under trajectory byte budget (no content/structuredContent duplication)
      const bigCardRes = await client.callTool({
        name: "card_write",
        arguments: {
          workspace: wsDir,
          title: "Large Spec",
          body: "A".repeat(300_000),
        },
      });
      const bigCardRef = (bigCardRes.structuredContent as { ref: string }).ref;
      const bigCardRead = await client.callTool({
        name: "card_read",
        arguments: { workspace: wsDir, ref: bigCardRef },
      });
      assert.ok(
        Buffer.byteLength(JSON.stringify(bigCardRead), "utf8") < 450_000,
        "card_read must stay under MAX_TOOL_RESULT_BYTES",
      );

      // 11. Multi-page run targets the requested pageId summary (not hardcoded page 1)
      const mpBoard = await client.callTool({
        name: "board_create",
        arguments: { workspace: wsDir, title: "Multi Page" },
      });
      const mpEtag = (mpBoard.structuredContent as { etag: string }).etag;
      const twoPageXml = `<mxfile compressed="false"><diagram id="p1" name="Page One"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a1" value="ALPHA_ONLY" vertex="1" parent="1"><mxGeometry x="10" y="10" width="100" height="50" as="geometry"/></mxCell></root></mxGraphModel></diagram><diagram id="p2" name="Page Two"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="b2" value="BETA_TARGET" vertex="1" parent="1"><mxGeometry x="10" y="10" width="100" height="50" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`;
      await client.callTool({
        name: "board_write_xml",
        arguments: { workspace: wsDir, board: "multi-page", expectedEtag: mpEtag, xml: twoPageXml },
      });
      const mpRun = await client.callTool({
        name: "app_start_run",
        arguments: { workspace: wsDir, board: "multi-page", pageId: "p2", kind: "research", cardRefs: [] },
      });
      const mpBrief = (mpRun.structuredContent as { brief: string }).brief;
      assert.match(mpBrief, /BETA_TARGET/);
      assert.doesNotMatch(mpBrief, /ALPHA_ONLY/);
    } finally {
      await client.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
