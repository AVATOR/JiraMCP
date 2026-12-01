import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  buildPageTree,
  formatConfluenceSpacePages,
  formatConfluenceSpaces,
  formatConfluenceTree
} from "../../compact/index.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { spacePagesData, spacePagesOutput, spacesData, spacesOutput, spaceTreeOutput } from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam, matchesQuery } from "../shared.js";
import { cursorParam } from "./params.js";

/**
 * Registers the tools that list Confluence spaces and the pages in them.
 *
 * @param server MCP server to add the tools to.
 * @param client Confluence client the tools read through.
 */
export function registerSpaceTools(server: McpServer, client: ConfluenceClient) {
  defineReadTool(server, {
    name: "confluence_get_space_tree",
    title: "Get Confluence space page tree",
    description:
      "The page hierarchy of a space as an indented list with page ids, built in one call from the parent ids " +
      "(instead of walking confluence_get_page_children page by page).",
    input: {
      spaceKey: z.string().min(1).describe("The space key (e.g., 'MS')"),
      depth: z.number().int().min(1).max(10).optional().describe("Levels to show (default 3)."),
      maxPages: z.number().int().min(1).max(1000).optional().describe("Read at most this many pages (default 300).")
    },
    output: spaceTreeOutput,
    run: async ({ spaceKey, depth, maxPages }) => {
      const { pages, truncated } = await client.getSpaceTree(spaceKey, maxPages ?? 300);
      const tree = buildPageTree(pages, depth ?? 3);
      return {
        data: pages,
        render: () => formatConfluenceTree(tree, { spaceKey, truncated }),
        structured: { spaceKey, truncated, hidden: tree.hidden, pages: tree.nodes }
      };
    }
  });

  defineReadTool(server, {
    name: "confluence_get_space_pages",
    title: "Get Confluence space pages",
    description: "List pages in a Confluence space, most recently modified first.",
    input: {
      spaceKey: z.string().min(1).describe("The space key (e.g., 'MS')"),
      limit: limitParam(250, 50, "pages"),
      cursor: cursorParam
    },
    output: spacePagesOutput,
    run: async ({ spaceKey, limit, cursor }) => {
      const result = await client.getSpacePages(spaceKey, limit ?? 50, cursor);
      return {
        data: result,
        render: () => formatConfluenceSpacePages(result, spaceKey),
        structured: spacePagesData(result, spaceKey)
      };
    }
  });

  defineReadTool(server, {
    name: "confluence_list_spaces",
    title: "List Confluence spaces",
    description:
      "List the Confluence spaces the user can see, with their keys (for confluence_get_space_pages and " +
      "confluence_search_pages). Filter by name or key with query.",
    input: {
      query: z.string().optional().describe("Case-insensitive text the space name or key must contain."),
      type: z.enum(["global", "personal"]).optional().describe("Only spaces of this type."),
      limit: limitParam(200, 50, "spaces")
    },
    output: spacesOutput,
    run: async ({ query, type, limit }) => {
      const matches = (await client.getSpaces()).filter(
        (space) => (!type || space.type === type) && matchesQuery(query, space.name, space.key)
      );
      const shown = matches.slice(0, limit ?? 50);
      return {
        data: shown,
        render: () => formatConfluenceSpaces(shown, matches.length),
        untrusted: false,
        structured: spacesData(shown, matches.length)
      };
    }
  });
}
