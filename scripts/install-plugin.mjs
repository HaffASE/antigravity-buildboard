import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const projectRoot = resolve(import.meta.dirname, "..");
const pluginsRoot = join(homedir(), ".gemini", "config", "plugins");
const targetDir = join(pluginsRoot, "buildboard");
const uiBundle = join(projectRoot, "dist", "index.html");
const serverOut = join(projectRoot, "dist", "server.mjs");

if (!existsSync(uiBundle)) {
  console.error(`Missing built UI bundle: ${uiBundle}. Run "pnpm run build" first.`);
  process.exit(1);
}

const uiBytes = statSync(uiBundle).size;
const MAX_HTML_BYTES = 10 * 1024 * 1024;
if (uiBytes === 0 || uiBytes > MAX_HTML_BYTES) {
  console.error(
    `UI bundle size invalid (${uiBytes} bytes; must be 1..${MAX_HTML_BYTES})`,
  );
  process.exit(1);
}

// 1. Bundle server into a self-contained Node ESM file
await build({
  entryPoints: [join(projectRoot, "src", "server", "index.ts")],
  outfile: serverOut,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: false,
  sourcemap: true,
  banner: {
    js: 'import { createRequire as __bbCreateRequire } from "node:module"; const require = __bbCreateRequire(import.meta.url);',
  },
});

// 2. Stage complete replacement into sibling temp dir before touching active install
mkdirSync(pluginsRoot, { recursive: true });
const nonce = `${process.pid}-${randomBytes(4).toString("hex")}`;
const stageDir = join(pluginsRoot, `.buildboard.stage.${nonce}`);
const backupDir = join(pluginsRoot, `.buildboard.bak.${nonce}`);

try {
  mkdirSync(join(stageDir, "dist"), { recursive: true });
  cpSync(join(projectRoot, "plugin"), stageDir, { recursive: true, force: true });
  cpSync(serverOut, join(stageDir, "dist", "server.mjs"), { force: true });
  cpSync(`${serverOut}.map`, join(stageDir, "dist", "server.mjs.map"), { force: true });
  cpSync(uiBundle, join(stageDir, "dist", "app.html"), { force: true });

  // Include MIT license and third-party license notices (Apache-2.0 / MIT)
  for (const noticeFile of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
    const src = join(projectRoot, noticeFile);
    if (existsSync(src)) {
      cpSync(src, join(stageDir, noticeFile), { force: true });
    }
  }

  // Validate staged bundle before swapping
  for (const required of [
    "plugin.json",
    "mcp_config.json",
    "dist/server.mjs",
    "dist/app.html",
  ]) {
    if (!existsSync(join(stageDir, required))) {
      throw new Error(`Staged plugin missing required file: ${required}`);
    }
  }

  // 3. Atomic swap with rollback if target rename fails
  const hadExisting = existsSync(targetDir);
  if (hadExisting) {
    renameSync(targetDir, backupDir);
  }
  try {
    renameSync(stageDir, targetDir);
  } catch (swapErr) {
    if (hadExisting && existsSync(backupDir)) {
      renameSync(backupDir, targetDir);
    }
    throw swapErr;
  }
  if (hadExisting && existsSync(backupDir)) {
    rmSync(backupDir, { recursive: true, force: true });
  }
} catch (err) {
  if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
  console.error(`Plugin installation failed (existing install preserved):`, err);
  process.exit(1);
}

const serverBytes = statSync(serverOut).size;
console.log(
  `Installed Buildboard plugin atomically to ${targetDir}\n` +
    `  server.mjs: ${(serverBytes / 1024).toFixed(1)} KiB\n` +
    `  app.html:   ${(uiBytes / 1024).toFixed(1)} KiB (limit: 10240 KiB)`,
);
