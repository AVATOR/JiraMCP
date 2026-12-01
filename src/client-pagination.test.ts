// Pagination and listing helpers of the clients: typed pages, tolerance for odd responses, page caps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, makeClients } from "./client-test-support.js";

test("a startAt listing follows pages until the total is reached", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1/worklog": (url) => {
      const start = Number(url.searchParams.get("startAt"));
      const worklogs = start === 0 ? [{ id: "1" }, { id: "2" }] : [{ id: "3" }];
      return json({ worklogs, total: 3 });
    }
  });

  const worklogs = await jira.getWorklogs("ABC-1");

  assert.deepEqual(
    worklogs.map((entry) => entry.id),
    ["1", "2", "3"]
  );
  assert.deepEqual(
    calls.map((entry) => entry.url.searchParams.get("startAt")),
    ["0", "2"]
  );
});

test("a listing whose items are not an array, or hold nulls, does not break the client", async () => {
  const { jira } = makeClients({
    "/rest/api/3/issue/ABC-1/changelog": () => json({ values: { oops: true }, isLast: true }),
    "/rest/api/3/filter/search": () => json({ values: [null, { id: "1", name: "Mine" }] }),
    "/rest/agile/1.0/board": () => json({ values: "nope" }),
    "/rest/api/3/issue/ABC-1/transitions": () => json({ transitions: null })
  });

  assert.deepEqual(await jira.getChangelog("ABC-1"), []);
  assert.deepEqual(await jira.findFilters({ limit: 5 }), [{ id: "1", name: "Mine" }]);
  assert.deepEqual(await jira.getBoards({ limit: 5 }), []);
  assert.deepEqual(await jira.getTransitions("ABC-1"), []);
});

test("comments since a date stop after the page cap even when every page is still fresh", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1/comment": () =>
      json({
        comments: Array.from({ length: 100 }, (_, index) => ({
          id: String(index),
          created: "2030-01-01T00:00:00.000Z"
        })),
        total: 1_000_000
      })
  });

  const result = await jira.findComments("ABC-1", { limit: 5, order: "desc", since: new Date("2020-01-01") });

  assert.equal(calls.length, 20);
  assert.equal(result.comments.length, 5);
});

const treePages = (ids: string[], next?: string) =>
  json({ results: ids.map((id) => ({ id, title: id })), ...(next ? { _links: { next } } : {}) });

test("the space tree resolves the space key once, however many pages it reads", async () => {
  const { confluence, calls } = makeClients({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": (url) => {
      const page = Number(url.searchParams.get("cursor") ?? "0");
      return page < 3
        ? treePages([`p${page}`], `/wiki/api/v2/spaces/10/pages?cursor=${page + 1}`)
        : treePages([`p${page}`]);
    }
  });

  const tree = await confluence.getSpaceTree("ENG", 100);

  assert.equal(tree.pages.length, 4);
  assert.equal(tree.truncated, false);
  assert.equal(calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/spaces").length, 1);

  // The id is remembered for later calls as well.
  await confluence.getSpacePages("eng", 5);
  assert.equal(calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/spaces").length, 1);
});

test("the space tree stops at an empty page or a repeated cursor although a next page is announced", async () => {
  const empty = makeClients({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": (url) =>
      url.searchParams.get("cursor")
        ? treePages([], "/wiki/api/v2/spaces/10/pages?cursor=again")
        : treePages(["1", "2"], "/wiki/api/v2/spaces/10/pages?cursor=again")
  });

  const tree = await empty.confluence.getSpaceTree("ENG", 100);
  assert.deepEqual(
    tree.pages.map((page) => page.id),
    ["1", "2"]
  );
  assert.equal(tree.truncated, false);
  assert.equal(empty.calls.filter((entry) => entry.url.pathname.endsWith("/pages")).length, 2);

  const looping = makeClients({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": () => treePages(["1"], "/wiki/api/v2/spaces/10/pages?cursor=same")
  });

  const stuck = await looping.confluence.getSpaceTree("ENG", 100);
  assert.equal(stuck.pages.length, 2);
  assert.equal(stuck.truncated, false);
});

test("the space tree still reports truncation when pages remain beyond maxPages", async () => {
  const { confluence } = makeClients({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": () => treePages(["1", "2"], "/wiki/api/v2/spaces/10/pages?cursor=more")
  });

  const tree = await confluence.getSpaceTree("ENG", 2);

  assert.equal(tree.pages.length, 2);
  assert.equal(tree.truncated, true);
});

test("an unknown space is an error that is not remembered", async () => {
  let known = false;
  const { confluence } = makeClients({
    "/wiki/api/v2/spaces": () => json({ results: known ? [{ id: "10", key: "NEW" }] : [] }),
    "/wiki/api/v2/spaces/10/pages": () => treePages(["1"])
  });

  await assert.rejects(() => confluence.getSpaceTree("NEW", 10), /Confluence space not found: NEW/);
  known = true;
  assert.equal((await confluence.getSpaceTree("NEW", 10)).pages.length, 1);
});
