// `jira-mcp-add --list` and `--remove`: inspecting and cleaning up entries the wizard wrote.

import { writeFile } from "node:fs/promises";
import os from "node:os";
import { CHROME_SESSION_HINT, SESSION_EXPIRED_HINT, authHeaders, baseUrlProblem } from "../auth.js";
import { readChromeSessionCookie } from "../chrome-cookies.js";
import {
  SESSION_KEYCHAIN_ACCOUNT,
  deleteKeychainToken,
  keychainServiceFor,
  keychainServiceProblem,
  readKeychainToken,
  sessionKeychainServiceFor
} from "../keychain.js";
import { getIn, readJson, targets, type ConfigTarget } from "./config-files.js";
import { confirm, log, select } from "./prompt.js";
import { errorMessage } from "../errors.js";

export type FoundEntry = {
  target: ConfigTarget;
  name: string;
  baseUrl: string;
  email: string;
  // Empty when the token lives in the Keychain (keychainService) instead of the config.
  apiToken: string;
  keychainService?: string;
  /** Browser session cookie written into the config (JIRA_SESSION_COOKIE). */
  sessionCookie?: string;
  /** Keychain service holding the session cookie (JIRA_SESSION_COOKIE_KEYCHAIN). */
  sessionKeychainService?: string;
  /** Browser the server reads the session cookie from (JIRA_SESSION_COOKIE_FROM), e.g. "chrome". */
  sessionSource?: string;
};

/**
 * The Keychain item an entry reads its credential from.
 *
 * @param entry A configured server entry.
 * @returns Service and account of the item, or undefined when the credential is in the config itself.
 */
export function keychainItemOf(entry: FoundEntry): { service: string; account: string; what: string } | undefined {
  if (entry.sessionCookie || entry.apiToken || entry.sessionSource) {
    return undefined;
  }

  if (entry.sessionKeychainService) {
    return { service: entry.sessionKeychainService, account: SESSION_KEYCHAIN_ACCOUNT, what: "session cookie" };
  }

  return entry.keychainService
    ? { service: entry.keychainService, account: entry.email, what: "API token" }
    : undefined;
}

export type TokenStatus = { state: "ok" | "invalid" | "unreachable"; detail: string };

/**
 * Finds the Jira server entries in every client config file the wizard writes to. A file that
 * cannot be parsed is reported through `onError` and skipped, so one broken file does not hide the rest.
 *
 * @param cwd Project directory that holds the project-level config files.
 * @param onError Called with a message for each unreadable file.
 * @param home Home directory that holds the global config; tests pass a temporary one.
 * @returns Entries that carry Jira credentials in their env.
 */
export async function findEntries(
  cwd: string,
  onError: (message: string) => void = () => undefined,
  home: string = os.homedir()
) {
  const found: FoundEntry[] = [];

  for (const target of targets(cwd, home)) {
    let servers: Record<string, unknown>;

    try {
      servers = getIn(await readJson(target.file), target.pathInFile);
    } catch (error) {
      onError(errorMessage(error));
      continue;
    }

    for (const [name, value] of Object.entries(servers)) {
      const env = (value as { env?: Record<string, unknown> } | null)?.env;
      const {
        JIRA_BASE_URL: baseUrl,
        JIRA_EMAIL: email,
        JIRA_API_TOKEN: apiToken,
        JIRA_API_TOKEN_KEYCHAIN,
        JIRA_SESSION_COOKIE,
        JIRA_SESSION_COOKIE_KEYCHAIN,
        JIRA_SESSION_COOKIE_FROM
      } = env ?? {};
      const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
      const keychainService = text(JIRA_API_TOKEN_KEYCHAIN);
      const sessionCookie = text(JIRA_SESSION_COOKIE);
      const sessionKeychainService = text(JIRA_SESSION_COOKIE_KEYCHAIN);
      const sessionSource = text(JIRA_SESSION_COOKIE_FROM);

      if (
        typeof baseUrl === "string" &&
        (typeof apiToken === "string" || keychainService || sessionCookie || sessionKeychainService || sessionSource)
      ) {
        found.push({
          target,
          name,
          baseUrl,
          email: typeof email === "string" ? email : "",
          apiToken: typeof apiToken === "string" ? apiToken : "",
          keychainService,
          sessionCookie,
          sessionKeychainService,
          sessionSource
        });
      }
    }
  }

  return found;
}

/**
 * Asks Jira who the credential belongs to: 200 means it works, 401/403 means the token was revoked
 * or the session expired.
 *
 * @param entry Entry holding the credentials.
 * @param fetchImpl fetch, replaceable in tests.
 * @param readToken Keychain reader for entries that keep the token there, replaceable in tests.
 * @param readChrome Reads the session cookie from Chrome for entries that use it, replaceable in tests.
 * @returns Whether the token works, with a short explanation.
 */
