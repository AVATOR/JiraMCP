#!/usr/bin/env node
import { writeFile, mkdir, access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_COOKIE_NAME, authHeaders, baseUrlProblem, normalizeSessionCookie, type Credentials } from "../auth.js";
import {
  SESSION_KEYCHAIN_ACCOUNT,
  keychainServiceFor,
  sessionKeychainServiceFor,
  storeKeychainToken
} from "../keychain.js";
import { ensureGitIgnored, getIn, readJson, targets } from "./config-files.js";
import { CHROME_SOURCE, listChromeProfiles, readChromeSessionCookie } from "../chrome-cookies.js";
import { findEntries, runList, runRemove } from "./manage.js";
import { ask, confirm, log, select, styles } from "./prompt.js";
import { errorMessage } from "../errors.js";

const PACKAGE_NAME = "jira-readonly-mcp";
const MIN_NODE_MAJOR = 20;

type ServerEntry = {
  type: "stdio";
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
};

/**
 * Adds https:// when missing and strips trailing slashes.
 *
 * @param value URL as typed by the user.
 * @returns URL with a scheme and no trailing slash.
 */
function normalizeBaseUrl(value: string): string {
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return withScheme.replace(/\/+$/, "");
}

/**
 * GETs a Jira endpoint as JSON; used for the wizard's project and field lookups.
 *
 * @param baseUrl Jira site URL.
 * @param credentials Email and API token, or the session cookie.
 * @param endpoint Path with query, e.g. /rest/api/3/field.
 * @returns Parsed JSON response; throws on a non-2xx status or a non-JSON answer (a sign-in page).
 */
async function jiraGet<T>(baseUrl: string, credentials: Credentials, endpoint: string): Promise<T> {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    headers: { ...authHeaders(credentials), Accept: "application/json" },
    signal: AbortSignal.timeout(15_000)
  });

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(
      `not a JSON answer (content-type ${response.headers.get("content-type") ?? "none"}): not signed in`
    );
  }
}

/**
 * Asks for the session cookie until Jira accepts it (or the user gives up).
 *
 * @param baseUrl Jira site URL.
 * @returns The Cookie header value and whether Jira accepted it.
 */
async function askSessionCookie(baseUrl: string): Promise<{ sessionCookie: string; authenticated: boolean }> {
  log.note(
    `In the browser where you are signed in to ${new URL(baseUrl).host}: DevTools → Application (Safari: Storage) → Cookies → ${baseUrl} → copy the value of ${SESSION_COOKIE_NAME}.`
  );
  log.note(
    "The cookie works until the Jira session ends (often a day with SSO); refresh it with `jira-mcp-add --refresh-cookie`."
  );

  for (;;) {
    const sessionCookie = normalizeSessionCookie(
      await ask(`${SESSION_COOKIE_NAME} (hidden)`, {
        secret: true,
        validate: (value) => {
          try {
            normalizeSessionCookie(value);
            return undefined;
          } catch (error) {
            return errorMessage(error);
          }
        }
      })
    );

    try {
      const me = await jiraGet<{ displayName?: string; accountId?: string }>(
        baseUrl,
        { sessionCookie },
        "/rest/api/3/myself"
      );

      if (!me.accountId) {
        throw new Error("Jira answered as an anonymous visitor");
      }

      log.success(`Signed in as ${me.displayName ?? me.accountId}`);
      return { sessionCookie, authenticated: true };
    } catch (error) {
      log.error(`Jira rejected the session cookie: ${errorMessage(error)}`);

      if (!(await confirm("Try again?", true))) {
        if (!(await confirm("Save the configuration anyway?", false))) {
          process.exit(1);
        }

        return { sessionCookie, authenticated: false };
      }
    }
  }
}

/**
 * Whether the file is accessible.
 *
 * @param file Path to check.
 * @returns True when the file is accessible.
 */
async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The version of this package, so generated configs run exactly the release that wrote them: an
 * unpinned `npx -y` would start whatever is newest on the registry at every client launch, with
 * the API token in its environment.
 *
 * @returns The package name with its version ("jira-readonly-mcp@0.3.0"); the bare name when package.json cannot be read.
 */
