import type { ReferenceCache } from "./cache.js";
import { MAX_LIST_PAGES, type AtlassianHttp } from "./http.js";
import { AccessError, Allowlist, projectOfIssue, scopeJql } from "./access.js";
import { safePathId } from "./ids.js";
import { asList } from "./lists.js";
import {
  GRAPH_ISSUE_FIELDS,
  httpStatusOf,
  walkIssueGraph,
  type GraphOptions,
  type GraphSource
} from "./issue-graph.js";
import { jqlString } from "./query.js";
import type {
  CustomFieldMapping,
  JiraAttachment,
  JiraAttachmentMeta,
  JiraBoard,
  JiraChangelogEntry,
  JiraComment,
  JiraCommentPage,
  JiraField,
  JiraFilter,
  JiraIssue,
  JiraIssueGraph,
  JiraIssueRef,
  JiraPage,
  JiraProject,
  JiraProjectDetail,
  JiraReferenceItem,
  JiraRemoteLink,
  JiraSearchResult,
  JiraSprint,
  JiraSprintIssues,
  JiraTransition,
  JiraUser,
  JiraWorklog
} from "./types.js";

const COMMENT_PAGE_SIZE = 100;

const BASE_ISSUE_FIELDS = [
  "summary",
  "status",
  "issuetype",
  "priority",
  "assignee",
  "reporter",
  "description",
  "issuelinks",
  "attachment",
  "project",
  "labels",
  "parent",
  "subtasks",
  "components",
  "fixVersions",
  "resolution",
  "duedate",
  "created",
  "updated"
];

const SEARCH_FIELDS = "summary,status,issuetype,priority,assignee,project,created,updated";

/**
 * Builds the path of an issue. Every id that reaches a Jira path goes through safePathId, so `..` or a
 * slash cannot turn into another endpoint.
 *
 * @param issueKey Issue key or numeric issue id.
 * @returns Path of the issue resource.
 */
// An issue the token cannot read answers 403, a missing one 404.
const UNREADABLE_STATUSES: ReadonlySet<number> = new Set([403, 404]);
// A `key in (...)` search with one unreadable key is rejected as a whole (400); the issues are then read one by one.
const BATCH_FALLBACK_STATUSES: ReadonlySet<number> = new Set([400, 403, 404]);
// `parent = X` on an issue that cannot be read is rejected as an invalid query (400).
const CHILD_SEARCH_STATUSES: ReadonlySet<number> = new Set([400, 403, 404]);
// With a project allowlist an attachment id says nothing about its project, so ids are only served after
// they were listed through an allowed issue; the listing is remembered for this long.
const ATTACHMENT_VERIFIED_TTL_MS = 5 * 60_000;
const MAX_VERIFIED_ATTACHMENTS = 1000;
// Issues per `key in (...)` search of the graph walk.
const GRAPH_BATCH_SIZE = 50;

/**
 * Jira treats issue keys case-insensitively, so `abc-1` and `ABC-1` must share cache entries.
 *
 * @param issueKey Validated issue key.
 * @returns The key to use inside cache keys.
 */
const issueCacheKey = (issueKey: string) => issueKey.toUpperCase();

const issuePath = (issueKey: string) => `/rest/api/3/issue/${safePathId("issue key", issueKey)}`;

/**
 * Jira REST client. Only issues GET requests, so it cannot modify anything.
 */
export class JiraClient {
  readonly defaultProject?: string;
  readonly customFields: CustomFieldMapping[];
  // Project keys the server may read, in the case they were configured; undefined means no limit.
  readonly allowedProjects?: string[];
  private readonly projectAllowlist?: Allowlist;
  // Attachment ids listed through an allowed issue, with the time the listing expires; only used with an allowlist.
  private readonly verifiedAttachments = new Map<string, number>();

