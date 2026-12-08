#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, JiraClient, loadJiraConfig } from "./jira-client.js";
import { registerTools } from "./tools.js";
import { initLogger, log, logPath } from "./logger.js";

// Source: https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/docs/server.md#stdio
// The nearest package.json is the package's own: next to dist/ when installed, the repo root in tests.
const { version } = JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, "utf8")) as { version: string };

async function main(): Promise<void> {
  initLogger();
  log("info", "server.start", { version, pid: process.pid, logFile: logPath() });
  const config = loadJiraConfig(process.env);
  const server = new McpServer({ name: "bluntjira", version });
  const jira = new JiraClient(config);
  registerTools(server, jira);
  let stopping = false;
  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    log("info", "server.stop");
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    jira.close();
    await server.close();
  }
  function stop(): void {
    void shutdown().catch(() => {
      process.stderr.write("Unable to close bluntjira cleanly\n");
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  // SDK stdio handles data/errors, but EOF needs an explicit shutdown hook.
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  server.server.onclose = stop;
  try {
    await server.connect(new StdioServerTransport());
  } catch (error: unknown) {
    await shutdown();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : "Unable to start bluntjira";
  log("error", "server.start_failed", { message });
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
