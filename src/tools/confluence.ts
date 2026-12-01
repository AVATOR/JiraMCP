import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../confluence-client.js";
import { registerPageTools } from "./confluence/pages.js";
import { registerSearchTools } from "./confluence/search.js";
import { registerSpaceTools } from "./confluence/spaces.js";

/**
 * Registers the read-only Confluence tools.
 *
 * @param server MCP server to add the tools to.
 * @param client Confluence client the tools read through.
 */
export function registerConfluenceTools(server: McpServer, client: ConfluenceClient) {
  registerPageTools(server, client);
  registerSpaceTools(server, client);
  registerSearchTools(server, client);
}
