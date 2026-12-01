import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatFields, formatFilters, formatReference, formatSearch } from "../../compact/index.js";
import type { JiraClient } from "../../jira-client.js";
import {
  fieldsData,
  fieldsOutput,
  filtersData,
  filtersOutput,
  metadataData,
  metadataOutput,
  runFilterOutput,
  searchData
} from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam, matchesQuery, nextPageTokenParam } from "../shared.js";

/**
 * Registers the tools for reference data: fields, statuses, issue types, priorities and saved filters.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerMetadataTools(server: McpServer, client: JiraClient) {
  defineReadTool(server, {
    name: "jira_list_fields",
    title: "List Jira fields",
    description:
      "List Jira fields with their ids, to find customfield_* ids by name (e.g. for JIRA_CUSTOM_FIELDS or JQL). " +
      "Filter by name with query.",
    input: {
      query: z.string().optional().describe("Case-insensitive text the field name or id must contain."),
      customOnly: z.boolean().optional().describe("Only custom fields (customfield_*).")
    },
    output: fieldsOutput,
    run: async ({ query, customOnly }) => {
      const fields = (await client.getFields()).filter(
        (field) => (!customOnly || field.custom === true) && matchesQuery(query, field.name, field.id)
      );
      return { data: fields, render: () => formatFields(fields), untrusted: false, structured: fieldsData(fields) };
    }
  });

  defineReadTool(server, {
    name: "jira_list_metadata",
    title: "List Jira statuses, issue types or priorities",
    description:
      "Reference lists for writing JQL: all statuses (with category), issue types or priorities. " +
      "Filter by name with query.",
    input: {
      kind: z.enum(["statuses", "issueTypes", "priorities"]).describe("Which list to return."),
      query: z.string().optional().describe("Case-insensitive text the name must contain."),
      limit: limitParam(500, 100, "items")
    },
    output: metadataOutput,
    run: async ({ kind, query, limit }) => {
      const matches = (await client.getReference(kind)).filter((item) => matchesQuery(query, item.name));
      const shown = matches.slice(0, limit ?? 100);
      return {
        data: shown,
        render: () => formatReference(shown, kind, matches.length),
        untrusted: false,
        structured: metadataData(shown, kind, matches.length)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_list_filters",
    title: "List Jira filters",
    description: "Search saved filters by name; returns ids (for jira_run_filter) and their JQL.",
    input: {
      query: z.string().optional().describe("Part of the filter name."),
      limit: limitParam(100, 25, "filters")
    },
    output: filtersOutput,
    run: async ({ query, limit }) => {
      const filters = await client.findFilters({ name: query, limit: limit ?? 25 });
      return { data: filters, render: () => formatFilters(filters), structured: filtersData(filters) };
    }
  });

  defineReadTool(server, {
    name: "jira_run_filter",
    title: "Run Jira filter",
    description: "Run a saved filter by id and list the matching issues (like jira_search_issues).",
    input: {
      filterId: z.string().min(1),
      maxResults: z.number().int().min(1).max(100).optional(),
      nextPageToken: nextPageTokenParam
    },
    output: runFilterOutput,
    run: async ({ filterId, maxResults, nextPageToken }) => {
      const filter = await client.getFilter(filterId);

      if (!filter.jql) {
        throw new Error(`Filter ${filterId} has no JQL`);
      }

      const result = await client.searchIssues({ jql: filter.jql, maxResults, nextPageToken });
      return {
        data: { filter, result },
        render: () => `Filter ${filter.name ?? filterId}: ${filter.jql}\n\n${formatSearch(result)}`,
        customFields: client.customFields,
        structured: { filter: { id: filter.id, name: filter.name, jql: filter.jql }, ...searchData(result) }
      };
    }
  });
}
