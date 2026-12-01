// The issue graph walker, driven by an in-memory source: no HTTP involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractLinks,
  httpStatusOf,
  mapPool,
  walkIssueGraph,
  type GraphOptions,
  type GraphSource
} from "./issue-graph.js";
import type { JiraIssue, JiraIssueRef } from "./types.js";

const blocks = { name: "Blocks", inward: "is blocked by", outward: "blocks" };
const relates = { name: "Relates", inward: "relates to", outward: "relates to" };

const ref = (key: string, summary = `${key} summary`): JiraIssueRef => ({
  key,
  fields: { summary, status: { name: "To Do" }, issuetype: { name: "Task" } }
});
const issue = (key: string, fields: JiraIssue["fields"] = {}): JiraIssue => ({
  key,
  fields: { summary: `${key} summary`, status: { name: "To Do" }, ...fields }
});

const defaults: GraphOptions = { depth: 1, maxNodes: 30, hierarchy: true, children: false };

/** A source over a fixed set of issues; keys that are not in the set are unreadable. */
function sourceOf(
  issues: Record<string, JiraIssue>,
  extra: Partial<GraphSource> & { children?: Record<string, JiraIssueRef[]> } = {}
): GraphSource & { fetched: string[]; searched: string[] } {
  const fetched: string[] = [];
  const searched: string[] = [];
  const { children, ...overrides } = extra;
  return {
    fetched,
    searched,
    fetchIssue: (key) => {
      fetched.push(key);
      return Promise.resolve(issues[key]);
    },
    searchChildren: (key) => {
      searched.push(key);
      return Promise.resolve(children?.[key] ?? []);
    },
    allowed: () => true,
    ...overrides
  };
}

test("relations are stored in the outward wording and a relation seen from both ends is kept once", async () => {
  const source = sourceOf({
    "ABC-1": issue("ABC-1", {
      issuelinks: [
        { type: blocks, outwardIssue: ref("ABC-2") },
        { type: blocks, inwardIssue: ref("ABC-3") }
      ],
      parent: ref("ABC-9"),
      subtasks: [ref("ABC-4")]
    }),
    "ABC-2": issue("ABC-2", { issuelinks: [{ type: blocks, inwardIssue: ref("ABC-1") }] }),
    "ABC-3": issue("ABC-3"),
    "ABC-4": issue("ABC-4"),
    "ABC-9": issue("ABC-9")
  });

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 });

  assert.deepEqual(graph.edges, [
    { from: "ABC-1", label: "blocks", to: "ABC-2" },
    { from: "ABC-3", label: "blocks", to: "ABC-1" },
    { from: "ABC-9", label: "parent of", to: "ABC-1" },
    { from: "ABC-1", label: "parent of", to: "ABC-4" }
  ]);
  assert.deepEqual(
    graph.nodes.map((node) => [node.key, node.depth]),
    [
      ["ABC-1", 0],
      ["ABC-2", 1],
      ["ABC-3", 1],
      ["ABC-9", 1],
      ["ABC-4", 1]
    ]
  );
  assert.equal(graph.truncated, false);
  assert.equal(graph.nodes[0].summary, "ABC-1 summary");
  assert.equal(graph.nodes[1].status, "To Do");
});

test("the walk stops at the depth and only visits issues of the levels it follows", async () => {
  const source = sourceOf({
    "ABC-1": issue("ABC-1", { issuelinks: [{ type: relates, outwardIssue: ref("ABC-2") }] }),
    "ABC-2": issue("ABC-2", { issuelinks: [{ type: relates, outwardIssue: ref("ABC-3") }] }),
    "ABC-3": issue("ABC-3")
  });

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 });

  assert.deepEqual(source.fetched, ["ABC-1", "ABC-2"]);
  assert.deepEqual(
    graph.nodes.map((node) => node.key),
    ["ABC-1", "ABC-2", "ABC-3"]
  );
});

test("linkTypes and hierarchy narrow what is followed", () => {
  const node = {
    key: "ABC-1",
    issue: issue("ABC-1", {
      issuelinks: [
        { type: blocks, outwardIssue: ref("ABC-2") },
        { type: relates, outwardIssue: ref("ABC-3") }
      ],
      subtasks: [ref("ABC-4")]
    }),
    children: [ref("ABC-7")]
  };

  const all = extractLinks(node, { hierarchy: true });
  assert.deepEqual(
    all.map((relation) => relation.to),
    ["ABC-2", "ABC-3", "ABC-4", "ABC-7"]
  );

  const filtered = extractLinks(node, { hierarchy: false, linkTypes: [" Blocks "] });
  assert.deepEqual(
    filtered.map((relation) => relation.to),
    ["ABC-2", "ABC-7"]
  );

  // The inward wording of a type matches that type's links too.
  const byWording = extractLinks(node, { hierarchy: false, linkTypes: ["IS BLOCKED BY"] });
  assert.deepEqual(
    byWording.map((relation) => relation.to),
    ["ABC-2", "ABC-7"]
  );
});

