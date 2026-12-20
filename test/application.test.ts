import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { DiagramRegistry, EtagConflictError } from "../src/application/diagram-registry.js";
import { resolveDrawioOrigin } from "../src/application/drawio-origin.js";
import { parseCard, serializeCard } from "../src/application/markdown.js";
import {
  legacyBoardsDir,
  legacyDrawioDir,
  projectDiagramPath,
  projectDiagramsDir,
  projectRunsPath,
} from "../src/application/paths.js";
import { RunService } from "../src/application/run-service.js";
import { WorkspacePool } from "../src/application/workspace-pool.js";
import { makeEmptyDrawioXml, patchDrawioXml } from "../src/domain/drawio-xml.js";

describe("application storage, interprocess locking & concurrency", () => {
  it("validates BUILDBOARD_DRAWIO_ORIGIN strictly (rejecting paths, queries, creds, remote http)", () => {
    assert.equal(resolveDrawioOrigin(undefined), "https://embed.diagrams.net");
    assert.equal(resolveDrawioOrigin("https://draw.internal.example"), "https://draw.internal.example");
    assert.equal(resolveDrawioOrigin("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
    assert.equal(resolveDrawioOrigin("http://localhost:3000"), "http://localhost:3000");

    assert.throws(() => resolveDrawioOrigin("http://embed.diagrams.net"), /must be https/);
    assert.throws(() => resolveDrawioOrigin("https://embed.diagrams.net/app"), /bare origin/);
    assert.throws(() => resolveDrawioOrigin("https://embed.diagrams.net/?embed=1"), /query/);
    assert.throws(() => resolveDrawioOrigin("https://user:pass@embed.diagrams.net"), /credentials/);
  });

  it("enforces simultaneous two-process CAS via interprocess file locks (exactly one winner)", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-2proc-"));
    try {
      const wsDir = join(root, "ws");
      await mkdir(wsDir, { recursive: true });
      const reg = new DiagramRegistry(wsDir);
      const main = await reg.ensureMainBoard();
      const baseEtag = main.etag;

      const barrierFile = join(root, "go.flag");
      const registryModule = resolve(import.meta.dirname, "..", "src", "application", "diagram-registry.js");
      const xmlModule = resolve(import.meta.dirname, "..", "src", "domain", "drawio-xml.js");

      const workerCode = `
        import { existsSync } from "node:fs";
        import { DiagramRegistry, EtagConflictError } from ${JSON.stringify(registryModule)};
        import { patchDrawioXml } from ${JSON.stringify(xmlModule)};

        const wsDir = process.argv[1];
        const barrier = process.argv[2];
        const expectedEtag = process.argv[3];
        const tag = process.argv[4];

        while (!existsSync(barrier)) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const reg = new DiagramRegistry(wsDir);
        try {
          const res = await reg.patch("main", {
            nodes: [{ id: "node_" + tag, title: "Winner " + tag }]
          }, { expectedEtag });
          process.stdout.write(JSON.stringify({ ok: true, tag, etag: res.board.etag }));
        } catch (err) {
          if (err instanceof EtagConflictError) {
            process.stdout.write(JSON.stringify({ ok: false, conflict: true, tag, currentEtag: err.currentEtag }));
          } else {
            process.stderr.write(String(err));
            process.exit(2);
          }
        }
      `;

      const runWorker = (tag: string): Promise<{ ok: boolean; conflict?: boolean; tag: string }> =>
        new Promise((res, rej) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", workerCode, wsDir, barrierFile, baseEtag, tag],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += String(d)));
          child.stderr.on("data", (d) => (err += String(d)));
          child.on("close", (code) => {
            if (code !== 0) rej(new Error(`worker ${tag} failed (${code}): ${err}`));
            else res(JSON.parse(out));
          });
        });

      const p1 = runWorker("A");
      const p2 = runWorker("B");
      await new Promise((r) => setTimeout(r, 120));
      await writeFile(barrierFile, "go", "utf8");

      const [r1, r2] = await Promise.all([p1, p2]);
      const winners = [r1, r2].filter((r) => r.ok);
      const conflicts = [r1, r2].filter((r) => !r.ok && r.conflict);
      assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify([r1, r2])}`);
      assert.equal(conflicts.length, 1, `expected exactly 1 conflict, got ${JSON.stringify([r1, r2])}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("protects canonical main/MAIN deletion, preserves corrupt .drawio files, and migrates legacy boards idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-mig-"));
    try {
      // 1. Migrate legacy `.buildboard/boards/main.board.json` preserving cardRef & original file
      const wsLegacyJson = join(root, "ws-legacy-json");
      await mkdir(legacyBoardsDir(wsLegacyJson), { recursive: true });
      const legacyJsonPath = join(legacyBoardsDir(wsLegacyJson), "main.board.json");
      await writeFile(
        legacyJsonPath,
        JSON.stringify({
          title: "Legacy Arch",
          nodes: {
            f1: { id: "f1", kind: "frame", title: "Core", x: 20, y: 20, w: 400, h: 200 },
            c1: { id: "c1", kind: "card", title: "Auth", parentId: "f1", cardRef: "project:card_auth", x: 20, y: 50, w: 200, h: 80 },
          },
          edges: {},
        }),
        "utf8",
      );

      const reg1 = new DiagramRegistry(wsLegacyJson);
      const main1 = await reg1.ensureMainBoard();
      assert.ok(main1.xml.includes('cardRef="project:card_auth"'));
      // Original legacy file preserved untouched
      const legacyStillThere = await readFile(legacyJsonPath, "utf8");
      assert.ok(legacyStillThere.includes("Legacy Arch"));

      // Repeated startup is idempotent (does not overwrite user edits in diagrams/main.drawio)
      const edited = await reg1.patch(
        "main",
        { nodes: [{ id: "new_box", title: "Added After Migration" }] },
        { expectedEtag: main1.etag },
      );
      const reg1Reload = new DiagramRegistry(wsLegacyJson);
      const afterRestart = await reg1Reload.ensureMainBoard();
      assert.equal(afterRestart.etag, edited.board.etag);
      assert.ok(afterRestart.xml.includes("Added After Migration"));

      // Main deletion rejected for both "main" and case alias "MAIN"
      await assert.rejects(
        () => reg1Reload.delete("main", { expectedEtag: afterRestart.etag }),
        /Cannot delete/,
      );
      await assert.rejects(
        () => reg1Reload.delete("MAIN", { expectedEtag: afterRestart.etag }),
        /Cannot delete/,
      );

      // 2. Dual legacy migration: both `.buildboard/drawio/main.drawio` AND `.buildboard/boards/main.board.json` are preserved under distinct slugs
      const wsLegacyBoth = join(root, "ws-legacy-both");
      await mkdir(legacyDrawioDir(wsLegacyBoth), { recursive: true });
      await mkdir(legacyBoardsDir(wsLegacyBoth), { recursive: true });
      const rawLegacyDrawio = patchDrawioXml(makeEmptyDrawioXml("Copied"), {
        nodes: [{ id: "legacy_node", title: "Copied Verbatim" }],
      }).xml;
      await writeFile(join(legacyDrawioDir(wsLegacyBoth), "main.drawio"), rawLegacyDrawio, "utf8");
      await writeFile(
        join(legacyBoardsDir(wsLegacyBoth), "main.board.json"),
        JSON.stringify({
          title: "Legacy Cards",
          nodes: {
            c1: { id: "c1", kind: "card", title: "Linked", cardRef: "project:card_keep", x: 10, y: 10, w: 200, h: 80 },
          },
          edges: {},
        }),
        "utf8",
      );
      const reg2 = new DiagramRegistry(wsLegacyBoth);
      const migrated2 = await reg2.ensureMainBoard();
      assert.equal(migrated2.xml, rawLegacyDrawio);
      const legacyCardsBoard = await reg2.get("legacy-cards-main");
      assert.ok(legacyCardsBoard);
      assert.ok(legacyCardsBoard.xml.includes('cardRef="project:card_keep"'));

      // Reject structurally empty <mxfile/> BEFORE committing
      await assert.rejects(
        () => reg2.saveXml("main", "<mxfile/>", { expectedEtag: migrated2.etag }),
        /Invalid Draw\.io XML/,
      );

      // 3. Preserve corrupt main.drawio without overwriting on startup
      const wsCorrupt = join(root, "ws-corrupt");
      await mkdir(projectDiagramsDir(wsCorrupt), { recursive: true });
      await writeFile(projectDiagramPath(wsCorrupt, "main"), "<mxfile><broken", "utf8");
      const reg3 = new DiagramRegistry(wsCorrupt);
      const corruptMain = await reg3.ensureMainBoard();
      assert.equal(corruptMain.corrupt, true);
      assert.equal(await readFile(projectDiagramPath(wsCorrupt, "main"), "utf8"), "<mxfile><broken");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinks inside .buildboard storage directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-sym-"));
    try {
      const wsDir = join(root, "ws");
      const outside = join(root, "outside");
      await mkdir(join(wsDir, ".buildboard"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(wsDir, ".buildboard", "diagrams"));

      const reg = new DiagramRegistry(wsDir);
      await assert.rejects(() => reg.ensureMainBoard(), /symlink rejected/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves YAML block-list tags, nested unknown frontmatter, shared global card revisions, and compact runs", async () => {
    const raw = [
      "---",
      'id: "wrong_id"',
      'title: "Architecture ADR"',
      "kind: research",
      "tags:",
      "  - architecture",
      '  - "drawio"',
      "owner:",
      "  team: platform",
      "  reviewers:",
      "    - alice",
      "---",
      "",
      "See [[Gateway]].",
      "",
    ].join("\n");

    const parsed = parseCard(raw, { id: "card_filename", scope: "project" });
    assert.equal(parsed.id, "card_filename");
    assert.deepEqual(parsed.tags, ["architecture", "drawio"]);
    const roundTripped = serializeCard(parsed);
    assert.match(roundTripped, /owner:\n  team: platform\n  reviewers:\n    - alice/);
    const reparsed = parseCard(roundTripped, { id: "card_filename", scope: "project" });
    assert.deepEqual(reparsed.tags, ["architecture", "drawio"]);

    // Shared global card store bumps libraryRevision across workspaces
    const root = await mkdtemp(join(tmpdir(), "bb-pool-"));
    try {
      const dataDir = join(root, "data");
      const wsA = join(root, "ws-a");
      const wsB = join(root, "ws-b");
      await mkdir(wsA, { recursive: true });
      await mkdir(wsB, { recursive: true });

      const pool = new WorkspacePool(dataDir);
      const svcA = await pool.resolve(wsA);
      const svcB = await pool.resolve(wsB);
      const revBefore = svcA.cards.revision;

      await svcB.cards.write({ scope: "global", title: "Shared Rule", body: "Global content" });
      assert.ok(svcA.cards.revision > revBefore, "global card write must bump revision visible to wsA");

      // RunService truncates persisted brief to compact preview and preserves corrupt runs.json
      const bigBrief = "X".repeat(2000);
      const run = await svcA.runs.create({
        kind: "research",
        boardSlug: "main",
        pageId: "main",
        boardEtag: "abc123",
        brief: bigBrief,
        cardRefs: ["project:card_1"],
      });
      assert.ok(run.brief.length <= 600);

      const wsCorrupt = join(root, "ws-corrupt-runs");
      await mkdir(join(wsCorrupt, ".buildboard"), { recursive: true });
      await writeFile(projectRunsPath(wsCorrupt), "{corrupt", "utf8");
      const corruptRuns = new RunService(wsCorrupt);
      await corruptRuns.load();
      assert.equal(corruptRuns.isCorrupt, true);
      await assert.rejects(
        () => corruptRuns.create({ kind: "research", boardSlug: "main", brief: "x" }),
        /corrupt runs ledger preserved/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
