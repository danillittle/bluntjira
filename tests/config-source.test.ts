import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createHome } from "./fixtures/home.js";
import { createMockJira } from "./fixtures/mock-jira.js";

const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));
const env = { JIRA_URL: "https://jira.example.com", JIRA_TOKEN: "env-secret-token" };

function launch(home: string, overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [entry], {
    env: { HOME: home, USERPROFILE: home, ...overrides },
    input: "", encoding: "utf8", timeout: 3000,
  });
}

test("CLI starts with Jira settings from environment variables", async (t) => {
  const jira = await createMockJira();
  t.after(jira.close);
  const home = await createHome(t);
  const child = spawn(process.execPath, [entry], {
    env: { HOME: home, USERPROFILE: home, ...env, JIRA_URL: jira.url, NODE_EXTRA_CA_CERTS: jira.certificate },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.stdin.end();
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.equal(stderr, "");
});

test("CLI names every missing environment variable", async (t) => {
  const result = launch(await createHome(t));
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /environment variables: JIRA_URL, JIRA_TOKEN\. Set them in the MCP server config/);
});

test("CLI reports invalid environment variables without exposing their values", async (t) => {
  const result = launch(await createHome(t), { JIRA_URL: "invalid-url-secret", JIRA_TOKEN: env.JIRA_TOKEN });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /environment variables: JIRA_URL\./);
  for (const secret of [env.JIRA_TOKEN, "invalid-url-secret"]) assert.ok(!result.stderr.includes(secret));
});
