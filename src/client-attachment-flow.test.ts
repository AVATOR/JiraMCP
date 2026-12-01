// The allowed path of a download under JIRA_ALLOWED_PROJECTS, through the real tool: the client only serves an
// attachment that was listed through an allowed issue, and the tool lists the issue first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, connect, json } from "./test-support.js";

test("jira_download_attachment works for an attachment of an allowed issue when projects are restricted", async () => {
  const { client, calls } = await connect(
    {
      "/rest/api/3/issue/ABC-1": () =>
        json({ key: "ABC-1", fields: { attachment: [{ id: "10", filename: "a.txt" }] } }),
      "/rest/api/3/attachment/10": () => json({ id: "10", filename: "a.txt", mimeType: "text/plain", size: 5 }),
      "/rest/api/3/attachment/content/10": () => new Response("hello", { headers: { "content-type": "text/plain" } })
    },
    { allowedProjects: ["ABC"] }
  );

  const { result, text } = await call(client, "jira_download_attachment", {
    attachmentId: "10",
    issueKey: "ABC-1",
    inline: false
  });

  assert.notEqual(result.isError, true, text);
  assert.ok(calls.some((entry) => entry.url.pathname === "/rest/api/3/attachment/content/10"));
});
