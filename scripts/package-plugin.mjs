import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const projectRoot = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
const pluginManifest = JSON.parse(
  readFileSync(join(projectRoot, "plugin", "plugin.json"), "utf8"),
);

if (pkg.version !== pluginManifest.version) {
  console.error(
    `Version mismatch: package.json (${pkg.version}) !== plugin/plugin.json (${pluginManifest.version})`,
  );
  process.exit(1);
}

const uiBundle = join(projectRoot, "dist", "index.html");
const serverOut = join(projectRoot, "dist", "server.mjs");

if (!existsSync(uiBundle)) {
  console.error(`Missing built UI bundle: ${uiBundle}. Run "pnpm run build" first.`);
  process.exit(1);
}

const uiBytes = statSync(uiBundle).size;
const MAX_HTML_BYTES = 10 * 1024 * 1024;
const WARN_HTML_BYTES = 750 * 1024;
if (uiBytes === 0 || uiBytes > MAX_HTML_BYTES) {
  console.error(
    `UI bundle size invalid (${uiBytes} bytes; must be 1..${MAX_HTML_BYTES})`,
  );
  process.exit(1);
}
if (uiBytes > WARN_HTML_BYTES) {
  console.warn(
    `[warn] UI bundle ${(uiBytes / 1024).toFixed(1)} KiB exceeds target budget ${(WARN_HTML_BYTES / 1024).toFixed(0)} KiB`,
  );
}

// 1. Bundle MCP server into a single self-contained Node ESM file
await build({
  entryPoints: [join(projectRoot, "src", "server", "index.ts")],
  outfile: serverOut,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: false,
  sourcemap: false,
  banner: {
    js: 'import { createRequire as __bbCreateRequire } from "node:module"; const require = __bbCreateRequire(import.meta.url);',
  },
});

// 2. Assemble clean self-contained plugin directory under release/buildboard/
const releaseDir = join(projectRoot, "release");
const stageDir = join(releaseDir, "buildboard");
rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(join(stageDir, "dist"), { recursive: true });

cpSync(join(projectRoot, "plugin"), stageDir, { recursive: true, force: true });
cpSync(serverOut, join(stageDir, "dist", "server.mjs"), { force: true });
cpSync(uiBundle, join(stageDir, "dist", "app.html"), { force: true });

for (const docFile of ["README.md", "LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
  const src = join(projectRoot, docFile);
  if (existsSync(src)) {
    cpSync(src, join(stageDir, docFile), { force: true });
  }
}

for (const required of [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "LICENSE",
  "dist/server.mjs",
  "dist/app.html",
]) {
  if (!existsSync(join(stageDir, required))) {
    throw new Error(`Packaged plugin missing required file: ${required}`);
  }
}

// 3. Create release .zip archives (plugin.json at archive root for `agy plugin validate <zip>`)
const versionedZipName = `buildboard-v${pkg.version}.zip`;
const latestZipName = "buildboard.zip";
const versionedZipPath = join(releaseDir, versionedZipName);
const latestZipPath = join(releaseDir, latestZipName);

execFileSync("zip", ["-rq", versionedZipPath, "."], { cwd: stageDir });
cpSync(versionedZipPath, latestZipPath, { force: true });

const sha256 = (filePath) =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

const checksumLines = [
  `${sha256(versionedZipPath)}  ${versionedZipName}`,
  `${sha256(latestZipPath)}  ${latestZipName}`,
];
writeFileSync(
  join(releaseDir, "SHA256SUMS.txt"),
  `${checksumLines.join("\n")}\n`,
  "utf8",
);

const serverBytes = statSync(serverOut).size;
const zipBytes = statSync(versionedZipPath).size;
console.log(
  `Packaged Buildboard v${pkg.version} into ${releaseDir}\n` +
    `  server.mjs: ${(serverBytes / 1024).toFixed(1)} KiB\n` +
    `  app.html:   ${(uiBytes / 1024).toFixed(1)} KiB (limit: 10240 KiB)\n` +
    `  archive:    ${versionedZipName} (${(zipBytes / 1024).toFixed(1)} KiB)`,
);