async function pinnedPackage(): Promise<string> {
  try {
    const file = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "package.json");
    const { version } = JSON.parse(await readFile(file, "utf8")) as { version?: unknown };

    return typeof version === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)
      ? `${PACKAGE_NAME}@${version}`
      : PACKAGE_NAME;
  } catch {
    return PACKAGE_NAME;
  }
}

/**
 * A checkout of this repo can be run straight from dist/, which avoids the npx resolution step; an installed copy under node_modules should use npx instead.
 * @returns Path to dist/index.js of a local checkout, or undefined when running from node_modules.
 */
async function findLocalCheckout(): Promise<string | undefined> {
  const entry = path.resolve(fileURLToPath(import.meta.url), "..", "..", "index.js");

  if (!entry.includes(`${path.sep}node_modules${path.sep}`) && (await exists(entry))) {
    return entry;
  }

  return undefined;
}

/**
 * Asks for the default project key, listing the available keys as a hint.
 *
 * @param baseUrl Jira site URL.
 * @param credentials Email and API token, or the session cookie.
 * @returns Upper-cased project key, or an empty string.
 */
async function pickDefaultProject(baseUrl: string, credentials: Credentials): Promise<string> {
  type ProjectPage = { values?: { key: string; name: string }[] };

  let projects: { key: string; name: string }[] = [];

  try {
    const page = await jiraGet<ProjectPage>(baseUrl, credentials, "/rest/api/3/project/search?maxResults=50");
    projects = page.values ?? [];
  } catch {
    log.note("Could not list projects, falling back to manual input.");
  }

  if (projects.length) {
    log.note(`Available: ${projects.map((project) => project.key).join(", ")}`);
  }

  const value = await ask("Default project key (optional, press Enter to skip)", {
    defaultValue: "",
    validate: (input) => (!input || /^[A-Za-z][A-Za-z0-9_]*$/.test(input) ? undefined : "Use a project key like PMG.")
  });

  return value.toUpperCase();
}

/**
 * Asks for field names and resolves them to JIRA_CUSTOM_FIELDS id:alias pairs.
 *
 * @param baseUrl Jira site URL.
 * @param credentials Email and API token, or the session cookie.
 * @returns JIRA_CUSTOM_FIELDS value (id:alias pairs), empty when none were chosen.
 */
async function pickCustomFields(baseUrl: string, credentials: Credentials): Promise<string> {
  const wanted = await ask("Custom fields to expose, by display name, comma separated (optional)", {
    defaultValue: ""
  });

  if (!wanted) {
    return "";
  }

  type Field = { id: string; name: string };
  let fields: Field[];

  try {
    fields = await jiraGet<Field[]>(baseUrl, credentials, "/rest/api/3/field");
  } catch (error) {
    log.warn(`Could not read the field list (${errorMessage(error)}).`);
    return "";
  }

  const mappings: string[] = [];

  for (const name of wanted
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match =
      fields.find((field) => field.name.toLowerCase() === name.toLowerCase()) ??
      fields.find((field) => field.name.toLowerCase().includes(name.toLowerCase()));

    if (!match) {
      log.warn(`No field matches "${name}" — skipped.`);
      continue;
    }

    const alias = name
      .replace(/[^A-Za-z0-9 ]+/g, " ")
      .trim()
      .split(/\s+/)
      .map((word, index) => (index === 0 ? word.toLowerCase() : word[0].toUpperCase() + word.slice(1).toLowerCase()))
      .join("");

    log.info(`${styles.bold(match.name)} → ${match.id} as ${alias}`);
    mappings.push(`${match.id}:${alias}`);
  }

  return mappings.join(",");
}

/**
 * Collects the Jira connection details and builds the MCP server entry.
 *
 * @param printOnly Skip the local checkout lookup so the entry always uses npx.
 * @param keychainFlag Store the token in the macOS Keychain without asking (--keychain).
 * @param cookieFlag Sign in with the browser session cookie without asking (--cookie).
 * @param chromeFlag Read the session cookie from Chrome without asking (--chrome).
 * @returns The server entry and a suggested server name.
 */
