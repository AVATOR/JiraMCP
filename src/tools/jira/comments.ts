import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatChangelog, formatComment, formatComments, formatWorklogs } from "../../compact/index.js";
import type { JiraClient } from "../../jira-client.js";
import {
  changelogData,
  changelogOutput,
  commentsData,
  commentsOutput,
  worklogsData,
  worklogsOutput
} from "../../structured.js";
import { defineReadTool, type ReadOutcome } from "../define.js";
import { issueKeyParam, limitParam } from "../shared.js";

export type CommentsRequest = {
  issueKey: string;
  limit?: number;
  order?: "desc" | "asc";
  since?: string;
  maxLength?: number;
  full?: boolean;
  commentId?: string;
  raw?: boolean;
};

/**
 * Loads the comments of an issue the way jira_get_comments presents them: one comment in full, the
 * first page unprocessed when raw, or the newest/oldest comments, optionally since a date.
 *
 * @param client Jira client the comments are read through.
 * @param request The tool's arguments.
 * @returns Data, Markdown renderer and structured form.
 */
export async function loadComments(client: JiraClient, request: CommentsRequest): Promise<ReadOutcome> {
  const { issueKey, limit, order, since, maxLength, full, commentId, raw } = request;

  if (commentId) {
    const comment = await client.getComment(issueKey, commentId);
    const view = { issueKey, total: 1, order: "asc" as const, maxLength: 0, full: true };
    return {
      data: comment,
      render: () => `${issueKey}\n\n${formatComment(comment, { maxLength: 0, full: true })}`,
      structured: commentsData([comment], view)
    };
  }

  const sinceDate = since ? new Date(since) : undefined;
  if (sinceDate && Number.isNaN(sinceDate.getTime())) {
    throw new Error(`Invalid since date: ${since}`);
  }

  const resolvedOrder = order ?? "desc";
  const view = { issueKey, order: resolvedOrder, maxLength: maxLength ?? 2000, full: full ?? false };

  if (raw) {
    const page = await client.getComments(issueKey);
    return {
      data: page,
      render: () => "",
      structured: commentsData(page.comments ?? [], { ...view, total: page.total ?? 0 })
    };
  }

  const { comments, total } = await client.findComments(issueKey, {
    limit: limit ?? 5,
    order: resolvedOrder,
    since: sinceDate
  });

  return {
    data: comments,
    render: () => formatComments(comments, { ...view, total, since }),
    structured: commentsData(comments, { ...view, total })
  };
}

/**
 * Registers the tools for what happened on an issue: comments, history and logged time.
 *
 * @param server MCP server to add the tools to.
 * @param client Jira client the tools read through.
 */
export function registerCommentTools(server: McpServer, client: JiraClient) {
  defineReadTool(server, {
    name: "jira_get_comments",
    title: "Get Jira comments",
    description:
      "Fetch comments for a Jira issue as Markdown. Defaults to the 5 newest; long comments are truncated and " +
      "pasted JSON/XML payloads collapsed — expand one with commentId + full:true.",
    input: {
      issueKey: issueKeyParam,
      limit: z.number().int().min(1).max(100).optional().describe("How many comments to return (default 5)."),
      order: z.enum(["desc", "asc"]).optional().describe("desc = newest first (default), asc = oldest first."),
      since: z.string().optional().describe("ISO date/time; only comments created at or after it."),
      maxLength: z.number().int().min(100).optional().describe("Per-comment character limit (default 2000)."),
      full: z.boolean().optional().describe("Disable truncation and payload collapsing."),
      commentId: z.string().optional().describe("Return just this comment, in full.")
    },
    output: commentsOutput,
    run: (args) => loadComments(client, args)
  });

  defineReadTool(server, {
    name: "jira_get_changelog",
    title: "Get Jira issue history",
    description:
      "Who changed what and when on an issue (status, assignee, fields), newest first. Filter to one " +
      "field such as status with field.",
    input: {
      issueKey: issueKeyParam,
      field: z.string().optional().describe("Only changes of this field name, e.g. status or assignee."),
      limit: limitParam(200, 20, "changes")
    },
    output: changelogOutput,
    run: async ({ issueKey, field, limit }) => {
      const needle = field?.trim().toLowerCase();
      // Without a field filter only the newest entries are needed, so the tail is read directly;
      // a filter has to look through the whole history.
      const recent = needle ? undefined : await client.getRecentChangelog(issueKey, limit ?? 20);
      const entries = recent?.entries ?? (await client.getChangelog(issueKey));
      const matching = entries
        .map((entry) => ({
          ...entry,
          items: (entry.items ?? []).filter((item) => !needle || item.field?.toLowerCase() === needle)
        }))
        .filter((entry) => entry.items.length)
        .reverse();
      const shown = matching.slice(0, limit ?? 20);
      const total = recent ? Math.max(recent.total, matching.length) : matching.length;
      return {
        data: shown,
        render: () => formatChangelog(shown, { issueKey, total, field }),
        structured: changelogData(shown, issueKey, total)
      };
    }
  });

  defineReadTool(server, {
    name: "jira_get_worklogs",
    title: "Get Jira worklogs",
    description: "Time logged on an issue: who, when, how long, with the total.",
    input: { issueKey: issueKeyParam },
    output: worklogsOutput,
    run: async ({ issueKey }) => {
      const worklogs = await client.getWorklogs(issueKey);
      return {
        data: worklogs,
        render: () => formatWorklogs(worklogs, issueKey),
        structured: worklogsData(worklogs, issueKey)
      };
    }
  });
}
