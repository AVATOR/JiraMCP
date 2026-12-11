// Minimal shapes of the Jira/Confluence payloads the server reads. Every property is
// optional because the APIs omit fields freely; only what the code touches is described.

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type CustomFieldMapping = {
  id: string;
  alias: string;
};

export type JiraClientConfig = {
  baseUrl: string;
  /** Email and API token (Basic auth); unset when the session cookie is used. */
  email?: string;
  apiToken?: string;
  /** Cookie header value `tenant.session.token=<value>` of a browser signed in to Jira. */
  sessionCookie?: string;
  /** Reads the session cookie again, so a refreshed one is used without restarting the server. */
  reloadSessionCookie?: () => Promise<string>;
  /** What to tell the person when the session is not accepted. */
  sessionExpiredHint?: string;
  defaultProject?: string;
  customFields: CustomFieldMapping[];
  // Hard limits enforced by the server; unset means everything the token can see.
  allowedProjects?: string[];
  allowedSpaces?: string[];
};

// Jira objects carry many more properties (self, avatarUrls, iconUrl, ...) that are never read.
export type JiraNamed = { name?: string; [key: string]: unknown };

export type JiraUser = {
  accountId?: string;
  displayName?: string;
  emailAddress?: string;
  active?: boolean;
  timeZone?: string;
  accountType?: string;
  [key: string]: unknown;
};

export type JiraAttachment = {
  id?: string | number;
  filename?: string;
  mimeType?: string;
  size?: number;
  author?: JiraUser;
  created?: string;
};

export type JiraComment = {
  id: string | number;
  // ADF document, rendered by adfToMarkdown.
  body?: unknown;
  author?: JiraUser;
  created?: string;
  updated?: string;
};

export type JiraCommentPage = {
  comments?: JiraComment[];
  total?: number;
};

export type JiraIssueRef = {
  key?: string;
  fields?: { summary?: string; status?: JiraNamed; issuetype?: JiraNamed };
};

export type JiraGraphNode = {
  key: string;
  summary?: string;
  status?: string;
  type?: string;
  // Distance from the issue the graph starts at.
  depth: number;
  // The issue could not be read (no access or gone), so its own links are unknown.
  unavailable?: boolean;
};

export type JiraGraphEdge = { from: string; label: string; to: string };

export type JiraIssueGraph = {
  root: string;
  nodes: JiraGraphNode[];
  edges: JiraGraphEdge[];
  depth: number;
  // Set when the node limit stopped the walk before every reachable issue was visited.
  truncated: boolean;
};

export type JiraIssueLink = {
  type?: { name?: string; inward?: string; outward?: string };
  inwardIssue?: JiraIssueRef;
  outwardIssue?: JiraIssueRef;
};

export type JiraIssueFields = {
  summary?: string;
  status?: JiraNamed;
  issuetype?: JiraNamed;
  priority?: JiraNamed;
  resolution?: JiraNamed;
  assignee?: JiraUser | null;
  reporter?: JiraUser | null;
  project?: { key?: string };
  parent?: JiraIssueRef;
  labels?: string[];
  components?: JiraNamed[];
  fixVersions?: JiraNamed[];
  duedate?: string | null;
  created?: string;
  updated?: string;
  issuelinks?: JiraIssueLink[];
  subtasks?: JiraIssueRef[];
  attachment?: JiraAttachment[];
  description?: unknown;
  // Configured custom fields (customfield_*) are looked up by id.
  [fieldId: string]: unknown;
};

export type JiraIssue = {
  key?: string;
  fields?: JiraIssueFields;
  renderedFields?: Record<string, unknown>;
};

export type JiraSearchResult = {
  issues?: JiraIssue[];
  total?: number;
  // Added by the server from /search/approximate-count when requested; not part of the Jira response.
  approximateTotal?: number;
  nextPageToken?: string;
  isLast?: boolean;
};

export type JiraField = {
  id?: string;
  name?: string;
  custom?: boolean;
  schema?: { type?: string };
};

export type JiraProject = {
  key?: string;
  name?: string;
  projectTypeKey?: string;
  style?: string;
};

export type JiraAttachmentMeta = {
  filename?: string;
  mimeType?: string;
  size?: number | string;
};

export type ConfluenceSpace = {
  id?: string;
  key?: string;
  name?: string;
  type?: string;
  status?: string;
};

export type ConfluenceLinks = { next?: string; webui?: string };

