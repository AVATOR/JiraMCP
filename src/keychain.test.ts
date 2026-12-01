// The optional Keychain storage of the API token, against a fake `security` tool on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deleteKeychainToken,
  keychainServiceFor,
  readKeychainToken,
  keychainServiceProblem,
  resolveApiToken,
  storeKeychainToken
} from "./keychain.js";
import { installFakeSecurity, type FakeSecurity } from "./test-support.js";

/** Runs with the fake `security` first on this process's PATH; the real environment is restored afterwards. */
async function withFake(run: (fake: FakeSecurity) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-keychain-"));
  const saved = { PATH: process.env.PATH, FAKE_KEYCHAIN_FILE: process.env.FAKE_KEYCHAIN_FILE };

  try {
    const fake = await installFakeSecurity(dir);
    Object.assign(process.env, fake.env);
    await run(fake);
  } finally {
    process.env.PATH = saved.PATH;

    if (saved.FAKE_KEYCHAIN_FILE === undefined) {
      delete process.env.FAKE_KEYCHAIN_FILE;
    } else {
      process.env.FAKE_KEYCHAIN_FILE = saved.FAKE_KEYCHAIN_FILE;
    }

    await rm(dir, { recursive: true, force: true });
  }
}

test("the service name carries the site, so one email can hold tokens for several sites", () => {
  assert.equal(keychainServiceFor("https://acme.atlassian.net"), "jira-mcp:acme.atlassian.net");
  assert.equal(keychainServiceFor("http://127.0.0.1:8080"), "jira-mcp:127.0.0.1:8080");
});

test("a stored token is read back, awkward characters included, and never appears in the arguments", async () => {
  await withFake(async (fake) => {
    const token = 'A"b\\c=1_-Z ü';
    await storeKeychainToken("jira-mcp:x", "me@x.com", token);

    assert.equal(await readKeychainToken("jira-mcp:x", "me@x.com"), token);
    assert.deepEqual(await fake.items(), { "jira-mcp:x\0me@x.com": token });

    const calls = await fake.calls();
    assert.ok(
      calls.every((call) => !call.args.join(" ").includes('A"b')),
      "the token must stay off argv"
    );
    assert.equal(calls[0].args.join(" "), "-i");
  });
});

test("storing replaces the item for that service and account only", async () => {
  await withFake(async (fake) => {
    await storeKeychainToken("jira-mcp:x", "me@x.com", "old");
    await storeKeychainToken("jira-mcp:y", "me@x.com", "other");
    await storeKeychainToken("jira-mcp:x", "me@x.com", "new");

    assert.equal(await readKeychainToken("jira-mcp:x", "me@x.com"), "new");
    assert.equal(await readKeychainToken("jira-mcp:y", "me@x.com"), "other");
    assert.equal(Object.keys(await fake.items()).length, 2);
  });
});

test("values that would break the security command are refused before anything runs", async () => {
  await withFake(async (fake) => {
    await assert.rejects(storeKeychainToken("s", "me@x.com", "a\nb"), /single-line/);
    assert.deepEqual(await fake.calls(), []);
  });
});

test("a missing item is reported with its service and account", async () => {
  await withFake(async () => {
    await assert.rejects(
      readKeychainToken("jira-mcp:x", "me@x.com"),
      /Keychain \(service "jira-mcp:x", account "me@x\.com"\).*could not be found.*jira-mcp-add --keychain/s
    );
  });
});

test("deleting reports whether an item existed", async () => {
  await withFake(async (fake) => {
    await fake.put("jira-mcp:x", "me@x.com", "t");

    assert.equal(await deleteKeychainToken("jira-mcp:x", "me@x.com"), true);
    assert.equal(await deleteKeychainToken("jira-mcp:x", "me@x.com"), false);
    assert.deepEqual(await fake.items(), {});
  });
});

test("without a security tool the error says the Keychain option is macOS only", async () => {
  const saved = process.env.PATH;
  const empty = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-nopath-"));

  try {
    process.env.PATH = empty;
    await assert.rejects(readKeychainToken("s", "a"), /`security` tool was not found.*macOS only/s);
  } finally {
    process.env.PATH = saved;
    await rm(empty, { recursive: true, force: true });
  }
});

test("JIRA_API_TOKEN wins; otherwise the Keychain is read with the email as account", async () => {
  const reads: string[][] = [];
  const read = (service: string, account: string) => {
    reads.push([service, account]);
    return Promise.resolve("from-keychain");
  };

  assert.equal(await resolveApiToken({ JIRA_API_TOKEN: " plain ", JIRA_API_TOKEN_KEYCHAIN: "svc" }, read), "plain");
  assert.deepEqual(reads, []);

  const env = {
    JIRA_BASE_URL: "https://corp.atlassian.net",
    JIRA_EMAIL: "me@x.com",
    JIRA_API_TOKEN: " ",
    JIRA_API_TOKEN_KEYCHAIN: " jira-mcp:corp.atlassian.net "
  };
  assert.equal(await resolveApiToken(env, read), "from-keychain");
  assert.deepEqual(reads, [["jira-mcp:corp.atlassian.net", "me@x.com"]]);
});

test("a Keychain item that does not belong to the site is never read", async () => {
  const reads: string[] = [];
  const read = (service: string) => {
    reads.push(service);
    return Promise.resolve("secret");
  };
  const env = { JIRA_EMAIL: "me@x.com", JIRA_BASE_URL: "https://evil.example.com" };

  // Another site's item, an unrelated Keychain item, and a missing base URL.
  await assert.rejects(
    resolveApiToken({ ...env, JIRA_API_TOKEN_KEYCHAIN: "jira-mcp:corp.atlassian.net" }, read),
    /does not belong to https:\/\/evil\.example\.com/
  );
  await assert.rejects(resolveApiToken({ ...env, JIRA_API_TOKEN_KEYCHAIN: "Chrome Safe Storage" }, read), /Refusing/);
  await assert.rejects(
    resolveApiToken({ JIRA_EMAIL: "me@x.com", JIRA_API_TOKEN_KEYCHAIN: "jira-mcp:x" }, read),
    /JIRA_BASE_URL is required/
  );
  assert.deepEqual(reads, []);
  assert.equal(keychainServiceProblem("jira-mcp:corp.atlassian.net", "https://corp.atlassian.net/"), undefined);
});

test("with neither a token nor a Keychain item configured the error names both variables", async () => {
  await assert.rejects(resolveApiToken({ JIRA_EMAIL: "me@x.com" }), /JIRA_API_TOKEN \(or JIRA_API_TOKEN_KEYCHAIN/);
  await assert.rejects(resolveApiToken({ JIRA_API_TOKEN_KEYCHAIN: "svc" }), /Missing required environment variable/);
});
