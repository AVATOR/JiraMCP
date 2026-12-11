# Jira Read-Only MCP Server

TypeScript MCP server for Jira Cloud with read-only access.

## Capabilities

- Read a Jira issue by key (incl. parent, subtasks, links, components, configured custom fields)
- Search issues by JQL, with `nextPageToken` pagination
- List project issues
- Read comments for an issue (newest first, date filter, truncation of large payloads)
- List and download issue attachments (images are returned inline)
- Find field ids (including `customfield_*`) by name, list projects, find users and the current user
- Issue history (changelog), worklogs, available transitions, remote links, project components and versions
- Statuses, issue types and priorities for JQL, saved filters (list and run), Agile boards, sprints and sprint issues
- Read Confluence pages as Markdown, full-text search them (optionally per space) and list spaces and a space's pages

This server does not expose any methods for creating or updating issues, comments, transitions, or any other Jira entities.

## Environment

Copy `.env.example` to `.env` and fill in your credentials.

Required variables:

- `JIRA_BASE_URL`
- `JIRA_EMAIL`
- `JIRA_API_TOKEN` — or, on macOS, `JIRA_API_TOKEN_KEYCHAIN` instead (see _Keeping the token in the macOS Keychain_)

Or, when you cannot create an API token (an SSO policy, say), sign in with the browser's session cookie
instead of `JIRA_EMAIL` and the token: `JIRA_SESSION_COOKIE`, or on macOS `JIRA_SESSION_COOKIE_KEYCHAIN`, or
on macOS `JIRA_SESSION_COOKIE_FROM=chrome` to read it from Chrome by itself (see _Signing in with the browser
session cookie_). Only one way to sign in may be set.

Optional variables:

- `JIRA_DEFAULT_PROJECT` — project used by `jira_get_project_issues` when no key is given
- `JIRA_CUSTOM_FIELDS` — see below
- `JIRA_ATTACHMENT_DIR` — where downloaded attachments go (default: `<tmp>/jira-attachments`)
- `JIRA_ALLOWED_PROJECTS`, `CONFLUENCE_ALLOWED_SPACES` — comma-separated project / space keys; when set, the server reads nothing else, whatever the token can see (see _Restricting what the agent can read_)
- `JIRA_MAX_RESPONSE_CHARS` — cap on a single Markdown result (default `60000`, `0` disables); longer results are cut with a hint on how to fetch the rest, `raw` output is never cut
- `JIRA_MCP_DEBUG` — `1` logs every Atlassian request (method, path, status, duration, retries) to stderr; credentials are never logged
- `JIRA_ATTACHMENT_ROOTS` — extra directories (separated like `PATH`) an explicit `outputPath` may point into; by default only `JIRA_ATTACHMENT_DIR` is allowed
- `JIRA_ISSUE_CACHE_SECONDS` — how long issue and comment reads are reused (default `30`, `0` disables)
- `MCP_TRANSPORT`, `MCP_HTTP_HOST`, `MCP_HTTP_PORT`, `MCP_HTTP_TOKEN`, `MCP_HTTP_RATE_LIMIT` — Streamable HTTP, see below

### Getting a Jira API token

The server authenticates to Jira Cloud with basic auth: your account email plus
an API token. It never asks for your password, and it cannot use one.

