/** Name of the Jira Cloud session cookie a signed-in browser holds. */
export const SESSION_COOKIE_NAME = "tenant.session.token";

/** What a person should do when a session cookie read from Chrome stops working. */
export const CHROME_SESSION_HINT =
  "the Jira session in Chrome ended: sign in to Jira in Chrome again (the server reads the new cookie by itself)";

/** What a person should do when the session cookie stops working. */
export const SESSION_EXPIRED_HINT = `the Jira session cookie expired or was signed out: sign in to Jira in the browser, copy a fresh ${SESSION_COOKIE_NAME} and run \`jira-mcp-add --refresh-cookie\``;

/** Credentials for Atlassian: an email with an API token, or the session cookie of a signed-in browser. */
export type Credentials = {
  email?: string;
  apiToken?: string;
  /** Value of the Cookie header, `tenant.session.token=<value>`. */
  sessionCookie?: string;
};

/**
 * Basic auth header value for an Atlassian email and API token.
 *
 * @param email Atlassian account email.
 * @param apiToken Atlassian API token.
 * @returns Value for the Authorization header, including the "Basic " scheme.
 */
export function basicAuthHeader(email: string, apiToken: string): string {
  return `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
}

/**
 * Turns a pasted session cookie into a Cookie header value. Accepts the bare value, `name=value`,
 * or the whole Cookie header copied from the browser's developer tools (only the session cookie is kept).
 *
 * @param raw The cookie as pasted.
 * @returns `tenant.session.token=<value>`; throws when the session cookie is missing or malformed.
 */
export function normalizeSessionCookie(raw: string): string {
  let value = raw.trim().replace(/^cookie:\s*/i, "");

  if (value.includes("=") || value.includes(";")) {
    const pair = value
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE_NAME}=`));

    if (!pair) {
      throw new Error(
        `The session cookie must be ${SESSION_COOKIE_NAME} (copy it from the browser where you are signed in to Jira).`
      );
    }

    value = pair.slice(SESSION_COOKIE_NAME.length + 1).trim();
  }

  // A cookie value never holds spaces, quotes, separators or line breaks; refusing them also keeps
  // anything else out of the header.
  if (!/^[A-Za-z0-9._~+/-]+$/.test(value)) {
    throw new Error(`The ${SESSION_COOKIE_NAME} value is empty or has characters a session cookie cannot have.`);
  }

  return `${SESSION_COOKIE_NAME}=${value}`;
}

/**
 * Headers that authenticate a request: Basic auth for an API token, or the session cookie. With the
 * cookie Jira also runs its XSRF check on POSTs, which `X-Atlassian-Token: no-check` turns off for
 * the read-only POST endpoints.
 *
 * @param credentials Email and token, or the session cookie.
 * @returns Header names and values; throws when neither credential is present.
 */
export function authHeaders(credentials: Credentials): Record<string, string> {
  if (credentials.sessionCookie) {
    return { Cookie: normalizeSessionCookie(credentials.sessionCookie), "X-Atlassian-Token": "no-check" };
  }

  if (credentials.email === undefined || credentials.apiToken === undefined) {
    throw new Error("No Jira credentials: set JIRA_EMAIL with JIRA_API_TOKEN, or JIRA_SESSION_COOKIE.");
  }

  return { Authorization: basicAuthHeader(credentials.email, credentials.apiToken) };
}

/**
 * Explains why a base URL cannot be used: every request carries the API token or the session cookie, so
 * anything but https:// would expose it. Plain http is accepted only for a local development host.
 *
 * @param value Jira site URL.
 * @returns A message describing the problem, or undefined when the URL is acceptable.
 */
export function baseUrlProblem(value: string): string | undefined {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    return `JIRA_BASE_URL is not a valid URL: ${value}`;
  }

  if (url.protocol === "https:") {
    return undefined;
  }

  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

  if (url.protocol === "http:" && local) {
    return undefined;
  }

  return `JIRA_BASE_URL must use https:// (got ${url.protocol}//${url.host}): the credentials would be sent unencrypted. Plain http is only allowed for localhost.`;
}
