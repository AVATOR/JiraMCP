// Breadth-first walk over the links between Jira issues. The walker is pure: it only talks to the
// GraphSource it is given, so it can be tested without HTTP and the client decides what counts as
// readable, how issues are fetched and which projects are allowed.
import { asList } from "./lists.js";
import type {
  JiraGraphEdge,
  JiraGraphNode,
  JiraIssue,
  JiraIssueFields,
  JiraIssueGraph,
  JiraIssueLink,
  JiraIssueRef
} from "./types.js";

/** Fields the walk reads from an issue; descriptions and custom fields are left out on purpose. */
export const GRAPH_ISSUE_FIELDS = "summary,status,issuetype,project,issuelinks,parent,subtasks";

// A wide level must not flood Atlassian with requests.
const GRAPH_CONCURRENCY = 5;

export type GraphOptions = {
  /** Levels to follow from the root issue. */
  depth: number;
  /** Stop adding issues once the graph holds this many. */
  maxNodes: number;
  /** Only issue links whose type name or wording matches one of these. */
  linkTypes?: string[];
  /** Follow parent and subtasks. */
  hierarchy: boolean;
  /** Also look up the issues whose parent is a visited issue. */
  children: boolean;
};

/**
 * Where the walker gets its data from. Unreadable issues are not errors for the walker: the source
 * answers `undefined` (or an empty list) for those and throws only for failures that must stop the walk.
 */
export type GraphSource = {
  /** Loads one issue with the graph fields; `undefined` when it cannot be read. */
  fetchIssue(key: string): Promise<JiraIssue | undefined>;
  /** Optionally loads several issues at once; returns the ones it found, possibly none. */
  fetchIssues?(keys: string[]): Promise<Map<string, JiraIssue>>;
  /** Issues whose parent is `key`; empty when they cannot be listed. */
  searchChildren(key: string): Promise<JiraIssueRef[]>;
  /** Whether an issue key may appear in the graph at all (project allowlist). */
  allowed(key: string | undefined): boolean;
};

export type KeyedRef = JiraIssueRef & { key: string };
export type Relation = { ref: KeyedRef; from: string; label: string; to: string };
export type LoadedNode = { key: string; issue?: JiraIssue; children: JiraIssueRef[] };
export type GraphState = {
  nodes: Map<string, JiraGraphNode>;
  edges: Map<string, JiraGraphEdge>;
  maxNodes: number;
  truncated: boolean;
};

/**
 * Reads the HTTP status out of a failed request. AtlassianHttp reports it in the message, as in
 * `Jira request failed (404 Not Found) for /path`; a `status` property is honoured too.
 *
 * @param error Thrown value.
 * @returns The status code, or undefined for errors that are not an HTTP answer (network, timeout, ...).
 */
export function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    return status;
  }

  const match = error instanceof Error ? /request failed \((\d{3})\b/.exec(error.message) : null;
  return match ? Number(match[1]) : undefined;
}

/**
 * Runs `task` for every item with at most `limit` running at once. Results keep the order of the items,
 * whatever order the tasks finish in. After the first failure no further task is started.
 *
 * @param items Inputs.
 * @param limit Maximum number of tasks in flight.
 * @param task Work for one item.
 * @returns The results, in item order.
 */
export async function mapPool<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;

  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * @param ref A reference as found in links, parents, subtasks and search results.
 * @returns The reference when it names an issue.
 */
function keyed(ref: JiraIssueRef | null | undefined): KeyedRef | undefined {
  return ref?.key ? (ref as KeyedRef) : undefined;
}

/**
 * Builds the matcher for the `linkTypes` option.
 *
 * @param linkTypes Link type names or wordings from the caller.
 * @returns A predicate over an issue link type; everything matches when no types were given.
 */
function linkTypeMatcher(linkTypes: string[] | undefined): (type: JiraIssueLink["type"]) => boolean {
  const wanted = linkTypes?.map((name) => name.trim().toLowerCase()).filter(Boolean);

  if (!wanted?.length) {
    return () => true;
  }

  return (type) =>
    [type?.name, type?.inward, type?.outward].some((value) => value && wanted.includes(value.toLowerCase()));
}

/**
 * Relations of the issue links. Edges are stored in the outward wording, "A blocks B", whichever side
 * the link was read from.
 *
 * @param key Issue the links belong to.
 * @param links Its issuelinks field.
 * @param matches Link type filter.
 * @returns One relation per usable link.
 */
function linkRelations(key: string, links: unknown, matches: (type: JiraIssueLink["type"]) => boolean): Relation[] {
  const found: Relation[] = [];

  for (const link of asList<JiraIssueLink>(links)) {
    if (!matches(link.type)) {
      continue;
    }

    const label = link.type?.outward ?? link.type?.name ?? "relates to";
    const outward = keyed(link.outwardIssue);
    const inward = keyed(link.inwardIssue);

    if (outward) {
      found.push({ ref: outward, from: key, label, to: outward.key });
    } else if (inward) {
      found.push({ ref: inward, from: inward.key, label, to: key });
    }
  }

  return found;
}

/**
 * Relations of the parent and the subtasks, worded "parent of".
 *
 * @param key Issue the fields belong to.
 * @param fields Its fields.
 * @returns The parent relation, then one per subtask.
 */
function hierarchyRelations(key: string, fields: JiraIssueFields): Relation[] {
  const found: Relation[] = [];
  const parent = keyed(fields.parent);

  if (parent) {
    found.push({ ref: parent, from: parent.key, label: "parent of", to: key });
  }

  for (const subtask of asList<JiraIssueRef>(fields.subtasks)) {
    const ref = keyed(subtask);
    if (ref) {
      found.push({ ref, from: key, label: "parent of", to: ref.key });
    }
  }

  return found;
}

