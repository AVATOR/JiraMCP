// The allowlists at client level: every issue-, attachment- and page-scoped method applies them the same way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { json, makeClients } from "./client-test-support.js";

const scoped = { allowedProjects: ["ABC"] };

test("every issue-scoped Jira method refuses another project before any request", async () => {
  const { jira, calls } = makeClients({}, scoped);
  const graphOptions = { depth: 1, maxNodes: 5, hierarchy: true, children: false };

  const reads: [string, (key: string) => Promise<unknown>][] = [
    ["getIssue", (key) => jira.getIssue(key)],
    ["getComments", (key) => jira.getComments(key)],
    ["getComment", (key) => jira.getComment(key, "1")],
    ["findComments", (key) => jira.findComments(key, { limit: 5, order: "desc" })],
    ["getAttachments", (key) => jira.getAttachments(key)],
    ["getChangelog", (key) => jira.getChangelog(key)],
    ["getWorklogs", (key) => jira.getWorklogs(key)],
    ["getTransitions", (key) => jira.getTransitions(key)],
    ["getRemoteLinks", (key) => jira.getRemoteLinks(key)],
    ["getIssueGraph", (key) => jira.getIssueGraph(key, graphOptions)]
  ];

  for (const [name, read] of reads) {
    await assert.rejects(() => read("SECRET-1"), /not allowed by JIRA_ALLOWED_PROJECTS/, name);
    await assert.rejects(() => read("10001"), /not an issue key/, `${name} with a numeric id`);
  }

  assert.equal(calls.length, 0);
});

test("issue keys are trimmed before they are checked and used", async () => {
  const { jira, calls } = makeClients({ "/rest/api/3/issue/ABC-1": () => json({ key: "ABC-1", fields: {} }) }, scoped);

  await jira.getIssue(" ABC-1 ");

  assert.equal(calls[0].url.pathname, "/rest/api/3/issue/ABC-1");
  await assert.rejects(() => jira.getIssue(" SECRET-1"), /not allowed/);
});

test("an issue that moved to another project does not give up its attachments", async () => {
  const { jira } = makeClients(
    {
      "/rest/api/3/issue/ABC-1": () => json({ key: "SECRET-9", fields: { attachment: [{ id: "5" }] } })
    },
    scoped
  );

  await assert.rejects(() => jira.getAttachments("ABC-1"), /SECRET/);
});

test("with an allowlist an attachment is only served after it was listed through an allowed issue", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jira-guard-"));
  try {
    const { jira, calls } = makeClients(
      {
        "/rest/api/3/issue/ABC-1": () => json({ key: "ABC-1", fields: { attachment: [{ id: "10" }] } }),
        "/rest/api/3/attachment/10": () => json({ id: "10", filename: "a.txt" }),
        "/rest/api/3/attachment/99": () => json({ id: "99", filename: "secret.txt" }),
        "/rest/api/3/attachment/content/10": () => new Response("hello", { headers: { "content-type": "text/plain" } })
      },
      scoped
    );

    await assert.rejects(() => jira.getAttachmentMeta("10"), /JIRA_ALLOWED_PROJECTS requires the issue/);
    await assert.rejects(() => jira.downloadAttachment("10", path.join(dir, "x"), false), /requires the issue/);
    assert.equal(calls.length, 0);

    // The issue key verifies the attachment on the spot.
    assert.equal((await jira.getAttachmentMeta("10", "ABC-1")).filename, "a.txt");
    await assert.rejects(() => jira.getAttachmentMeta("99", "ABC-1"), /does not belong to ABC-1/);
    await assert.rejects(() => jira.getAttachmentMeta("10", "SECRET-1"), /not allowed/);

    // Listing the issue's attachments makes them readable for the following calls, as the tools do.
    await jira.getAttachments("ABC-1");
    assert.equal((await jira.getAttachmentMeta("10")).filename, "a.txt");
    const target = path.join(dir, "a.txt");
    await jira.downloadAttachment("10", target, false);
    assert.equal(await readFile(target, "utf8"), "hello");
    await assert.rejects(() => jira.getAttachmentMeta("99"), /requires the issue/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("without an allowlist attachments are served by id alone", async () => {
  const { jira } = makeClients({ "/rest/api/3/attachment/10": () => json({ id: "10", filename: "a.txt" }) });

  assert.equal((await jira.getAttachmentMeta("10")).filename, "a.txt");
});

test("sprint pages lose the issues of other projects, filters expose only their name and JQL", async () => {
  const { jira } = makeClients(
    {
      "/rest/agile/1.0/sprint/9/issue": () =>
        json({ issues: [{ key: "ABC-1" }, { key: "SECRET-2" }, { key: "nope" }], total: 3, startAt: 0 }),
      "/rest/api/3/filter/10": () => json({ id: "10", name: "Mine", jql: "project = SECRET" }),
      "/rest/api/3/filter/search": () => json({ values: [{ id: "10", name: "Mine", jql: "project = SECRET" }] })
    },
    scoped
  );

  const sprint = await jira.getSprintIssues("9", { limit: 50, startAt: 0 });
  assert.deepEqual(
    sprint.issues?.map((issue) => issue.key),
    ["ABC-1"]
  );

  assert.equal((await jira.getFilter("10")).jql, "project = SECRET");
  assert.equal((await jira.findFilters({ limit: 5 })).length, 1);

  // Running the filter's JQL is restricted to the allowed projects like any other search.
  const { jira: searching, calls } = makeClients({ "/rest/api/3/search/jql": () => json({ issues: [] }) }, scoped);
  await searching.searchIssues({ jql: "project = SECRET" });
  assert.equal(calls[0].url.searchParams.get("jql"), 'project in ("ABC") AND (project = SECRET)');
});

test("after a page is loaded its space is known, so the next call for it needs no second page request", async () => {
  const { confluence, calls } = makeClients(
    {
      "/wiki/api/v2/spaces": () => json({ results: [{ id: "100", key: "DOCS" }] }),
      "/wiki/api/v2/pages/1": () => json({ id: "1", title: "Public", spaceId: "100", body: {} }),
      "/wiki/api/v2/pages/1/ancestors": () => json({ results: [] }),
      "/wiki/api/v2/pages/1/children": () => json({ results: [] })
    },
    { allowedSpaces: ["DOCS"] }
  );
  const pageRequests = () => calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/pages/1").length;

  await confluence.getPage("1");
  await confluence.getAncestors("1");
  await confluence.getChildren("1", 5);

  assert.equal(pageRequests(), 1);
});

test("pages are refused when their space is not allowed, whether or not they were loaded before", async () => {
  const { confluence } = makeClients(
    {
      "/wiki/api/v2/spaces": () => json({ results: [{ id: "100", key: "DOCS" }] }),
      "/wiki/api/v2/pages/2": () => json({ id: "2", title: "Payroll", spaceId: "200", body: {} }),
      "/wiki/api/v2/pages/2/children": () => json({ results: [{ id: "3" }] })
    },
    { allowedSpaces: ["DOCS"] }
  );

  await assert.rejects(() => confluence.getPage("2"), /CONFLUENCE_ALLOWED_SPACES/);
  await assert.rejects(() => confluence.getChildren("2", 5), /CONFLUENCE_ALLOWED_SPACES/);
});
