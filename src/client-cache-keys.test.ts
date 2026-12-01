// Cache keys and lifetimes: issue keys are case-insensitive, and the page -> space lookup is short-lived.
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, makeClients } from "./client-test-support.js";
import { PAGE_SPACE_CACHE_TTL_MS } from "./confluence-client.js";

const issue = (key: string) => () => json({ key, fields: { summary: key } });

test("issue keys that differ only in case share their cache entries", async () => {
  const { jira, calls } = makeClients(
    {
      "/rest/api/3/issue/abc-1": issue("ABC-1"),
      "/rest/api/3/issue/ABC-1": issue("ABC-1"),
      "/rest/api/3/issue/abc-1/comment": () => json({ comments: [], total: 0 }),
      "/rest/api/3/issue/ABC-1/comment": () => json({ comments: [], total: 0 }),
      "/rest/api/3/issue/abc-1/comment/7": () => json({ id: "7" }),
      "/rest/api/3/issue/ABC-1/comment/7": () => json({ id: "7" })
    },
    { issueCacheTtlMs: 60_000 }
  );

  await jira.getIssue("abc-1");
  await jira.getIssue("ABC-1");
  await jira.getIssue("Abc-1");
  await jira.getComments("ABC-1");
  await jira.getComments("abc-1");
  await jira.getComment("abc-1", "7");
  await jira.getComment("ABC-1", "7");
  await jira.findComments("ABC-1", { limit: 3, order: "desc" });
  await jira.findComments("abc-1", { limit: 3, order: "desc" });

  // One request each for the issue, its comments, the single comment and the comment search.
  assert.equal(calls.length, 4);
});

test("the lean reads of the graph walk share entries across key case too", async () => {
  const { jira, calls } = makeClients(
    { "/rest/api/3/issue/ABC-1": issue("ABC-1"), "/rest/api/3/issue/abc-1": issue("ABC-1") },
    { issueCacheTtlMs: 60_000 }
  );
  const options = { depth: 1, maxNodes: 5, hierarchy: true, children: false };

  await jira.getIssueGraph("ABC-1", options);
  await jira.getIssueGraph("abc-1", options);

  assert.equal(calls.length, 1);
});

test("a page that moved into a forbidden space stops being readable within the page-space TTL", async (t) => {
  assert.equal(PAGE_SPACE_CACHE_TTL_MS, 60_000);
  const now = t.mock.method(Date, "now", () => 1_000_000);
  let spaceId = "100";
  const { confluence, calls } = makeClients(
    {
      "/wiki/api/v2/spaces": () => json({ results: [{ id: "100", key: "DOCS" }] }),
      "/wiki/api/v2/pages/5": () => json({ id: "5", spaceId }),
      "/wiki/api/v2/pages/5/children": () => json({ results: [] })
    },
    { allowedSpaces: ["DOCS"] }
  );
  const pageRequests = () => calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/pages/5").length;

  await confluence.getChildren("5", 5);
  assert.equal(pageRequests(), 1);

  // The page moves; until the TTL ends the remembered space is used.
  spaceId = "200";
  now.mock.mockImplementation(() => 1_000_000 + PAGE_SPACE_CACHE_TTL_MS - 1);
  await confluence.getChildren("5", 5);
  assert.equal(pageRequests(), 1);

  now.mock.mockImplementation(() => 1_000_000 + PAGE_SPACE_CACHE_TTL_MS + 1);
  await assert.rejects(() => confluence.getChildren("5", 5), /CONFLUENCE_ALLOWED_SPACES/);
  assert.equal(pageRequests(), 2);
});