test("malformed links, subtasks and children are skipped", () => {
  const node = {
    key: "ABC-1",
    issue: issue("ABC-1", {
      issuelinks: [null, {}, { type: blocks }, { type: blocks, outwardIssue: {} }, "x"] as never,
      subtasks: "nope" as never,
      parent: {}
    }),
    children: [null, {}, ref("ABC-5")] as unknown as JiraIssueRef[]
  };

  assert.deepEqual(
    extractLinks(node, { hierarchy: true }).map((relation) => relation.to),
    ["ABC-5"]
  );
});

test("children are looked up per issue and only when asked for", async () => {
  const source = sourceOf({ "ABC-1": issue("ABC-1") }, { children: { "ABC-1": [ref("ABC-7")] } });
  const { searched } = source;

  const without = await walkIssueGraph(source, "ABC-1", defaults);
  assert.deepEqual(searched, []);
  assert.equal(without.nodes.length, 1);

  const withChildren = await walkIssueGraph(source, "ABC-1", { ...defaults, children: true });
  assert.deepEqual(searched, ["ABC-1"]);
  assert.deepEqual(withChildren.edges, [{ from: "ABC-1", label: "parent of", to: "ABC-7" }]);
});

test("an issue the source cannot read stays in the graph, marked unavailable, and the walk goes on", async () => {
  const source = sourceOf({
    "ABC-1": issue("ABC-1", {
      issuelinks: [
        { type: blocks, outwardIssue: ref("ABC-2") },
        { type: blocks, outwardIssue: ref("ABC-3") }
      ]
    }),
    "ABC-3": issue("ABC-3", { issuelinks: [{ type: blocks, outwardIssue: ref("ABC-8") }] })
  });

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 });

  assert.equal(graph.nodes.find((node) => node.key === "ABC-2")?.unavailable, true);
  assert.equal(graph.nodes.find((node) => node.key === "ABC-2")?.summary, "ABC-2 summary", "what the link carried");
  assert.ok(graph.edges.some((edge) => edge.to === "ABC-8"));
});

test("a failure of the source fails the walk instead of producing a partial graph", async () => {
  const source = sourceOf(
    { "ABC-1": issue("ABC-1", { issuelinks: [{ type: blocks, outwardIssue: ref("ABC-2") }] }) },
    {
      fetchIssue: (key) =>
        key === "ABC-2"
          ? Promise.reject(new Error("401 Unauthorized"))
          : Promise.resolve(issue(key, { issuelinks: [{ type: blocks, outwardIssue: ref("ABC-2") }] }))
    }
  );

  await assert.rejects(() => walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 }), /401/);

  const failing = sourceOf({}, { fetchIssue: () => Promise.reject(new Error("socket hang up")) });
  await assert.rejects(() => walkIssueGraph(failing, "ABC-1", defaults), /socket hang up/);

  const noChildren = sourceOf({ "ABC-1": issue("ABC-1") }, { searchChildren: () => Promise.reject(new Error("boom")) });
  await assert.rejects(() => walkIssueGraph(noChildren, "ABC-1", { ...defaults, children: true }), /boom/);
});

test("issues of projects that are not allowed never enter the graph", async () => {
  const source = sourceOf(
    {
      "ABC-1": issue("ABC-1", {
        issuelinks: [
          { type: blocks, outwardIssue: ref("ABC-2") },
          { type: blocks, outwardIssue: ref("OTHER-1") }
        ],
        parent: ref("OTHER-2")
      }),
      "ABC-2": issue("ABC-2")
    },
    { allowed: (key) => key?.startsWith("ABC-") ?? false, children: { "ABC-1": [ref("OTHER-3")] } }
  );

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, children: true });

  assert.deepEqual(
    graph.nodes.map((node) => node.key),
    ["ABC-1", "ABC-2"]
  );
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.truncated, false);
});

test("the node limit truncates in a fixed order, whichever request finishes first", async () => {
  const keys = ["ABC-2", "ABC-3", "ABC-4", "ABC-5"];
  const root = issue("ABC-1", { issuelinks: keys.map((key) => ({ type: blocks, outwardIssue: ref(key) })) });
  const later = Object.fromEntries(
    keys.map((key, index) => [
      key,
      issue(key, { issuelinks: [{ type: blocks, outwardIssue: ref(`ABC-${10 + index}`) }] })
    ])
  );

  // The first issue of the level answers last.
  const delays: Record<string, number> = { "ABC-2": 30, "ABC-3": 20, "ABC-4": 10, "ABC-5": 0 };
  const source = sourceOf(
    { "ABC-1": root, ...later },
    {
      fetchIssue: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, delays[key] ?? 0));
        return key === "ABC-1" ? root : later[key];
      }
    }
  );

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2, maxNodes: 7 });

  assert.equal(graph.truncated, true);
  assert.deepEqual(
    graph.nodes.map((node) => node.key),
    ["ABC-1", "ABC-2", "ABC-3", "ABC-4", "ABC-5", "ABC-10", "ABC-11"]
  );
});

