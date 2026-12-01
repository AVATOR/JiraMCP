// jira_get_issue_context: request ordering, failure handling and the page excerpt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clip } from "./compact/index.js";
import { storageToMarkdown } from "./storage.js";
import { pageExcerpt } from "./tools/context.js";
import { BASE_URL, call, connect, json } from "./test-support.js";

const link = (id: string) => ({
  type: "paragraph",
  content: [{ type: "inlineCard", attrs: { url: `${BASE_URL}/wiki/spaces/ENG/pages/${id}/Doc` } }]
});

// Routes that answer after a short delay and record how many requests of a group were open at once.
function slowRoutes() {
  const open = { jira: 0, wiki: 0 };
  const peak = { jira: 0, wiki: 0 };
  const slow =
    (group: "jira" | "wiki", body: unknown, status = 200) =>
    async () => {
      open[group] += 1;
      peak[group] = Math.max(peak[group], open[group]);
      await new Promise((resolve) => setTimeout(resolve, 15));
      open[group] -= 1;
      return json(body, { status });
    };

  const page = (id: string) =>
    slow("wiki", { id, title: `Page ${id}`, body: { storage: { value: `<p>Text ${id}</p>` } }, _links: {} });
  const routes = {
    "/rest/api/3/issue/ABC-1": slow("jira", {
      key: "ABC-1",
      fields: { summary: "Slow", description: { type: "doc", version: 1, content: [link("1"), link("2"), link("3")] } }
    }),
    "/rest/api/3/issue/ABC-1/comment": slow("jira", { total: 0, comments: [] }),
    "/rest/api/3/issue/ABC-1/changelog": slow("jira", { isLast: true, values: [] }),
    "/rest/api/3/issue/ABC-1/remotelink": slow("jira", []),
    "/wiki/api/v2/pages/1": page("1"),
    "/wiki/api/v2/pages/2": page("2"),
    "/wiki/api/v2/pages/3": slow("wiki", { message: "gone" }, 404)
  };

  return { routes, peak };
}

test("jira_get_issue_context requests the issue and its sections together, then the pages together", async () => {
  const { routes, peak } = slowRoutes();
  const { client, calls } = await connect(routes);

  const { result, text } = await call(client, "jira_get_issue_context", { issueKey: "ABC-1" });

  assert.notEqual(result.isError, true);
  assert.equal(peak.jira, 4);
  assert.equal(peak.wiki, 3);
  // Every Jira request starts before the first page request, which needs the issue and the links.
  const firstPage = calls.findIndex((entry) => entry.url.pathname.startsWith("/wiki/"));
  assert.equal(firstPage, 4);
  assert.match(text, /### Page 1 \(1\)[\s\S]*Text 1/);
  assert.match(text, /### Page 2 \(2\)[\s\S]*Text 2/);
  assert.match(text, /## Notes\n\n- Page 3 unavailable/);
  assert.deepEqual(
    result.structuredContent.pages.map((page: { id: string }) => page.id),
    ["1", "2"]
  );
});

test("a failure of a section only adds a note, a failure of the issue fails the whole call", async () => {
  const { client } = await connect({
    "/rest/api/3/issue/ABC-1": () => json({ key: "ABC-1", fields: { summary: "Fine" } }),
    "/rest/api/3/issue/ABC-1/comment": () => json({ message: "boom" }, { status: 500 }),
    "/rest/api/3/issue/ABC-1/changelog": () => json({ isLast: true, values: [] }),
    "/rest/api/3/issue/ABC-1/remotelink": () => json({ message: "denied" }, { status: 403 }),
    "/rest/api/3/issue/ABC-2/comment": () => json({ total: 0, comments: [] })
  });

  const partial = await call(client, "jira_get_issue_context", { issueKey: "ABC-1" });
  assert.notEqual(partial.result.isError, true);
  assert.match(partial.text, /- Comments unavailable: [\s\S]*\n- Remote links unavailable: /);

  const missing = await call(client, "jira_get_issue_context", { issueKey: "ABC-2" });
  assert.equal(missing.result.isError, true);
  assert.doesNotMatch(missing.text, /## Comments/);
});

test("an issue that moved to a forbidden project is refused although its sections were already requested", async () => {
  const { client } = await connect(
    {
      "/rest/api/3/issue/ABC-2": () => json({ key: "SECRET-9", fields: { summary: "Moved" } }),
      "/rest/api/3/issue/ABC-2/comment": () =>
        json({ total: 1, comments: [{ id: "1", body: "classified", created: "2026-10-01T10:00:00.000+0000" }] }),
      "/rest/api/3/issue/ABC-2/changelog": () => json({ isLast: true, values: [] }),
      "/rest/api/3/issue/ABC-2/remotelink": () => json([])
    },
    { allowedProjects: ["ABC"] }
  );

  const { result, text } = await call(client, "jira_get_issue_context", { issueKey: "ABC-2" });

  assert.equal(result.isError, true);
  assert.match(text, /not allowed by JIRA_ALLOWED_PROJECTS/);
  assert.doesNotMatch(text, /classified|Moved/);
});

test("pageExcerpt converts only the start of a very large page and matches the whole conversion", () => {
  const filler = "<p>Some paragraph of text that is repeated to make the page large.</p>".repeat(2000);
  const table = "<table><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>b</td></tr></tbody></table>";
  const value = `<h1>Title</h1>${table}${filler}`;
  assert.ok(value.length > 100_000);

  const excerpt = pageExcerpt({ value });

  assert.equal(excerpt, clip(storageToMarkdown(value), 700));
  assert.match(excerpt, /^# Title\n\n\| Name \| Value \|/);
});

test("pageExcerpt falls back to the whole body when the start gives too little text", () => {
  const macros = `<ac:structured-macro ac:name="toc" ac:schema-version="1">${"<ac:parameter ac:name='x'>y</ac:parameter>".repeat(1500)}</ac:structured-macro>`;
  const value = `${macros}<p>The real content comes late.</p>`;
  assert.ok(value.length > 40_000);

  assert.match(pageExcerpt({ value }), /The real content comes late\./);
  assert.equal(pageExcerpt(undefined), "");
});
