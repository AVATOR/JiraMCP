import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatCurrentUser, formatProjectDetail, formatProjects, formatUsers } from "../../compact/index.js";
import type { JiraClient } from "../../jira-client.js";
import {
  currentUserData,
  currentUserOutput,
  projectData,
  projectOutput,
  projectsData,
  projectsOutput,
  usersData,
  usersOutput
} from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam, matchesQuery } from "../shared.js";
import { resolveProject } from "./common.js";

/**
 * Registers the tools that read projects and users.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerProjectTools(server: McpServer, client: JiraClient) {
  defineReadTool(server, {
    name: "jira_list_projects",
    title: "List Jira projects",
    description:
      "List the Jira projects the user can browse, with their keys (for JQL and JIRA_DEFAULT_PROJECT). " +
      "Filter by name or key with query.",
    input: {
      query: z.string().optional().describe("Case-insensitive text the project name or key must contain."),
      limit: limitParam(200, 50, "projects")
    },
    output: projectsOutput,
    run: async ({ query, limit }) => {
      const matches = (await client.getProjects()).filter((project) => matchesQuery(query, project.name, project.key));
      const shown = matches.slice(0, limit ?? 50);
      return {
        data: shown,
        render: () => formatProjects(shown, matches.length),
        untrusted: false,
        structured: projectsData(shown, matches.length)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_get_project",
    title: "Get Jira project",
    description: "Project details: lead, issue types, components and versions/releases.",
    input: { projectKey: z.string().min(1).optional() },
    output: projectOutput,
    run: async ({ projectKey }) => {
      const project = await client.getProject(resolveProject(client, projectKey));
      return { data: project, render: () => formatProjectDetail(project), structured: projectData(project) };
    }
  });

  defineReadTool(server, {
    name: "jira_get_current_user",
    title: "Get current Jira user",
    description: "Return the Jira user the server authenticates as (accountId, name, time zone).",
    output: currentUserOutput,
    run: async () => {
      const user = await client.getCurrentUser();
      return { data: user, render: () => formatCurrentUser(user), untrusted: false, structured: currentUserData(user) };
    }
  });

  defineReadTool(server, {
    name: "jira_find_users",
    title: "Find Jira users",
    description: 'Find Jira users by name or email to get the accountId needed in JQL (e.g. assignee = "<accountId>").',
    input: {
      query: z.string().min(1).describe("Part of the display name or email address."),
      limit: limitParam(50, 10, "users")
    },
    output: usersOutput,
    run: async ({ query, limit }) => {
      const users = await client.findUsers(query, limit ?? 10);
      return { data: users, render: () => formatUsers(users), untrusted: false, structured: usersData(users) };
    }
  });
}
