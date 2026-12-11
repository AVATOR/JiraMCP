// Optional: read the Jira session cookie straight from Google Chrome on macOS, so it never has to be
// copied by hand. Only used when JIRA_SESSION_COOKIE_FROM asks for it. Everything goes through the
// system `sqlite3` and `security` tools (never a shell), so there is no native dependency.

import { execFile } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { access, copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SESSION_COOKIE_NAME, normalizeSessionCookie } from "./auth.js";
import { errorMessage } from "./errors.js";

/** Runs a system tool with arguments, resolving with its standard output. Replaceable in tests. */
export type ToolRunner = (command: string, args: string[]) => Promise<string>;

/** Where Chrome is read from; tests point it at a temporary directory and a fake runner. */
export type ChromeDeps = {
  run?: ToolRunner;
  /** Directory holding Chrome's profiles; default `~/Library/Application Support/Google/Chrome`. */
  chromeDir?: string;
  platform?: NodeJS.Platform;
};

/** Value of JIRA_SESSION_COOKIE_FROM that selects Chrome; `chrome:<profile>` picks a profile. */
export const CHROME_SOURCE = "chrome";

const TOOL_TIMEOUT_MS = 60_000;
// Keychain item whose password Chrome derives its cookie encryption key from.
const SAFE_STORAGE_SERVICE = "Chrome Safe Storage";
// From this cookie database version on, Chrome puts a SHA-256 of the host before the value.
const DOMAIN_HASH_DB_VERSION = 24;

/**
 * Runs a system tool directly (no shell).
 *
 * @param command Tool name.
 * @param args Arguments.
 * @returns Standard output; rejects with the tool's own message on failure.
 */
export const runTool: ToolRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr).trim() || error.message));
      } else {
        resolve(String(stdout));
      }
    });
  });

/**
 * The Chrome profile a JIRA_SESSION_COOKIE_FROM value names.
 *
 * @param source `chrome` or `chrome:<profile directory>`, e.g. `chrome:Profile 1`.
 * @returns The profile directory name ("Default" when none is given); throws for anything else.
 */
export function chromeProfileOf(source: string): string {
  const [kind, ...rest] = source.trim().split(":");
  const profile = rest.join(":").trim() || "Default";

  if (kind.trim().toLowerCase() !== CHROME_SOURCE) {
    throw new Error(`JIRA_SESSION_COOKIE_FROM must be "chrome" or "chrome:<profile>", got "${source}"`);
  }

  // A directory name only: nothing that could lead out of Chrome's own folder.
  if (!/^[A-Za-z0-9 _-]+$/.test(profile)) {
    throw new Error(`Not a Chrome profile directory name: "${profile}"`);
  }

  return profile;
}

/**
 * Chrome's own folder on this Mac.
 *
 * @returns `~/Library/Application Support/Google/Chrome`.
 */
function defaultChromeDir(): string {
  return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
}

/**
 * The cookie database of a profile; newer Chrome keeps it under Network/.
 *
 * @param profileDir The profile's directory.
 * @returns Path of the database, or undefined when the profile has none.
 */
async function cookieDbOf(profileDir: string): Promise<string | undefined> {
  for (const candidate of [path.join(profileDir, "Network", "Cookies"), path.join(profileDir, "Cookies")]) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next location.
    }
  }

  return undefined;
}

/**
 * Chrome profiles that have a cookie database, for the setup wizard.
 *
 * @param deps Where Chrome lives.
 * @returns Profile directory names such as "Default" and "Profile 1".
 */
