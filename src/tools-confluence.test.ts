// End-to-end tests of the Confluence tools through an in-memory MCP client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BASE_URL, call, connect, json } from "./test-support.js";

test("confluence_get_page converts storage format to Markdown", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/123": () =>
      json({
        id: "123",
        title: "Runbook",
        version: { number: 4, createdAt: "2026-01-01T10:00:00" },
        body: { storage: { value: "<h1>Steps</h1><p>Do <strong>this</strong></p>" } },
        _links: { webui: "/spaces/MS/pages/123" }
      })
  });

  const { text } = await call(client, "confluence_get_page", { pageId: "123" });

  assert.match(text, /^# Runbook/);
  assert.match(text, /- \*\*Url:\*\* https:\/\/example.atlassian.net\/wiki\/spaces\/MS\/pages\/123/);
  assert.match(text, /# Steps\n\nDo \*\*this\*\*/);
  assert.equal(calls[0].url.searchParams.get("body-format"), "storage");
});

test("confluence_search_pages builds a full-text CQL query", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () => json({ totalSize: 0, results: [] })
  });

  const { text } = await call(client, "confluence_search_pages", { query: 'release "notes"' });

  assert.match(text, /^0 of 0 pages/);
  const params = calls[0].url.searchParams;
  assert.equal(params.get("cql"), 'type = page AND text ~ "release \\"notes\\"" ORDER BY lastmodified DESC');
  assert.equal(params.get("limit"), "25");
});

test("confluence_search_pages can restrict to a space and to titles", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () => json({ totalSize: 0, results: [] })
  });

  await call(client, "confluence_search_pages", { query: "plan", spaceKey: "MS", titleOnly: true });

  assert.equal(
    calls[0].url.searchParams.get("cql"),
    'type = page AND title ~ "plan" AND space = "MS" ORDER BY lastmodified DESC'
  );
});

test("confluence_get_space_pages resolves the space key to its id", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "77", key: "MS" }] }),
    "/wiki/api/v2/spaces/77/pages": () => json({ results: [{ id: "1", title: "Home" }] })
  });

  const { text } = await call(client, "confluence_get_space_pages", { spaceKey: "MS", cursor: "c1" });

  assert.match(text, /^MS — 1 pages/);
  assert.equal(calls[0].url.searchParams.get("keys"), "MS");
  assert.equal(calls[1].url.searchParams.get("cursor"), "c1");
  assert.equal(calls[1].url.searchParams.get("limit"), "50");
});

test("confluence_get_space_pages reports an unknown space", async () => {
  const { client } = await connect({ "/wiki/api/v2/spaces": () => json({ results: [] }) });
  const { result, text } = await call(client, "confluence_get_space_pages", { spaceKey: "NOPE" });

  assert.equal(result.isError, true);
  assert.match(text, /Confluence space not found: NOPE/);
});

test("confluence_list_spaces follows cursors and filters", async () => {
  const { client } = await connect({
    "/wiki/api/v2/spaces": (url) =>
      url.searchParams.get("cursor")
        ? json({ results: [{ id: "2", key: "~me", name: "My space", type: "personal", status: "current" }] })
        : json({
            results: [{ id: "1", key: "MS", name: "Main", type: "global", status: "current" }],
            _links: { next: "/wiki/api/v2/spaces?cursor=c2&limit=250" }
          })
  });

  const all = await call(client, "confluence_list_spaces", {});
  assert.match(all.text, /^2 spaces/);

  const personal = await call(client, "confluence_list_spaces", { type: "personal" });
  assert.match(personal.text, /^1 spaces/);
  assert.match(personal.text, /~me/);
  assert.doesNotMatch(personal.text, /Main/);
});

test("confluence_search_pages escapes CQL operator characters", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () => json({ totalSize: 0, results: [] })
  });

  await call(client, "confluence_search_pages", { query: "C++ (v2)? a-b" });

  assert.equal(
    calls[0].url.searchParams.get("cql"),
    'type = page AND text ~ "C\\\\+\\\\+ \\\\(v2\\\\)\\\\? a\\\\-b" ORDER BY lastmodified DESC'
  );
});

