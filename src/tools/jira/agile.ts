import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatBoards, formatSearch, formatSprints } from "../../compact/index.js";
import type { JiraClient } from "../../jira-client.js";
import { boardsData, boardsOutput, searchData, searchOutput, sprintsData, sprintsOutput } from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam } from "../shared.js";

/**
 * Registers the Jira Software tools: boards, sprints and the issues of a sprint.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerAgileTools(server: McpServer, client: JiraClient) {
  defineReadTool(server, {
    name: "jira_list_boards",
    title: "List Jira boards",
    description: "Agile boards (Scrum/Kanban) with ids for jira_list_sprints. Filter by name or project key.",
    input: {
      query: z.string().optional().describe("Part of the board name."),
      projectKey: z.string().optional().describe("Only boards of this project."),
      limit: limitParam(100, 25, "boards")
    },
    output: boardsOutput,
    run: async ({ query, projectKey, limit }) => {
      const boards = await client.getBoards({ name: query, projectKey, limit: limit ?? 25 });
      return { data: boards, render: () => formatBoards(boards), structured: boardsData(boards) };
    }
  });

  defineReadTool(server, {
    name: "jira_list_sprints",
    title: "List Jira sprints",
    description: "Sprints of a Scrum board with ids for jira_get_sprint_issues. Use state=active for the current one.",
    input: {
      boardId: z.string().min(1).describe("Board id from jira_list_boards."),
      state: z.enum(["active", "future", "closed"]).optional().describe("Only sprints in this state.")
    },
    output: sprintsOutput,
    run: async ({ boardId, state }) => {
      const sprints = await client.getSprints(boardId, state);
      return {
        data: sprints,
        render: () => formatSprints(sprints, boardId),
        structured: sprintsData(sprints, boardId)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_get_sprint_issues",
    title: "Get Jira sprint issues",
    description: "Issues of a sprint (id from jira_list_sprints), page by page via startAt.",
    input: {
      sprintId: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)."),
      startAt: z.number().int().min(0).optional().describe("Offset from the previous result's nextStartAt.")
    },
    output: searchOutput,
    run: async ({ sprintId, limit, startAt }) => {
      const result = await client.getSprintIssues(sprintId, { limit: limit ?? 50, startAt: startAt ?? 0 });

      const shown = (result.issues ?? []).length;
      const next = (result.startAt ?? 0) + shown;
      const hasMore = result.total !== undefined && next < result.total;
      return {
        data: result,
        render: () => `${formatSearch(result)}${hasMore ? `\n\nnextStartAt: ${next}` : ""}`,
        customFields: client.customFields,
        structured: { ...searchData(result), nextStartAt: hasMore ? next : undefined }
      };
    }
  });
}
