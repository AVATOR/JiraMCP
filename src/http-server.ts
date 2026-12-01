// Streamable HTTP transport: one shared server process for a team instead of stdio per machine.
// Stateless: every request gets its own MCP server and transport, so there are no sessions to
// track and nothing to clean up when a client disappears.

import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Metrics } from "./metrics.js";
import { errorMessage } from "./errors.js";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/healthz";
const STATUS_PATH = "/health";
const METRICS_PATH = "/metrics";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const RATE_WINDOW_MS = 60_000;
// Every request can fan out into several Jira calls and they all draw on one Atlassian quota.
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;

export type HttpServerOptions = {
  host: string;
  port: number;
  // Bearer token clients must send; required when listening on anything but loopback.
  token?: string;
  // Builds a fresh MCP server for one request.
  createServer: () => McpServer;
  // Requests per minute allowed from one client address; 0 disables the limit.
  rateLimitPerMinute?: number;
  // Clock, replaceable in tests.
  now?: () => number;
  // Request counters; with them /metrics is served (behind the token, when one is set).
  metrics?: Metrics;
  // Reported by /health and /metrics.
  version?: string;
};

export type RunningHttpServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

/**
 * Whether the address only accepts connections from this machine.
 *
 * @param host Host or address the server binds to.
 * @returns True for loopback addresses.
 */
export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Fixed-window request counter per client key.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * Counts one request for the key.
   *
   * @param key Client identity, e.g. its remote address.
   * @returns 0 when the request is allowed, else the seconds until the window resets.
   */
  hit(key: string): number {
    if (this.limit <= 0) {
      return 0;
    }

    const now = this.now();
    const current = this.windows.get(key);

    if (!current || now - current.start >= RATE_WINDOW_MS) {
      // Drop expired windows so a stream of one-off clients cannot grow the map without bound.
      if (this.windows.size >= 1000) {
        for (const [other, window] of this.windows) {
          if (now - window.start >= RATE_WINDOW_MS) {
            this.windows.delete(other);
          }
        }
      }

      this.windows.set(key, { start: now, count: 1 });
      return 0;
    }

    current.count++;
    return current.count > this.limit ? Math.ceil((RATE_WINDOW_MS - (now - current.start)) / 1000) : 0;
  }
}

/**
 * Constant-time check of the Authorization header against the configured token.
 *
 * @param header Value of the Authorization header.
 * @param token Expected bearer token.
 * @returns True when the header carries the token.
 */
function hasToken(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Sends a JSON-RPC style error body.
 *
 * @param res Response to write.
 * @param status HTTP status.
 * @param message Error message.
 * @param headers Extra response headers.
 */
function sendError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/**
 * Reads and parses a JSON request body, refusing bodies above the limit.
 *
 * @param req Incoming request.
 * @returns Parsed JSON.
 */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk as Buffer);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

/**
 * Handles one MCP request with a fresh server and transport.
 *
 * @param req Incoming request.
 * @param res Response to write.
 * @param options Server options.
 */
async function handleMcp(req: IncomingMessage, res: ServerResponse, options: HttpServerOptions) {
  if (req.method !== "POST") {
    // Stateless mode has no standalone SSE stream and no sessions to terminate.
    return sendError(res, 405, "Method not allowed", { Allow: "POST" });
  }

  const body = await readJson(req);
  const server = options.createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * Answers the unauthenticated health and status endpoints and the (token-guarded) metrics endpoint.
 *
 * @param pathname Request path.
 * @param req Incoming request.
 * @param res Response to write.
 * @param options Server options.
 * @returns True when the path was one of these endpoints and the response has been written.
 */
function serveOperational(pathname: string, req: IncomingMessage, res: ServerResponse, options: HttpServerOptions) {
  if (pathname === HEALTH_PATH) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return true;
  }

  if (pathname === STATUS_PATH) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        version: options.version ?? "unknown",
        uptimeSeconds: options.metrics?.uptimeSeconds()
      })
    );
    return true;
  }

  if (pathname === METRICS_PATH && options.metrics) {
    if (!authorize(req, res, options)) {
      return true;
    }

    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
    res.end(options.metrics.render(options.version ?? "unknown"));
    return true;
  }

  return false;
}