export type ConfluenceSpaceList = {
  results?: ConfluenceSpace[];
  _links?: ConfluenceLinks;
};

export type ConfluencePageSummary = {
  id?: string;
  title?: string;
  parentId?: string;
  version?: { number?: number; createdAt?: string; authorId?: string; message?: string };
};

export type ConfluenceSpacePages = {
  results?: ConfluencePageSummary[];
  _links?: ConfluenceLinks;
};

export type ConfluencePage = ConfluencePageSummary & {
  spaceId?: string;
  labels?: { results?: { name?: string }[] };
  body?: { storage?: { value?: string } };
  _links?: ConfluenceLinks;
};

export type ConfluenceSearchHit = {
  title?: string;
  url?: string;
  lastModified?: string;
  excerpt?: string;
  content?: { id?: string; title?: string; space?: { key?: string } };
  resultGlobalContainer?: { title?: string; displayUrl?: string };
};

export type ConfluenceSearchResult = {
  results?: ConfluenceSearchHit[];
  totalSize?: number;
  _links?: ConfluenceLinks;
};

export type JiraChangelogItem = {
  field?: string;
  fromString?: string | null;
  toString?: string | null;
};

export type JiraChangelogEntry = {
  id?: string;
  author?: JiraUser;
  created?: string;
  items?: JiraChangelogItem[];
};

export type JiraWorklog = {
  id?: string;
  author?: JiraUser;
  started?: string;
  timeSpent?: string;
  timeSpentSeconds?: number;
  // ADF document, rendered by adfToMarkdown.
  comment?: unknown;
};

export type JiraTransition = {
  id?: string;
  name?: string;
  to?: JiraNamed;
};

// Statuses, issue types and priorities share one shape for listing purposes.
export type JiraReferenceItem = {
  id?: string;
  name?: string;
  description?: string;
  subtask?: boolean;
  statusCategory?: JiraNamed;
};

export type JiraProjectDetail = {
  key?: string;
  name?: string;
  description?: string;
  projectTypeKey?: string;
  lead?: JiraUser;
  issueTypes?: JiraReferenceItem[];
  components?: { name?: string; description?: string; lead?: JiraUser }[];
  versions?: { name?: string; released?: boolean; archived?: boolean; releaseDate?: string }[];
};

export type JiraFilter = {
  id?: string;
  name?: string;
  jql?: string;
  description?: string;
  owner?: JiraUser;
};

export type JiraRemoteLink = {
  id?: number | string;
  relationship?: string;
  application?: { name?: string };
  object?: { url?: string; title?: string; summary?: string };
};

export type JiraBoard = {
  id?: number;
  name?: string;
  type?: string;
  location?: { projectKey?: string; displayName?: string };
};

export type JiraSprint = {
  id?: number;
  name?: string;
  state?: string;
  startDate?: string;
  endDate?: string;
  goal?: string;
};

// startAt-paginated listings; the items live under a different key per endpoint.
/**
 * One page of a startAt-paginated listing. `values` holds the items of most listings, `worklogs` those of
 * the worklog listing.
 */
export type JiraPage<T = unknown> = {
  values?: T[];
  worklogs?: T[];
  isLast?: boolean;
  total?: number;
};

export type JiraSprintIssues = JiraSearchResult & { startAt?: number; maxResults?: number };

export type ConfluenceAncestor = { id?: string; title?: string };

export type ConfluenceChildren = {
  results?: { id?: string; title?: string; status?: string; childPosition?: number }[];
  _links?: ConfluenceLinks;
};

export type ConfluenceComment = {
  id?: string;
  version?: { number?: number; createdAt?: string; authorId?: string };
  resolutionStatus?: string;
  body?: { storage?: { value?: string } };
};

export type ConfluenceComments = {
  results?: ConfluenceComment[];
  _links?: ConfluenceLinks;
};

export type ConfluenceAttachment = {
  id?: string;
  pageId?: string;
  title?: string;
  mediaType?: string;
  fileSize?: number;
  createdAt?: string;
  downloadLink?: string;
  version?: { number?: number; createdAt?: string };
};

export type ConfluenceAttachments = {
  results?: ConfluenceAttachment[];
  _links?: ConfluenceLinks;
};

export type ConfluenceVersion = {
  number?: number;
  createdAt?: string;
  authorId?: string;
  message?: string;
  minorEdit?: boolean;
};

export type ConfluenceVersions = {
  results?: ConfluenceVersion[];
  _links?: ConfluenceLinks;
};
