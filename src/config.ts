import os from "node:os";
import path from "node:path";
import { parseAllowlist } from "./access.js";
import { resolveApiToken } from "./keychain.js";
import { DEFAULT_MAX_RESPONSE_CHARS, type ServerLimits } from "./limits.js";
import type { CustomFieldMapping, JiraClientConfig } from "./types.js";

/**
 * Fields differ per Jira project, so they are configured per MCP connection via JIRA_CUSTOM_FIELDS: "customfield_10145:requirements,customfield_10170:discoveryQuestions". The alias is optional; without it the raw field id is used as-is.
 *
 * @param raw Value of JIRA_CUSTOM_FIELDS.
 * @returns Id/alias mappings without duplicates.
 */
export function parseCustomFields(raw: string | undefined): CustomFieldMapping[] {
  if (!raw?.trim()) {
    return [];
  }

  const mappings: CustomFieldMapping[] = [];

  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }

    const [id, alias] = trimmed.split(":").map((part) => part.trim());

    if (!id) {
      continue;
    }

    if (mappings.some((mapping) => mapping.id === id)) {
      continue;
    }

    mappings.push({ id, alias: alias || id });
  }

  return mappings;
}

type Env = NodeJS.ProcessEnv;

/** Everything the entry point reads from the environment, validated and typed. */
export type AppConfig = {
  jira: JiraClientConfig;
  /** JIRA_ISSUE_CACHE_SECONDS in milliseconds; undefined keeps the default. */
  issueCacheTtlMs?: number;
  /** JIRA_MCP_DEBUG: log every Atlassian request to stderr. */
  debug: boolean;
  transport: "stdio" | "http";
  http: { host: string; port: number; token?: string; rateLimitPerMinute?: number };
  downloadDir: string;
  limits: ServerLimits;
};

/**
 * Reads a required variable or fails with its name.
 *
 * @param env Environment variables.
 * @param name Variable name.
 * @returns The trimmed value; throws when it is missing or blank.
 */
function requiredEnv(env: Env, name: string): string {
  const value = env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

/**
 * Reads a non-negative number of seconds.
 *
 * @param env Environment variables.
 * @param name Variable name.
 * @returns Milliseconds, or undefined when unset; throws on invalid values.
 */
function secondsEnv(env: Env, name: string): number | undefined {
  const raw = env[name]?.trim();

  if (!raw) {
    return undefined;
  }

  const seconds = Number(raw);

  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`${name} must be a number of seconds, 0 or more`);
  }

  return seconds * 1000;
}

/**
 * Reads a non-negative integer.
 *
 * @param env Environment variables.
 * @param name Variable name.
 * @returns The number, or undefined when unset; throws on invalid values.
 */
function countEnv(env: Env, name: string): number | undefined {
  const raw = env[name]?.trim();

  if (!raw) {
    return undefined;
  }

  const value = Number(raw);

  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a whole number, 0 or more`);
  }

  return value;
}

/**
 * Directories downloads may be saved into besides the download directory, from JIRA_ATTACHMENT_ROOTS (separated like PATH).
 *
 * @param raw Value of JIRA_ATTACHMENT_ROOTS.
 * @param home Directory a leading `~` stands for.
 * @returns Absolute directory paths; empty when the variable is not set.
 */
export function parseAttachmentRoots(raw: string | undefined, home: string = os.homedir()): string[] {
  return (raw ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry.replace(/^~(?=$|[\\/])/, home)));
}

/**
 * The size cap of Markdown results from JIRA_MAX_RESPONSE_CHARS; anything but a whole number of 0 or more keeps the default.
 *
 * @param raw Value of JIRA_MAX_RESPONSE_CHARS.
 * @returns Maximum characters per result; 0 means unlimited.
 */
export function parseMaxResponseChars(raw: string | undefined): number {
  const value = raw?.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_RESPONSE_CHARS;
}

/**
 * Builds the whole configuration from environment variables, so the entry point only wires things
 * together and every rule below can be tested with a plain object.
 *
 * @param env Environment variables, normally `process.env`.
 * @param resolveToken Finds the API token (JIRA_API_TOKEN or the Keychain); replaceable in tests.
 * @returns Validated settings; throws with the variable's name when one is missing or invalid.
 */
export async function loadConfig(env: Env, resolveToken: typeof resolveApiToken = resolveApiToken): Promise<AppConfig> {
  const jira: JiraClientConfig = {
    baseUrl: requiredEnv(env, "JIRA_BASE_URL"),
    email: requiredEnv(env, "JIRA_EMAIL"),
    apiToken: await resolveToken(env),
    defaultProject: env.JIRA_DEFAULT_PROJECT?.trim() || undefined,
    customFields: parseCustomFields(env.JIRA_CUSTOM_FIELDS),
    allowedProjects: parseAllowlist(env.JIRA_ALLOWED_PROJECTS),
    allowedSpaces: parseAllowlist(env.CONFLUENCE_ALLOWED_SPACES)
  };
  const issueCacheTtlMs = secondsEnv(env, "JIRA_ISSUE_CACHE_SECONDS");
  const debugFlag = env.JIRA_MCP_DEBUG?.trim().toLowerCase();
  const transport = env.MCP_TRANSPORT?.trim().toLowerCase() || "stdio";

  if (transport !== "stdio" && transport !== "http") {
    throw new Error(`MCP_TRANSPORT must be "stdio" or "http", got "${transport}"`);
  }

  const port = Number(env.MCP_HTTP_PORT?.trim() || "3000");

  if (transport === "http" && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error("MCP_HTTP_PORT must be a port number");
  }

  return {
    jira,
    issueCacheTtlMs,
    debug: debugFlag === "1" || debugFlag === "true",
    transport,
    http: {
      host: env.MCP_HTTP_HOST?.trim() || "127.0.0.1",
      port,
      token: env.MCP_HTTP_TOKEN?.trim() || undefined,
      rateLimitPerMinute: transport === "http" ? countEnv(env, "MCP_HTTP_RATE_LIMIT") : undefined
    },
    downloadDir: env.JIRA_ATTACHMENT_DIR?.trim() || path.join(os.tmpdir(), "jira-attachments"),
    limits: {
      maxResponseChars: parseMaxResponseChars(env.JIRA_MAX_RESPONSE_CHARS),
      attachmentRoots: parseAttachmentRoots(env.JIRA_ATTACHMENT_ROOTS)
    }
  };
}
