// Unit tests for the modules split out of server.ts; the MCP-level behaviour lives in server.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ReferenceCache } from "./cache.js";
import { AtlassianHttp } from "./http.js";
import { matchesQuery, toTextResult } from "./tools/shared.js";

test("ReferenceCache shares one in-flight load between concurrent callers", async () => {
  const cache = new ReferenceCache(60_000);
  let loads = 0;
  const load = () => Promise.resolve(++loads);

  const [a, b] = await Promise.all([cache.get("k", load), cache.get("k", load)]);

  assert.deepEqual([a, b, loads], [1, 1, 1]);
});

test("ReferenceCache reloads after the TTL and keeps keys apart", async (t) => {
  const now = t.mock.method(Date, "now", () => 1_000);
  const cache = new ReferenceCache(500);
  let loads = 0;

  assert.equal(await cache.get("a", () => Promise.resolve(++loads)), 1);
  assert.equal(await cache.get("b", () => Promise.resolve(++loads)), 2);
  assert.equal(await cache.get("a", () => Promise.resolve(++loads)), 1);

  now.mock.mockImplementation(() => 1_501);
  assert.equal(await cache.get("a", () => Promise.resolve(++loads)), 3);
});

test("ReferenceCache with TTL 0 never caches", async () => {
  const cache = new ReferenceCache(0);
  let loads = 0;

  await cache.get("k", () => Promise.resolve(++loads));
  await cache.get("k", () => Promise.resolve(++loads));

  assert.equal(loads, 2);
});

test("AtlassianHttp strips the trailing slash and parses the JSON body", async () => {
  const seen: string[] = [];
  const fetchImpl = ((input: URL) => {
    seen.push(input.href);
    return Promise.resolve(new Response('{"ok":true}', { headers: { "content-type": "application/json" } }));
  }) as unknown as typeof fetch;
  const http = new AtlassianHttp({ baseUrl: "https://x.atlassian.net/", email: "a@b.c", apiToken: "t" }, fetchImpl);

  assert.deepEqual(await http.get<{ ok: boolean }>("/rest/api/3/thing", { a: "1" }), { ok: true });
  assert.deepEqual(seen, ["https://x.atlassian.net/rest/api/3/thing?a=1"]);
});

test("AtlassianHttp rejects a 2xx response that is not JSON, such as an HTML sign-in page", async () => {
  const html = `<html><body>Sign in${"!".repeat(2000)}</body></html>`;
  const fetchImpl = (() =>
    Promise.resolve(new Response(html, { headers: { "content-type": "text/html" } }))) as unknown as typeof fetch;
  const http = new AtlassianHttp({ baseUrl: "https://x.atlassian.net", email: "a@b.c", apiToken: "t" }, fetchImpl);

  for (const call of [
    () => http.get("/rest/api/3/myself"),
    () => http.postRead("/rest/api/3/search/approximate-count", {})
  ]) {
    await assert.rejects(call(), (error: Error) => {
      assert.match(
        error.message,
        /Unexpected non-JSON response from \/rest\/api\/3\/(myself|search\/approximate-count)/
      );
      assert.match(error.message, /content-type text\/html/);
      assert.match(error.message, /<html><body>Sign in/);
      assert.ok(error.message.length < 1300, "the body is trimmed");
      return true;
    });
  }
});

test("AtlassianHttp only ever issues GET requests", async () => {
  const methods: (string | undefined)[] = [];
  const fetchImpl = ((_input: URL, init?: RequestInit) => {
    methods.push(init?.method);
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  }) as unknown as typeof fetch;
  const http = new AtlassianHttp({ baseUrl: "https://x.atlassian.net", email: "a@b.c", apiToken: "t" }, fetchImpl);

  await http.get("/a");
  await http.fetchWithRetry(new URL("https://x.atlassian.net/b"), "*/*");

  assert.deepEqual(methods, ["GET", "GET"]);
});

test("AtlassianHttp refuses POST to anything but the allowlisted read-only endpoints", async () => {
  const methods: (string | undefined)[] = [];
  const fetchImpl = ((_input: URL, init?: RequestInit) => {
    methods.push(init?.method);
    return Promise.resolve(new Response('{"count":3}', { headers: { "content-type": "application/json" } }));
  }) as unknown as typeof fetch;
  const http = new AtlassianHttp({ baseUrl: "https://x.atlassian.net", email: "a@b.c", apiToken: "t" }, fetchImpl);

  await assert.rejects(http.postRead("/rest/api/3/issue", { fields: {} }), /POST is not allowed/);
  assert.deepEqual(await http.postRead("/rest/api/3/search/approximate-count", { jql: "x" }), { count: 3 });
  assert.deepEqual(methods, ["POST"]);
});

test("matchesQuery is a case-insensitive substring match over all parts", () => {
  assert.equal(matchesQuery(undefined, "Anything"), true);
  assert.equal(matchesQuery("  ", "Anything"), true);
  assert.equal(matchesQuery("pro", "My Project", "MP"), true);
  assert.equal(matchesQuery("mp", "My Project", "MP"), true);
  assert.equal(matchesQuery("zzz", "My Project", undefined), false);
});

test("toTextResult adds custom field aliases to single issues and to search results", () => {
  const fields = [{ id: "customfield_1", alias: "impact" }];
  const issue = { key: "A-1", fields: { customfield_1: "High" }, renderedFields: { customfield_1: "<p>High</p>" } };
  const single = JSON.parse(toTextResult(structuredClone(issue), fields).content[0].text);
  const search = JSON.parse(toTextResult({ issues: [structuredClone(issue)] }, fields).content[0].text);

  assert.equal(single.fields.impact, "High");
  assert.equal(single.renderedFields.impact, "<p>High</p>");
  assert.equal(search.issues[0].fields.impact, "High");
});

test("toTextResult leaves payloads untouched without a custom field mapping", () => {
  const payload = { fields: { customfield_1: "x" } };
  assert.deepEqual(JSON.parse(toTextResult(payload).content[0].text), payload);
});

test("ReferenceCache stays bounded: expired and oldest entries make room", async () => {
  const cache = new ReferenceCache(60_000);
  let loads = 0;

  for (let i = 0; i < 1200; i++) {
    await cache.get(`key-${i}`, () => Promise.resolve(++loads));
  }

  // The oldest entries were dropped, the newest are still served from the cache.
  await cache.get("key-1199", () => Promise.resolve(++loads));
  assert.equal(loads, 1200);
  await cache.get("key-0", () => Promise.resolve(++loads));
  assert.equal(loads, 1201);
});

test("a base URL must be https, plain http only for localhost", () => {
  const config = (baseUrl: string) => ({ baseUrl, email: "a@b.c", apiToken: "t" });

  assert.doesNotThrow(() => new AtlassianHttp(config("https://x.atlassian.net")));
  assert.doesNotThrow(() => new AtlassianHttp(config("http://localhost:8080")));
  assert.doesNotThrow(() => new AtlassianHttp(config("http://127.0.0.1:3000")));
  assert.doesNotThrow(() => new AtlassianHttp(config("http://jira.localhost")));

  assert.throws(() => new AtlassianHttp(config("http://x.atlassian.net")), /must use https/);
  assert.throws(() => new AtlassianHttp(config("http://localhost.evil.example")), /must use https/);
  assert.throws(() => new AtlassianHttp(config("ftp://x.atlassian.net")), /must use https/);
  assert.throws(() => new AtlassianHttp(config("x.atlassian.net")), /not a valid URL/);
});
