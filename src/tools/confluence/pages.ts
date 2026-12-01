import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  comparePageVersions,
  formatConfluenceAttachments,
  formatConfluenceChildren,
  formatConfluenceComments,
  formatConfluencePage,
  formatConfluenceVersions,
  type PageDiff
} from "../../compact/index.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { nextCursor } from "../../query.js";
import {
  childrenData,
  childrenOutput,
  confluenceAttachmentsData,
  confluenceAttachmentsOutput,
  confluenceCommentsData,
  confluenceCommentsOutput,
  pageData,
  pageDiffOutput,
  pageOutput,
  versionsData,
  versionsOutput
} from "../../structured.js";
import { defineReadTool } from "../define.js";
import { limitParam } from "../shared.js";
import { cursorParam, pageIdParam, spaceKeyParam } from "./params.js";

/**
 * Loads two versions of a page and compares them. By default the latest version is compared with the one before it.
 *
 * @param client Confluence client the page is read through.
 * @param pageId Id of the page.
 * @param options The versions to compare and the unchanged lines to keep around changes.
 * @returns The structured diff and its Markdown rendering.
 * @throws Error when the versions do not form a range (the older one must be at least 1 and below the newer one).
 */
export async function loadPageDiff(
  client: ConfluenceClient,
  pageId: string,
  options: { fromVersion?: number; toVersion?: number; context?: number }
): Promise<{ data: PageDiff; text: string }> {
  const latest = await client.getPage(pageId);
  const to = options.toVersion ?? latest.version?.number ?? 1;
  const from = options.fromVersion ?? to - 1;

  if (from < 1 || from >= to) {
    throw new Error(`Nothing to compare: fromVersion must be at least 1 and lower than toVersion (${to})`);
  }

  const [older, newer] = await Promise.all([
    client.getPageVersion(pageId, from),
    to === latest.version?.number ? latest : client.getPageVersion(pageId, to)
  ]);
  return comparePageVersions(older, newer, { pageId, fromVersion: from, toVersion: to, context: options.context ?? 2 });
}

/**
 * Registers the tools that read a single Confluence page and its parts.
 *
 * @param server MCP server to add the tools to.
 * @param client Confluence client the tools read through.
 */
export function registerPageTools(server: McpServer, client: ConfluenceClient) {
  defineReadTool(server, {
    name: "confluence_get_page",
    title: "Get Confluence page",
    description:
      "Fetch a Confluence page as Markdown in read-only mode, with its labels and path. The page can be given " +
      "by id, by URL or by exact title (with spaceKey).",
    input: { pageId: pageIdParam, spaceKey: spaceKeyParam },
    output: pageOutput,
    run: async ({ pageId, spaceKey }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      // The path is a nicety: a failure there must not hide the page itself.
      const [page, ancestors] = await Promise.all([client.getPage(id), client.getAncestors(id).catch(() => [])]);
      return {
        data: page,
        render: () => formatConfluencePage(page, client.baseUrl, ancestors),
        structured: pageData(page, client.baseUrl, ancestors)
      };
    }
  });

  defineReadTool(server, {
    name: "confluence_get_page_children",
    title: "Get Confluence child pages",
    description: "List the direct child pages of a page (to walk the page tree).",
    input: { pageId: pageIdParam, spaceKey: spaceKeyParam, limit: limitParam(250, 50, "pages"), cursor: cursorParam },
    output: childrenOutput,
    run: async ({ pageId, spaceKey, limit, cursor }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      const result = await client.getChildren(id, limit ?? 50, cursor);
      return { data: result, render: () => formatConfluenceChildren(result, id), structured: childrenData(result, id) };
    }
  });

  defineReadTool(server, {
    name: "confluence_get_page_comments",
    title: "Get Confluence page comments",
    description: "Comments of a page as Markdown: footer (default) or inline (anchored to text) comments.",
    input: {
      pageId: pageIdParam,
      spaceKey: spaceKeyParam,
      kind: z.enum(["footer", "inline"]).optional().describe("footer (default) or inline comments."),
      limit: limitParam(100, 25, "comments"),
      cursor: cursorParam
    },
    output: confluenceCommentsOutput,
    run: async ({ pageId, spaceKey, kind, limit, cursor }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      const resolvedKind = kind ?? "footer";
      const result = await client.getComments(id, resolvedKind, limit ?? 25, cursor);

      const view = { pageId: id, kind: resolvedKind, cursor: nextCursor(result?._links) };
      return {
        data: result,
        render: () => formatConfluenceComments(result?.results ?? [], view),
        structured: confluenceCommentsData(result?.results ?? [], view)
      };
    }
  });

  defineReadTool(server, {
    name: "confluence_list_attachments",
    title: "List Confluence attachments",
    description: "List the files attached to a page, with the ids needed by confluence_download_attachment.",
    input: {
      pageId: pageIdParam,
      spaceKey: spaceKeyParam,
      limit: limitParam(250, 50, "attachments"),
      cursor: cursorParam
    },
    output: confluenceAttachmentsOutput,
    run: async ({ pageId, spaceKey, limit, cursor }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      const result = await client.getAttachments(id, limit ?? 50, cursor);
      return {
        data: result,
        render: () => formatConfluenceAttachments(result, id),
        structured: confluenceAttachmentsData(result, id)
      };
    }
  });

  defineReadTool(server, {
    name: "confluence_get_page_versions",
    title: "Get Confluence page versions",
    description: "Version history of a page: number, date, author id and change message, newest first.",
    input: {
      pageId: pageIdParam,
      spaceKey: spaceKeyParam,
      limit: limitParam(100, 25, "versions"),
      cursor: cursorParam
    },
    output: versionsOutput,
    run: async ({ pageId, spaceKey, limit, cursor }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      const result = await client.getVersions(id, limit ?? 25, cursor);
      return { data: result, render: () => formatConfluenceVersions(result, id), structured: versionsData(result, id) };
    }
  });

  defineReadTool(server, {
    name: "confluence_get_page_diff",
    title: "Compare Confluence page versions",
    description:
      "What changed between two versions of a page, as a line diff of the Markdown text. Defaults to the latest " +
      "version against the one before it; list versions with confluence_get_page_versions.",
    input: {
      pageId: pageIdParam,
      spaceKey: spaceKeyParam,
      fromVersion: z.number().int().min(1).optional().describe("Older version (default: the one before toVersion)."),
      toVersion: z.number().int().min(1).optional().describe("Newer version (default: the latest)."),
      context: z.number().int().min(0).max(20).optional().describe("Unchanged lines kept around changes (default 2).")
    },
    output: pageDiffOutput,
    run: async ({ pageId, spaceKey, fromVersion, toVersion, context }) => {
      const id = await client.resolvePageId(pageId, spaceKey);
      const { data, text } = await loadPageDiff(client, id, { fromVersion, toVersion, context });
      return { data, render: () => text, structured: data };
    }
  });
}
