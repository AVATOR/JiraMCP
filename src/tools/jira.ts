import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JiraClient } from "../jira-client.js";
import { registerAgileTools } from "./jira/agile.js";
import { registerCommentTools } from "./jira/comments.js";
import { registerIssueTools } from "./jira/issues.js";
import { registerMetadataTools } from "./jira/metadata.js";
import { registerProjectTools } from "./jira/projects.js";

/**
 * Registers the read-only Jira tools.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerJiraTools(server: McpServer, client: JiraClient) {
  registerIssueTools(server, client);
  registerCommentTools(server, client);
  registerProjectTools(server, client);
  registerMetadataTools(server, client);
  registerAgileTools(server, client);
}
