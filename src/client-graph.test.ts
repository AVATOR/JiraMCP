// JiraClient.getIssueGraph: lean reads, batching with fallback, and which failures are tolerated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, makeClients } from "./client-test-support.js";

const blocks = { name: "Blocks", inward: "is blocked by", outward: "blocks" };
const options = { depth: 2, maxNodes: 30, hierarchy: true, children: false };

const ref = (key: string) => ({
  key,
  fields: { summary: `${key} summary`, status: { name: "To Do" }, issuetype: { name: "Task" } }
});
const body = (key: string, links: string[] = []) => ({
  key,
  fields: {
    summary: `${key} summary`,
    status: { name: "To Do" },
    issuelinks: links.map((target) => ({ type: blocks, outwardIssue: ref(target) }))
  }
});
const issue =
  (key: string, links: string[] = []) =>
  () =>
    json(body(key, links));
const failure = (status: number) => () => json({ errorMessages: ["nope"] }, { status });

const searches = (calls: { url: URL }[]) => calls.filter((entry) => entry.url.pathname === "/rest/api/3/search/jql");
const nodeOf = (graph: { nodes: { key: string; unavailable?: boolean }[] }, key: string) =>
  graph.nodes.find((node) => node.key === key);

test("nodes are read with only the fields the walk needs", async () => {
  const { jira, calls } = makeClients({ "/rest/api/3/issue/ABC-1": issue("ABC-1") });

  await jira.getIssueGraph("ABC-1", { ...options, depth: 1 });

  const fields = calls[0].url.searchParams.get("fields")?.split(",");
  assert.deepEqual(fields, ["summary", "status", "issuetype", "project", "issuelinks", "parent", "subtasks"]);
});

test("a level with several issues is read with one key search instead of one request each", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2", "ABC-3"]),
    "/rest/api/3/search/jql": () => json({ issues: [body("ABC-2", ["ABC-4"]), body("ABC-3")] })
  });

  const graph = await jira.getIssueGraph("ABC-1", options);

  const batch = searches(calls);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].url.searchParams.get("jql"), 'key in ("ABC-2", "ABC-3")');
  assert.equal(batch[0].url.searchParams.get("maxResults"), "2");
  assert.equal(batch[0].url.searchParams.get("fields"), "summary,status,issuetype,project,issuelinks,parent,subtasks");
  assert.ok(!calls.some((entry) => entry.url.pathname.startsWith("/rest/api/3/issue/ABC-2")));
  assert.ok(graph.edges.some((edge) => edge.from === "ABC-2" && edge.to === "ABC-4"));
});

test("when the key search is rejected the issues are read one by one, and an unreadable one stays in the graph", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2", "ABC-3"]),
    "/rest/api/3/issue/ABC-2": failure(403),
    "/rest/api/3/issue/ABC-3": issue("ABC-3", ["ABC-5"]),
    "/rest/api/3/search/jql": failure(400)
  });

  const graph = await jira.getIssueGraph("ABC-1", options);

  assert.equal(searches(calls).length, 1);
  assert.equal(nodeOf(graph, "ABC-2")?.unavailable, true);
  assert.ok(graph.edges.some((edge) => edge.from === "ABC-3" && edge.to === "ABC-5"));
});

test("keys missing from the key search answer are read on their own", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2", "ABC-3"]),
    "/rest/api/3/issue/ABC-3": issue("ABC-3", ["ABC-6"]),
    "/rest/api/3/search/jql": () => json({ issues: [body("ABC-2")] })
  });

  const graph = await jira.getIssueGraph("ABC-1", options);

  assert.ok(calls.some((entry) => entry.url.pathname === "/rest/api/3/issue/ABC-3"));
  assert.ok(!calls.some((entry) => entry.url.pathname === "/rest/api/3/issue/ABC-2"));
  assert.ok(graph.edges.some((edge) => edge.to === "ABC-6"));
});

