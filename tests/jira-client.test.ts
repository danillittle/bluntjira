import assert from "node:assert/strict";
import { test } from "node:test";
import { loadJiraConfig } from "../src/jira-client.js";

const validSettings = {
  JIRA_URL: "https://jira.example.com/jira/",
  JIRA_TOKEN: "opaque-token",
};

test("preserves Jira context path while loading settings", () => {
  assert.deepEqual(loadJiraConfig(validSettings), { url: "https://jira.example.com/jira", token: validSettings.JIRA_TOKEN });
});

test("normalizes root URL without changing the token", () => {
  const config = loadJiraConfig({ ...validSettings, JIRA_URL: "https://jira.example.com///" });
  assert.equal(config.url, "https://jira.example.com");
  assert.equal(config.token, validSettings.JIRA_TOKEN);
});

for (const [key, values] of [
  ["JIRA_URL", [undefined, "", "   "]],
  ["JIRA_TOKEN", [undefined, "", " opaque-token", "a b", "a\r\nb", "token-é"]],
] as const) {
  for (const value of values) {
    test(`rejects ${key} when ${JSON.stringify(value)} without exposing the token`, () => {
      assert.throws(() => loadJiraConfig({ ...validSettings, [key]: value }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(key));
        assert.ok(!error.message.includes(validSettings.JIRA_TOKEN));
        return true;
      });
    });
  }
}

for (const url of [
  "not-a-url", "http://jira.example.com", "ftp://jira.example.com",
  "https://embedded-user:embedded-secret@jira.example.com/jira",
  "https://jira.example.com/jira?token=embedded-secret",
  "https://jira.example.com/jira#embedded-secret", "https://jira.example.com/jira?", "https://jira.example.com/jira#",
]) {
  test(`rejects unsafe or invalid URL ${url}`, () => {
    assert.throws(() => loadJiraConfig({ ...validSettings, JIRA_URL: url }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /JIRA_URL/);
      assert.ok(!error.message.includes("embedded-secret"));
      assert.ok(!error.message.includes(url));
      return true;
    });
  });
}

test("reports all missing settings without including secret values", () => {
  assert.throws(() => loadJiraConfig({ JIRA_URL: "invalid-url-secret" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const key of ["JIRA_URL", "JIRA_TOKEN"]) assert.ok(error.message.includes(key));
    assert.ok(!error.message.includes("invalid-url-secret"));
    return true;
  });
});