async function buildEntry(
  printOnly: boolean,
  keychainFlag: boolean,
  cookieFlag: boolean,
  chromeFlag: boolean
): Promise<{ entry: ServerEntry; suggestedName: string }> {
  const baseUrl = normalizeBaseUrl(
    await ask("Jira base URL", {
      defaultValue: process.env.JIRA_BASE_URL?.trim() || "",
      validate: (value) =>
        value ? baseUrlProblem(normalizeBaseUrl(value)) : "Required, e.g. your-company.atlassian.net"
    })
  );

  const TOKEN = "API token";
  // Asked only at a terminal, like the Keychain question: scripted runs pass --cookie instead.
  const useCookie =
    cookieFlag ||
    chromeFlag ||
    (process.stdin.isTTY === true &&
      (await select("How should the server sign in to Jira?", [
        { value: TOKEN, hint: "recommended: keeps working until you revoke it" },
        { value: "Browser session cookie", hint: "when you cannot create an API token; ends with the Jira session" }
      ])) !== TOKEN);

  let credentials: Credentials;
  let authenticated: boolean;

  // Reading from Chrome is opt-in: it needs Chrome's key, which unlocks all of its cookies.
  const PASTE = "Paste it myself";
  const chromeSource =
    useCookie &&
    process.platform === "darwin" &&
    (chromeFlag ||
      (process.stdin.isTTY === true &&
        (await select("How should the session cookie be kept fresh?", [
          { value: PASTE, hint: "copy it from the browser, `jira-mcp-add --refresh-cookie` when it expires" },
          {
            value: "Read it from Chrome automatically",
            hint: "macOS asks once to let the server use Chrome's key, which unlocks all Chrome cookies"
          }
        ])) !== PASTE))
      ? await pickChromeSource(baseUrl)
      : undefined;

  if (chromeSource) {
    credentials = { sessionCookie: chromeSource.sessionCookie };
    authenticated = chromeSource.authenticated;
  } else if (useCookie) {
    const answer = await askSessionCookie(baseUrl);
    credentials = { sessionCookie: answer.sessionCookie };
    authenticated = answer.authenticated;
  } else {
    const { verified, ...token } = await askApiToken(baseUrl);
    credentials = token;
    authenticated = verified;
  }

  return finishEntry(printOnly, keychainFlag, baseUrl, credentials, authenticated, chromeSource?.source);
}

/**
 * Picks the Chrome profile and checks that its Jira session works.
 *
 * @param baseUrl Jira site URL.
 * @returns The JIRA_SESSION_COOKIE_FROM value with the cookie read now, or undefined to paste one instead.
 */
async function pickChromeSource(
  baseUrl: string
): Promise<{ source: string; sessionCookie: string; authenticated: boolean } | undefined> {
  const profiles = await listChromeProfiles();

  if (!profiles.length) {
    log.warn("No Chrome profile with cookies was found; paste the cookie instead.");
    return undefined;
  }

  const profile =
    profiles.length === 1
      ? profiles[0]
      : await select(
          "Which Chrome profile is signed in to Jira?",
          profiles.map((name) => ({ value: name }))
        );
  const source = profile === "Default" ? CHROME_SOURCE : `${CHROME_SOURCE}:${profile}`;

  log.note(
    'macOS will ask to let "security" use "Chrome Safe Storage": choose Allow. The server asks once per start. ' +
      '"Always Allow" stops the prompts but lets any program on this Mac read all Chrome cookies.'
  );

  for (;;) {
    try {
      const sessionCookie = await readChromeSessionCookie(baseUrl, source);
      const me = await jiraGet<{ displayName?: string; accountId?: string }>(
        baseUrl,
        { sessionCookie },
        "/rest/api/3/myself"
      );

      if (!me.accountId) {
        throw new Error("Jira answered as an anonymous visitor; sign in to Jira in Chrome");
      }

      log.success(`Read the session from Chrome: signed in as ${me.displayName ?? me.accountId}`);
      return { source, sessionCookie, authenticated: true };
    } catch (error) {
      log.error(errorMessage(error));

      if (!(await confirm("Sign in to Jira in Chrome and try again?", true))) {
        return (await confirm("Paste the cookie yourself instead?", true)) ? undefined : process.exit(1);
      }
    }
  }
}

/**
 * Asks for the email and API token until Jira accepts them (or the user gives up).
 *
 * @param baseUrl Jira site URL.
 * @returns Email and token, with `verified` set when Jira accepted them.
 */