1. Sign in to Atlassian with the account whose Jira access you want the server
   to have, then open
   [id.atlassian.com/manage-profile/security/api-tokens](https://id.atlassian.com/manage-profile/security/api-tokens).
   The same page is reachable from any Atlassian page: avatar → **Manage
   account** → **Security** → **Create and manage API tokens**.
2. Click **Create API token**, give it a label you will recognise later (for
   example `jira-mcp — laptop`), pick an expiry, and confirm.
3. Copy the token immediately — Atlassian shows it only once. If you lose it,
   revoke that token and create a new one.
4. Paste it when `npx jira-mcp-add` asks for the API token (input is hidden), or
   put it into `JIRA_API_TOKEN`.

Notes:

- `JIRA_EMAIL` must be the email of that same Atlassian account, otherwise Jira
  answers `401 Unauthorized`.
- The token inherits your own permissions. To limit what the agent can see, make
  the token on a dedicated Atlassian account with access to just those projects.
  The server is read-only regardless, but the token itself is not.
- `JIRA_BASE_URL` is your site root, for example `https://your-company.atlassian.net`,
  with no `/jira` or `/browse/...` suffix. It must be `https://`: every request carries the
  token or the session cookie, so plain `http://` is refused (only `localhost` is allowed, for tests).
- **Restricting what the agent can read.** The token sees everything its account sees, and a
  prompt injection in one ticket could steer the agent elsewhere. `JIRA_ALLOWED_PROJECTS=ABC,XYZ`
  and `CONFLUENCE_ALLOWED_SPACES=DOCS` make the server itself refuse the rest: issue and page
  reads, JQL/CQL searches (the query is wrapped in a project/space filter), project, board, space
  and attachment lookups. Limits: an issue that was moved to a project outside the list is only
  caught on `jira_get_issue` (its other sub-resources are matched by the key you pass), sprint
  issues from other projects are dropped from the listing, and `jira_download_attachment` needs
  `issueKey` so the attachment can be tied to a project. Users, fields and statuses are not scoped.
- **Keeping the token in the macOS Keychain.** Instead of a plain-text `JIRA_API_TOKEN` in `.env` or
  the client config, the server can read it from the Keychain: set `JIRA_API_TOKEN_KEYCHAIN` to the
  Keychain _service_ name, which must be `jira-mcp:<host of JIRA_BASE_URL>` (the server refuses other
  items, so a config or `.env` from elsewhere cannot make it hand a secret to another site); the _account_ is `JIRA_EMAIL`. `JIRA_API_TOKEN`, when set, wins.
  `npx jira-mcp-add --keychain` (or answering yes when the wizard asks, on macOS) stores the token
  under `jira-mcp:<your-site>.atlassian.net` and writes only that name into the config. By hand:
  `security add-generic-password -s jira-mcp:your-company.atlassian.net -a you@example.com -w`
  (without a value it prompts, so the token stays out of your shell history). The server uses the
  system `security` tool, so the option works on macOS only; every other way of providing the token
  keeps working as before.
- Jira **Data Center / Server** (self-hosted) uses personal access tokens instead
  and is not covered by this setup.
- Revoke a token on the same page the moment it leaks — for instance if it ends
  up pasted into a chat, a commit, or a shared config file.

### Signing in with the browser session cookie

When an API token is not an option, the server can use the session of a browser that is signed in to
Jira (through SSO or otherwise). It sends the `tenant.session.token` cookie instead of Basic auth and
sees exactly what you see in the browser. The cookie lives only as long as that Jira session: with SSO
that is often a day, after which it has to be copied again.

1. Run `npx jira-mcp-add` in a terminal and choose **Browser session cookie** (or pass `--cookie`).
2. In the browser where you are signed in to Jira: DevTools → **Application** (Safari: **Storage**) →
   **Cookies** → `https://your-company.atlassian.net` → copy the value of `tenant.session.token`.
   The bare value, `tenant.session.token=…` or a whole copied `Cookie:` header are all accepted.
3. Paste it (input is hidden). The wizard checks it with Jira and, on macOS, stores it in the Keychain
   under `jira-mcp-session:<your-site>` (account `session-cookie`), apart from any API token.

When the session ends, sign in to Jira in the browser again, copy the fresh cookie and run
`npx jira-mcp-add --refresh-cookie`. It replaces the Keychain item, and a running server picks it up on
its next request, so the MCP client needs no restart. (A cookie written into the config as
`JIRA_SESSION_COOKIE` cannot be refreshed that way: re-run the wizard and restart the client.)

#### Reading the cookie from Chrome automatically (opt-in, macOS)

Instead of pasting, the server can read the cookie from Chrome itself whenever it needs a fresh one. You still
sign in to Jira in Chrome (once a day with SSO), but nothing has to be copied. The wizard offers it as
**Read it from Chrome automatically** (or pass `--chrome`); it writes `JIRA_SESSION_COOKIE_FROM=chrome`, or
`chrome:Profile 1` for another Chrome profile.

- The server reads a copy of Chrome's cookie database with the system `sqlite3`, takes only
  `tenant.session.token` of your Jira host, and decrypts it with Chrome's key from the Keychain item
  "Chrome Safe Storage". macOS asks to allow that: choose **Allow**. The key is kept in memory, so it asks once
  per server start (about once per MCP client session).
- That key decrypts **all** Chrome cookies, not only Jira's, which is why this mode is opt-in and pasting stays
  the default. The server reads the key only when `JIRA_SESSION_COOKIE_FROM` names Chrome and never stores it
  or the cookie anywhere.
- **Avoid "Always Allow".** The program macOS asks about is the system `security` tool, not this server, so
  "Always Allow" lets any program on the Mac read the key silently and decrypt every Chrome cookie. If you chose
  it, undo it in Keychain Access → "Chrome Safe Storage" → Access Control → remove `security`.
- The cookie is read when the server first needs it (so it can start before you sign in) and again whenever
  Jira stops accepting it. When Chrome holds no session, the error says to sign in to Jira in Chrome.
- Google Chrome only; Safari, Firefox and other Chromium browsers are not read.

Before its first request, and every 10 minutes after, the server asks Jira who is signed in, so an
expired session fails with a message saying what to do instead of returning what an anonymous visitor
would see. Treat the cookie like a password: it is your whole browser session, not a scoped token.
Signing out of Jira in the browser ends it.

### Custom fields

Custom field ids differ between Jira projects, so they are configured per MCP
connection rather than hardcoded. `JIRA_CUSTOM_FIELDS` takes a comma-separated
list of `customfield_<id>:<alias>` pairs. The alias is optional; without it the
raw field id is used.

```
JIRA_CUSTOM_FIELDS=customfield_10145:requirements,customfield_10170:discoveryQuestions
```

Listed fields are requested by `jira_get_issue` and exposed under their alias in
both `fields` and `renderedFields` (the latter holds the HTML rendering, which is
usually the readable one). The raw ids stay in the response as well.

To discover the ids available on a Jira instance, ask the agent to call
`jira_list_fields` with a name filter (e.g. `query: "requirements"`).

If the variable is unset, no custom fields are requested and only the base issue
fields are returned.

## Install

Requires Node.js 20+; Node 24 LTS is recommended. In a checkout the version is
pinned for both [nvm](https://github.com/nvm-sh/nvm) (`.nvmrc`) and
[Volta](https://volta.sh) (`volta` in `package.json`): run `nvm use` in the project
directory, or let Volta switch automatically.

```bash
npm install -D jira-readonly-mcp
npx jira-mcp-add
```

`jira-mcp-add` is an interactive setup wizard. It:

- asks for the Jira base URL, account email and API token (hidden input);
- verifies the credentials against `/rest/api/3/myself` and reports whether
  Confluence is reachable with the same token;
- offers the project keys the account can see, for `JIRA_DEFAULT_PROJECT`;
- resolves custom fields by display name to their `customfield_*` ids;
- creates the attachment download directory;
- when run from a checkout, offers to launch the server from that local build
  (absolute `node` path plus `cwd`) instead of `npx`;
- loops, so several Jira sites can be added in one run.

It then writes the server entry into one of:

- `.mcp.json` (Claude Code, this project)
- `.cursor/mcp.json` (Cursor)
- `.vscode/mcp.json` (VS Code / Copilot)
- `~/.claude.json` (Claude Code, all projects)

Existing entries in those files are preserved, and the wizard offers to add the
written file to `.gitignore`, since it holds the API token in plain text (unless the token went
to the Keychain). Your own `package.json` is never touched.

`npx jira-mcp-add --print` runs the same questions but prints the JSON instead
of writing it, for pasting into a config by hand.
`--stdin` reads one answer per line from piped input instead of a terminal, for scripted setup.
`--keychain` stores the token in the macOS Keychain instead of the config file (the wizard asks
about it on its own when it runs in a macOS terminal).
`--cookie` signs in with the browser session cookie instead of an API token (in a terminal the wizard
asks which one), `--chrome` has the server read it from Chrome by itself, and `--refresh-cookie` replaces an
expired pasted cookie in the Keychain.

`npx jira-mcp-add --list` shows every Jira entry found in the client config files and asks Jira
whether its token or session cookie still works (the token itself is never printed; the exit code is 1 when one was
rejected). `npx jira-mcp-add --remove [name]` deletes an entry after confirmation, without touching
the rest of the file; for a Keychain entry it also offers to delete the Keychain item.

## Run

The MCP client starts the server itself, using the generated configuration. To
run it manually:

```bash
npx jira-mcp
```

Started this way the server reads `JIRA_*` from the environment and from a `.env`
file in the current directory, so each project can keep its own Jira settings. Only
when the current directory has no `.env`, the one next to the server code (the
project root of a checkout) is used instead; the two files are never mixed.
Variables set by the client (its `env` config) take precedence over the file.

### Streamable HTTP (one server for a team)

By default the client starts the server over stdio. To run one shared server instead:

```bash
MCP_TRANSPORT=http MCP_HTTP_TOKEN=choose-a-long-random-string npx jira-mcp
# listening on http://127.0.0.1:3000/mcp
```

Clients then connect to `http://<host>:3000/mcp` and send `Authorization: Bearer <token>`.

- `MCP_HTTP_HOST` (default `127.0.0.1`) and `MCP_HTTP_PORT` (default `3000`) set the address.
  Listening beyond loopback requires `MCP_HTTP_TOKEN`; the server refuses to start otherwise,
  because every caller reads Jira with the configured account.
- Stateless: `POST /mcp` only (GET answers 405). `GET /healthz` answers `ok` and `GET /health` answers
  `{status, version, uptimeSeconds}`, both without a token, for health checks. Put it behind
  TLS (a reverse proxy) when it leaves your machine; the token travels in a header.
- The attachment download tools are not registered in this mode, since they would write to the
  server's disk. `jira_list_attachments` and `confluence_list_attachments` still work.
- The reference and issue caches are shared by all callers.
- `MCP_HTTP_RATE_LIMIT` caps requests per minute from one client address (default `120`, `0`
  disables). Excess requests get `429` with `Retry-After`. All callers use one Atlassian quota,
  so one runaway agent cannot starve the rest. Behind a reverse proxy every request shares the
  proxy's address, so the limit then applies to the whole team.
- `GET /metrics` serves counters in the Prometheus text format (needs the token when one is set):
  `jira_mcp_http_requests_total{status}`, `jira_mcp_rate_limited_total`,
  `jira_mcp_atlassian_requests_total{status}` (retries included, `error` when there was no answer),
  `jira_mcp_atlassian_retries_total`, `jira_mcp_atlassian_request_seconds_total`, uptime and version.

For local development from a checkout:

```bash
npm install
npm run build
npm run dev      # run the server from source
npm run setup    # run the setup wizard from source
```

## MCP Tools

- `jira_get_issue`
- `jira_get_issue_context`
- `jira_search_issues`
- `jira_get_project_issues`
- `jira_get_comments`
- `jira_list_attachments`
- `jira_download_attachment`
- `jira_list_fields`
- `jira_list_projects`
- `jira_get_current_user`
- `jira_find_users`
- `jira_get_changelog`
- `jira_get_worklogs`
- `jira_list_transitions`
- `jira_list_metadata`
- `jira_get_project`
- `jira_list_filters`
- `jira_run_filter`
- `jira_get_issue_links`
- `jira_get_remote_links`
- `jira_list_boards`
- `jira_list_sprints`
- `jira_get_sprint_issues`
- `confluence_get_page`
- `confluence_get_page_diff`
- `confluence_get_space_tree`
- `confluence_get_page_issues`
- `confluence_find_pages_for_issue`
- `confluence_get_page_children`
- `confluence_get_page_comments`
- `confluence_list_attachments`
- `confluence_download_attachment`
- `confluence_get_page_versions`
- `confluence_search_pages`
- `confluence_get_space_pages`
- `confluence_list_spaces`

## MCP Resources and Prompts

Resources let a client attach an issue or page as context without a tool call:

- `jira://issue/{key}` — an issue as Markdown, e.g. `jira://issue/ABC-123`
- `confluence://page/{id}` — a page as Markdown, e.g. `confluence://page/123456`

A body is served in parts of at most 40,000 characters, cut at a line. Every part but the last ends
with the URI of the next one, e.g. `jira://issue/ABC-123/offset/39871` or
`confluence://page/123456/offset/39871`; the issue resource holds the fields and description, and the
comments come from `jira_get_comments`.

Prompts are ready-made instructions that name the tools to call:

- `summarize_issue` (`issueKey`) — state, decisions, open questions and next steps
- `release_notes` (`jql`, optional `audience`) — release notes grouped by issue type
- `summarize_page` (`pageId`) — key points and action items of a Confluence page

## Structured output

Every tool declares an `outputSchema` and returns `structuredContent` next to the Markdown text:
the same compact fields the Markdown shows, as JSON, so clients can use the data without parsing
tables. `raw: true` only changes the text part to the unprocessed Jira JSON.
`jira_search_issues` also accepts `includeTotal` for an approximate total.

## Security model

- The server uses Jira/Confluence REST API GET endpoints (plus one read-only POST,
  `search/approximate-count`, behind an allowlist); every request goes through
  a single HTTP client (30 s per attempt, 45 s in total; retries on HTTP 429/502/503/504 honouring `Retry-After`, but never waiting past the 45 s).
- No MCP tools for mutations are registered; every tool is annotated `readOnlyHint`.
- Jira/Confluence text is untrusted: Markdown results end with a note saying so, `structuredContent`
  carries `untrusted: true`, and the server instructions tell the client not to follow instructions found in it.
- Issue and comment reads are cached for 30 s (`JIRA_ISSUE_CACHE_SECONDS`), so a repeated read can
  be that stale.
- The only local side effect is `jira_download_attachment` writing a file (off in HTTP mode). An explicit
  `outputPath` never overwrites an existing file and must stay inside `JIRA_ATTACHMENT_DIR` or a
  directory from `JIRA_ATTACHMENT_ROOTS` (symlinks are resolved), since attachment content is untrusted.
  Downloads above 100 MB are refused.

## Releasing

1. Bump `version` in `package.json` (and `package-lock.json`) in a PR and merge it.
2. Tag the merge commit and push the tag: `git tag v0.3.0 && git push origin v0.3.0`.
3. The `Release` workflow checks the tag against `package.json`, runs lint and tests, publishes to
   npm with provenance and creates a GitHub release with generated notes. It needs an
   `NPM_TOKEN` repository secret (an npm automation token with publish rights).
