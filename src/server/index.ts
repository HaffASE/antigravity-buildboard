#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createBuildboardServer } from "./create-server.js";

function parseArgs(argv: string[]): {
  dataDir: string;
  htmlPath?: string;
  drawioOrigin?: string;
} {
  let dataDir =
    process.env.BUILDBOARD_DATA_DIR ||
    join(homedir(), ".gemini", "antigravity", "buildboard-data");
  let htmlPath = process.env.BUILDBOARD_APP_HTML;
  let drawioOrigin = process.env.BUILDBOARD_DRAWIO_ORIGIN;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--html=")) {
      htmlPath = arg.slice("--html=".length);
    } else if (arg === "--html" && argv[i + 1]) {
      htmlPath = argv[++i];
    } else if (arg.startsWith("--drawio-origin=")) {
      drawioOrigin = arg.slice("--drawio-origin=".length);
    } else if (arg === "--drawio-origin" && argv[i + 1]) {
      drawioOrigin = argv[++i];
    }
  }

  return {
    dataDir: resolve(dataDir),
    htmlPath: htmlPath ? resolve(htmlPath) : undefined,
    drawioOrigin,
  };
}

const config = parseArgs(process.argv.slice(2));

// Share one server+pool factory instance per stdio session
serveStdio(
  () => {
    const { server } = createBuildboardServer(config);
    return server;
  },
  {
    onerror: (error) => {
      process.stderr.write(`[buildboard] stdio error: ${error.message}\n`);
    },
  },
);
