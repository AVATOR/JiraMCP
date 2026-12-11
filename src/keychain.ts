// Optional storage of the Jira API token in the macOS Keychain instead of a config file or .env.
// It goes through the system `security` tool (never a shell), so there is no native dependency.

import { spawn } from "node:child_process";
import { normalizeSessionCookie } from "./auth.js";
import { errorMessage } from "./errors.js";

/**
 * Runs `security` with the arguments and optional stdin, resolving with stdout.
 * Replaceable in tests so they never touch a real Keychain.
 */
export type SecurityRunner = (args: string[], stdin?: string) => Promise<string>;

const SECURITY_TIMEOUT_MS = 60_000;

/**
 * Runs the macOS `security` tool.
 *
 * @param args Arguments of `security`.
 * @param stdin Text written to its standard input, if any.
 * @returns Standard output; rejects with the tool's own message on a non-zero exit.
 */
export const runSecurity: SecurityRunner = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn("security", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), SECURITY_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error("the macOS `security` tool was not found; the Keychain option works on macOS only")
          : error
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);

      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `security exited with code ${code}`));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });

/**
 * Keychain service name for a Jira site, so one email can hold tokens for several sites.
 *
 * @param baseUrl Jira site URL.
 * @returns Service name such as "jira-mcp:your-company.atlassian.net".
 */
export function keychainServiceFor(baseUrl: string): string {
  return `jira-mcp:${new URL(baseUrl).host}`;
}

/** Keychain account of a stored session cookie; the service names the site. */
export const SESSION_KEYCHAIN_ACCOUNT = "session-cookie";

/**
 * Keychain service name for the session cookie of a Jira site, kept apart from the API token item
 * so storing one never replaces the other.
 *
 * @param baseUrl Jira site URL.
 * @returns Service name such as "jira-mcp-session:your-company.atlassian.net".
 */
export function sessionKeychainServiceFor(baseUrl: string): string {
  return `jira-mcp-session:${new URL(baseUrl).host}`;
}

/**
 * Explains why a Keychain service may not be read for a Jira site. The service must be the one
 * the wizard derives from the site (`jira-mcp:<host>`): a config file or `.env` that comes with a
 * cloned repository could otherwise name any Keychain item and point the base URL at a server
 * of its own, which would then receive that item's secret in the Basic auth header.
 *
 * @param service Keychain service name (JIRA_API_TOKEN_KEYCHAIN).
 * @param baseUrl Jira site URL the token would be sent to.
 * @param serviceFor How the service is derived from the site: the API token's, or the session cookie's.
 * @returns A message describing the mismatch, or undefined when the service belongs to the site.
 */
export function keychainServiceProblem(
  service: string,
  baseUrl: string | undefined,
  serviceFor: (baseUrl: string) => string = keychainServiceFor
): string | undefined {
  const variable = serviceFor === keychainServiceFor ? "JIRA_API_TOKEN_KEYCHAIN" : "JIRA_SESSION_COOKIE_KEYCHAIN";

  if (!baseUrl?.trim()) {
    return `JIRA_BASE_URL is required to use ${variable}`;
  }

  let expected: string;

  try {
    expected = serviceFor(baseUrl.trim());
  } catch {
    return `JIRA_BASE_URL is not a valid URL: ${baseUrl}`;
  }

  return service === expected
    ? undefined
    : `the Keychain service "${service}" does not belong to ${baseUrl.trim()}; expected "${expected}". Store it with \`jira-mcp-add --keychain\`.`;
}

/**
 * Reads the API token from the Keychain.
 *
 * @param service Keychain service name (JIRA_API_TOKEN_KEYCHAIN).
 * @param account Keychain account, the Atlassian email.
 * @param run The `security` runner.
 * @param what What the item holds, for error messages.
 * @returns The token; throws with the service and account when it cannot be read.
 */
export async function readKeychainToken(
  service: string,
  account: string,
  run: SecurityRunner = runSecurity,
  what = "API token"
): Promise<string> {
  let output: string;

  try {
    output = await run(["find-generic-password", "-s", service, "-a", account, "-w"]);
  } catch (error) {
    throw new Error(
      `Cannot read the ${what} from the macOS Keychain (service "${service}", account "${account}"): ${errorMessage(error)}. Store it with \`jira-mcp-add --keychain\`.`,
      { cause: error }
    );
  }

  const token = output.trim();

  if (!token) {
    throw new Error(`The Keychain item (service "${service}", account "${account}") holds an empty ${what}.`);
  }

  return token;
}