test("confluence_search_pages passes the cursor through and shows the next one", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () =>
      json({ totalSize: 40, results: [], _links: { next: "/rest/api/search?cql=x&limit=1&cursor=abc%3D&start=1" } })
  });

  const { text } = await call(client, "confluence_search_pages", { query: "plan", cursor: "prev" });

  assert.equal(calls[0].url.searchParams.get("cursor"), "prev");
  assert.match(text, /cursor: abc=/);
});

test("confluence_get_page shows labels and the page path", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/123": () =>
      json({ id: "123", title: "Runbook", labels: { results: [{ name: "ops" }, { name: "oncall" }] }, body: {} }),
    "/wiki/api/v2/pages/123/ancestors": () =>
      json({
        results: [
          { id: "1", title: "Home" },
          { id: "2", title: "Teams" }
        ]
      })
  });

  const { text } = await call(client, "confluence_get_page", { pageId: "123" });

  assert.match(text, /- \*\*Path:\*\* Home \(1\) › Teams \(2\)/);
  assert.match(text, /- \*\*Labels:\*\* ops, oncall/);
  assert.equal(calls[0].url.searchParams.get("include-labels"), "true");
});

test("confluence_get_page accepts a URL and a title with spaceKey", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/555": () => json({ id: "555", title: "From URL" }),
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "88", key: "MS" }] }),
    "/wiki/api/v2/pages": () => json({ results: [{ id: "555", title: "From title" }] })
  });

  const byUrl = await call(client, "confluence_get_page", {
    pageId: `${BASE_URL}/wiki/spaces/MS/pages/555/Some+Title`
  });
  assert.match(byUrl.text, /^# From URL/);

  const byTitle = await call(client, "confluence_get_page", { pageId: "Release notes", spaceKey: "MS" });
  assert.match(byTitle.text, /^# From URL/);
  const lookup = calls.find((entry) => entry.url.pathname === "/wiki/api/v2/pages");
  assert.equal(lookup?.url.searchParams.get("title"), "Release notes");
  assert.equal(lookup?.url.searchParams.get("space-id"), "88");
});

test("confluence_get_page reports ambiguous and unknown titles", async () => {
  const ambiguous = await connect({
    "/wiki/api/v2/pages": () => json({ results: [{ id: "1" }, { id: "2" }] })
  });
  const first = await call(ambiguous.client, "confluence_get_page", { pageId: "Dup" });
  assert.equal(first.result.isError, true);
  assert.match(first.text, /Several pages are titled "Dup"/);

  await ambiguous.client.close();
  const missing = await connect({ "/wiki/api/v2/pages": () => json({ results: [] }) });
  const second = await call(missing.client, "confluence_get_page", { pageId: "Nope" });
  assert.match(second.text, /No Confluence page titled "Nope"/);
});

test("confluence_get_page_children lists children with a cursor", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/10/children": () =>
      json({ results: [{ id: "11", title: "Child A" }], _links: { next: "/wiki/api/v2/pages/10/children?cursor=c2" } })
  });

  const { text } = await call(client, "confluence_get_page_children", { pageId: "10", limit: 5, cursor: "c1" });

  assert.match(text, /1 child pages/);
  assert.match(text, /\| 11 \| Child A \|/);
  assert.match(text, /cursor: c2/);
  assert.equal(calls[0].url.searchParams.get("cursor"), "c1");
  assert.equal(calls[0].url.searchParams.get("limit"), "5");
});

test("confluence_get_page_comments renders footer and inline comments", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/10/footer-comments": () =>
      json({
        results: [
          {
            id: "c1",
            version: { createdAt: "2026-09-01T10:00:00.000Z", authorId: "u1" },
            body: { storage: { value: "<p>Looks <strong>good</strong></p>" } }
          }
        ]
      }),
    "/wiki/api/v2/pages/10/inline-comments": () =>
      json({
        results: [{ id: "c2", resolutionStatus: "resolved", body: { storage: { value: "<p>Typo</p>" } } }]
      })
  });

  const footer = await call(client, "confluence_get_page_comments", { pageId: "10" });
  assert.match(footer.text, /1 footer comments/);
  assert.match(footer.text, /Looks \*\*good\*\*/);
  assert.equal(calls[0].url.searchParams.get("body-format"), "storage");

  const inline = await call(client, "confluence_get_page_comments", { pageId: "10", kind: "inline" });
  assert.match(inline.text, /1 inline comments/);
  assert.match(inline.text, /resolved/);
});

