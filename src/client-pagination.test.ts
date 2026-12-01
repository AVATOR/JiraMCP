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
