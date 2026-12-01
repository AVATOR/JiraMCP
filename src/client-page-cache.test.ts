// Short-lived caching of Confluence page reads, with the same TTL setting as Jira issues.
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, makeClients } from "./client-test-support.js";

const pageRoutes = {
  "/wiki/api/v2/pages/42": (url: URL) =>
    json({ id: "42", title: url.searchParams.get("version") ? "Old" : "Current", spaceId: "100", body: {} })
};

const requests = (calls: { url: URL }[]) => calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/pages/42");

test("repeated page reads are served from the cache, versions apart from the current page", async () => {
  const { confluence, calls } = makeClients(pageRoutes, { issueCacheTtlMs: 60_000 });

  assert.equal((await confluence.getPage("42")).title, "Current");
  assert.equal((await confluence.getPage("42")).title, "Current");
  assert.equal(requests(calls).length, 1);

  assert.equal((await confluence.getPageVersion("42", 3)).title, "Old");
  assert.equal((await confluence.getPageVersion("42", 3)).title, "Old");
  assert.equal(requests(calls).length, 2);

  await confluence.getPageVersion("42", 2);
  assert.equal(requests(calls).length, 3);
});

test("concurrent reads of one page share a single request", async () => {
  const { confluence, calls } = makeClients(pageRoutes, { issueCacheTtlMs: 60_000 });

  await Promise.all([confluence.getPage("42"), confluence.getPage("42"), confluence.getPage(" 42 ")]);

  assert.equal(requests(calls).length, 1);
});

test("a TTL of 0 sends every page read to Confluence", async () => {
  const { confluence, calls } = makeClients(pageRoutes, { issueCacheTtlMs: 0 });

  await confluence.getPage("42");
  await confluence.getPage("42");
  await confluence.getPageVersion("42", 3);
  await confluence.getPageVersion("42", 3);

  assert.equal(requests(calls).length, 4);
});

test("a failed page read is not cached", async () => {
  let fail = true;
  const { confluence, calls } = makeClients(
    {
      "/wiki/api/v2/pages/42": () =>
        fail ? json({ message: "boom" }, { status: 500 }) : json({ id: "42", title: "Back", spaceId: "1" })
    },
    { issueCacheTtlMs: 60_000 }
  );

  await assert.rejects(() => confluence.getPage("42"), /500/);
  fail = false;
  assert.equal((await confluence.getPage("42")).title, "Back");
  assert.equal(requests(calls).length, 2);
});

test("the space allowlist is applied to cached pages on every read", async () => {
  const { confluence, calls } = makeClients(
    {
      "/wiki/api/v2/spaces": () => json({ results: [{ id: "100", key: "DOCS" }] }),
      "/wiki/api/v2/pages/42": () => json({ id: "42", title: "T", spaceId: "999" })
    },
    { issueCacheTtlMs: 60_000, allowedSpaces: ["DOCS"] }
  );

  await assert.rejects(() => confluence.getPage("42"), /CONFLUENCE_ALLOWED_SPACES/);
  await assert.rejects(() => confluence.getPage("42"), /CONFLUENCE_ALLOWED_SPACES/);
  await assert.rejects(() => confluence.getPageVersion("42", 1), /CONFLUENCE_ALLOWED_SPACES/);
  assert.equal(requests(calls).length, 2, "the page itself came from the cache the second time, the refusal did not");
});
