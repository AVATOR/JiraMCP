// Unit tests for the modules split out of server.ts; the MCP-level behaviour lives in server.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ReferenceCache } from "./cache.js";
import { AtlassianHttp, type HttpTimeouts } from "./http.js";
import { toTextResult } from "./results.js";
import { matchesQuery } from "./tools/shared.js";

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

const DOWNLOAD_CONFIG = { baseUrl: "https://x.atlassian.net", email: "a@b.c", apiToken: "t" };

/**
 * A fetch whose response body trickles in like a slow network, and which, like the real one, errors
 * the body stream when the request signal aborts.
 *
 * @param chunks Chunks to deliver.
 * @param delayMs Pause before each chunk.
 * @param stallAfter When set, the body goes silent (without ending) after that many chunks.
 * @param headersDelayMs Pause before the headers arrive.
 * @returns The fetch plus a flag telling whether the body was cancelled.
 */
function trickleFetch(chunks: string[], delayMs: number, stallAfter?: number, headersDelayMs = 0) {
  const state = { cancelled: false };
  const fetchImpl = ((_input: URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      const timer = setTimeout(() => {
        let sent = 0;
        let ticker: NodeJS.Timeout | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener("abort", () => {
              clearInterval(ticker);
              controller.error(signal.reason);
            });
            ticker = setInterval(() => {
              if (sent === stallAfter) {
                clearInterval(ticker);
              } else if (sent < chunks.length) {
                controller.enqueue(new TextEncoder().encode(chunks[sent++]));
              } else {
                clearInterval(ticker);
                controller.close();
              }
            }, delayMs);
          },
          cancel() {
            state.cancelled = true;
            clearInterval(ticker);
          }
        });
        resolve(new Response(body, { headers: { "content-type": "text/plain" } }));
      }, headersDelayMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      });
    })) as unknown as typeof fetch;

  return { fetchImpl, state };
}

/**
 * Runs a download into a fresh temp directory.
 *
 * @param fetchImpl Fake fetch.
 * @param timeouts Shortened timeouts.
 * @returns The outcome and the target path.
 */
async function download(fetchImpl: typeof fetch, timeouts: HttpTimeouts) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-http-"));
  const target = path.join(dir, "file.bin");
  const http = new AtlassianHttp(DOWNLOAD_CONFIG, fetchImpl, undefined, undefined, timeouts);

  try {
    let value: { bytes: number; mimeType: string } | undefined;
    let error: Error | undefined;

    try {
      value = await http.downloadToFile("/file", "file.bin", target, false);
    } catch (caught) {
      error = caught as Error;
    }

    const content = await readFile(target, "utf8").catch(() => undefined);
    return { value, error, content, exists: content !== undefined };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a download that outlives the request timeout completes while its body keeps flowing", async () => {
  const { fetchImpl } = trickleFetch(["a", "b", "c", "d", "e", "f"], 40);

  // 6 chunks x 40 ms is well past the 100 ms request timeout, but no pause comes near the idle limit.
  const result = await download(fetchImpl, { requestMs: 100, downloadIdleMs: 500 });

  assert.equal(result.error, undefined);
  assert.deepEqual(result.value, { bytes: 6, mimeType: "text/plain" });
  assert.equal(result.content, "abcdef");
});

test("a download that stalls is cut off by the idle timeout, cancelled and leaves no file", async () => {
  const { fetchImpl, state } = trickleFetch(["a", "b", "c"], 20, 2);

  const result = await download(fetchImpl, { requestMs: 2_000, downloadIdleMs: 150 });

  assert.match(result.error?.message ?? "", /Attachment file\.bin stalled: no data for/);
  assert.equal(result.exists, false);
  assert.equal(state.cancelled, true);
});

test("the request timeout still bounds the wait for download headers", async () => {
  const { fetchImpl } = trickleFetch(["a"], 10, undefined, 2_000);

  const result = await download(fetchImpl, { requestMs: 80, downloadIdleMs: 500 });

  assert.equal(result.error?.name, "TimeoutError");
});

test("JSON calls keep the request timeout over headers and body", async () => {
  const { fetchImpl } = trickleFetch(["{", '"a"', ":1", "}"], 60);
  const http = new AtlassianHttp(DOWNLOAD_CONFIG, fetchImpl, undefined, undefined, { requestMs: 100 });

  await assert.rejects(http.get("/slow"), (error: Error) => error.name === "TimeoutError");
});

