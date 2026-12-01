// Shared harness for the MCP tool tests: a real MCP client talks to the server over an in-memory
// transport, and Jira/Confluence are replaced by a fake fetch serving canned JSON.
import { afterEach, beforeEach } from "node:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type ServerDeps } from "./server.js";
import type { JiraClientConfig } from "./types.js";

export const BASE_URL = "https://example.atlassian.net";

export type Route = (url: URL) => Response | Promise<Response>;

export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) }
  });

// Routes are keyed by pathname; every request is recorded so tests can check URLs and headers.
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: URL; init?: RequestInit }[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    const route = routes[url.pathname];
    return route ? route(url) : new Response("Not found", { status: 404, statusText: "Not Found" });
  }) as typeof fetch;

  return { fetchImpl, calls };
}

export let downloadDir: string;
let client: Client | undefined;

beforeEach(async () => {
  downloadDir = await mkdtemp(path.join(os.tmpdir(), "jira-mcp-test-"));
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  await rm(downloadDir, { recursive: true, force: true });
});

export async function connect(
  routes: Record<string, Route>,
  config: Partial<JiraClientConfig> = {},
  deps: Partial<ServerDeps> = {}
) {
  const fake = fakeFetch(routes);
  const server = createServer(
    { baseUrl: `${BASE_URL}/`, email: "me@example.com", apiToken: "secret", customFields: [], ...config },
    { fetch: fake.fetchImpl, downloadDir, ...deps }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, calls: fake.calls };
}

export async function call(c: Client, name: string, args: Record<string, unknown>) {
  const result: any = await c.callTool({ name, arguments: args });
  return { result, text: result.content?.[0]?.text as string };
}

// A stand-in for the macOS `security` tool, so Keychain code runs the same on every platform and
// never touches a real Keychain. Items live in a JSON file; every call's argv and stdin are logged.
const FAKE_SECURITY = `#!${process.execPath}
const fs = require("fs");
const store = process.env.FAKE_KEYCHAIN_FILE;
const args = process.argv.slice(2);
const read = () => { try { return JSON.parse(fs.readFileSync(store, "utf8")); } catch { return {}; } };
const opt = (flag) => args[args.indexOf(flag) + 1];
const notFound = () => { console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."); process.exit(44); };
const log = (entry) => fs.appendFileSync(store + ".log", JSON.stringify(entry) + "\\n");
if (args[0] === "-i") {
  const input = fs.readFileSync(0, "utf8");
  log({ args, input });
  const [service, account, token] = [...input.matchAll(/"((?:[^"\\\\]|\\\\.)*)"/g)].map((m) => m[1].replace(/\\\\(.)/g, "$1"));
  const items = read();
  items[service + "\\0" + account] = token;
  fs.writeFileSync(store, JSON.stringify(items));
} else {
  log({ args });
  const items = read();
  const key = opt("-s") + "\\0" + opt("-a");
  if (!(key in items)) notFound();
  if (args[0] === "find-generic-password") console.log(items[key]);
  if (args[0] === "delete-generic-password") { delete items[key]; fs.writeFileSync(store, JSON.stringify(items)); }
}
`;

export type FakeSecurity = {
  /** Environment variables that put the fake first on PATH and point it at its store. */
  env: { PATH: string; FAKE_KEYCHAIN_FILE: string };
  /** Stored tokens by "service\\0account". */
  items: () => Promise<Record<string, string>>;
  /** Every call made to the fake: its argv and, for `security -i`, the commands on stdin. */
  calls: () => Promise<{ args: string[]; input?: string }[]>;
  put: (service: string, account: string, token: string) => Promise<void>;
};

/**
 * Installs the fake `security` tool in dir.
 *
 * @param dir Existing directory owned by the test.
 * @returns Environment for child processes and accessors for what the fake stored and was asked.
 */
export async function installFakeSecurity(dir: string): Promise<FakeSecurity> {
  const bin = path.join(dir, "security");
  const store = path.join(dir, "keychain.json");
  await writeFile(bin, FAKE_SECURITY);
  await chmod(bin, 0o755);
  await writeFile(store, "{}");

  const items = async () => JSON.parse(await readFile(store, "utf8")) as Record<string, string>;

  return {
    env: { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_KEYCHAIN_FILE: store },
    items,
    calls: async () =>
      (await readFile(`${store}.log`, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    put: async (service, account, token) => {
      await writeFile(store, JSON.stringify({ ...(await items()), [`${service}\0${account}`]: token }));
    }
  };
}