test("confluence_list_attachments and confluence_get_page_versions render tables", async () => {
  const { client } = await connect({
    "/wiki/api/v2/pages/10/attachments": () =>
      json({
        results: [
          {
            id: "att1",
            title: "diagram.png",
            mediaType: "image/png",
            fileSize: 2048,
            createdAt: "2026-09-01T10:00:00Z"
          }
        ]
      }),
    "/wiki/api/v2/pages/10/versions": () =>
      json({
        results: [
          { number: 3, createdAt: "2026-09-03T10:00:00Z", authorId: "u1", message: "fix typo", minorEdit: true },
          { number: 2, createdAt: "2026-09-02T10:00:00Z", authorId: "u2" }
        ]
      })
  });

  const attachments = await call(client, "confluence_list_attachments", { pageId: "10" });
  assert.match(attachments.text, /\| att1 \| diagram.png \| image\/png \| 2.0 KB \|/);

  const versions = await call(client, "confluence_get_page_versions", { pageId: "10" });
  assert.match(versions.text, /2 versions \(newest first\)/);
  assert.match(versions.text, /\| 3 \| 2026-09-03 10:00 \| u1 \| \(minor\) fix typo \|/);
});

test("confluence_download_attachment saves the file via its download link", async () => {
  const bytes = Buffer.from("hello");
  const { client, calls } = await connect({
    "/wiki/api/v2/attachments/att1": () =>
      json({
        id: "att1",
        title: "notes.txt",
        mediaType: "text/plain",
        fileSize: 5,
        downloadLink: "/download/attachments/10/notes.txt?version=1"
      }),
    "/wiki/download/attachments/10/notes.txt": () => new Response(bytes, { headers: { "content-type": "text/plain" } })
  });

  const { text } = await call(client, "confluence_download_attachment", { attachmentId: "att1" });

  assert.match(text, /Saved notes.txt \(text\/plain, 5 bytes\)/);
  const savedPath = text.match(/to (.+)$/m)?.[1] ?? "";
  assert.equal(await readFile(savedPath, "utf8"), "hello");
  assert.equal(calls.at(-1)?.url.searchParams.get("version"), "1");
});

test("confluence_download_attachment refuses oversized files before downloading", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/attachments/big": () =>
      json({
        id: "big",
        title: "big.bin",
        fileSize: 200 * 1024 * 1024,
        downloadLink: "/download/attachments/10/big.bin"
      })
  });

  const { result, text } = await call(client, "confluence_download_attachment", { attachmentId: "big" });

  assert.equal(result.isError, true);
  assert.match(text, /above the 104857600-byte limit/);
  assert.equal(calls.length, 1);
});

test("confluence_search_pages filters by labels and contributor and needs something to search for", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () => json({ totalSize: 0, results: [] })
  });

  await call(client, "confluence_search_pages", { labels: ["adr", "approved"], contributor: "acc-1", spaceKey: "ENG" });

  const cql = calls[0].url.searchParams.get("cql");
  assert.equal(
    cql,
    'type = page AND label = "adr" AND label = "approved" AND contributor = "acc-1" AND space = "ENG" ORDER BY lastmodified DESC'
  );

  const empty = await call(client, "confluence_search_pages", {});
  assert.equal(empty.result.isError, true);
  assert.match(empty.text, /query, labels or a contributor/);
});