/**
 * A fetch answering with an unread body that records whether it was cancelled.
 *
 * @param init Status and headers of the answer.
 * @returns The fetch and the cancel flag.
 */
function unreadBodyFetch(init: ResponseInit) {
  const state = { cancelled: false };
  const fetchImpl = (() => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        state.cancelled = true;
      }
    });
    return Promise.resolve(new Response(body, init));
  }) as unknown as typeof fetch;

  return { fetchImpl, state };
}

test("a failed download cancels the unread body before throwing", async () => {
  const { fetchImpl, state } = unreadBodyFetch({ status: 403, statusText: "Forbidden" });

  const result = await download(fetchImpl, {});

  assert.match(result.error?.message ?? "", /Attachment download failed \(403 Forbidden\) for file\.bin/);
  assert.equal(state.cancelled, true);
});

test("an oversized download is refused by its announced length with the body cancelled", async () => {
  const { fetchImpl, state } = unreadBodyFetch({ headers: { "content-length": String(200 * 1024 * 1024) } });

  const result = await download(fetchImpl, {});

  assert.match(result.error?.message ?? "", /above the 104857600-byte limit/);
  assert.equal(state.cancelled, true);
});

test("a retried response has its body cancelled before the wait", async () => {
  const { fetchImpl, state } = unreadBodyFetch({ status: 503, headers: { "retry-after": "0" } });
  let calls = 0;
  const counted = ((...args: Parameters<typeof fetch>) => {
    calls++;
    return calls === 1
      ? fetchImpl(...args)
      : Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  const http = new AtlassianHttp(DOWNLOAD_CONFIG, counted);

  assert.deepEqual(await http.get("/retry"), {});
  assert.equal(state.cancelled, true);
});

test("ReferenceCache purges expired entries on every write, not only when full", async (t) => {
  const now = t.mock.method(Date, "now", () => 1_000);
  const cache = new ReferenceCache(500);

  await cache.get("a", () => Promise.resolve(1));
  await cache.get("b", () => Promise.resolve(2));
  assert.equal(cache.size, 2);

  now.mock.mockImplementation(() => 1_600);
  await cache.get("c", () => Promise.resolve(3));

  assert.equal(cache.size, 1, "a and b expired and were dropped by the write of c");
});

test("ReferenceCache evicts the least recently used entry, and a read counts as use", async () => {
  const cache = new ReferenceCache(60_000);
  let loads = 0;
  const load = () => Promise.resolve(++loads);

  for (let i = 0; i < 500; i++) {
    await cache.get(`key-${i}`, load);
  }
  assert.equal(cache.size, 500);

  // key-0 is the oldest, but reading it makes key-1 the least recently used.
  await cache.get("key-0", load);
  await cache.get("new", load);

  assert.equal(cache.size, 500);
  assert.equal(loads, 501);
  await cache.get("key-0", load);
  assert.equal(loads, 501, "key-0 survived because it was read");
  await cache.get("key-1", load);
  assert.equal(loads, 502, "key-1 was the one dropped");
});

test("ReferenceCache re-setting an expired key refreshes its position", async (t) => {
  const now = t.mock.method(Date, "now", () => 1_000);
  const cache = new ReferenceCache(500);
  let loads = 0;
  const load = () => Promise.resolve(++loads);

  await cache.get("old", load);
  now.mock.mockImplementation(() => 1_400);
  await cache.get("other", load);
  now.mock.mockImplementation(() => 1_600);
  await cache.get("old", load);

  assert.equal(loads, 3);
  assert.equal(cache.size, 2, "other is still fresh and old was reloaded once, not duplicated");
});

test("ReferenceCache keeps sharing in-flight loads and drops failures", async () => {
  const cache = new ReferenceCache(60_000);
  let loads = 0;

  await assert.rejects(cache.get("bad", () => Promise.reject(new Error("boom"))));
  assert.equal(cache.size, 0);
  assert.equal(await cache.get("bad", () => Promise.resolve(++loads)), 1);

  let release!: (value: number) => void;
  const slow = () => new Promise<number>((resolve) => (release = resolve));
  const first = cache.get("slow", slow);
  const second = cache.get("slow", () => Promise.resolve(-1));
  release(7);

  assert.deepEqual(await Promise.all([first, second]), [7, 7]);
});
