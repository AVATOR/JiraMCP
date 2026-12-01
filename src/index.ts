#!/usr/bin/env node
import dotenv from "dotenv";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { startHttpServer } from "./http-server.js";
import { Metrics } from "./metrics.js";
import { createCaches, createServer, packageVersion, projectRoot } from "./server.js";
import { errorMessage } from "./errors.js";

// Each project can carry its own .env in the directory the server is started from; only
// when there is none, the .env next to the MCP code (dist/ or src/ -> ..) is used. The
// files are never mixed, so one site's URL cannot pair with another site's token.
// dotenv never overrides, so variables set by the client win; quiet keeps it from
// writing to stdout, which carries the MCP protocol.
const cwdEnv = path.resolve(".env");
dotenv.config({
  path: existsSync(cwdEnv) ? cwdEnv : path.join(projectRoot, ".env"),
  quiet: true
});

/** Builds the server from the environment and serves it over stdio, or over HTTP with MCP_TRANSPORT=http. */
async function main() {
  const config = await loadConfig(process.env);
  const { jira, issueCacheTtlMs, limits, downloadDir } = config;
  // stdout carries the MCP protocol, so debug lines go to stderr.
  const debugLog = config.debug ? (line: string) => console.error(`[jira-mcp] ${line}`) : undefined;

  if (config.transport === "http") {
    const { host, port, token, rateLimitPerMinute } = config.http;
    // One cache for all requests; downloads write to the server's disk, so they stay off.
    const caches = createCaches({ issueCacheTtlMs });
    const metrics = new Metrics();
    const running = await startHttpServer({
      metrics,
      version: packageVersion,
      host,
      port,
      token,
      rateLimitPerMinute,
      createServer: () => createServer(jira, { caches, downloads: false, debugLog, metrics, limits })
    });
    console.error(`jira-readonly-mcp listening on http://${host}:${running.port}/mcp`);
    return;
  }

  const server = createServer(jira, { issueCacheTtlMs, debugLog, downloadDir, limits });
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error(errorMessage(error));
  process.exit(1);
});