export async function listChromeProfiles(deps: ChromeDeps = {}): Promise<string[]> {
  const chromeDir = deps.chromeDir ?? defaultChromeDir();
  let names: string[];

  try {
    names = (await readdir(chromeDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const profiles: string[] = [];

  for (const name of names) {
    if ((name === "Default" || name.startsWith("Profile ")) && (await cookieDbOf(path.join(chromeDir, name)))) {
      profiles.push(name);
    }
  }

  return profiles.sort();
}

/**
 * Decrypts a cookie value Chrome stored on macOS: "v10" + AES-128-CBC with a key derived from the
 * "Chrome Safe Storage" password, and since database version 24 a 32-byte host hash before the value.
 *
 * @param encrypted The encrypted_value column.
 * @param password Password of the "Chrome Safe Storage" Keychain item.
 * @param dbVersion Version from the database's meta table.
 * @returns The plain cookie value.
 */
export function decryptChromeValue(encrypted: Buffer, password: string, dbVersion: number): string {
  if (encrypted.subarray(0, 3).toString() !== "v10") {
    throw new Error("the cookie is not in Chrome's macOS format (v10)");
  }

  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);

  return (dbVersion >= DOMAIN_HASH_DB_VERSION ? plain.subarray(32) : plain).toString("utf8");
}

let cachedPassword: Promise<string> | undefined;

/**
 * Reads the "Chrome Safe Storage" password once per process, so macOS asks at most once per server
 * start. ("Always Allow" would give the `security` tool, and so any program, lasting access to the key.)
 *
 * @param run Tool runner.
 * @returns The password.
 */
function safeStoragePassword(run: ToolRunner): Promise<string> {
  cachedPassword ??= run("security", ["find-generic-password", "-w", "-s", SAFE_STORAGE_SERVICE])
    .then((output) => {
      const password = output.trim();

      if (!password) {
        throw new Error(`the "${SAFE_STORAGE_SERVICE}" Keychain item is empty`);
      }

      return password;
    })
    .catch((error: unknown) => {
      cachedPassword = undefined;
      throw new Error(
        `cannot read Chrome's key from the macOS Keychain ("${SAFE_STORAGE_SERVICE}"): ${errorMessage(error)}. Allow access when macOS asks.`,
        { cause: error }
      );
    });

  return cachedPassword;
}

/** Forgets the cached Chrome key; for tests. */
export function resetChromeKeyCache(): void {
  cachedPassword = undefined;
}

/**
 * Reads Jira's session cookie from a Chrome profile on macOS.
 *
 * @param baseUrl Jira site URL; only the cookie of exactly that host is read.
 * @param source JIRA_SESSION_COOKIE_FROM value, `chrome` or `chrome:<profile>`.
 * @param deps Tool runner and Chrome folder, replaceable in tests.
 * @returns Cookie header value `tenant.session.token=<value>`; throws with what to do when there is none.
 */
export async function readChromeSessionCookie(baseUrl: string, source: string, deps: ChromeDeps = {}): Promise<string> {
  const run = deps.run ?? runTool;
  const profile = chromeProfileOf(source);

  if ((deps.platform ?? process.platform) !== "darwin") {
    throw new Error(
      "Reading the session cookie from Chrome works on macOS only; use JIRA_SESSION_COOKIE_KEYCHAIN or JIRA_SESSION_COOKIE"
    );
  }

  const host = new URL(baseUrl).hostname.toLowerCase();

  // The host goes into the SQL text, so it must be a plain host name.
  if (!/^[a-z0-9.-]+$/.test(host)) {
    throw new Error(`Unexpected host name: ${host}`);
  }

  const db = await cookieDbOf(path.join(deps.chromeDir ?? defaultChromeDir(), profile));

  if (!db) {
    throw new Error(`No Chrome profile "${profile}" with cookies was found`);
  }

  // Chrome keeps the database locked while it runs, so a copy is read (with its journal, if any).
  const copyDir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-chrome-"));
  let rows: { hex: string; version: string }[];

  try {
    const copy = path.join(copyDir, "Cookies");
    await copyFile(db, copy);

    for (const suffix of ["-wal", "-shm", "-journal"]) {
      await copyFile(`${db}${suffix}`, `${copy}${suffix}`).catch(() => undefined);
    }

    const sql =
      `SELECT hex(encrypted_value) AS hex, (SELECT value FROM meta WHERE key = 'version') AS version FROM cookies ` +
      `WHERE name = '${SESSION_COOKIE_NAME}' AND host_key IN ('${host}', '.${host}') ` +
      `AND (expires_utc = 0 OR expires_utc > (strftime('%s', 'now') + 11644473600) * 1000000) ` +
      `ORDER BY expires_utc DESC LIMIT 1;`;
    // Opened read-write: it is a private copy, and SQLite may need to replay a copied journal or WAL.
    const output = (await run("sqlite3", ["-json", copy, sql])).trim();
    rows = output ? (JSON.parse(output) as { hex: string; version: string }[]) : [];
  } catch (error) {
    throw new Error(`Cannot read Chrome's cookies: ${errorMessage(error)}`, { cause: error });
  } finally {
    await rm(copyDir, { recursive: true, force: true });
  }

  if (!rows.length || !rows[0].hex) {
    throw new Error(
      `Chrome (profile "${profile}") holds no ${SESSION_COOKIE_NAME} for ${host}: sign in to Jira in Chrome`
    );
  }

  const password = await safeStoragePassword(run);
  let value: string;

  try {
    value = decryptChromeValue(Buffer.from(rows[0].hex, "hex"), password, Number(rows[0].version) || 0);
  } catch (error) {
    throw new Error(`Cannot decrypt Chrome's ${SESSION_COOKIE_NAME}: ${errorMessage(error)}`, { cause: error });
  }

  return normalizeSessionCookie(value);
}
