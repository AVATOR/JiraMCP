// Reading the Jira session cookie from Chrome on macOS, against a fake Chrome folder and fake tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  chromeProfileOf,
  decryptChromeValue,
  listChromeProfiles,
  readChromeSessionCookie,
  resetChromeKeyCache,
  type ToolRunner
} from "./chrome-cookies.js";
import { loadConfig } from "./config.js";
import { AtlassianHttp } from "./http.js";

const SITE = "https://acme.atlassian.net";
const PASSWORD = "chrome-safe-storage-password";
const VALUE = "eyJhbGciOi.payload-1_x";

/**
 * Encrypts a value the way Chrome does on macOS.
 *
 * @param value Plain cookie value.
 * @param withHostHash Put the SHA-256 of the host first, as database version 24 and later do.
 * @returns The encrypted_value bytes.
 */
function encrypt(value: string, withHostHash: boolean): Buffer {
  const key = pbkdf2Sync(PASSWORD, "saltysalt", 1003, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const plain = Buffer.concat([
    withHostHash ? createHash("sha256").update("acme.atlassian.net").digest() : Buffer.alloc(0),
    Buffer.from(value)
  ]);
  return Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()]);
}

/**
 * A fake Chrome folder with the given profiles, each with an (empty) cookie database.
 *
 * @param profiles Profile directory names.
 * @returns The folder; remove it afterwards.
 */
async function fakeChrome(profiles: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-chrome-test-"));

  for (const profile of profiles) {
    await mkdir(path.join(dir, profile, "Network"), { recursive: true });
    await writeFile(path.join(dir, profile, "Network", "Cookies"), "");
  }

  await mkdir(path.join(dir, "System Profile"));
  return dir;
}

/**
 * Fake `sqlite3` and `security`, recording their calls.
 *
 * @param rows What sqlite3 answers.
 * @returns The runner and its calls.
 */
function fakeTools(rows: { hex: string; version: string }[]) {
  const calls: { command: string; args: string[] }[] = [];
  const run: ToolRunner = (command, args) => {
    calls.push({ command, args });
    return Promise.resolve(command === "security" ? `${PASSWORD}\n` : JSON.stringify(rows));
  };
  return { calls, run };
}

test("chromeProfileOf reads the profile and refuses anything that is not a plain directory name", () => {
  assert.equal(chromeProfileOf("chrome"), "Default");
  assert.equal(chromeProfileOf("Chrome:Profile 1"), "Profile 1");
  assert.throws(() => chromeProfileOf("firefox"), /must be "chrome"/);
  assert.throws(() => chromeProfileOf("chrome:../../etc"), /Not a Chrome profile/);
});

test("decryptChromeValue handles both database formats and rejects other formats", () => {
  assert.equal(decryptChromeValue(encrypt(VALUE, false), PASSWORD, 23), VALUE);
  assert.equal(decryptChromeValue(encrypt(VALUE, true), PASSWORD, 24), VALUE);
  assert.throws(() => decryptChromeValue(Buffer.from("v11xxxxxxxxxxxxxxxx"), PASSWORD, 24), /v10/);
  assert.throws(() => decryptChromeValue(encrypt(VALUE, true), "wrong", 24));
});

