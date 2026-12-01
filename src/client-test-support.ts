// Harness for testing JiraClient and ConfluenceClient directly, without the MCP server in between.
import { ReferenceCache } from "./cache.js";
import { ConfluenceClient } from "./confluence-client.js";
import { AtlassianHttp } from "./http.js";
import { JiraClient } from "./jira-client.js";
import type { Route } from "./test-support.js";
import type { CustomFieldMapping } from "./types.js";

export { json } from "./test-support.js";

export type RecordedCall = { url: URL; init?: RequestInit };

/**
 * Builds the clients on top of a fake fetch that serves canned responses by pathname.
 *
 * @param routes Responses by URL pathname; unknown paths answer 404.
 * @param options Allowlists, custom fields and the TTL of the short-lived read cache (default: no caching).
 * @returns The clients and every request the fake received.
 */
export function makeClients(
  routes: Record<string, Route>,
  options: {
    allowedProjects?: string[];
    allowedSpaces?: string[];
    customFields?: CustomFieldMapping[];
    issueCacheTtlMs?: number;
  } = {}
) {
  const calls: RecordedCall[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    const route = routes[url.pathname];
    return route ? route(url) : new Response("Not found", { status: 404, statusText: "Not Found" });
  }) as typeof fetch;

  const http = new AtlassianHttp(
    { baseUrl: "https://example.atlassian.net", email: "me@example.com", apiToken: "secret" },
    fetchImpl
  );
  const reference = new ReferenceCache();
  const issueCache = new ReferenceCache(options.issueCacheTtlMs ?? 0);

  return {
    calls,
    jira: new JiraClient(
      http,
      reference,
      { customFields: options.customFields ?? [], allowedProjects: options.allowedProjects },
      issueCache
    ),
    confluence: new ConfluenceClient(http, reference, options.allowedSpaces, issueCache)
  };
}