test("at most five issues are requested at a time, and the next one starts as soon as a slot frees up", async () => {
  const keys = Array.from({ length: 12 }, (_, index) => `ABC-${index + 2}`);
  const root = issue("ABC-1", { issuelinks: keys.map((key) => ({ type: blocks, outwardIssue: ref(key) })) });
  const events: string[] = [];
  let running = 0;
  let peak = 0;

  const source = sourceOf(
    {},
    {
      fetchIssue: async (key) => {
        events.push(`start ${key}`);
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, key === "ABC-2" ? 60 : 5));
        running--;
        events.push(`end ${key}`);
        return key === "ABC-1" ? root : issue(key);
      }
    }
  );

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 });

  assert.equal(graph.nodes.length, 13);
  assert.equal(peak, 5);
  // There is no barrier between groups of five: the last issue is started while the slow first one is running.
  assert.ok(events.indexOf("start ABC-13") < events.indexOf("end ABC-2"));
});

test("children are requested in parallel with the issue itself", async () => {
  const events: string[] = [];
  const source = sourceOf(
    {},
    {
      fetchIssue: async (key) => {
        events.push(`issue ${key} start`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`issue ${key} end`);
        return issue(key);
      },
      searchChildren: async (key) => {
        events.push(`children ${key} start`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`children ${key} end`);
        return [];
      }
    }
  );

  await walkIssueGraph(source, "ABC-1", { ...defaults, children: true });

  assert.deepEqual(events.slice(0, 2).sort(), ["children ABC-1 start", "issue ABC-1 start"]);
});

test("a level with several issues is fetched in one batch; single issues and missing keys use fetchIssue", async () => {
  const batches: string[][] = [];
  const source = sourceOf(
    {
      "ABC-1": issue("ABC-1", {
        issuelinks: [
          { type: blocks, outwardIssue: ref("ABC-2") },
          { type: blocks, outwardIssue: ref("ABC-3") },
          { type: blocks, outwardIssue: ref("ABC-4") }
        ]
      }),
      "ABC-4": issue("ABC-4", { issuelinks: [{ type: blocks, outwardIssue: ref("ABC-5") }] })
    },
    {
      fetchIssues: (keys) => {
        batches.push(keys);
        return Promise.resolve(
          new Map([
            ["ABC-2", issue("ABC-2", { issuelinks: [{ type: blocks, outwardIssue: ref("ABC-6") }] })],
            ["ABC-3", issue("ABC-3")]
          ])
        );
      }
    }
  );

  const graph = await walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 });

  assert.deepEqual(batches, [["ABC-2", "ABC-3", "ABC-4"]]);
  // The root is alone on its level; ABC-4 was not in the batch answer and is read on its own.
  assert.deepEqual(source.fetched, ["ABC-1", "ABC-4"]);
  assert.ok(graph.edges.some((edge) => edge.to === "ABC-6"));
  assert.ok(graph.edges.some((edge) => edge.to === "ABC-5"));
});

test("a failing batch fails the walk, with the error of the batch", async () => {
  const source = sourceOf(
    {
      "ABC-1": issue("ABC-1", {
        issuelinks: [
          { type: blocks, outwardIssue: ref("ABC-2") },
          { type: blocks, outwardIssue: ref("ABC-3") }
        ]
      })
    },
    { fetchIssues: () => Promise.reject(new Error("429 rate limited")) }
  );

  await assert.rejects(() => walkIssueGraph(source, "ABC-1", { ...defaults, depth: 2 }), /429/);
});

test("mapPool keeps the order of the items and stops starting tasks after a failure", async () => {
  const delays = [20, 0, 10, 0];
  const results = await mapPool(delays, 2, async (delay, index) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    return index;
  });
  assert.deepEqual(results, [0, 1, 2, 3]);

  const started: number[] = [];
  await assert.rejects(
    () =>
      mapPool([1, 2, 3, 4, 5, 6], 1, (item) => {
        started.push(item);
        return item === 2 ? Promise.reject(new Error("stop")) : Promise.resolve(item);
      }),
    /stop/
  );
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(await mapPool([], 5, () => Promise.resolve(1)), []);
});

test("httpStatusOf reads the status from the request error message or a status property", () => {
  assert.equal(httpStatusOf(new Error("Jira request failed (403 Forbidden) for /rest/api/3/issue/ABC-1: no")), 403);
  assert.equal(httpStatusOf(new Error("Jira request failed (404 Not Found) for /x")), 404);
  assert.equal(httpStatusOf(Object.assign(new Error("x"), { status: 401 })), 401);
  assert.equal(httpStatusOf(new Error("fetch failed")), undefined);
  assert.equal(httpStatusOf(new Error("Attachment download failed (404 Not Found) for x")), undefined);
  assert.equal(httpStatusOf("nope"), undefined);
  assert.equal(httpStatusOf(null), undefined);
});
