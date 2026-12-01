import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatConfluenceSearch } from "../../compact/index.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { confluenceSearchData, confluenceSearchOutput } from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam } from "../shared.js";
import { cursorParam, spaceKeyParam } from "./params.js";

/**
 * Registers the tools that search Confluence.
 *
 * @param server MCP server to add the tools to.
 * @param client Confluence client the tools read through.
 */
export function registerSearchTools(server: McpServer, client: ConfluenceClient) {
  defineReadTool(server, {
    name: "confluence_search_pages",
    title: "Search Confluence pages",
    description:
      "Full-text search of Confluence pages (title and body), newest first. Use titleOnly to match titles only, " +
      "spaceKey to stay within one space, labels to require page labels and contributor (an account id from " +
      "jira_find_users) to find pages somebody edited. At least one of query, labels, contributor is needed.",
    input: {
      query: z.string().min(1).optional().describe("Words to look for in the page title or body"),
      labels: z.array(z.string().min(1)).max(10).optional().describe("Page labels; a page must carry all of them."),
      contributor: z.string().min(1).optional().describe("Account id of a user who created or edited the page."),
      spaceKey: z.string().min(1).optional().describe("Only search this space (e.g., 'MS')."),
      titleOnly: z.boolean().optional().describe("Match page titles only, not the body."),
      limit: limitParam(100, 25, "pages"),
      cursor: cursorParam
    },
    output: confluenceSearchOutput,
    run: async ({ query, labels, contributor, spaceKey, titleOnly, limit, cursor }) => {
      const result = await client.searchPages({
        query,
        labels,
        contributor,
        spaceKey,
        titleOnly,
        limit: limit ?? 25,
        cursor
      });
      return { data: result, render: () => formatConfluenceSearch(result), structured: confluenceSearchData(result) };
    }
  });

  defineReadTool(server, {
    name: "confluence_find_pages_for_issue",
    title: "Find Confluence pages that mention a Jira issue",
    description:
      "Pages whose body or title contains a Jira issue key (specs, meeting notes, release pages), newest first. " +
      "For links set on the issue itself use jira_get_remote_links or jira_get_issue_context.",
    input: {
      // Stricter than the issueKeyParam of the Jira tools: the key is searched as a phrase in page text.
      issueKey: z
        .string()
        .regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/, "Expected an issue key like ABC-123")
        .describe("Jira issue key, e.g. ABC-123."),
      spaceKey: spaceKeyParam,
      limit: limitParam(100, 25, "pages"),
      cursor: cursorParam
    },
    output: confluenceSearchOutput,
    run: async ({ issueKey, spaceKey, limit, cursor }) => {
      const result = await client.searchPages({
        query: issueKey.toUpperCase(),
        spaceKey,
        limit: limit ?? 25,
        cursor
      });
      return { data: result, render: () => formatConfluenceSearch(result), structured: confluenceSearchData(result) };
    }
  });
}