test("confluence_get_space_tree builds the hierarchy from parent ids, limited by depth", async () => {
  const pages = [
    { id: "1", title: "Home" },
    { id: "2", title: "Guides", parentId: "1" },
    { id: "3", title: "Setup", parentId: "2" },
    { id: "4", title: "Advanced", parentId: "3" },
    { id: "5", title: "Orphan", parentId: "999" }
  ];
  const { client } = await connect({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": () => json({ results: pages })
  });

  const { text, result } = await call(client, "confluence_get_space_tree", { spaceKey: "ENG", depth: 3 });

  assert.match(text, /ENG — 4 pages in the tree/);
  assert.match(text, /- Home \(1\)\n {2}- Guides \(2\)\n {4}- Setup \(3\)/);
  assert.match(text, /- Orphan \(5\)/);
  assert.match(text, /1 deeper pages are hidden/);
  assert.doesNotMatch(text, /Advanced/);
  assert.equal(result.structuredContent.hidden, 1);
});

test("confluence_get_space_tree follows cursors up to maxPages", async () => {
  const { client, calls } = await connect({
    "/wiki/api/v2/spaces": () => json({ results: [{ id: "10", key: "ENG" }] }),
    "/wiki/api/v2/spaces/10/pages": (url) =>
      url.searchParams.get("cursor")
        ? json({ results: [{ id: "3", title: "C" }] })
        : json({
            results: [
              { id: "1", title: "A" },
              { id: "2", title: "B" }
            ],
            _links: { next: "/wiki/api/v2/spaces/10/pages?cursor=next1" }
          })
  });

  const all = await call(client, "confluence_get_space_tree", { spaceKey: "ENG" });
  assert.match(all.text, /3 pages in the tree/);
  assert.equal(calls.filter((entry) => entry.url.pathname === "/wiki/api/v2/spaces/10/pages").length, 2);

  const cut = await call(client, "confluence_get_space_tree", { spaceKey: "ENG", maxPages: 2 });
  assert.match(cut.text, /more pages than maxPages/);
});

test("confluence_get_page_diff compares the latest version with the previous one", async () => {
  const body = (text: string) => ({ storage: { value: text } });
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/42": (url) => {
      const version = url.searchParams.get("version");
      return json(
        version === "2"
          ? {
              id: "42",
              title: "Plan",
              spaceId: "1",
              version: { number: 2 },
              body: body("<p>one</p><p>two</p><p>four</p>")
            }
          : {
              id: "42",
              title: "Plan",
              spaceId: "1",
              version: { number: 3, createdAt: "2026-10-05T10:00:00Z", authorId: "acc-9", message: "Fix typo" },
              body: body("<p>one</p><p>three</p><p>four</p><p>five</p>")
            }
      );
    }
  });

  const { text, result } = await call(client, "confluence_get_page_diff", { pageId: "42" });

  assert.match(text, /Plan \(42\): v2 → v3 \(2026-10-05, acc-9\) — \+3 −1 lines/);
  assert.match(text, /Change message: Fix typo/);
  assert.match(text, /^-two$/m);
  assert.match(text, /^\+three$/m);
  assert.match(text, /^\+five$/m);
  assert.equal(result.structuredContent.added, 3);
  assert.equal(calls.filter((entry) => entry.url.searchParams.get("version") === "2").length, 1);

  const bad = await call(client, "confluence_get_page_diff", { pageId: "42", fromVersion: 3, toVersion: 3 });
  assert.equal(bad.result.isError, true);
});
test("confluence_find_pages_for_issue searches the issue key as a phrase and validates it", async () => {
  const { client, calls } = await connect({
    "/wiki/rest/api/search": () =>
      json({ totalSize: 1, results: [{ content: { id: "5", title: "Spec" }, lastModified: "2026-10-01T00:00:00Z" }] })
  });

  const { text } = await call(client, "confluence_find_pages_for_issue", { issueKey: "abc-12", spaceKey: "ENG" });

  assert.match(text, /1 of 1 pages/);
  assert.match(text, /Spec/);
  const cql = calls[0].url.searchParams.get("cql") ?? "";
  assert.match(cql, /ABC/);
  assert.match(cql, /space = "ENG"/);

  const bad = await call(client, "confluence_find_pages_for_issue", { issueKey: "not a key" });
  assert.equal(bad.result.isError, true);
});