async function askApiToken(baseUrl: string): Promise<Credentials & { verified: boolean }> {
  const email = await ask("Atlassian account email", {
    defaultValue: process.env.JIRA_EMAIL?.trim() || "",
    validate: (value) => (/^[^@\s]+@[^@\s]+$/.test(value) ? undefined : "Enter a valid email.")
  });

  log.note("Create a token at https://id.atlassian.com/manage-profile/security/api-tokens");

  for (;;) {
    const apiToken = await ask("API token (hidden)", {
      secret: true,
      validate: (value) => (value ? undefined : "Required.")
    });

    try {
      const me = await jiraGet<{ displayName?: string }>(baseUrl, { email, apiToken }, "/rest/api/3/myself");
      log.success(`Authenticated as ${me.displayName ?? email}`);
      return { email, apiToken, verified: true };
    } catch (error) {
      log.error(`Jira rejected the credentials: ${errorMessage(error)}`);

      if (!(await confirm("Try again?", true))) {
        if (!(await confirm("Save the configuration anyway?", false))) {
          process.exit(1);
        }

        return { email, apiToken, verified: false };
      }
    }
  }
}

/**
 * Asks the remaining settings and builds the MCP server entry for the chosen credentials.
 *
 * @param printOnly Skip the local checkout lookup so the entry always uses npx.
 * @param keychainFlag Store the credential in the macOS Keychain without asking (--keychain).
 * @param baseUrl Jira site URL.
 * @param credentials Email and API token, or the session cookie.
 * @param authenticated Whether Jira accepted the credentials.
 * @param chromeSource JIRA_SESSION_COOKIE_FROM value when the server reads the cookie from Chrome itself.
 * @returns The server entry and a suggested server name.
 */
async function finishEntry(
  printOnly: boolean,
  keychainFlag: boolean,
  baseUrl: string,
  credentials: Credentials,
  authenticated: boolean,
  chromeSource?: string
): Promise<{ entry: ServerEntry; suggestedName: string }> {
  const what = credentials.sessionCookie ? "session cookie" : "token";

  if (authenticated) {
    // The same credential covers Confluence only when the site has it and the user has access,
    // so the Confluence tools are worth checking separately.
    try {
      await jiraGet(baseUrl, credentials, "/wiki/rest/api/space?limit=1");
      log.success(`Confluence is reachable with this ${what}.`);
    } catch (error) {
      log.note(`Confluence check failed (${errorMessage(error)}) — the Confluence tools may return errors.`);
    }
  }

  const defaultProject = await pickDefaultProject(baseUrl, credentials);
  const customFields = await pickCustomFields(baseUrl, credentials);
  const attachmentDir = await ask("Directory for downloaded attachments", {
    defaultValue: path.join(os.tmpdir(), "jira-attachments")
  });

  if (attachmentDir) {
    await mkdir(attachmentDir, { recursive: true });
  }

  // Optional: keep the credential out of the config file. Offered only to a person at a macOS terminal;
  // --keychain asks for it explicitly (and scripted runs never get the extra question). A session
  // cookie is a whole signed-in browser session, so the Keychain is the default for it, and only
  // there can it be refreshed without editing the config and restarting the client.
  // A cookie read from Chrome is stored nowhere: the server reads it from Chrome each time it needs one.
  const useKeychain =
    !chromeSource &&
    (keychainFlag ||
      (process.platform === "darwin" &&
        process.stdin.isTTY === true &&
        (await confirm(
          `Store the ${what} in the macOS Keychain instead of the config file?`,
          Boolean(credentials.sessionCookie)
        ))));
  const env: Record<string, string> = { JIRA_BASE_URL: baseUrl };

  if (chromeSource) {
    env.JIRA_SESSION_COOKIE_FROM = chromeSource;
  } else if (credentials.sessionCookie) {
    if (useKeychain) {
      const service = sessionKeychainServiceFor(baseUrl);
      await storeKeychainToken(service, SESSION_KEYCHAIN_ACCOUNT, credentials.sessionCookie);
      log.success(`Session cookie stored in the macOS Keychain (service "${service}")`);
      env.JIRA_SESSION_COOKIE_KEYCHAIN = service;
    } else {
      env.JIRA_SESSION_COOKIE = credentials.sessionCookie;
    }
  } else {
    const email = credentials.email ?? "";
    const apiToken = credentials.apiToken ?? "";
    env.JIRA_EMAIL = email;

    if (useKeychain) {
      const service = keychainServiceFor(baseUrl);
      await storeKeychainToken(service, email, apiToken);
      log.success(`Token stored in the macOS Keychain (service "${service}", account "${email}")`);
      env.JIRA_API_TOKEN_KEYCHAIN = service;
    } else {
      env.JIRA_API_TOKEN = apiToken;
    }
  }

  if (defaultProject) {
    env.JIRA_DEFAULT_PROJECT = defaultProject;
  }

  if (customFields) {
    env.JIRA_CUSTOM_FIELDS = customFields;
  }

  if (attachmentDir) {
    env.JIRA_ATTACHMENT_DIR = attachmentDir;
  }

  const localEntry = printOnly ? undefined : await findLocalCheckout();
  const npxPackage = await pinnedPackage();
  let entry: ServerEntry = { type: "stdio", command: "npx", args: ["-y", npxPackage], env };

  if (localEntry) {
    const launcher = await select("How should the server be launched?", [
      { value: `npx ${npxPackage}`, hint: "runs this published release, survives moving this folder" },
      { value: `this checkout (${localEntry})`, hint: "runs your local build, needs npm run build after changes" }
    ]);

    if (launcher.startsWith("this checkout")) {
      entry = {
        type: "stdio",
        command: process.execPath,
        args: [localEntry],
        cwd: path.dirname(path.dirname(localEntry)),
        env
      };
    }
  }

  return { entry, suggestedName: defaultProject ? `jira_${defaultProject.toLowerCase()}` : "jira" };
}

