// Signing in with the browser session cookie instead of an API token: parsing, headers, config,
// the session check, reloading a refreshed cookie, and the wizard's --list view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { authHeaders, normalizeSessionCookie } from "./auth.js";
import { checkToken, findEntries, keychainItemOf } from "./cli/manage.js";
import { loadConfig } from "./config.js";
import { AtlassianHttp } from "./http.js";
import { keychainServiceFor, resolveSessionCookie, sessionKeychainServiceFor } from "./keychain.js";

const COOKIE = "tenant.session.token=eyJhbGciOi.payload-1_x";
const SITE = "https://acme.atlassian.net";

test("normalizeSessionCookie accepts the bare value, name=value and a whole Cookie header", () => {
  assert.equal(normalizeSessionCookie(" eyJhbGciOi.payload-1_x "), COOKIE);
  assert.equal(normalizeSessionCookie(COOKIE), COOKIE);
  assert.equal(normalizeSessionCookie(`Cookie: ajs_id=1; ${COOKIE}; atlassian.xsrf.token=abc`), COOKIE);
});

test("normalizeSessionCookie refuses other cookies and values that could break the header", () => {
  assert.throws(() => normalizeSessionCookie("JSESSIONID=abc"), /tenant\.session\.token/);
  assert.throws(() => normalizeSessionCookie(""), /empty/);
  assert.throws(() => normalizeSessionCookie("abc\r\nX-Evil: 1"), /characters/);
  assert.throws(() => normalizeSessionCookie('tenant.session.token="a b"'), /characters/);
});

test("authHeaders sends the cookie without Basic auth, and Basic auth for a token", () => {
  assert.deepEqual(authHeaders({ sessionCookie: COOKIE }), { Cookie: COOKIE, "X-Atlassian-Token": "no-check" });
  assert.match(authHeaders({ email: "a@b.c", apiToken: "t" }).Authorization, /^Basic /);
  assert.throws(() => authHeaders({}), /No Jira credentials/);
});

test("the session cookie has its own Keychain service, apart from the API token", () => {
  assert.equal(sessionKeychainServiceFor(SITE), "jira-mcp-session:acme.atlassian.net");
  assert.notEqual(sessionKeychainServiceFor(SITE), keychainServiceFor(SITE));
});

test("resolveSessionCookie reads the variable or the site's own Keychain item, never another one", async () => {
  const reads: string[][] = [];
  const read = (service: string, account: string) => {
    reads.push([service, account]);
    return Promise.resolve(COOKIE);
  };

  assert.equal(await resolveSessionCookie({ JIRA_SESSION_COOKIE: "eyJhbGciOi.payload-1_x" }, read), COOKIE);
  assert.equal(
    await resolveSessionCookie(
      { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_KEYCHAIN: "jira-mcp-session:acme.atlassian.net" },
      read
    ),
    COOKIE
  );
  assert.deepEqual(reads, [["jira-mcp-session:acme.atlassian.net", "session-cookie"]]);

  // The API token's item, or another site's, must not be read as a cookie.
  await assert.rejects(
    resolveSessionCookie({ JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_KEYCHAIN: "jira-mcp:acme.atlassian.net" }, read),
    /Refusing/
  );
  await assert.rejects(resolveSessionCookie({ JIRA_BASE_URL: SITE }, read), /JIRA_SESSION_COOKIE/);
});

test("loadConfig signs in with the cookie without an email, and refuses a cookie and a token together", async () => {
  const token = () => Promise.resolve("t");
  const cookie = () => Promise.resolve(COOKIE);
  const plain = await loadConfig({ JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE: COOKIE }, token, cookie);

  assert.equal(plain.jira.sessionCookie, COOKIE);
  assert.equal(plain.jira.email, undefined);
  assert.equal(plain.jira.apiToken, undefined);
  // A cookie written into the config cannot change while the server runs.
  assert.equal(plain.jira.reloadSessionCookie, undefined);

  const stored = await loadConfig(
    { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_KEYCHAIN: "jira-mcp-session:acme.atlassian.net" },
    token,
    cookie
  );
  assert.equal(await stored.jira.reloadSessionCookie?.(), COOKIE);

  await assert.rejects(
    loadConfig(
      { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE: COOKIE, JIRA_API_TOKEN: "t", JIRA_EMAIL: "a@b.c" },
      token,
      cookie
    ),
    /only one way to sign in/
  );
});

type Call = { path: string; headers: Record<string, string> };

/**
 * A fake Jira that answers /myself according to the cookie it gets and everything else with a fixed body.
 *
 * @param good Cookie header value Jira accepts.
 * @returns fetch and the calls it saw.
 */