  constructor(
    private readonly http: AtlassianHttp,
    private readonly cache: ReferenceCache,
    options: { defaultProject?: string; customFields: CustomFieldMapping[]; allowedProjects?: string[] },
    // Short-lived cache for issue and comment reads; without it every read goes to Jira.
    private readonly issueCache?: ReferenceCache
  ) {
    this.defaultProject = options.defaultProject;
    this.customFields = options.customFields;
    this.allowedProjects = options.allowedProjects?.length ? options.allowedProjects : undefined;
    this.projectAllowlist = this.allowedProjects
      ? new Allowlist(this.allowedProjects, "Project", "JIRA_ALLOWED_PROJECTS")
      : undefined;
  }

  /**
   * Refuses an issue outside the allowed projects. This looks at the key prefix, so an issue that was
   * moved to another project and is still reached through its old key is only caught by getIssue.
   *
   * @param issueKey Issue key.
   */
  private guardIssue(issueKey: string): void {
    if (!this.projectAllowlist) {
      return;
    }

    const project = projectOfIssue(issueKey);
    if (!project) {
      throw new AccessError(`${issueKey} is not an issue key, which JIRA_ALLOWED_PROJECTS requires`);
    }
    this.projectAllowlist.assert(project);
  }

  /**
   * Runs a read that addresses one issue. Every issue-scoped method goes through here, so the key is
   * validated as a path id and checked against the project allowlist the same way each time, before any
   * request is made.
   *
   * @param issueKey Issue key from the caller.
   * @param read The read, given the validated key.
   * @returns What the read returns.
   */
  private async guarded<T>(issueKey: string, read: (key: string) => Promise<T>): Promise<T> {
    const key = safePathId("issue key", issueKey);
    this.guardIssue(key);
    return read(key);
  }

  /**
   * Refuses a project outside the allowed ones.
   *
   * @param projectKey Project key.
   */
  private guardProject(projectKey: string): void {
    this.projectAllowlist?.assert(projectKey);
  }

  /**
   * Keeps only issues of allowed projects, for listings the server cannot restrict in the query.
   *
   * @param issues Issues of a response.
   * @returns The allowed ones.
   */
  private onlyAllowed<T extends { key?: string }>(issues: T[]): T[] {
    const allowlist = this.projectAllowlist;
    return allowlist ? issues.filter((issue) => allowlist.has(projectOfIssue(issue.key))) : issues;
  }

  /**
   * Restricts a JQL query to the allowed projects; unchanged when there is no allowlist.
   *
   * @param jql JQL query.
   * @returns JQL that can only match issues of allowed projects.
   */
  private scope(jql: string): string {
    return this.allowedProjects ? scopeJql(jql, this.allowedProjects) : jql;
  }

  /**
   * Fetches an issue with the base and custom fields; renderedFields only on request.
   *
   * @param issueKey Issue key, e.g. ABC-1.
   * @param withRendered Also request renderedFields (HTML).
   * @returns Raw issue JSON.
   */
  async getIssue(issueKey: string, withRendered = false): Promise<JiraIssue> {
    return this.guarded(issueKey, async (key) => {
      const fields = [...BASE_ISSUE_FIELDS, ...this.customFields.map((field) => field.id)];
      const query: Record<string, string> = { fields: fields.join(",") };

      // Rendered HTML duplicates the ADF description, so it is only fetched for raw output.
      if (withRendered) {
        query.expand = "renderedFields";
      }

      const issue = await this.cached(`issue:${issueCacheKey(key)}:${withRendered}`, () =>
        this.http.get<JiraIssue>(issuePath(key), query)
      );
      // The key Jira answers with is the current one, which differs for an issue that was moved.
      this.guardIssue(issue?.key ?? key);
      return issue;
    });
  }