test("only a missing or forbidden issue is tolerated; 401, rate limits and network errors fail the call", async () => {
  const routes = (status: () => Response | Promise<Response>) => ({
    "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2"]),
    "/rest/api/3/issue/ABC-2": status
  });

  for (const status of [403, 404]) {
    const { jira } = makeClients(routes(failure(status)));
    assert.equal(nodeOf(await jira.getIssueGraph("ABC-1", options), "ABC-2")?.unavailable, true, String(status));
  }

  const unauthorized = makeClients(routes(failure(401)));
  await assert.rejects(() => unauthorized.jira.getIssueGraph("ABC-1", options), /401/);

  const server = makeClients(routes(failure(500)));
  await assert.rejects(() => server.jira.getIssueGraph("ABC-1", options), /500/);

  const limited = makeClients(
    routes(() => json({}, { status: 429, headers: { "retry-after": "0" } })),
    {}
  );
  await assert.rejects(() => limited.jira.getIssueGraph("ABC-1", options), /429/);

  const offline = makeClients(
    routes(() => {
      throw new TypeError("fetch failed");
    })
  );
  await assert.rejects(() => offline.jira.getIssueGraph("ABC-1", options), /fetch failed/);
});

test("a rejected token or a server error in the key search fails the call instead of falling back", async () => {
  for (const status of [401, 500]) {
    const { jira, calls } = makeClients({
      "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2", "ABC-3"]),
      "/rest/api/3/issue/ABC-2": issue("ABC-2"),
      "/rest/api/3/issue/ABC-3": issue("ABC-3"),
      "/rest/api/3/search/jql": failure(status)
    });

    await assert.rejects(() => jira.getIssueGraph("ABC-1", options), new RegExp(String(status)));
    assert.ok(!calls.some((entry) => entry.url.pathname === "/rest/api/3/issue/ABC-2"));
  }
});

test("children are searched with parent = KEY next to the issue read; a failing child search means no children", async () => {
  const { jira, calls } = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1"),
    "/rest/api/3/search/jql": () => json({ issues: [ref("ABC-7")] })
  });

  const graph = await jira.getIssueGraph("ABC-1", { ...options, depth: 1, children: true });

  assert.deepEqual(
    graph.edges.map((edge) => `${edge.from} ${edge.label} ${edge.to}`),
    ["ABC-1 parent of ABC-7"]
  );
  assert.equal(searches(calls)[0].url.searchParams.get("jql"), 'parent = "ABC-1"');
  assert.equal(searches(calls)[0].url.searchParams.get("fields"), "summary,status,issuetype");

  const broken = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1"),
    "/rest/api/3/search/jql": failure(400)
  });
  const without = await broken.jira.getIssueGraph("ABC-1", { ...options, depth: 1, children: true });
  assert.equal(without.edges.length, 0);
  assert.notEqual(nodeOf(without, "ABC-1")?.unavailable, true);

  const denied = makeClients({
    "/rest/api/3/issue/ABC-1": issue("ABC-1"),
    "/rest/api/3/search/jql": failure(401)
  });
  await assert.rejects(() => denied.jira.getIssueGraph("ABC-1", { ...options, depth: 1, children: true }), /401/);
});

test("the allowlist is unchanged: the root is refused, foreign issues stay out and a moved issue is unreadable", async () => {
  const { jira, calls } = makeClients(
    {
      "/rest/api/3/issue/ABC-1": issue("ABC-1", ["ABC-2", "OTHER-1", "ABC-3"]),
      "/rest/api/3/issue/ABC-2": () => json(body("OTHER-9", ["ABC-8"])),
      "/rest/api/3/issue/ABC-3": issue("ABC-3"),
      // The scoped search never returns issues that are in another project now.
      "/rest/api/3/search/jql": () => json({ issues: [body("ABC-3")] })
    },
    { allowedProjects: ["ABC"] }
  );

  await assert.rejects(() => jira.getIssueGraph("OTHER-1", options), /not allowed by JIRA_ALLOWED_PROJECTS/);
  assert.equal(calls.length, 0);

  const graph = await jira.getIssueGraph("ABC-1", options);

  assert.ok(!graph.nodes.some((node) => node.key === "OTHER-1"));
  assert.equal(nodeOf(graph, "ABC-2")?.unavailable, true);
  assert.ok(!graph.edges.some((edge) => edge.to === "ABC-8"));
  const jql = searches(calls)[0].url.searchParams.get("jql");
  assert.equal(jql, 'project in ("ABC") AND (key in ("ABC-2", "ABC-3"))');
});
