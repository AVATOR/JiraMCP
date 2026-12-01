// `jira-mcp-add --list` and `--remove`: inspecting and cleaning up entries the wizard wrote.

import { writeFile } from "node:fs/promises";
import os from "node:os";
import { baseUrlProblem, basicAuthHeader } from "../auth.js";
import { deleteKeychainToken, keychainServiceProblem, readKeychainToken } from "../keychain.js";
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
};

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
        JIRA_API_TOKEN_KEYCHAIN
      } = env ?? {};
      const keychainService = typeof JIRA_API_TOKEN_KEYCHAIN === "string" ? JIRA_API_TOKEN_KEYCHAIN : undefined;

      if (typeof baseUrl === "string" && (typeof apiToken === "string" || keychainService)) {
        found.push({
          target,
          name,
          baseUrl,
          email: typeof email === "string" ? email : "",
          apiToken: typeof apiToken === "string" ? apiToken : "",
          keychainService
        });
      }
    }
  }

  return found;
}

/**
 * Asks Jira who the token belongs to: 200 means it works, 401/403 means it was revoked or expired.
 *
 * @param entry Entry holding the credentials.
 * @param fetchImpl fetch, replaceable in tests.
 * @param readToken Keychain reader for entries that keep the token there, replaceable in tests.
 * @returns Whether the token works, with a short explanation.
 */
export async function checkToken(
  entry: FoundEntry,
  fetchImpl: typeof fetch = fetch,
  readToken: typeof readKeychainToken = readKeychainToken
): Promise<TokenStatus> {
  // The entry comes from a file that may have been cloned with a repository: never send a
  // credential over plain http, and never read a Keychain item that does not belong to the site.
  const problem =
    baseUrlProblem(entry.baseUrl) ??
    (!entry.apiToken && entry.keychainService
      ? keychainServiceProblem(entry.keychainService, entry.baseUrl)
      : undefined);

  if (problem) {
    return { state: "unreachable", detail: `not checked: ${problem}` };
  }

  try {
    const apiToken =
      entry.apiToken || !entry.keychainService ? entry.apiToken : await readToken(entry.keychainService, entry.email);
    const response = await fetchImpl(`${entry.baseUrl.replace(/\/+$/, "")}/rest/api/3/myself`, {
      headers: { Authorization: basicAuthHeader(entry.email, apiToken), Accept: "application/json" },
      signal: AbortSignal.timeout(10_000)
    });

    if (response.ok) {
      return { state: "ok", detail: "token works" };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        state: "invalid",
        detail: `rejected (${response.status}): the token expired or was revoked, create a new one and re-run the wizard`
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
  const shared = entries.some(
    (entry) => entry !== chosen && entry.keychainService === chosen.keychainService && entry.email === chosen.email
  );

  if (removed && chosen.keychainService && !shared) {
    if (await confirm(`Also delete the token from the macOS Keychain (${chosen.keychainService})?`, true)) {
      const deleted = await deleteKeychainToken(chosen.keychainService, chosen.email).catch((error: Error) => {
        log.warn(`Could not delete the Keychain item: ${error.message}`);
        return false;
      });
      log.success(deleted ? "Deleted the Keychain item." : "No Keychain item was deleted.");
    }
  }

  log.note(
    "Revoke the API token at https://id.atlassian.com/manage-profile/security/api-tokens if it is no longer used."
  );
  return removed;
}