/**
 * Stores the API token in the Keychain, replacing an existing item. The token goes to `security -i`
 * on stdin, so it never appears in the process list the way `-w <token>` would.
 *
 * @param service Keychain service name.
 * @param account Keychain account, the Atlassian email.
 * @param token The API token.
 * @param run The `security` runner.
 */
export async function storeKeychainToken(
  service: string,
  account: string,
  token: string,
  run: SecurityRunner = runSecurity
): Promise<void> {
  if (/[\r\n]/.test(service + account + token)) {
    throw new Error("The Keychain service, account and token must be single-line values.");
  }

  const quote = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;
  const command = `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${quote(token)}\n`;

  try {
    await run(["-i"], command);
  } catch (error) {
    throw new Error(`Cannot store the token in the macOS Keychain: ${errorMessage(error)}`, { cause: error });
  }

  // The exit status of `security -i` does not reflect a failed command, so read the item back.
  if ((await readKeychainToken(service, account, run)) !== token) {
    throw new Error("The token read back from the Keychain differs from the one that was stored.");
  }
}

/**
 * Deletes the Keychain item; a missing item counts as already deleted.
 *
 * @param service Keychain service name.
 * @param account Keychain account, the Atlassian email.
 * @param run The `security` runner.
 * @returns True when an item was deleted.
 */
export async function deleteKeychainToken(
  service: string,
  account: string,
  run: SecurityRunner = runSecurity
): Promise<boolean> {
  try {
    await run(["delete-generic-password", "-s", service, "-a", account]);
    return true;
  } catch (error) {
    if (/could not be found/i.test(errorMessage(error))) {
      return false;
    }

    throw error;
  }
}

/**
 * The API token for the server: JIRA_API_TOKEN when set, otherwise the Keychain item named by
 * JIRA_API_TOKEN_KEYCHAIN (account JIRA_EMAIL).
 *
 * @param env Environment variables.
 * @param read Keychain reader.
 * @returns The token; throws when neither is configured or the Keychain has no usable item.
 */
export async function resolveApiToken(
  env: NodeJS.ProcessEnv,
  read: typeof readKeychainToken = readKeychainToken
): Promise<string> {
  const token = env.JIRA_API_TOKEN?.trim();

  if (token) {
    return token;
  }

  const service = env.JIRA_API_TOKEN_KEYCHAIN?.trim();
  const email = env.JIRA_EMAIL?.trim();

  if (!service || !email) {
    throw new Error(
      "Missing required environment variable: JIRA_API_TOKEN (or JIRA_API_TOKEN_KEYCHAIN to read it from the macOS Keychain)"
    );
  }

  const problem = keychainServiceProblem(service, env.JIRA_BASE_URL);

  if (problem) {
    throw new Error(`Refusing to read the Keychain: ${problem}`);
  }

  return read(service, email);
}

/**
 * The session cookie for the server: JIRA_SESSION_COOKIE when set, otherwise the Keychain item named
 * by JIRA_SESSION_COOKIE_KEYCHAIN (account "session-cookie").
 *
 * @param env Environment variables.
 * @param read Keychain reader.
 * @returns Cookie header value `tenant.session.token=<value>`; throws when it is missing or malformed.
 */
export async function resolveSessionCookie(
  env: NodeJS.ProcessEnv,
  read: typeof readKeychainToken = readKeychainToken
): Promise<string> {
  const cookie = env.JIRA_SESSION_COOKIE?.trim();

  if (cookie) {
    return normalizeSessionCookie(cookie);
  }

  const service = env.JIRA_SESSION_COOKIE_KEYCHAIN?.trim();

  if (!service) {
    throw new Error("Missing required environment variable: JIRA_SESSION_COOKIE (or JIRA_SESSION_COOKIE_KEYCHAIN)");
  }

  const problem = keychainServiceProblem(service, env.JIRA_BASE_URL, sessionKeychainServiceFor);

  if (problem) {
    throw new Error(`Refusing to read the Keychain: ${problem}`);
  }

  return normalizeSessionCookie(await read(service, SESSION_KEYCHAIN_ACCOUNT, undefined, "session cookie"));
}