/**
 * Configures one Jira instance; returns whether the user wants to add another.
 *
 * @param cwd Project directory the config is written relative to.
 * @param printOnly Print the JSON instead of writing a config file.
 * @param keychain Store the token in the macOS Keychain without asking.
 * @param cookie Sign in with the browser session cookie without asking.
 * @param chrome Read the session cookie from Chrome without asking.
 * @returns True when the user wants to add another instance.
 */
async function addOne(
  cwd: string,
  printOnly: boolean,
  keychain: boolean,
  cookie: boolean,
  chrome: boolean
): Promise<boolean> {
  const { entry, suggestedName } = await buildEntry(printOnly, keychain, cookie, chrome);

  const serverName = await ask("MCP server name (how the tools get prefixed)", {
    defaultValue: suggestedName,
    validate: (value) => (/^[A-Za-z0-9_-]+$/.test(value) ? undefined : "Use letters, digits, _ or - only.")
  });

  if (printOnly) {
    log.blank();
    process.stdout.write(`${JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2)}\n`);
    return false;
  }

  log.blank();
  const available = targets(cwd);
  const choice = await select(
    "Where should the configuration go?",
    available.map((target) => ({ value: target.label, hint: target.hint }))
  );
  const target = available.find((candidate) => candidate.label === choice)!;

  const config = await readJson(target.file);
  const servers = getIn(config, target.pathInFile);

  if (servers[serverName] && !(await confirm(`"${serverName}" already exists in ${target.file}. Overwrite?`, false))) {
    log.warn("Nothing was written.");
    return await confirm("Add another Jira instance?", false);
  }

  servers[serverName] = entry;

  await mkdir(path.dirname(target.file), { recursive: true });
  await writeFile(target.file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  log.success(`Wrote ${serverName} to ${target.file}`);

  if (target.gitIgnorable && (entry.env.JIRA_API_TOKEN || entry.env.JIRA_SESSION_COOKIE)) {
    log.warn(
      `That file now holds your ${entry.env.JIRA_API_TOKEN ? "API token" : "Jira session cookie"} in plain text.`
    );

    if (await confirm("Add it to .gitignore?", true)) {
      const relative = path.relative(cwd, target.file);
      const added = await ensureGitIgnored(cwd, relative);
      log.success(added ? `Added ${relative} to .gitignore` : `${relative} is already ignored`);
    }
  }

  log.blank();
  log.title("Next steps");
  log.info("1. Restart your MCP client so it picks up the new server.");
  log.info(`2. Ask it for a Jira issue, e.g. "show me ${entry.env.JIRA_DEFAULT_PROJECT || "PROJ"}-1".`);
  log.note(`Tools: ${serverName}__jira_get_issue, jira_search_issues, jira_get_comments, jira_list_attachments, ...`);
  log.blank();

  // Several Jira sites are common (one per client), each needing its own server entry.
  return await confirm("Add another Jira instance?", false);
}

/**
 * `--refresh-cookie`: replaces the session cookie in the Keychain for a configured site. A running
 * server picks it up on its next request, so the MCP client needs no restart.
 *
 * @param cwd Project directory.
 * @returns True when a new cookie was stored.
 */
async function refreshCookie(cwd: string): Promise<boolean> {
  const entries = (await findEntries(cwd, (message) => log.warn(message))).filter(
    (entry) => entry.sessionKeychainService || entry.sessionCookie
  );

  if (!entries.length && (await findEntries(cwd)).some((entry) => entry.sessionSource)) {
    log.info("Your entries read the cookie from Chrome by themselves: just sign in to Jira in Chrome again.");
    return true;
  }
  const sites = [...new Set(entries.map((entry) => entry.baseUrl.replace(/\/+$/, "")))];

  if (!sites.length) {
    log.info("No server entry signs in with a session cookie. Run jira-mcp-add and choose the browser session cookie.");
    return false;
  }

  const baseUrl =
    sites.length === 1
      ? sites[0]
      : await select(
          "Which Jira site?",
          sites.map((site) => ({ value: site }))
        );
  const problem = baseUrlProblem(baseUrl);

  if (problem) {
    throw new Error(problem);
  }

  const { sessionCookie, authenticated } = await askSessionCookie(baseUrl);

  if (!authenticated) {
    log.warn("Nothing was stored.");
    return false;
  }

  const service = sessionKeychainServiceFor(baseUrl);
  await storeKeychainToken(service, SESSION_KEYCHAIN_ACCOUNT, sessionCookie);
  log.success(
    `Session cookie updated in the macOS Keychain (service "${service}"); running servers use it on their next request.`
  );

  if (entries.some((entry) => entry.sessionCookie && entry.baseUrl.replace(/\/+$/, "") === baseUrl)) {
    log.warn(
      "Some entries keep the cookie in the config file (JIRA_SESSION_COOKIE); re-run jira-mcp-add to move them to the Keychain."
    );
  }

  return true;
}

/** Entry point of the setup wizard (--print only outputs the JSON, --keychain keeps the credential in the macOS Keychain, --cookie signs in with the browser session cookie, --chrome reads it from Chrome by itself, --refresh-cookie replaces a pasted one; --list and --remove manage entries). */
async function main() {
  const major = Number(process.versions.node.split(".")[0]);

  if (major < MIN_NODE_MAJOR) {
    throw new Error(`Node ${MIN_NODE_MAJOR}+ is required, this is ${process.versions.node}.`);
  }

  const cwd = process.cwd();
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const printOnly = args.has("--print");
  const keychain = args.has("--keychain");
  const cookie = args.has("--cookie");
  const chrome = args.has("--chrome");

  if (args.has("--refresh-cookie")) {
    log.title("jira-mcp-add --refresh-cookie");
    process.exitCode = (await refreshCookie(cwd)) ? 0 : 1;
    return;
  }

  if (args.has("--list")) {
    log.title("jira-mcp-add --list");
    process.exitCode = (await runList(cwd)) > 0 ? 1 : 0;
    return;
  }

  if (args.has("--remove")) {
    const next = argv[argv.indexOf("--remove") + 1];
    await runRemove(cwd, next && !next.startsWith("--") ? next : undefined);
    return;
  }

  log.title("jira-mcp-add — read-only Jira MCP server setup");
  log.note(`Project: ${cwd}`);
  log.blank();

  while (await addOne(cwd, printOnly, keychain, cookie, chrome)) {
    log.blank();
  }
}

main().catch((error) => {
  log.blank();
  log.error(errorMessage(error));
  process.exit(1);
});