/**
 * Checks the bearer token when one is configured; answers 401 itself when it is missing or wrong.
 *
 * @param req Incoming request.
 * @param res Response to write on failure.
 * @param options Server options.
 * @returns True when the request may go on.
 */
function authorize(req: IncomingMessage, res: ServerResponse, options: HttpServerOptions): boolean {
  if (options.token && !hasToken(req.headers.authorization, options.token)) {
    sendError(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    return false;
  }

  return true;
}

/**
 * A loopback server must not be reachable through a rebound DNS name; answers 403 itself otherwise.
 *
 * @param req Incoming request.
 * @param res Response to write on failure.
 * @param options Server options.
 * @returns True when the Host header is acceptable.
 */
function checkHost(req: IncomingMessage, res: ServerResponse, options: HttpServerOptions): boolean {
  const hostName = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (isLoopback(options.host) && hostName && !isLoopback(hostName)) {
    sendError(res, 403, "Forbidden host");
    return false;
  }

  return true;
}

/**
 * Applies the rate limit per client address; answers 429 itself when it is exceeded.
 *
 * @param req Incoming request.
 * @param res Response to write on failure.
 * @param options Server options.
 * @param limiter Per-address limiter.
 * @returns True when the request is within the limit.
 */
function checkRateLimit(
  req: IncomingMessage,
  res: ServerResponse,
  options: HttpServerOptions,
  limiter: RateLimiter
): boolean {
  const retryAfter = limiter.hit(req.socket.remoteAddress ?? "unknown");
  if (retryAfter > 0) {
    options.metrics?.countRateLimited();
    sendError(res, 429, "Too many requests", { "Retry-After": String(retryAfter) });
    return false;
  }

  return true;
}

/**
 * Routes one request: operational endpoints first, then the guarded /mcp endpoint.
 *
 * @param req Incoming request.
 * @param res Response to write.
 * @param options Server options.
 * @param limiter Per-address limiter.
 */
async function route(req: IncomingMessage, res: ServerResponse, options: HttpServerOptions, limiter: RateLimiter) {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (serveOperational(url.pathname, req, res, options)) {
    return;
  }

  if (url.pathname !== MCP_PATH) {
    return sendError(res, 404, "Not found");
  }

  res.on("finish", () => options.metrics?.countMcpRequest(res.statusCode));

  // The rate limit comes after authentication, so unauthenticated traffic cannot use up anyone's allowance.
  if (!checkHost(req, res, options) || !authorize(req, res, options) || !checkRateLimit(req, res, options, limiter)) {
    return;
  }

  await handleMcp(req, res, options);
}

/**
 * Turns an error raised while serving a request into an HTTP answer, or ends a response already started.
 *
 * @param res Response to write.
 * @param error What was thrown; errors with a `status` (such as a bad body) keep it.
 */
function respondToFailure(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }

  const status = (error as { status?: number }).status ?? 500;
  sendError(res, status, status === 500 ? "Internal server error" : errorMessage(error));
}

/**
 * Starts the Streamable HTTP server.
 *
 * @param options Bind address, token and server factory.
 * @returns The running server, its port and a close function.
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  if (!options.token && !isLoopback(options.host)) {
    throw new Error(
      `Refusing to listen on ${options.host} without MCP_HTTP_TOKEN: the server answers with your Jira credentials.`
    );
  }

  const limiter = new RateLimiter(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE, options.now);

  const server = createHttpServer((req, res) => {
    route(req, res, options, limiter).catch((error: unknown) => respondToFailure(res, error));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });

  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      })
  };
}