export async function checkToken(
  entry: FoundEntry,
  fetchImpl: typeof fetch = fetch,
  readToken: typeof readKeychainToken = readKeychainToken,
  readChrome: typeof readChromeSessionCookie = readChromeSessionCookie
): Promise<TokenStatus> {
  // The entry comes from a file that may have been cloned with a repository: never send a
  // credential over plain http, and never read a Keychain item that does not belong to the site.
  const item = keychainItemOf(entry);
  const usesSession = Boolean(entry.sessionCookie || entry.sessionKeychainService || entry.sessionSource);
  const hint = entry.sessionSource ? CHROME_SESSION_HINT : SESSION_EXPIRED_HINT;
  const problem =
    baseUrlProblem(entry.baseUrl) ??
    (item
      ? keychainServiceProblem(
          item.service,
          entry.baseUrl,
          usesSession ? sessionKeychainServiceFor : keychainServiceFor
        )
      : undefined);

  if (problem) {
    return { state: "unreachable", detail: `not checked: ${problem}` };
  }

  try {
    const secret = entry.sessionSource
      ? await readChrome(entry.baseUrl, entry.sessionSource)
      : item
        ? await readToken(item.service, item.account, undefined, item.what)
        : undefined;
    const headers = usesSession
      ? authHeaders({ sessionCookie: secret ?? entry.sessionCookie })
      : authHeaders({ email: entry.email, apiToken: secret ?? entry.apiToken });
    const response = await fetchImpl(`${entry.baseUrl.replace(/\/+$/, "")}/rest/api/3/myself`, {
      headers: { ...headers, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000)
    });

    if (response.ok) {
      return { state: "ok", detail: usesSession ? "session works" : "token works" };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        state: "invalid",
        detail: usesSession
          ? `rejected (${response.status}): ${hint}`
          : `rejected (${response.status}): the token expired or was revoked, create a new one and re-run the wizard`
      };
    }

    return { state: "unreachable", detail: `unexpected answer ${response.status} ${response.statusText}` };
  } catch (error) {
    return { state: "unreachable", detail: errorMessage(error) };
  }
}

/**
 * Deletes one server entry from its config file, leaving everything else in the file as it was.
 *
 * @param entry The entry to remove.
 * @returns True when it was there and has been removed.
 */
export async function removeEntry(entry: Pick<FoundEntry, "target" | "name">): Promise<boolean> {
  const config = await readJson(entry.target.file);
  const servers = getIn(config, entry.target.pathInFile);

  if (!(entry.name in servers)) {
    return false;
  }

  delete servers[entry.name];
  await writeFile(entry.target.file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return true;
}

/**
 * `--list`: prints every configured Jira site and whether its token still works. Tokens are never printed.
 *
 * @param cwd Project directory.
 * @returns Number of entries whose token no longer works.
 */
export async function runList(cwd: string): Promise<number> {
  const entries = await findEntries(cwd, (message) => log.warn(message));

  if (!entries.length) {
    log.info("No Jira server entries found. Run jira-mcp-add to create one.");
    return 0;
  }

  let invalid = 0;

  for (const entry of entries) {
    const status = await checkToken(entry);
    const line = `${entry.name}: ${entry.baseUrl}${entry.email ? ` (${entry.email})` : ""} — ${status.detail}`;

    if (status.state === "ok") {
      log.success(line);
    } else {
      log.error(line);
      invalid += status.state === "invalid" ? 1 : 0;
    }

    log.note(`${entry.target.label}: ${entry.target.file}`);
  }

  return invalid;
}

/**
 * `--remove [name]`: removes one entry after confirmation; without a name the user picks one.
 *
 * @param cwd Project directory.
 * @param name Server name to remove, or undefined to choose from a list.
 * @returns True when an entry was removed.
 */
export async function runRemove(cwd: string, name?: string): Promise<boolean> {
  const entries = await findEntries(cwd, (message) => log.warn(message));
  const candidates = name ? entries.filter((entry) => entry.name === name) : entries;

  if (!candidates.length) {
    log.info(name ? `No Jira server entry named "${name}" found.` : "No Jira server entries found.");
    return false;
  }

  let chosen = candidates[0];

  if (candidates.length > 1) {
    const label = (entry: FoundEntry) => `${entry.name} — ${entry.baseUrl} (${entry.target.label})`;
    const picked = await select(
      "Which entry should be removed?",
      candidates.map((entry) => ({ value: label(entry), hint: entry.target.file }))
    );
    chosen = candidates.find((entry) => label(entry) === picked) ?? chosen;
  }

  if (!(await confirm(`Remove "${chosen.name}" (${chosen.baseUrl}) from ${chosen.target.file}?`, false))) {
    log.warn("Nothing was removed.");
    return false;
  }

  const removed = await removeEntry(chosen);
  log.success(removed ? `Removed ${chosen.name} from ${chosen.target.file}` : "The entry was already gone.");

  // Other entries for the same site may still use the Keychain item, so only the last one offers to delete it.
  const item = keychainItemOf(chosen);
  const shared = entries.some((entry) => {
    const other = entry !== chosen ? keychainItemOf(entry) : undefined;
    return other?.service === item?.service && other?.account === item?.account;
  });

  if (removed && item && !shared) {
    if (await confirm(`Also delete the ${item.what} from the macOS Keychain (${item.service})?`, true)) {
      const deleted = await deleteKeychainToken(item.service, item.account).catch((error: Error) => {
        log.warn(`Could not delete the Keychain item: ${error.message}`);
        return false;
      });
      log.success(deleted ? "Deleted the Keychain item." : "No Keychain item was deleted.");
    }
  }

  log.note(
    chosen.sessionCookie || chosen.sessionKeychainService || chosen.sessionSource
      ? "Sign out of Jira in the browser to end the session the cookie belongs to, if it is no longer used."
      : "Revoke the API token at https://id.atlassian.com/manage-profile/security/api-tokens if it is no longer used."
  );
  return removed;
}
