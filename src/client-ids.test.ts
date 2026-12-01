// Ids that reach an API path must be plain ids: "..", slashes and whitespace would change the endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, makeClients } from "./client-test-support.js";

const BAD_IDS = ["..", ".", "../x", "a/b", "a b", "", "ABC-1/comment", "a?b", "a#b"];

const ok = () => json({ key: "ABC-1", id: "1", fields: {}, comments: [], values: [], results: [] });

test("Jira ids are validated before any request is made", async () => {
  const { jira, calls } = makeClients({});

  for (const bad of BAD_IDS) {
    const label = JSON.stringify(bad);
    await assert.rejects(() => jira.getIssue(bad), /Invalid issue key/, `getIssue ${label}`);
    await assert.rejects(() => jira.getComments(bad), /Invalid issue key/, `getComments ${label}`);
    await assert.rejects(() => jira.getComment("ABC-1", bad), /Invalid comment id/, `getComment ${label}`);
    await assert.rejects(() => jira.getAttachmentMeta(bad), /Invalid attachment id/, `getAttachmentMeta ${label}`);
    await assert.rejects(
      () => jira.downloadAttachment(bad, "/nonexistent/file", false),
      /Invalid attachment id/,
      `downloadAttachment ${label}`
    );
    await assert.rejects(() => jira.getFilter(bad), /Invalid filter id/, `getFilter ${label}`);
    await assert.rejects(() => jira.getProject(bad), /Invalid project key/, `getProject ${label}`);
    await assert.rejects(() => jira.getSprints(bad), /Invalid board id/, `getSprints ${label}`);
    await assert.rejects(
      () => jira.getSprintIssues(bad, { limit: 5, startAt: 0 }),
      /Invalid sprint id/,
      `getSprintIssues ${label}`
    );
    await assert.rejects(() => jira.getChangelog(bad), /Invalid issue key/, `getChangelog ${label}`);
    await assert.rejects(() => jira.getWorklogs(bad), /Invalid issue key/, `getWorklogs ${label}`);
    await assert.rejects(() => jira.getTransitions(bad), /Invalid issue key/, `getTransitions ${label}`);
    await assert.rejects(() => jira.getRemoteLinks(bad), /Invalid issue key/, `getRemoteLinks ${label}`);
    await assert.rejects(() => jira.getAttachments(bad), /Invalid issue key/, `getAttachments ${label}`);
  }

  assert.equal(calls.length, 0);
});

test("Jira ids are validated under an allowlist too", async () => {
  const { jira, calls } = makeClients({}, { allowedProjects: ["ABC"] });

  await assert.rejects(() => jira.getIssue("../x"));
  await assert.rejects(() => jira.getSprints(".."), /Invalid board id/);
  await assert.rejects(() => jira.getFilter(".."), /Invalid filter id/);
  assert.equal(calls.length, 0);
});

test("normal Jira ids still reach their endpoints", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1": ok,
    "/rest/api/3/issue/10001": ok,
    "/rest/api/3/issue/ABC-1/comment/55": () => json({ id: "55" }),
    "/rest/api/3/attachment/77": () => json({ id: "77" }),
    "/rest/api/3/filter/10000": () => json({ id: "10000" }),
    "/rest/api/3/project/ABC": () => json({ key: "ABC" }),
    "/rest/agile/1.0/board/4/sprint": () => json({ values: [], isLast: true }),
    "/rest/agile/1.0/sprint/9/issue": () => json({ issues: [] })
  });

  await jira.getIssue("ABC-1");
  await jira.getIssue("10001");
  await jira.getComment("ABC-1", "55");
  await jira.getAttachmentMeta("77");
  await jira.getFilter("10000");
  await jira.getProject("ABC");
  await jira.getSprints("4");
  await jira.getSprintIssues("9", { limit: 5, startAt: 0 });

  assert.equal(calls.length, 8);
  assert.ok(calls.every((entry) => entry.url.pathname !== "/rest/api/3/comment"));
});

test("Confluence ids are validated before any request is made", async () => {
  const { confluence, calls } = makeClients({});

  for (const bad of BAD_IDS) {
    const label = JSON.stringify(bad);
    await assert.rejects(() => confluence.getPage(bad), /Invalid page id/, `getPage ${label}`);
    await assert.rejects(() => confluence.getPageVersion(bad, 1), /Invalid page id/, `getPageVersion ${label}`);
    await assert.rejects(() => confluence.getAncestors(bad), /Invalid page id/, `getAncestors ${label}`);
    await assert.rejects(() => confluence.getChildren(bad, 5), /Invalid page id/, `getChildren ${label}`);
    await assert.rejects(() => confluence.getAttachments(bad, 5), /Invalid page id/, `getAttachments ${label}`);
    await assert.rejects(() => confluence.getVersions(bad, 5), /Invalid page id/, `getVersions ${label}`);
    await assert.rejects(() => confluence.getComments(bad, "footer", 5), /Invalid page id/, `getComments ${label}`);
    await assert.rejects(
      () => confluence.getAttachmentMeta(bad),
      /Invalid attachment id/,
      `getAttachmentMeta ${label}`
    );
  }

  assert.equal(calls.length, 0);
});

test("normal Confluence ids still reach their endpoints and space keys are not treated as ids", async () => {
  const { confluence, calls } = makeClients({
    "/wiki/api/v2/pages/42": () => json({ id: "42", spaceId: "7" }),
    "/wiki/api/v2/pages/42/children": () => json({ results: [] }),
    "/wiki/api/v2/attachments/att1": () => json({ id: "att1" }),
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "7", key: "~abc123" }] }),
    "/wiki/api/v2/spaces/7/pages": () => json({ results: [] })
  });

  await confluence.getPage("42");
  await confluence.getChildren("42", 5);
  await confluence.getAttachmentMeta("att1");
  // A personal space key looks like ~abc123; it is a query value, never a path segment.
  await confluence.getSpacePages("~abc123", 5);

  assert.equal(calls.length, 5);
  assert.equal(calls[3].url.pathname, "/wiki/api/v2/spaces");
  assert.equal(calls[3].url.searchParams.get("keys"), "~abc123");
});