  /**
   * Reads through the short-lived issue cache when there is one.
   *
   * @param key Cache key.
   * @param load Loader called on a miss.
   * @returns The cached or freshly loaded value.
   */
  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    return this.issueCache ? this.issueCache.get(key, load) : load();
  }

  /**
   * /search/jql paginates with nextPageToken only; it ignores startAt and returns no total.
   *
   * @param params JQL, page size, page token and extra field ids beyond the default columns.
   * @returns Raw search response.
   */
  async searchIssues(params: {
    jql: string;
    maxResults?: number;
    nextPageToken?: string;
    fields?: string[];
  }): Promise<JiraSearchResult> {
    const query: Record<string, string> = {
      jql: this.scope(params.jql),
      maxResults: String(params.maxResults ?? 20),
      fields: [SEARCH_FIELDS, ...(params.fields ?? [])].join(",")
    };

    if (params.nextPageToken) {
      query.nextPageToken = params.nextPageToken;
    }

    return this.http.get<JiraSearchResult>("/rest/api/3/search/jql", query);
  }

  /**
   * Counts the issues matching a JQL query. Jira only offers an estimate, via a read-only POST.
   *
   * @param jql JQL query.
   * @returns Approximate number of matching issues.
   */
  async countIssues(jql: string): Promise<number> {
    const result = await this.http.postRead<{ count?: number }>("/rest/api/3/search/approximate-count", {
      jql: this.scope(jql)
    });
    return result.count ?? 0;
  }

  /**
   * Lists a project's issues, most recently updated first.
   *
   * @param projectKey Project key.
   * @param maxResults Page size.
   * @param nextPageToken Token from the previous page.
   * @returns Raw search response.
   */
  async getProjectIssues(projectKey: string, maxResults?: number, nextPageToken?: string): Promise<JiraSearchResult> {
    this.guardProject(projectKey);
    return this.searchIssues({
      jql: `project = ${jqlString(projectKey)} ORDER BY updated DESC`,
      maxResults,
      nextPageToken
    });
  }

  /**
   * Lists every Jira field (system and custom) with its id and name; cached.
   * @returns All fields, or an empty list for an unexpected response.
   */
  async getFields(): Promise<JiraField[]> {
    return this.cache.get("fields", async () => {
      return asList<JiraField>(await this.http.get<unknown>("/rest/api/3/field"));
    });
  }

  /**
   * Every project the user can browse; filtering happens in the tool, so one listing serves all queries.
   * @returns Every browsable project, fetched page by page.
   */
  async getProjects(): Promise<JiraProject[]> {
    const projects = await this.cache.get("projects", () =>
      this.listAll<JiraProject>("/rest/api/3/project/search", "values")
    );
    const allowlist = this.projectAllowlist;
    return allowlist ? projects.filter((project) => allowlist.has(project.key)) : projects;
  }

  /**
   * Fetches the user the server authenticates as; cached.
   *
   * @returns The /myself response.
   */
  async getCurrentUser(): Promise<JiraUser> {
    return this.cache.get("myself", () => this.http.get<JiraUser>("/rest/api/3/myself"));
  }

  /**
   * Searches users by display name or email.
   *
   * @param query Part of the name or email.
   * @param maxResults Maximum number of users.
   * @returns Matching users.
   */
  async findUsers(query: string, maxResults: number): Promise<JiraUser[]> {
    return asList<JiraUser>(
      await this.http.get<unknown>("/rest/api/3/user/search", { query, maxResults: String(maxResults) })
    );
  }

  /**
   * Fetches the issue's comments in creation order.
   *
   * @param issueKey Issue key.
   * @returns Raw comments response.
   */
  async getComments(issueKey: string): Promise<JiraCommentPage> {
    return this.guarded(issueKey, (key) =>
      this.cached(`comments:${issueCacheKey(key)}`, () =>
        this.http.get<JiraCommentPage>(`${issuePath(key)}/comment`, { orderBy: "created" })
      )
    );
  }

  /**
   * Fetches a single comment by id.
   *
   * @param issueKey Issue key.
   * @param commentId Comment id.
   * @returns Raw comment.
   */
  async getComment(issueKey: string, commentId: string): Promise<JiraComment> {
    return this.guarded(issueKey, (key) => {
      const id = safePathId("comment id", commentId);
      return this.cached(`comment:${issueCacheKey(key)}:${id}`, () =>
        this.http.get<JiraComment>(`${issuePath(key)}/comment/${id}`)
      );
    });
  }

  /**
   * Returns up to `limit` comments in the requested order; with `since`, only comments created at or after it.
   *
   * @param issueKey Issue key.
   * @param params Limit, sort order and optional lower date bound.
   * @returns The comments and how many matched in total.
   */
  async findComments(
    issueKey: string,
    params: { limit: number; order: "asc" | "desc"; since?: Date }
  ): Promise<{ comments: JiraComment[]; total: number }> {
    return this.guarded(issueKey, (key) => {
      const cacheKey = `find-comments:${issueCacheKey(key)}:${params.limit}:${params.order}:${params.since?.toISOString() ?? ""}`;
      return this.cached(cacheKey, () => this.loadComments(key, params));
    });
  }

  /**
   * Loads the comments for findComments (uncached).
   *
   * @param issueKey Issue key.
   * @param params Limit, sort order and optional lower date bound.
   * @returns The comments and how many matched in total.
   */
  private async loadComments(
    issueKey: string,
    params: { limit: number; order: "asc" | "desc"; since?: Date }
  ): Promise<{ comments: JiraComment[]; total: number }> {
    const path = `${issuePath(issueKey)}/comment`;

    if (!params.since) {
      const page = await this.http.get<JiraCommentPage>(path, {
        orderBy: params.order === "desc" ? "-created" : "created",
        maxResults: String(params.limit),
        startAt: "0"
      });
      return { comments: page.comments ?? [], total: page.total ?? 0 };
    }

    // Walk newest-first until comments get older than `since`; Jira has no server-side date filter here.
    // The walk stops after MAX_LIST_PAGES pages, so an issue with thousands of comments cannot keep it busy.
    const since = params.since;
    const matched: JiraComment[] = [];
    let startAt = 0;

    for (let pageNumber = 0; pageNumber < MAX_LIST_PAGES; pageNumber++) {
      const page = await this.http.get<JiraCommentPage>(path, {
        orderBy: "-created",
        maxResults: String(COMMENT_PAGE_SIZE),
        startAt: String(startAt)
      });
      const comments = page.comments ?? [];
      const total = page.total ?? 0;

      const fresh = comments.filter((comment) => new Date(comment.created ?? 0) >= since);
      matched.push(...fresh);

      if (fresh.length < comments.length || !comments.length || startAt + comments.length >= total) {
        break;
      }

      startAt += comments.length;
    }

    const ordered = params.order === "desc" ? matched : matched.reverse();
    return { comments: ordered.slice(0, params.limit), total: matched.length };
  }

  /**
   * The issue-level attachment list covers both description files and images pasted into comments, since Jira stores them all on the issue.
   *
   * @param issueKey Issue key.
   * @returns Attachment objects of the issue.
   */
  async getAttachments(issueKey: string): Promise<JiraAttachment[]> {
    return this.guarded(issueKey, async (key) => {
      const issue = await this.http.get<JiraIssue>(issuePath(key), { fields: "attachment" });
      // The key Jira answers with is the current one, which differs for an issue that was moved.
      this.guardIssue(issue?.key ?? key);
      const attachments = asList<JiraAttachment>(issue.fields?.attachment);
      this.rememberAttachments(attachments);
      return attachments;
    });
  }

  /**
   * Notes that attachments were listed through an allowed issue (only needed with a project allowlist).
   *
   * @param attachments Attachments of an allowed issue.
   */
  private rememberAttachments(attachments: JiraAttachment[]): void {
    if (!this.projectAllowlist) {
      return;
    }

    const now = Date.now();
    for (const [id, expires] of this.verifiedAttachments) {
      if (expires <= now || this.verifiedAttachments.size >= MAX_VERIFIED_ATTACHMENTS) {
        this.verifiedAttachments.delete(id);
      }
    }

    for (const attachment of attachments) {
      this.verifiedAttachments.set(String(attachment.id), now + ATTACHMENT_VERIFIED_TTL_MS);
    }
  }

  /**
   * With a project allowlist, refuses an attachment that was not listed through an allowed issue, because
   * the attachment endpoints do not say which project it belongs to.
   *
   * @param attachmentId Attachment id.
   * @param issueKey Issue the attachment belongs to; when given, the issue is listed to check that.
   */
  private async assertAttachmentAllowed(attachmentId: string, issueKey?: string): Promise<void> {
    if (!this.projectAllowlist) {
      return;
    }

    const id = safePathId("attachment id", attachmentId);

    if (issueKey) {
      const attachments = await this.getAttachments(issueKey);
      if (!attachments.some((attachment) => String(attachment.id) === id)) {
        throw new Error(`Attachment ${id} does not belong to ${issueKey}`);
      }
      return;
    }

    if ((this.verifiedAttachments.get(id) ?? 0) <= Date.now()) {
      throw new Error(
        `Attachment ${id} cannot be read: JIRA_ALLOWED_PROJECTS requires the issue it belongs to (list that issue's attachments first)`
      );
    }
  }

  /**
   * Fetches an attachment's metadata (filename, mime type, size). With JIRA_ALLOWED_PROJECTS the attachment
   * must have been listed through an allowed issue (getAttachments), or `issueKey` must name that issue.
   *
   * @param attachmentId Attachment id.
   * @param issueKey Issue the attachment belongs to; optional without an allowlist.
   * @returns Attachment metadata.
   */
  async getAttachmentMeta(attachmentId: string, issueKey?: string): Promise<JiraAttachmentMeta> {
    await this.assertAttachmentAllowed(attachmentId, issueKey);
    return this.http.get<JiraAttachmentMeta>(`/rest/api/3/attachment/${safePathId("attachment id", attachmentId)}`);
  }

  /**
   * Streams attachment content to a file, refusing files above the size limit. With JIRA_ALLOWED_PROJECTS the
   * same rule as for getAttachmentMeta applies.
   *
   * @param attachmentId Attachment id.
   * @param target File to write.
   * @param overwrite Replace an existing file.
   * @param issueKey Issue the attachment belongs to; optional without an allowlist.
   * @returns Bytes written and mime type.
   */
  async downloadAttachment(
    attachmentId: string,
    target: string,
    overwrite: boolean,
    issueKey?: string
  ): Promise<{ bytes: number; mimeType: string }> {
    await this.assertAttachmentAllowed(attachmentId, issueKey);
    return this.http.downloadToFile(
      `/rest/api/3/attachment/content/${safePathId("attachment id", attachmentId)}`,
      `Jira attachment ${attachmentId}`,
      target,
      overwrite
    );
  }

  /**
   * Walks a startAt-paginated listing, up to a cap of items.
   *
   * @param path API path.
   * @param itemsKey Property of the page that holds the items.
   * @param query Extra query parameters.
   * @param maxItems Stop once this many items are collected.
   * @returns The collected items.
   */
  private async listAll<T>(
    path: string,
    itemsKey: "values" | "worklogs",
    query: Record<string, string> = {},
    maxItems = MAX_LIST_PAGES * 100
  ): Promise<T[]> {
    const items: T[] = [];

    while (items.length < maxItems) {
      const page = await this.http.get<JiraPage<T>>(path, {
        ...query,
        startAt: String(items.length),
        maxResults: "100"
      });
      const batch = asList<T>(page[itemsKey]);
      items.push(...batch);

      if (!batch.length || page.isLast === true || (page.total !== undefined && items.length >= page.total)) {
        break;
      }
    }

    return items.slice(0, maxItems);
  }

  /**
   * Fetches the whole change history of an issue, oldest first.
   *
   * @param issueKey Issue key.
   * @returns Changelog entries.
   */
  async getChangelog(issueKey: string): Promise<JiraChangelogEntry[]> {
    return this.guarded(issueKey, (key) => this.listAll<JiraChangelogEntry>(`${issuePath(key)}/changelog`, "values"));
  }

  /**
   * Fetches only the newest changes of an issue. Jira lists the history oldest first, so the first
   * page tells how many entries there are and the tail is read from where it starts: one or two
   * requests instead of walking up to 20 pages of a long history.
   *
   * @param issueKey Issue key.
   * @param count How many of the newest entries are wanted.
   * @returns The newest `count` entries, oldest first, and the number of entries the issue has.
   */
  async getRecentChangelog(issueKey: string, count: number): Promise<{ entries: JiraChangelogEntry[]; total: number }> {
    return this.guarded(issueKey, async (key) => {
      const path = `${issuePath(key)}/changelog`;
      const first = await this.http.get<JiraPage<JiraChangelogEntry>>(path, { startAt: "0", maxResults: "100" });
      const head = asList<JiraChangelogEntry>(first.values);
      const total = Math.max(first.total ?? head.length, head.length);

      // Without a total there is no way to find the tail, so read the whole history, as before.
      if (first.total === undefined && first.isLast !== true && head.length) {
        const all = await this.listAll<JiraChangelogEntry>(path, "values");
        return { entries: all.slice(-count), total: all.length };
      }

      if (head.length >= total || !head.length) {
        return { entries: head.slice(-count), total };
      }

      const start = Math.max(0, total - count);
      const entries = start < head.length ? head.slice(start) : [];
      let next = Math.max(start, head.length);

      while (next < total && entries.length < count) {
        const page = await this.http.get<JiraPage<JiraChangelogEntry>>(path, {
          startAt: String(next),
          maxResults: String(Math.min(100, total - next))
        });
        const batch = asList<JiraChangelogEntry>(page.values);

        if (!batch.length) {
          break;
        }

        entries.push(...batch);
        next += batch.length;
      }

      return { entries: entries.slice(-count), total };
    });
  }

  /**
   * Fetches the time logged on an issue.
   *
   * @param issueKey Issue key.
   * @returns Worklogs in the order Jira returns them.
   */
  async getWorklogs(issueKey: string): Promise<JiraWorklog[]> {
    return this.guarded(issueKey, (key) => this.listAll<JiraWorklog>(`${issuePath(key)}/worklog`, "worklogs"));
  }

  /**
   * Lists the transitions currently available for an issue (read only; nothing is executed).
   *
   * @param issueKey Issue key.
   * @returns Available transitions.
   */
  async getTransitions(issueKey: string): Promise<JiraTransition[]> {
    return this.guarded(issueKey, async (key) => {
      const result = await this.http.get<{ transitions?: JiraTransition[] }>(`${issuePath(key)}/transitions`);
      return asList<JiraTransition>(result.transitions);
    });
  }

  /**
   * Lists statuses, issue types or priorities; cached.
   *
   * @param kind Which reference list.
   * @returns The items of that list.
   */
  async getReference(kind: "statuses" | "issueTypes" | "priorities"): Promise<JiraReferenceItem[]> {
    const paths = {
      statuses: "/rest/api/3/status",
      issueTypes: "/rest/api/3/issuetype",
      priorities: "/rest/api/3/priority"
    };
    return this.cache.get(`reference-${kind}`, async () => {
      return asList<JiraReferenceItem>(await this.http.get<unknown>(paths[kind]));
    });
  }

  /**
   * Fetches project details including issue types, components and versions.
   *
   * @param projectKey Project key.
   * @returns The project.
   */
  async getProject(projectKey: string): Promise<JiraProjectDetail> {
    this.guardProject(projectKey);
    return this.http.get<JiraProjectDetail>(`/rest/api/3/project/${safePathId("project key", projectKey)}`);
  }

  /**
   * Searches saved filters visible to the user. A filter holds only a name and JQL, never issue content;
   * running one goes through searchIssues, which applies the project allowlist to its JQL.
   *
   * @param params Optional name filter and page size.
   * @returns Matching filters.
   */
  async findFilters(params: { name?: string; limit: number }): Promise<JiraFilter[]> {
    const query: Record<string, string> = { maxResults: String(params.limit), expand: "jql" };
    if (params.name) {
      query.filterName = params.name;
    }

    const result = await this.http.get<JiraPage<JiraFilter>>("/rest/api/3/filter/search", query);
    return asList<JiraFilter>(result.values);
  }

  /**
   * Fetches one saved filter with its JQL. Like findFilters this exposes no issue content; the JQL only
   * takes effect through searchIssues, which restricts it to the allowed projects.
   *
   * @param filterId Filter id.
   * @returns The filter.
   */
  async getFilter(filterId: string): Promise<JiraFilter> {
    return this.http.get<JiraFilter>(`/rest/api/3/filter/${safePathId("filter id", filterId)}`);
  }

  /**
   * Walks the links of an issue breadth first: issue links, parent and subtasks, and optionally the
   * children of each issue (a JQL search on `parent`). Issues of other projects than the allowed ones
   * are left out, and an issue that cannot be read (no access, gone) stays in the graph without its own
   * links. Any other failure, such as a rejected token or an unreachable site, fails the whole call.
   *
   * @param issueKey Issue the walk starts at.
   * @param options depth: levels to follow; maxNodes: stop after this many issues; linkTypes: only issue
   *   links whose type name or wording matches; hierarchy: follow parent and subtasks; children: also look
   *   up issues whose parent is a visited issue.
   * @returns Visited issues and the relations between them.
   */
  async getIssueGraph(issueKey: string, options: GraphOptions): Promise<JiraIssueGraph> {
    return this.guarded(issueKey, (key) => walkIssueGraph(this.graphSource(), key, options));
  }

  /**
   * The data source of the issue graph walk: lean reads that treat "cannot be read" as an absent issue.
   *
   * @returns Source for walkIssueGraph.
   */
  private graphSource(): GraphSource {
    return {
      fetchIssue: (key) => this.unreadableAs(() => this.getLeanIssue(key), undefined),
      fetchIssues: (keys) => this.getLeanIssues(keys),
      searchChildren: (key) => this.unreadableAs(() => this.getChildRefs(key), [], CHILD_SEARCH_STATUSES),
      allowed: (key) => Boolean(key) && (!this.projectAllowlist || this.projectAllowlist.has(projectOfIssue(key)))
    };
  }

  /**
   * Runs a read for the graph walk; an issue that cannot be read gives `fallback` and everything else is
   * rethrown. An allowlist refusal counts as unreadable, so one link that moved into a forbidden project
   * does not fail the whole graph.
   *
   * @param read The read.
   * @param fallback Result for an unreadable issue.
   * @param statuses HTTP statuses that mean "cannot be read" for this read.
   * @returns The read's result or the fallback.
   */
  private async unreadableAs<T, F>(
    read: () => Promise<T>,
    fallback: F,
    statuses: ReadonlySet<number> = UNREADABLE_STATUSES
  ): Promise<T | F> {
    try {
      return await read();
    } catch (error) {
      const status = httpStatusOf(error);
      if (error instanceof AccessError || (status !== undefined && statuses.has(status))) {
        return fallback;
      }
      throw error;
    }
  }

  /**
   * Fetches only what the graph walk needs from an issue, not its description or custom fields.
   *
   * @param issueKey Issue key.
   * @returns The issue with the graph fields.
   */
  private async getLeanIssue(issueKey: string): Promise<JiraIssue> {
    return this.guarded(issueKey, async (key) => {
      const issue = await this.cached(`issue-lean:${issueCacheKey(key)}`, () =>
        this.http.get<JiraIssue>(issuePath(key), { fields: GRAPH_ISSUE_FIELDS })
      );
      // The key Jira answers with is the current one, which differs for an issue that was moved.
      this.guardIssue(issue?.key ?? key);
      return issue;
    });
  }

  /**
   * Fetches several issues with one `key in (...)` search. An unreadable key fails the whole query, so a
   * rejected query gives no issues and the caller reads them one by one instead. Keys the search does not
   * return (moved issues, projects outside the allowlist) are left for that too.
   *
   * @param issueKeys Issue keys.
   * @returns The issues found, by the key they were asked for.
   */
  private async getLeanIssues(issueKeys: string[]): Promise<Map<string, JiraIssue>> {
    const found = new Map<string, JiraIssue>();

    for (let start = 0; start < issueKeys.length; start += GRAPH_BATCH_SIZE) {
      const keys = issueKeys.slice(start, start + GRAPH_BATCH_SIZE);
      const result = await this.unreadableAs(
        () =>
          this.http.get<JiraSearchResult>("/rest/api/3/search/jql", {
            jql: this.scope(`key in (${keys.map(jqlString).join(", ")})`),
            maxResults: String(keys.length),
            fields: GRAPH_ISSUE_FIELDS
          }),
        undefined,
        BATCH_FALLBACK_STATUSES
      );

      for (const issue of this.onlyAllowed(asList<JiraIssue>(result?.issues))) {
        if (issue.key && keys.includes(issue.key)) {
          found.set(issue.key, issue);
        }
      }
    }

    return found;
  }

  /**
   * Lists the issues whose parent is the given issue (epic children, subtasks).
   *
   * @param issueKey Parent issue key.
   * @returns Up to 50 children with summary, status and type.
   */
  private async getChildRefs(issueKey: string): Promise<JiraIssueRef[]> {
    return this.guarded(issueKey, async (key) => {
      const result = await this.http.get<JiraSearchResult>("/rest/api/3/search/jql", {
        jql: this.scope(`parent = ${jqlString(key)}`),
        maxResults: "50",
        fields: "summary,status,issuetype"
      });
      return this.onlyAllowed(asList<JiraIssue>(result?.issues));
    });
  }

  /**
   * Lists web/Confluence links attached to an issue (pull requests, docs, ...).
   *
   * @param issueKey Issue key.
   * @returns Remote links.
   */
  async getRemoteLinks(issueKey: string): Promise<JiraRemoteLink[]> {
    return this.guarded(issueKey, async (key) =>
      asList<JiraRemoteLink>(await this.http.get<unknown>(`${issuePath(key)}/remotelink`))
    );
  }

  /**
   * Lists Agile boards the user can see.
   *
   * @param params Optional name and project filters, and page size.
   * @returns Matching boards.
   */
  async getBoards(params: { name?: string; projectKey?: string; limit: number }): Promise<JiraBoard[]> {
    const query: Record<string, string> = { maxResults: String(params.limit) };
    if (params.name) {
      query.name = params.name;
    }
    if (params.projectKey) {
      this.guardProject(params.projectKey);
      query.projectKeyOrId = params.projectKey;
    }

    const result = await this.http.get<JiraPage<JiraBoard>>("/rest/agile/1.0/board", query);
    const boards = asList<JiraBoard>(result.values);
    const allowlist = this.projectAllowlist;
    // A board without a project location cannot be shown to belong to an allowed project.
    return allowlist ? boards.filter((board) => allowlist.has(board.location?.projectKey)) : boards;
  }

  /**
   * Refuses a board that does not belong to an allowed project.
   *
   * @param boardId Board id.
   */
  private async guardBoard(boardId: string): Promise<void> {
    if (!this.projectAllowlist) {
      return;
    }

    const board = await this.http.get<JiraBoard>(`/rest/agile/1.0/board/${safePathId("board id", boardId)}`);
    this.projectAllowlist.assert(board.location?.projectKey);
  }

  /**
   * Lists the sprints of a Scrum board.
   *
   * @param boardId Board id.
   * @param state Optional sprint state filter.
   * @returns Sprints, oldest first.
   */
  async getSprints(boardId: string, state?: string): Promise<JiraSprint[]> {
    await this.guardBoard(boardId);
    return this.listAll<JiraSprint>(
      `/rest/agile/1.0/board/${safePathId("board id", boardId)}/sprint`,
      "values",
      state ? { state } : {}
    );
  }

  /**
   * Fetches the issues of a sprint, one page at a time. The agile API cannot filter by project, so with
   * JIRA_ALLOWED_PROJECTS the issues of other projects are removed from every page (`total` still counts them).
   *
   * @param sprintId Sprint id.
   * @param params Page size and offset.
   * @returns Agile search response with total and startAt.
   */
  async getSprintIssues(sprintId: string, params: { limit: number; startAt: number }): Promise<JiraSprintIssues> {
    const result = await this.http.get<JiraSprintIssues>(
      `/rest/agile/1.0/sprint/${safePathId("sprint id", sprintId)}/issue`,
      {
        maxResults: String(params.limit),
        startAt: String(params.startAt),
        fields: SEARCH_FIELDS
      }
    );

    // A sprint can mix projects; the agile API cannot filter by them, so other projects' issues are dropped.
    return this.allowedProjects && Array.isArray(result?.issues)
      ? { ...result, issues: this.onlyAllowed(result.issues) }
      : result;
  }
}