function fakeJira(good: string) {
  const calls: Call[] = [];
  const fetchImpl = ((input: URL, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ path: input.pathname, headers });
    const signedIn = headers.Cookie === good;

    if (input.pathname === "/rest/api/3/myself") {
      return Promise.resolve(
        signedIn
          ? Response.json({ accountId: "acc-1" })
          : new Response('{"errorMessages":["Client must be authenticated"]}', { status: 401 })
      );
    }

    return Promise.resolve(signedIn ? Response.json({ ok: true }) : new Response("{}", { status: 401 }));
  }) as unknown as typeof fetch;

  return { calls, fetchImpl };
}

test("AtlassianHttp sends only the cookie and confirms the session once before the first request", async () => {
  const jira = fakeJira(COOKIE);
  const http = new AtlassianHttp({ baseUrl: SITE, sessionCookie: COOKIE }, jira.fetchImpl);

  await Promise.all([http.get("/rest/api/3/a"), http.get("/rest/api/3/b")]);
  await http.get("/rest/api/3/c");

  assert.deepEqual(
    jira.calls.map((call) => call.path),
    ["/rest/api/3/myself", "/rest/api/3/a", "/rest/api/3/b", "/rest/api/3/c"]
  );
  for (const call of jira.calls) {
    assert.equal(call.headers.Cookie, COOKIE);
    assert.equal(call.headers.Authorization, undefined);
  }
});

test("AtlassianHttp fails with a clear hint when the session expired, instead of reading as anonymous", async () => {
  const jira = fakeJira("tenant.session.token=other");
  const http = new AtlassianHttp({ baseUrl: SITE, sessionCookie: COOKIE }, jira.fetchImpl);

  await assert.rejects(http.get("/rest/api/3/search"), /did not accept the session \(401.*--refresh-cookie/);
  assert.deepEqual(
    jira.calls.map((call) => call.path),
    ["/rest/api/3/myself"]
  );
});

test("AtlassianHttp picks up a cookie refreshed in the Keychain without a restart", async () => {
  const fresh = "tenant.session.token=fresh";
  const jira = fakeJira(fresh);
  let reloads = 0;
  const http = new AtlassianHttp(
    {
      baseUrl: SITE,
      sessionCookie: COOKIE,
      reloadSessionCookie: () => {
        reloads++;
        return Promise.resolve(fresh);
      }
    },
    jira.fetchImpl
  );

  assert.deepEqual(await http.get("/rest/api/3/a"), { ok: true });
  assert.equal(reloads, 1);
  assert.equal(jira.calls.at(-1)?.headers.Cookie, fresh);
});

test("AtlassianHttp repeats a request once when the session ended mid-run and a new cookie is stored", async () => {
  let accepted = COOKIE;
  const fresh = "tenant.session.token=fresh";
  const paths: string[] = [];
  const fetchImpl = ((input: URL, init: RequestInit) => {
    paths.push(input.pathname);
    const ok = (init.headers as Record<string, string>).Cookie === accepted;
    const body = input.pathname.endsWith("/myself") ? { accountId: "acc-1" } : { ok: true };
    return Promise.resolve(ok ? Response.json(body) : new Response("{}", { status: 401 }));
  }) as unknown as typeof fetch;
  const http = new AtlassianHttp(
    { baseUrl: SITE, sessionCookie: COOKIE, reloadSessionCookie: () => Promise.resolve(fresh) },
    fetchImpl
  );

  await http.get("/rest/api/3/a");
  accepted = fresh;

  assert.deepEqual(await http.get("/rest/api/3/b"), { ok: true });
  assert.deepEqual(paths, ["/rest/api/3/myself", "/rest/api/3/a", "/rest/api/3/b", "/rest/api/3/b"]);
});

test("findEntries and checkToken handle entries that sign in with the session cookie", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-cookie-"));

  try {
    await writeFile(
      path.join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          inline: { command: "npx", env: { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE: COOKIE } },
          stored: {
            command: "npx",
            env: { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_KEYCHAIN: "jira-mcp-session:acme.atlassian.net" }
          }
        }
      })
    );
    const [inline, stored] = await findEntries(dir, undefined, dir);

    assert.equal(inline.sessionCookie, COOKIE);
    assert.equal(keychainItemOf(inline), undefined);
    assert.deepEqual(keychainItemOf(stored), {
      service: "jira-mcp-session:acme.atlassian.net",
      account: "session-cookie",
      what: "session cookie"
    });

    const seen: Record<string, string>[] = [];
    const answer = (status: number) =>
      ((_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return Promise.resolve(new Response("{}", { status }));
      }) as unknown as typeof fetch;
    const read = () => Promise.resolve(COOKIE);

    assert.deepEqual(await checkToken(inline, answer(200), read), { state: "ok", detail: "session works" });
    const expired = await checkToken(stored, answer(401), read);

    assert.equal(expired.state, "invalid");
    assert.match(expired.detail, /refresh-cookie/);
    assert.ok(seen.every((headers) => headers.Cookie === COOKIE && !headers.Authorization));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
