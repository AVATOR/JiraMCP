import { limitsOf } from "../limits.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  clip,
  storageText,
  formatChangelog,
  formatComments,
  formatIssue,
  formatRemoteLinks
} from "../compact/index.js";
import type { ConfluenceClient } from "../confluence-client.js";
import type { JiraClient } from "../jira-client.js";
import { changelogData, commentsData, issueData, remoteLinksData } from "../structured.js";
import { storageToMarkdown } from "../storage.js";
import { capStructured, toMarkdownResult } from "../results.js";
import { issueKeyParam, READ_ONLY_ANNOTATIONS } from "./shared.js";
import { errorMessage } from "../errors.js";

const SECTIONS = ["comments", "history", "links", "pages"] as const;
const PAGE_EXCERPT_CHARS = 700;
// Pages above this size are converted from their first EXCERPT_SOURCE_CHARS only.
const LARGE_PAGE_CHARS = 40_000;
const EXCERPT_SOURCE_CHARS = 20_000;

// The sections have the shape of the single-purpose tools' structuredContent; they are not spelled out
// again here, which would more than double the size of this tool's schema in every tools/list answer.
const section = (tool: string) => z.record(z.string(), z.unknown()).describe(`Same shape as the result of ${tool}.`);

const contextOutput = {
  untrusted: z.boolean().optional(),
  issue: section("jira_get_issue"),
  comments: section("jira_get_comments").optional(),
  history: section("jira_get_changelog").optional(),
  remoteLinks: section("jira_get_remote_links").optional(),
  pages: z
    .array(z.object({ id: z.string(), title: z.string().optional(), url: z.string().optional(), excerpt: z.string() }))
    .optional(),
  notes: z.array(z.string())
};

/**
 * Finds the ids of Confluence pages that a text links to, in the order they first appear.
 *
 * @param text Any text, such as the JSON of an issue.
 * @param host Host of the Confluence site; links to other hosts are ignored.
 * @returns Distinct page ids.
 */
