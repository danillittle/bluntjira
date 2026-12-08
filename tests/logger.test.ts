import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JiraClient } from "../src/jira-client.js";
import { initLogger, log } from "../src/logger.js";
import { registerTools } from "../src/tools.js";

test("the log records failed tool calls without Jira's error text, JQL or the token", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "bluntjira-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "bluntjira.log");
  initLogger(file);
  const jira = new JiraClient({ url: "https://jira.example.com", token: "log-test-token" }, {
    fetch: async () => Response.json({ errorMessages: ["The value 'SECRET-PROJ' does not exist"] }, { status: 400 }),
  });
  const server = new McpServer({ name: "bluntjira", version: "0.3.0" });
  registerTools(server, jira);
  const client = new Client({ name: "logger-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(() => client.close());
  const result = await client.callTool({ name: "search_issues", arguments: { jql: "project = SECRET-PROJ" } });
  assert.equal(result.isError, true);
  const logged = await readFile(file, "utf8");
  assert.match(logged, /"event":"tool.error"/);
  assert.match(logged, /"status":400/);
  for (const secret of ["SECRET-PROJ", "log-test-token"]) assert.ok(!logged.includes(secret), secret);
});

test("the log rotates while the server runs, not only at startup", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "bluntjira-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "bluntjira.log");
  await writeFile(file, "x".repeat(150));
  initLogger(file, 200);
  for (let i = 0; i < 10; i++) log("info", "tick", { i });
  // The current file may not exist yet if the last write triggered the rotation.
  const size = async (name: string) => (await stat(name).catch(() => ({ size: 0 }))).size;
  assert.ok(await size(`${file}.1`) > 200);
  assert.ok(await size(file) <= 200);
  await writeFile(file, "x".repeat(150));
  initLogger(file, 100);
  assert.equal(await size(file), 0, "an oversized log rotates at startup");
});
