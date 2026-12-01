import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  formatAttachments,
  formatIssue,
  formatIssueGraph,
  formatRemoteLinks,
  formatSearch,
  formatTransitions
} from "../../compact/index.js";
import type { JiraClient } from "../../jira-client.js";
import {
  attachmentsData,
  attachmentsOutput,
  issueData,
  issueGraphData,
  issueGraphOutput,
  issueOutput,
  remoteLinksData,
  remoteLinksOutput,
  searchData,
  searchOutput,
  transitionsData,
  transitionsOutput
} from "../../structured.js";
import { defineReadTool } from "../define.js";
import { issueKeyParam, nextPageTokenParam } from "../shared.js";
import { customFieldsHint, resolveProject } from "./common.js";

/**
 * Registers the tools that read single issues, searches and the relations of an issue.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerIssueTools(server: McpServer, client: JiraClient) {
  defineReadTool(server, {
    name: "jira_get_issue",
    title: "Get Jira issue",
    description: `Fetch a Jira issue by key in read-only mode.${customFieldsHint(client)}`,
    input: { issueKey: issueKeyParam },
    output: issueOutput,
    run: async ({ issueKey, raw }) => {
      const issue = await client.getIssue(issueKey, raw);
      return {
        data: issue,
        render: () => formatIssue(issue, client.customFields),
        customFields: client.customFields,
        structured: issueData(issue, client.customFields)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_search_issues",
    title: "Search Jira issues",
    description: "Run a JQL search against Jira in read-only mode.",
    input: {
      jql: z.string().min(1),
      maxResults: z.number().int().min(1).max(100).optional(),
      nextPageToken: nextPageTokenParam,
      fields: z
        .array(z.string().min(1))
        .max(20)
        .optional()
        .describe(
          "Extra field ids to return in addition to the default columns (e.g. labels, description, " +
            "customfield_10145). Shown as extra table columns, clipped to 200 characters."
        ),
      includeTotal: z
        .boolean()
        .optional()
        .describe("Also return the approximate total number of matching issues (one extra request).")
    },
    output: searchOutput,
    run: async ({ jql, maxResults, nextPageToken, fields, includeTotal }) => {
      const [result, total] = await Promise.all([
        client.searchIssues({ jql, maxResults, nextPageToken, fields }),
        includeTotal ? client.countIssues(jql) : undefined
      ]);

      if (includeTotal) {
        result.approximateTotal = total;
      }

      return {
        data: result,
        render: () => formatSearch(result, fields, client.customFields),
        customFields: client.customFields,
        structured: searchData(result, fields, client.customFields)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_get_project_issues",
    title: "Get Jira project issues",
    description: "List issues from a Jira project ordered by last update.",
    input: {
      projectKey: z.string().min(1).optional(),
      maxResults: z.number().int().min(1).max(100).optional(),
      nextPageToken: nextPageTokenParam
    },
    output: searchOutput,
    run: async ({ projectKey, maxResults, nextPageToken }) => {
      const result = await client.getProjectIssues(resolveProject(client, projectKey), maxResults, nextPageToken);
      return {
        data: result,
        render: () => formatSearch(result),
        customFields: client.customFields,
        structured: searchData(result)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_list_attachments",
    title: "List Jira attachments",
    description:
      "List every file attached to a Jira issue — both files on the description and images pasted into " +
      "comments — with the attachment ids needed by jira_download_attachment.",
    input: { issueKey: issueKeyParam },
    output: attachmentsOutput,
    run: async ({ issueKey }) => {
      const attachments = await client.getAttachments(issueKey);
      return {
        data: attachments,
        render: () => formatAttachments(attachments, issueKey),
        structured: attachmentsData(attachments)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_list_transitions",
    title: "List Jira transitions",
    description:
      "Workflow transitions currently available for an issue (id, name, target status). Read only: " +
      "transitions cannot be executed with this server.",
    input: { issueKey: issueKeyParam },
    output: transitionsOutput,
    run: async ({ issueKey }) => {
      const transitions = await client.getTransitions(issueKey);
      return {
        data: transitions,
        render: () => formatTransitions(transitions, issueKey),
        untrusted: false,
        structured: transitionsData(transitions, issueKey)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_get_issue_links",
    title: "Get Jira issue link graph",
    description:
      "Follows an issue's links (blocks, relates to, duplicates, ...), parent/epic and subtasks up to `depth` " +
      "levels and returns every reachable issue with the relations between them, in one call. Use it to " +
      "find what blocks an issue or what an epic contains instead of reading issues one by one.",
    input: {
      issueKey: issueKeyParam,
      depth: z.number().int().min(1).max(3).optional().describe("Levels to follow from the issue (default 1)."),
      maxNodes: z.number().int().min(2).max(100).optional().describe("Stop after this many issues (default 30)."),
      linkTypes: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe('Only issue links of these types, by name or wording, e.g. ["Blocks", "is blocked by"].'),
      hierarchy: z.boolean().optional().describe("Follow parent and subtasks (default true)."),
      children: z
        .boolean()
        .optional()
        .describe(
          "Also list the issues under each visited issue (epic children): one extra search per issue (default false)."
        )
    },
    output: issueGraphOutput,
    run: async ({ issueKey, depth, maxNodes, linkTypes, hierarchy, children }) => {
      const graph = await client.getIssueGraph(issueKey, {
        depth: depth ?? 1,
        maxNodes: maxNodes ?? 30,
        linkTypes,
        hierarchy: hierarchy ?? true,
        children: children ?? false
      });
      return { data: graph, render: () => formatIssueGraph(graph), structured: issueGraphData(graph) };
    }
  });

  defineReadTool(server, {
    name: "jira_get_remote_links",
    title: "Get Jira remote links",
    description: "Links from an issue to the outside: pull requests, Confluence pages, documents.",
    input: { issueKey: issueKeyParam },
    output: remoteLinksOutput,
    run: async ({ issueKey }) => {
      const links = await client.getRemoteLinks(issueKey);
      return {
        data: links,
        render: () => formatRemoteLinks(links, issueKey),
        structured: remoteLinksData(links, issueKey)
      };
    }
  });
}
