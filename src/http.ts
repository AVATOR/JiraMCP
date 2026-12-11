import type { UpstreamEvent } from "./metrics.js";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { SESSION_EXPIRED_HINT, authHeaders, baseUrlProblem, type Credentials } from "./auth.js";
import type { JsonValue } from "./types.js";
import { errorMessage } from "./errors.js";

// How long a request may wait for the response headers. JSON calls also read their body within
// this budget; downloads stream their body afterwards under the idle timeout below.
export const REQUEST_TIMEOUT_MS = 30_000;
// A download is cut off when no bytes arrive for this long, however large the file still is.
export const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
// Everything one request may spend, retries and waiting included. MCP clients typically give up
// after about a minute, so a longer budget only burns Atlassian quota for an answer nobody reads.
export const REQUEST_DEADLINE_MS = 45_000;
// Rate limiting and transient gateway errors; everything else is returned to the caller as-is.
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_ERROR_BODY_CHARS = 1000;
// Very large files are refused up front, and cut off while streaming when the size was not announced.
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
// Safety cap when walking a paginated listing to its end.
export const MAX_LIST_PAGES = 20;

export type HttpConfig = Credentials & {
  baseUrl: string;
  /** Reads the session cookie again (Keychain or Chrome), so a refreshed cookie is used without a restart. */
  reloadSessionCookie?: () => Promise<string>;
  /** What to tell the person when the session is not accepted; defaults to SESSION_EXPIRED_HINT. */
  sessionExpiredHint?: string;
};

// With a session cookie an expired session does not always fail: Jira may answer as an anonymous
// visitor, with empty results. The session is therefore confirmed before the first request and
// again after this long.
export const SESSION_RECHECK_MS = 10 * 60_000;

/** Timeouts that tests shorten; production uses the defaults above. */
export type HttpTimeouts = {
  /** Wait for response headers (and, for JSON calls, the body). */
  requestMs?: number;
  /** Longest pause between two chunks of a download. */
  downloadIdleMs?: number;
};

/** How `send` treats the request timeout. */
type SendOptions = {
  /** The timeout covers the headers only; the caller streams the body and guards it itself. */
  headersOnly?: boolean;
  /** This is the session check itself, which must not wait for a session check. */
  skipSessionCheck?: boolean;
};

/**
 * Resolves after the given number of milliseconds.
 *
 * @param ms Delay in milliseconds.
 * @returns Promise that resolves after the delay.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry-After is either seconds or an HTTP date; fall back to exponential backoff.
 *
 * @param response The retryable (429/502/503/504) response.
 * @param attempt Zero-based retry number, used for exponential backoff.
 * @returns Delay in milliseconds, at most 60 s.
 */
export function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  const seconds = header ? Number(header) : NaN;

  if (Number.isFinite(seconds)) {
    return Math.min(seconds * 1000, 60_000);
  }

  const date = header ? Date.parse(header) : NaN;
  if (Number.isFinite(date)) {
    return Math.min(Math.max(date - Date.now(), 0), 60_000);
  }

  return 1000 * 2 ** attempt;
}

/**
 * An abort signal that fires after the given time unless stopped; used to bound the wait for
 * response headers without also cutting off a body that is still flowing.
 *
 * @param ms Time to wait for the headers.
 * @returns The signal and a function that disarms it once the headers are in.
 */
function headersTimeout(ms: number): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, ms);
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

/**
 * Releases the connection of a response nobody will read; a body that stays unread holds it open.
 *
 * @param response Response whose body is not needed.
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing useful to do when cancelling fails: the response is being thrown away anyway.
  }
}

/**
 * Keeps only the start of a response body for error messages; error pages can be full HTML documents.
 *
 * @param text Response body.
 * @returns The body, cut to MAX_ERROR_BODY_CHARS.
 */
