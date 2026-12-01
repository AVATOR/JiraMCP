// Requests of one tool call that do not depend on each other are made together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, connect, json } from "./test-support.js";

/**
 * A meeting point for a fixed number of requests: it only opens when all of them are in flight at
 * the same time, so a serial implementation runs into the timeout instead of passing by luck.
 *
 * @param parties Requests that have to arrive.
 * @returns Function the routes await; resolves true when all parties met, false on timeout.
 */
function rendezvous(parties: number) {
  let arrived = 0;
  let open: () => void = () => undefined;
  const gate = new Promise<true>((resolve) => {
    open = () => resolve(true);
  });

  return async (): Promise<boolean> => {
    arrived += 1;
    if (arrived >= parties) {
      open();
    }

    return Promise.race([gate, new Promise<false>((resolve) => setTimeout(() => resolve(false), 400))]);
  };
}

test("confluence_get_page asks for the ancestors while the page is loading, and survives their failure", async () => {
  const meet = rendezvous(2);
  const met: boolean[] = [];
  const { client } = await connect({
    "/wiki/api/v2/pages/123": async () => {
      met.push(await meet());
      return json({ id: "123", title: "Runbook", body: { storage: { value: "<p>Body</p>" } } });
    },
    "/wiki/api/v2/pages/123/ancestors": async () => {
      met.push(await meet());
      return json({ message: "no" }, { status: 500 });
    }
  });

  const { result, text } = await call(client, "confluence_get_page", { pageId: "123" });

  assert.notEqual(result.isError, true);
  assert.match(text, /# Runbook/);
  assert.deepEqual(met, [true, true]);
});

test("confluence_get_page_issues loads the page and the project list together", async () => {
  const meet = rendezvous(2);
  const met: boolean[] = [];
  const { client } = await connect({
    "/wiki/api/v2/pages/42": async () => {
      met.push(await meet());
      return json({ id: "42", title: "Release", body: { storage: { value: "<p>ABC-1</p>" } } });
    },
    "/rest/api/3/project/search": async () => {
      met.push(await meet());
      return json({ isLast: true, values: [{ key: "ABC" }] });
    },
    "/rest/api/3/search/jql": () => json({ issues: [{ key: "ABC-1", fields: { summary: "One" } }] })
  });

  const { result } = await call(client, "confluence_get_page_issues", { pageId: "42" });

  assert.notEqual(result.isError, true);
  assert.deepEqual(met, [true, true]);
});

test("jira_search_issues with includeTotal runs the search and the count together", async () => {
  const meet = rendezvous(2);
  const met: boolean[] = [];
  const { client } = await connect({
    "/rest/api/3/search/jql": async () => {
      met.push(await meet());
      return json({ issues: [{ key: "ABC-1", fields: { summary: "One" } }], isLast: true });
    },
    "/rest/api/3/search/approximate-count": async () => {
      met.push(await meet());
      return json({ count: 7 });
    }
  });

  const { text } = await call(client, "jira_search_issues", { jql: "project = ABC", includeTotal: true });

  assert.match(text, /^1 of ~7 issues/);
  assert.deepEqual(met, [true, true]);
});

test("a failing search surfaces its error even though the count was requested too", async () => {
  const { client } = await connect({
    "/rest/api/3/search/jql": () => json({ errorMessages: ["bad jql"] }, { status: 400 }),
    "/rest/api/3/search/approximate-count": () => json({ errorMessages: ["bad jql"] }, { status: 400 })
  });

  const { result, text } = await call(client, "jira_search_issues", { jql: "nonsense", includeTotal: true });

  assert.equal(result.isError, true);
  assert.match(text, /400/);
});