/**
 * Collects what an issue is related to.
 *
 * @param node The loaded issue and its children.
 * @param options Link type filter and whether to follow the hierarchy.
 * @returns Relations with the issue on one end.
 */
export function extractLinks(node: LoadedNode, options: Pick<GraphOptions, "linkTypes" | "hierarchy">): Relation[] {
  const fields = node.issue?.fields ?? {};
  const found = linkRelations(node.key, fields.issuelinks, linkTypeMatcher(options.linkTypes));

  if (options.hierarchy) {
    found.push(...hierarchyRelations(node.key, fields));
  }

  for (const child of asList<JiraIssueRef>(node.children)) {
    const ref = keyed(child);
    if (ref) {
      found.push({ ref, from: node.key, label: "parent of", to: ref.key });
    }
  }

  return found;
}

/**
 * Registers an issue seen through a link, filling in what the reference carries.
 *
 * @param state Graph under construction.
 * @param ref Reference to the issue.
 * @param depth Distance from the root, used when the issue is new.
 * @returns False when the node limit leaves no room for the issue.
 */
export function touchNode(state: GraphState, ref: KeyedRef, depth: number): boolean {
  const known = state.nodes.get(ref.key);

  if (known) {
    known.summary ??= ref.fields?.summary;
    known.status ??= ref.fields?.status?.name;
    known.type ??= ref.fields?.issuetype?.name;
    return true;
  }

  if (state.nodes.size >= state.maxNodes) {
    state.truncated = true;
    return false;
  }

  state.nodes.set(ref.key, {
    key: ref.key,
    summary: ref.fields?.summary,
    status: ref.fields?.status?.name,
    type: ref.fields?.issuetype?.name,
    depth
  });
  return true;
}

/**
 * Loads one level of the frontier. Issues come from a single batched request when the source offers it
 * and from per-issue requests (a small pool, in parallel with the children lookups) for the rest.
 *
 * @param source Data source.
 * @param keys Issues of the level.
 * @param withChildren Also look up the children of each issue.
 * @returns One entry per key, in the order of the keys.
 */
async function loadLevel(source: GraphSource, keys: string[], withChildren: boolean): Promise<LoadedNode[]> {
  const batch = keys.length > 1 ? source.fetchIssues?.(keys) : undefined;
  // The failure surfaces where the batch is awaited; this only keeps it from counting as unhandled meanwhile.
  batch?.catch(() => undefined);

  return mapPool(keys, GRAPH_CONCURRENCY, async (key) => {
    const [issue, children] = await Promise.all([
      (async () => (await batch)?.get(key) ?? source.fetchIssue(key))(),
      withChildren ? source.searchChildren(key) : Promise.resolve([])
    ]);
    return { key, issue, children };
  });
}

/**
 * Adds one loaded issue to the graph and returns the issues that the next level has to visit.
 *
 * @param source Data source, for the allowlist.
 * @param state Graph under construction.
 * @param loaded The issue and its children.
 * @param level Level of the issue; new issues are one level deeper.
 * @param options Walk options.
 * @param next Collects the keys of newly reached issues.
 */
function applyNode(
  source: GraphSource,
  state: GraphState,
  loaded: LoadedNode,
  level: number,
  options: GraphOptions,
  next: Set<string>
): void {
  const node = state.nodes.get(loaded.key) as JiraGraphNode;

  if (!loaded.issue) {
    node.unavailable = true;
    return;
  }

  const fields = loaded.issue.fields ?? {};
  node.summary ??= fields.summary;
  node.status ??= fields.status?.name;
  node.type ??= fields.issuetype?.name;

  for (const { ref, from, label, to } of extractLinks(loaded, options)) {
    if (!source.allowed(ref.key) || !touchNode(state, ref, level + 1)) {
      continue;
    }

    state.edges.set(`${from}|${label}|${to}`, { from, label, to });
    if ((state.nodes.get(ref.key) as JiraGraphNode).depth === level + 1) {
      next.add(ref.key);
    }
  }
}

/**
 * Visits every issue of one level.
 *
 * @param source Data source.
 * @param state Graph under construction.
 * @param frontier Issues of this level.
 * @param level Zero-based level.
 * @param options Walk options.
 * @returns The issues reached for the first time, which form the next level.
 */
async function expandLevel(
  source: GraphSource,
  state: GraphState,
  frontier: string[],
  level: number,
  options: GraphOptions
): Promise<string[]> {
  const loaded = await loadLevel(source, frontier, options.children);
  const next = new Set<string>();

  // Applied in frontier order, so the result does not depend on which request finished first.
  for (const node of loaded) {
    applyNode(source, state, node, level, options, next);
  }

  return [...next];
}

/**
 * Walks the links of an issue breadth first: issue links, parent and subtasks, and optionally the
 * children of each issue. An issue the source cannot read stays in the graph, marked `unavailable`.
 *
 * @param source Data source.
 * @param rootKey Issue the walk starts at.
 * @param options Depth, node limit and which relations to follow.
 * @returns Visited issues and the relations between them.
 */
export async function walkIssueGraph(
  source: GraphSource,
  rootKey: string,
  options: GraphOptions
): Promise<JiraIssueGraph> {
  const state: GraphState = {
    nodes: new Map([[rootKey, { key: rootKey, depth: 0 }]]),
    edges: new Map(),
    maxNodes: options.maxNodes,
    truncated: false
  };
  let frontier = [rootKey];

  for (let level = 0; level < options.depth && frontier.length; level++) {
    frontier = await expandLevel(source, state, frontier, level, options);
  }

  return {
    root: rootKey,
    nodes: [...state.nodes.values()],
    edges: [...state.edges.values()],
    depth: options.depth,
    truncated: state.truncated
  };
}