function trimBody(text: string): string {
  return text.length > MAX_ERROR_BODY_CHARS ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}…` : text;
}

// Endpoints that take a POST body but only read data (Jira cannot express them as a GET).
const READ_ONLY_POST_PATHS = new Set(["/rest/api/3/search/approximate-count"]);

/**
 * The single place that talks to Atlassian: GET only (plus the read-only POST endpoints listed
 * above), with a timeout and retries on rate limiting.
 */
export class AtlassianHttp {
  readonly baseUrl: string;
  private authHeaders: Record<string, string>;
  private readonly reloadSessionCookie?: () => Promise<string>;
  /** Authenticated by the session cookie of a browser rather than an API token. */
  readonly usesSession: boolean;
  private readonly sessionExpiredHint: string;
  /** Why the last reload found no usable cookie, shown with the session error. */
  private reloadFailure?: string;
  private sessionConfirmedAt = Number.NEGATIVE_INFINITY;
  private sessionCheck?: Promise<void>;

  constructor(
    config: HttpConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly debugLog?: (line: string) => void,
    private readonly observe?: (event: UpstreamEvent) => void,
    private readonly timeouts: HttpTimeouts = {}
  ) {
    const problem = baseUrlProblem(config.baseUrl);
    if (problem) {
      throw new Error(problem);
    }

    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.usesSession = Boolean(config.sessionCookie || config.reloadSessionCookie);
    // A cookie read from Chrome is loaded on first use, so the server can start before Jira is signed in.
    this.authHeaders = this.usesSession && !config.sessionCookie ? {} : authHeaders(config);
    this.reloadSessionCookie = this.usesSession ? config.reloadSessionCookie : undefined;
    this.sessionExpiredHint = config.sessionExpiredHint ?? SESSION_EXPIRED_HINT;
  }

  /**
   * Asks Jira whether the current session cookie is signed in.
   *
   * @returns The status line when it is not, undefined when it is.
   */
  private async sessionRejection(): Promise<string | undefined> {
    const response = await this.send(new URL(`${this.baseUrl}/rest/api/3/myself`), "application/json", undefined, {
      skipSessionCheck: true
    });
    const text = await response.text();

    try {
      if (response.ok && (JSON.parse(text) as { accountId?: unknown }).accountId) {
        return undefined;
      }
    } catch {
      // An HTML sign-in page: not signed in.
    }

    return `${response.status} ${response.statusText}`;
  }

  /**
   * Picks up a cookie refreshed since start-up (`jira-mcp-add --refresh-cookie` writes it to the Keychain).
   *
   * @returns True when a different cookie was loaded.
   */
  private async reloadCookie(): Promise<boolean> {
    if (!this.reloadSessionCookie) {
      return false;
    }

    try {
      const next = authHeaders({ sessionCookie: await this.reloadSessionCookie() });
      this.reloadFailure = undefined;

      if (next.Cookie === this.authHeaders.Cookie) {
        return false;
      }

      this.authHeaders = next;
      return true;
    } catch (error) {
      this.reloadFailure = errorMessage(error);
      return false;
    }
  }

  /**
   * In session-cookie mode, confirms the session is still signed in (at most every SESSION_RECHECK_MS),
   * so an expired cookie fails loudly instead of returning what an anonymous visitor would see.
   * Concurrent callers share one check.
   */
  private async ensureSession(): Promise<void> {
    if (!this.usesSession || Date.now() - this.sessionConfirmedAt < SESSION_RECHECK_MS) {
      return;
    }

    this.sessionCheck ??= (async () => {
      try {
        // Nothing loaded yet (a cookie read from Chrome on first use): load it before asking Jira.
        if (!this.authHeaders.Cookie && !(await this.reloadCookie())) {
          throw new Error(
            `No Jira session cookie: ${this.reloadFailure ?? "none was found"}. ${this.sessionExpiredHint}`
          );
        }

        let rejection = await this.sessionRejection();

        if (rejection && (await this.reloadCookie())) {
          rejection = await this.sessionRejection();
        }

        if (rejection) {
          const why = this.reloadFailure ? ` ${this.reloadFailure}.` : "";
          throw new Error(`Jira did not accept the session (${rejection}):${why} ${this.sessionExpiredHint}`);
        }

        this.sessionConfirmedAt = Date.now();
      } finally {
        this.sessionCheck = undefined;
      }
    })();

    await this.sessionCheck;
  }

  /**
   * Issues a GET, retrying on 429, 502, 503 and 504.
   *
   * @param url Request URL.
   * @param accept Accept header value.
   * @returns The response, after retrying on 429/502/503/504.
   */
  async fetchWithRetry(url: URL, accept: string): Promise<Response> {
    return this.send(url, accept);
  }

  /**
   * Sends the request, retrying on rate limiting and gateway errors.
   *
   * @param url Request URL.
   * @param accept Accept header value.
   * @param body JSON body; when given the request is a POST, which callers may only do for allowlisted read endpoints.
   * @param options Timeout handling; by default the timeout also covers reading the body.
   * @returns The response, after retries.
   */
  private async send(url: URL, accept: string, body?: string, options: SendOptions = {}): Promise<Response> {
    const method = body === undefined ? "GET" : "POST";
    const deadline = Date.now() + REQUEST_DEADLINE_MS;
    const requestMs = this.timeouts.requestMs ?? REQUEST_TIMEOUT_MS;

    if (!options.skipSessionCheck) {
      await this.ensureSession();
    }

    let cookieReloaded = false;

    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let response: Response;
      const timeoutMs = Math.max(1, Math.min(requestMs, deadline - Date.now()));
      const limit = options.headersOnly ? headersTimeout(timeoutMs) : undefined;

      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Accept: accept,
            ...this.authHeaders,
            ...(body === undefined ? {} : { "Content-Type": "application/json" })
          },
          body,
          redirect: "follow",
          signal: limit ? limit.signal : AbortSignal.timeout(timeoutMs)
        });
        limit?.stop();
      } catch (error) {
        limit?.stop();
        this.log(method, url, `failed: ${errorMessage(error)}`, started, attempt);
        this.observe?.({ outcome: "error", retry: attempt > 0, durationMs: Date.now() - started });
        throw error;
      }

      this.log(method, url, String(response.status), started, attempt);
      this.observe?.({ outcome: String(response.status), retry: attempt > 0, durationMs: Date.now() - started });

      // The session ended mid-run: repeat the request once with a cookie refreshed in the Keychain.
      if (response.status === 401 && this.usesSession && !cookieReloaded && !options.skipSessionCheck) {
        cookieReloaded = true;

        if (await this.reloadCookie()) {
          await discardBody(response);
          attempt--;
          continue;
        }
      }

      if (RETRY_STATUSES.has(response.status) && attempt < MAX_RETRIES) {
        const delay = retryDelayMs(response, attempt);

        // Waiting would run past the deadline: hand the failure to the caller now instead of sleeping.
        if (Date.now() + delay < deadline) {
          await discardBody(response);
          await sleep(delay);
          continue;
        }
      }

      return response;
    }
  }

  /**
   * Writes one debug line per request: method, path and query, outcome, duration and retry number.
   * The credentials and the host are never part of it.
   *
   * @param method HTTP method.
   * @param url Request URL.
   * @param outcome Status code, or the failure message.
   * @param started Timestamp the attempt began.
   * @param attempt Zero-based retry number.
   */
  private log(method: string, url: URL, outcome: string, started: number, attempt: number): void {
    this.debugLog?.(
      `${method} ${url.pathname}${url.search} -> ${outcome} ${Date.now() - started}ms` +
        (attempt > 0 ? ` (retry ${attempt})` : "")
    );
  }

  /**
   * GETs a JSON endpoint and returns the parsed body; non-2xx responses throw. The payload type is not validated at runtime.
   *
   * @param path API path starting with /.
   * @param query Query parameters.
   * @returns Parsed JSON; a 2xx response that is not JSON (an HTML login page, say) throws.
   */
  async get<T = JsonValue>(path: string, query?: Record<string, string>): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, value);
      }
    }

    return this.parse<T>(await this.fetchWithRetry(url, "application/json"), path);
  }

  /**
   * POSTs a JSON body to one of the allowlisted read-only endpoints (e.g. approximate-count).
   *
   * @param path API path; must be in the read-only POST allowlist.
   * @param body JSON-serializable request body.
   * @returns Parsed JSON; a 2xx response that is not JSON throws.
   */
  async postRead<T = JsonValue>(path: string, body: unknown): Promise<T> {
    if (!READ_ONLY_POST_PATHS.has(path)) {
      throw new Error(`POST is not allowed for ${path}`);
    }

    const response = await this.send(new URL(`${this.baseUrl}${path}`), "application/json", JSON.stringify(body));
    return this.parse<T>(response, path);
  }

  /**
   * Turns a response into parsed JSON, throwing on non-2xx statuses and on bodies that are not JSON.
   * A 200 with an HTML sign-in or SSO page must never be handed to callers as if it were data.
   *
   * @param response Response to read.
   * @param path API path, used in the error message.
   * @returns The parsed JSON body.
   */
  private async parse<T>(response: Response, path: string): Promise<T> {
    const text = await response.text();

    if (!response.ok) {
      throw new Error(
        `${path.startsWith("/wiki/") ? "Confluence" : "Jira"} request failed (${response.status} ${response.statusText}) for ${path}: ${trimBody(text)}${this.sessionHint(response)}`
      );
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      const contentType = response.headers.get("content-type") ?? "none";
      // In session mode an HTML answer is almost always the sign-in page of an expired session.
      const hint = this.usesSession && contentType.includes("html") ? ` (${this.sessionExpiredHint})` : "";
      throw new Error(
        `Unexpected non-JSON response from ${path} (content-type ${contentType})${hint}: ${trimBody(text)}`
      );
    }
  }

  /**
   * The note appended to a failed request when the session cookie is the likely cause.
   *
   * @param response The failed response.
   * @returns " — <hint>" for 401/403 in session mode, otherwise an empty string.
   */
  private sessionHint(response: Response): string {
    if (this.usesSession && (response.status === 401 || response.status === 403)) {
      // The next request confirms the session again instead of trusting the last check.
      this.sessionConfirmedAt = Number.NEGATIVE_INFINITY;
      return ` — ${this.sessionExpiredHint}`;
    }

    return "";
  }

  /**
   * Streams file content to disk, refusing files above the size limit. Atlassian redirects
   * attachment content to a signed media URL; fetch follows it and drops the Authorization and
   * Cookie headers cross-origin, which that URL does not need.
   *
   * @param path API path of the content endpoint.
   * @param label Name of the file used in error messages.
   * @param target File to write.
   * @param overwrite Replace an existing file; when false the download fails if the file exists.
   * @returns Number of bytes written and the mime type.
   */
  async downloadToFile(
    path: string,
    label: string,
    target: string,
    overwrite: boolean
  ): Promise<{ bytes: number; mimeType: string }> {
    // Only the wait for the headers is timed; the body can legitimately take minutes.
    const response = await this.send(new URL(`${this.baseUrl}${path}`), "*/*", undefined, { headersOnly: true });

    if (!response.ok) {
      await discardBody(response);
      throw new Error(
        `Attachment download failed (${response.status} ${response.statusText}) for ${label}${this.sessionHint(response)}`
      );
    }

    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > MAX_DOWNLOAD_BYTES) {
      await discardBody(response);
      throw new Error(`Attachment ${label} is ${length} bytes, above the ${MAX_DOWNLOAD_BYTES}-byte limit`);
    }

    const mimeType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
    const idleMs = this.timeouts.downloadIdleMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
    let bytes = 0;
    let idleTimer: NodeJS.Timeout | undefined;

    // A stalled transfer is cut off; every chunk that arrives restarts the clock.
    const armIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        limiter.destroy(new Error(`Attachment ${label} stalled: no data for ${Math.round(idleMs / 1000)} s`));
      }, idleMs);
    };

    // The announced length can be missing or wrong, so the limit is enforced on the stream too.
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        armIdleTimer();
        bytes += chunk.length;
        callback(
          bytes > MAX_DOWNLOAD_BYTES
            ? new Error(`Attachment ${label} is above the ${MAX_DOWNLOAD_BYTES}-byte limit`)
            : null,
          chunk
        );
      }
    });

    try {
      armIdleTimer();
      await pipeline(
        response.body ? Readable.fromWeb(response.body as WebReadableStream) : Readable.from([]),
        limiter,
        createWriteStream(target, { flags: overwrite ? "w" : "wx" })
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new Error(`Refusing to overwrite existing file: ${target}`, { cause: error });
      }

      // Do not leave a truncated file behind.
      await unlink(target).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(idleTimer);
    }

    return { bytes, mimeType };
  }
}