test("confluence_get_page_issues lists the issues of macros, links and text, ignoring look-alikes", async () => {
  const storage =
    '<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">XYZ-7</ac:parameter></ac:structured-macro>' +
    '<p>See ABC-1 and UTF-8 and <a href="https://example.atlassian.net/browse/ABC-2">two</a> and ABC-1 again, ABC-404.</p>';
  const { client, calls } = await connect({
    "/wiki/api/v2/pages/42": () =>
      json({ id: "42", title: "Release", spaceId: "1", body: { storage: { value: storage } } }),
    "/rest/api/3/project/search": () => json({ isLast: true, values: [{ key: "ABC" }, { key: "XYZ" }] }),
    "/rest/api/3/search/jql": () =>
      json({
        issues: [
          { key: "ABC-1", fields: { summary: "One", status: { name: "Done" } } },
          { key: "XYZ-7", fields: { summary: "Seven", status: { name: "To Do" } } },
          { key: "ABC-2", fields: { summary: "Two", status: { name: "Open" } } }
        ]
      })
  });

  const { text, result } = await call(client, "confluence_get_page_issues", { pageId: "42" });

  assert.match(text, /Release \(42\) — 4 Jira issues referenced/);
  assert.match(text, /\| XYZ-7 \| Seven \| To Do \|/);
  assert.match(text, /Not found or not readable: ABC-404/);
  assert.doesNotMatch(text, /UTF-8/);
  const jql = calls.find((entry) => entry.url.pathname === "/rest/api/3/search/jql")?.url.searchParams.get("jql");
  assert.equal(jql, 'key in ("XYZ-7", "ABC-1", "ABC-2", "ABC-404")');
  assert.equal(result.structuredContent.issues.length, 3);
});

test("structuredContent of a huge page is cut like the Markdown, but not in raw mode", async () => {
  const paragraphs = Array.from({ length: 6000 }, (_, i) => `<p>Paragraph number ${i} with some filler text.</p>`);
  const { client } = await connect({
    "/wiki/api/v2/pages/123": () =>
      json({ id: "123", title: "Huge", body: { storage: { value: paragraphs.join("") } }, _links: {} })
  });

  const markdown = await call(client, "confluence_get_page", { pageId: "123" });
  const { body } = markdown.result.structuredContent;
  assert.match(markdown.text, /\[Truncated: showing \d+ of \d+ characters/);
  assert.match(body, /\[Truncated: showing \d+ of \d+ characters\.\]$/);
  assert.ok(body.length < 61_000, `body has ${body.length} characters`);
  assert.ok(JSON.stringify(markdown.result.structuredContent).length < 66_000);

  const raw = await call(client, "confluence_get_page", { pageId: "123", raw: true });
  assert.ok(raw.result.structuredContent.body.length > 200_000);
  assert.doesNotMatch(raw.result.structuredContent.body, /\[Truncated/);
});

test("loadPageIssues and formatPageIssues work on plain clients and quote the looked-up keys", async () => {
  const { loadPageIssues, formatPageIssues } = await import("./tools/links.js");
  const jqls: string[] = [];
  const jira = {
    getProjects: () => Promise.resolve([{ key: "ABC" }]),
    searchIssues: ({ jql }: { jql: string }) => {
      jqls.push(jql);
      return Promise.resolve({ issues: [{ key: "ABC-1", fields: { summary: "One", status: { name: "Done" } } }] });
    }
  };
  const confluence = {
    getPage: () => Promise.resolve({ id: "7", title: "Notes", body: { storage: { value: "<p>ABC-1 and ABC-2</p>" } } })
  };

  const { data, found } = await loadPageIssues(jira as never, confluence as never, "7");

  assert.deepEqual(jqls, ['key in ("ABC-1", "ABC-2")']);
  assert.equal(found, 2);
  assert.deepEqual(data.unresolved, ["ABC-2"]);
  assert.equal(
    formatPageIssues(data, found),
    [
      "Notes (7) — 2 Jira issues referenced",
      "",
      "| Key | Summary | Status |",
      "|---|---|---|",
      "| ABC-1 | One | Done |",
      "",
      "Not found or not readable: ABC-2"
    ].join("\n")
  );
});