test("listChromeProfiles finds the profiles that hold cookies", async () => {
  const dir = await fakeChrome(["Default", "Profile 2"]);

  try {
    assert.deepEqual(await listChromeProfiles({ chromeDir: dir }), ["Default", "Profile 2"]);
    assert.deepEqual(await listChromeProfiles({ chromeDir: path.join(dir, "missing") }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readChromeSessionCookie reads a copy of the database, only for the site's host, and decrypts it", async () => {
  const dir = await fakeChrome(["Default"]);
  const tools = fakeTools([{ hex: encrypt(VALUE, true).toString("hex"), version: "24" }]);
  resetChromeKeyCache();

  try {
    const cookie = await readChromeSessionCookie(SITE, "chrome", {
      chromeDir: dir,
      run: tools.run,
      platform: "darwin"
    });

    assert.equal(cookie, `tenant.session.token=${VALUE}`);
    const sqlite = tools.calls.find((call) => call.command === "sqlite3");
    assert.ok(sqlite);
    assert.ok(
      !sqlite.args.includes(path.join(dir, "Default", "Network", "Cookies")),
      "Chrome's own file is never opened"
    );
    assert.match(sqlite.args.at(-1) ?? "", /host_key IN \('acme\.atlassian\.net', '\.acme\.atlassian\.net'\)/);
    assert.match(sqlite.args.at(-1) ?? "", /name = 'tenant\.session\.token'/);

    // The key is read from the Keychain once per process, so macOS does not ask on every refresh.
    await readChromeSessionCookie(SITE, "chrome", { chromeDir: dir, run: tools.run, platform: "darwin" });
    assert.equal(tools.calls.filter((call) => call.command === "security").length, 1);
  } finally {
    resetChromeKeyCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readChromeSessionCookie says what to do when Chrome has no session, and works on macOS only", async () => {
  const dir = await fakeChrome(["Default"]);
  resetChromeKeyCache();

  try {
    await assert.rejects(
      readChromeSessionCookie(SITE, "chrome", { chromeDir: dir, run: fakeTools([]).run, platform: "darwin" }),
      /holds no tenant\.session\.token for acme\.atlassian\.net: sign in to Jira in Chrome/
    );
    await assert.rejects(
      readChromeSessionCookie(SITE, "chrome:Profile 9", { chromeDir: dir, run: fakeTools([]).run, platform: "darwin" }),
      /No Chrome profile "Profile 9"/
    );
    await assert.rejects(
      readChromeSessionCookie(SITE, "chrome", { chromeDir: dir, run: fakeTools([]).run, platform: "linux" }),
      /macOS only/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig with JIRA_SESSION_COOKIE_FROM reads Chrome lazily and refuses a second sign-in method", async () => {
  const reads: string[] = [];
  const readChrome = (baseUrl: string, source: string) => {
    reads.push(`${baseUrl} ${source}`);
    return Promise.resolve(`tenant.session.token=${VALUE}`);
  };
  const none = () => Promise.reject(new Error("not used"));
  const config = await loadConfig(
    { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_FROM: "chrome:Profile 1" },
    none,
    none,
    readChrome
  );

  assert.equal(config.jira.sessionCookie, undefined);
  assert.deepEqual(reads, []);
  assert.equal(await config.jira.reloadSessionCookie?.(), `tenant.session.token=${VALUE}`);
  assert.deepEqual(reads, [`${SITE} chrome:Profile 1`]);
  assert.match(config.jira.sessionExpiredHint ?? "", /sign in to Jira in Chrome/);

  await assert.rejects(
    loadConfig(
      { JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_FROM: "chrome", JIRA_SESSION_COOKIE: "x" },
      none,
      none,
      readChrome
    ),
    /only one way to sign in/
  );
  await assert.rejects(
    loadConfig({ JIRA_BASE_URL: SITE, JIRA_SESSION_COOKIE_FROM: "safari" }, none, none, readChrome),
    /must be "chrome"/
  );
});

test("AtlassianHttp loads a Chrome cookie on first use and reports why it could not", async () => {
  const paths: string[] = [];
  const fetchImpl = ((input: URL, init: RequestInit) => {
    paths.push(input.pathname);
    const ok = (init.headers as Record<string, string>).Cookie === `tenant.session.token=${VALUE}`;
    const body = input.pathname.endsWith("/myself") ? { accountId: "acc-1" } : { ok: true };
    return Promise.resolve(ok ? Response.json(body) : new Response("{}", { status: 401 }));
  }) as unknown as typeof fetch;

  const working = new AtlassianHttp(
    { baseUrl: SITE, reloadSessionCookie: () => Promise.resolve(`tenant.session.token=${VALUE}`) },
    fetchImpl
  );
  assert.deepEqual(await working.get("/rest/api/3/a"), { ok: true });
  assert.deepEqual(paths, ["/rest/api/3/myself", "/rest/api/3/a"]);

  const signedOut = new AtlassianHttp(
    {
      baseUrl: SITE,
      reloadSessionCookie: () => Promise.reject(new Error("Chrome holds no tenant.session.token")),
      sessionExpiredHint: "sign in to Jira in Chrome"
    },
    fetchImpl
  );
  await assert.rejects(
    signedOut.get("/rest/api/3/a"),
    /Chrome holds no tenant\.session\.token.*sign in to Jira in Chrome/
  );
});
