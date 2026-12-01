// loadConfig and its parsers: every rule of the environment, tested with plain objects.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { loadConfig, parseAttachmentRoots, parseMaxResponseChars } from "./config.js";

const base = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "me@acme.com", JIRA_API_TOKEN: "t" };
const token = () => Promise.resolve("from-resolver");

test("loadConfig reads the connection, allowlists and defaults", async () => {
  const config = await loadConfig(
    {
      ...base,
      JIRA_DEFAULT_PROJECT: " ABC ",
      JIRA_CUSTOM_FIELDS: "customfield_1:points",
      JIRA_ALLOWED_PROJECTS: "abc, DEF",
      CONFLUENCE_ALLOWED_SPACES: "ENG"
    },
    token
  );

  assert.equal(config.jira.apiToken, "from-resolver");
  assert.equal(config.jira.defaultProject, "ABC");
  assert.deepEqual(config.jira.customFields, [{ id: "customfield_1", alias: "points" }]);
  assert.ok(config.jira.allowedProjects?.length === 2 && config.jira.allowedSpaces?.length === 1);
  assert.equal(config.transport, "stdio");
  assert.equal(config.debug, false);
  assert.equal(config.issueCacheTtlMs, undefined);
  assert.equal(config.downloadDir, path.join(os.tmpdir(), "jira-attachments"));
  assert.deepEqual(config.limits, { maxResponseChars: 60_000, attachmentRoots: [] });
  assert.deepEqual(config.http, { host: "127.0.0.1", port: 3000, token: undefined, rateLimitPerMinute: undefined });
});

test("loadConfig names the variable that is missing or invalid", async () => {
  await assert.rejects(
    loadConfig({ ...base, JIRA_BASE_URL: " " }, token),
    /Missing required environment variable: JIRA_BASE_URL/
  );
  await assert.rejects(loadConfig({ ...base, JIRA_EMAIL: "" }, token), /JIRA_EMAIL/);
  await assert.rejects(
    loadConfig({ ...base, JIRA_ISSUE_CACHE_SECONDS: "-1" }, token),
    /JIRA_ISSUE_CACHE_SECONDS must be/
  );
  await assert.rejects(
    loadConfig({ ...base, MCP_TRANSPORT: "smoke" }, token),
    /MCP_TRANSPORT must be "stdio" or "http", got "smoke"/
  );
  await assert.rejects(loadConfig({ ...base, MCP_TRANSPORT: "http", MCP_HTTP_PORT: "70000" }, token), /MCP_HTTP_PORT/);
  await assert.rejects(
    loadConfig({ ...base, MCP_TRANSPORT: "http", MCP_HTTP_RATE_LIMIT: "1.5" }, token),
    /MCP_HTTP_RATE_LIMIT must be a whole number/
  );
});

test("loadConfig reads the HTTP transport, cache, debug and download settings", async () => {
  const config = await loadConfig(
    {
      ...base,
      MCP_TRANSPORT: " HTTP ",
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_HTTP_PORT: "0",
      MCP_HTTP_TOKEN: " secret ",
      MCP_HTTP_RATE_LIMIT: "0",
      JIRA_ISSUE_CACHE_SECONDS: "2.5",
      JIRA_MCP_DEBUG: "TRUE",
      JIRA_ATTACHMENT_DIR: "/data/att",
      JIRA_MAX_RESPONSE_CHARS: "0"
    },
    token
  );

  assert.equal(config.transport, "http");
  assert.deepEqual(config.http, { host: "0.0.0.0", port: 0, token: "secret", rateLimitPerMinute: 0 });
  assert.equal(config.issueCacheTtlMs, 2500);
  assert.equal(config.debug, true);
  assert.equal(config.downloadDir, "/data/att");
  assert.equal(config.limits.maxResponseChars, 0);
});

test("parseMaxResponseChars keeps the default for anything but a whole number of 0 or more", () => {
  assert.equal(parseMaxResponseChars("500"), 500);
  assert.equal(parseMaxResponseChars("0"), 0);
  for (const bad of [undefined, "", "abc", "-5", "1.5"]) {
    assert.equal(parseMaxResponseChars(bad), 60_000, String(bad));
  }
});

test("parseAttachmentRoots splits like PATH, resolves ~ and drops blanks", () => {
  const raw = ["~/shots", "", "/var/data", " rel/dir "].join(path.delimiter);

  assert.deepEqual(parseAttachmentRoots(raw, "/home/me"), [
    path.resolve("/home/me/shots"),
    path.resolve("/var/data"),
    path.resolve("rel/dir")
  ]);
  assert.deepEqual(parseAttachmentRoots(undefined), []);
});