export function pageIdsIn(text: string, host: string): string[] {
  const ids: string[] = [];

  for (const match of text.matchAll(/https?:\/\/([^/\s"'\\)]+)\/wiki\/[^\s"'\\)]*?\/pages\/(\d+)/gi)) {
    if (match[1].toLowerCase() === host.toLowerCase() && !ids.includes(match[2])) {
      ids.push(match[2]);
    }
  }

  return ids;
}

export type ContextOptions = {
  issueKey: string;
  include?: readonly (typeof SECTIONS)[number][];
  commentLimit?: number;
  historyLimit?: number;
  maxPages?: number;
};

type Settled<T> = { value?: T; note?: string };

/**
 * Runs one optional section; a failure becomes a note instead of failing the whole call.
 *
 * @param name Section name used in the note.
 * @param load Loads the section.
 * @returns The loaded value, or the note that explains why there is none.
 */
async function settle<T>(name: string, load: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await load() };
  } catch (error) {
    return { note: `${name} unavailable: ${errorMessage(error)}` };
  }
}

/**
 * Cuts the start of a page for the excerpt. A very large body is converted from its first part only,
 * because the rest would be thrown away; when that part yields too little text the whole body is used.
 *
 * @param storage The `body.storage` object of the page.
 * @returns At most PAGE_EXCERPT_CHARS characters of Markdown.
 */
export function pageExcerpt(storage: { value?: string } | undefined): string {
  const value = storage?.value ?? "";

  if (value.length > LARGE_PAGE_CHARS) {
    // End the part at a tag boundary so no tag is cut in half.
    const head = storageToMarkdown(value.slice(0, value.lastIndexOf(">", EXCERPT_SOURCE_CHARS) + 1));
    if (head.length >= PAGE_EXCERPT_CHARS) {
      return clip(head, PAGE_EXCERPT_CHARS);
    }
  }

  return clip(storageText(storage), PAGE_EXCERPT_CHARS);
}

/**
 * Gathers an issue with its comments, history, remote links and linked Confluence pages.
 *
 * The issue, comments, history and remote links are requested together, then the pages. The issue is
 * not optional: when it cannot be read (not found, or refused by the project allowlist, also when it
 * moved to a forbidden project) the call fails and whatever the other requests returned is discarded.
 * A failure in any other section only adds a note.
 *
 * @param jira Jira client the call reads through.
 * @param confluence Confluence client used for the linked pages.
 * @param options Issue key, sections to include and limits.
 * @returns The Markdown text and the structured form.
 */
export async function gatherIssueContext(
  jira: JiraClient,
  confluence: ConfluenceClient,
  { issueKey, include, commentLimit, historyLimit, maxPages }: ContextOptions
): Promise<{ text: string; structured: Record<string, unknown> }> {
  const wanted = new Set(include ?? SECTIONS);
  const [issue, comments, history, links] = await Promise.all([
    jira.getIssue(issueKey),
    wanted.has("comments")
      ? settle("Comments", () => jira.findComments(issueKey, { limit: commentLimit ?? 5, order: "desc" }))
      : undefined,
    wanted.has("history") ? settle("History", () => jira.getRecentChangelog(issueKey, historyLimit ?? 10)) : undefined,
    wanted.has("links") || wanted.has("pages") ? settle("Remote links", () => jira.getRemoteLinks(issueKey)) : undefined
  ]);

  const notes: string[] = [];
  const parts = [formatIssue(issue, jira.customFields)];
  const structured: Record<string, unknown> = { issue: issueData(issue, jira.customFields) };
  const remoteLinks = links?.value ?? [];
  let commentsText = "";

  if (comments?.note) {
    notes.push(comments.note);
  }

  if (comments?.value) {
    const found = comments.value;
    const view = { issueKey, total: found.total, order: "desc" as const, maxLength: 1500, full: false };
    parts.push("## Comments", formatComments(found.comments, view));
    structured.comments = commentsData(found.comments, view);
    commentsText = JSON.stringify(found.comments);
  }

  if (history?.note) {
    notes.push(history.note);
  }

  if (history?.value) {
    const matching = history.value.entries.filter((entry) => entry.items?.length).reverse();
    const shown = matching.slice(0, historyLimit ?? 10);
    const total = Math.max(history.value.total, matching.length);
    parts.push("## History", formatChangelog(shown, { issueKey, total }));
    structured.history = changelogData(shown, issueKey, total);
  }

  if (links?.note) {
    notes.push(links.note);
  }

  if (wanted.has("links")) {
    parts.push("## Remote links", formatRemoteLinks(remoteLinks, issueKey));
    structured.remoteLinks = remoteLinksData(remoteLinks, issueKey);
  }

  if (wanted.has("pages")) {
    const host = new URL(confluence.baseUrl).host;
    const text = JSON.stringify(remoteLinks) + JSON.stringify(issue.fields?.description ?? "") + commentsText;
    const ids = pageIdsIn(text, host).slice(0, maxPages ?? 3);
    const loaded = await Promise.all(ids.map((id) => settle(`Page ${id}`, () => confluence.getPage(id))));
    const pages: { id: string; title?: string; url?: string; excerpt: string }[] = [];

    loaded.forEach(({ value: page, note }, index) => {
      if (note) {
        notes.push(note);
      }

      if (page) {
        const url = page._links?.webui ? `${confluence.baseUrl}${page._links.webui}` : undefined;
        pages.push({ id: ids[index], title: page.title, url, excerpt: pageExcerpt(page.body?.storage) });
      }
    });

    if (pages.length) {
      parts.push(
        "## Linked Confluence pages",
        ...pages.map(
          (page) =>
            `### ${page.title ?? page.id} (${page.id})\n${page.url ?? ""}\n\n${page.excerpt}\n\n` +
            `_Excerpt: read the whole page with confluence_get_page._`
        )
      );
      structured.pages = pages;
    }
  }

  if (notes.length) {
    parts.push("## Notes", ...notes.map((note) => `- ${note}`));
  }

  structured.notes = notes;
  return { text: parts.join("\n\n"), structured };
}

/**
 * Registers the tool that gathers an issue with its discussion, history, links and linked wiki pages.
 *
 * @param server MCP server to add the tool to.
 * @param jira Jira client the tool reads through.
 * @param confluence Confluence client used for the pages the issue links to.
 */
export function registerContextTools(server: McpServer, jira: JiraClient, confluence: ConfluenceClient) {
  server.registerTool(
    "jira_get_issue_context",
    {
      title: "Get Jira issue with its context",
      description:
        "Everything needed to work on an issue in one call: the issue, its newest comments, recent history, " +
        "remote links (pull requests, documents) and an excerpt of the Confluence pages it links to. " +
        "Use `include` to leave sections out; use the single-purpose tools to read any part in full.",
      annotations: READ_ONLY_ANNOTATIONS,
      outputSchema: contextOutput,
      inputSchema: {
        issueKey: issueKeyParam,
        include: z
          .array(z.enum(SECTIONS))
          .optional()
          .describe("Sections to add to the issue: comments, history, links, pages (default: all)."),
        commentLimit: z.number().int().min(1).max(50).optional().describe("Newest comments to show (default 5)."),
        historyLimit: z.number().int().min(1).max(50).optional().describe("Latest changes to show (default 10)."),
        maxPages: z.number().int().min(1).max(5).optional().describe("Confluence pages to excerpt (default 3).")
      }
    },
    async (options) => {
      const { text, structured } = await gatherIssueContext(jira, confluence, options);
      const { maxResponseChars } = limitsOf(server);
      return {
        ...toMarkdownResult(text, { maxChars: maxResponseChars }),
        structuredContent: { ...capStructured(structured, maxResponseChars), untrusted: true }
      };
    }
  );
}
