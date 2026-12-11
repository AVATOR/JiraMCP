# Changelog

## Unreleased

### Added

- Sign-in with the browser session cookie (`tenant.session.token`) for sites where an API token cannot be created,
  such as under an SSO policy: `JIRA_SESSION_COOKIE`, or on macOS `JIRA_SESSION_COOKIE_KEYCHAIN` (service
  `jira-mcp-session:<host>`). `jira-mcp-add --cookie` (or choosing it in the wizard) sets it up and
  `jira-mcp-add --refresh-cookie` replaces an expired cookie, which a running server picks up without a restart.
  The server confirms the session before its first request and every 10 minutes, so an expired session is an
  error with a hint rather than anonymous, empty results. `--list` and `--remove` understand such entries.
- Opt-in reading of the session cookie from Google Chrome on macOS: `JIRA_SESSION_COOKIE_FROM=chrome` (or
  `chrome:<profile>`, `jira-mcp-add --chrome`). The server decrypts Chrome's cookie with its "Chrome Safe Storage"
  key whenever it needs a fresh one, so after signing in to Jira in Chrome nothing has to be copied.
- Optional macOS Keychain storage for the API token: `JIRA_API_TOKEN_KEYCHAIN` names the Keychain item (account
  `JIRA_EMAIL`) read when `JIRA_API_TOKEN` is not set. `jira-mcp-add --keychain` stores the token there (the wizard
  also offers it in a macOS terminal), and `--list` and `--remove` understand such entries.
- HTTP transport: `GET /health` (status, version, uptime) and `GET /metrics` (Prometheus counters for requests,
  rate limiting, Atlassian calls and retries).
- `confluence_get_space_tree` (page hierarchy of a space in one call) and `confluence_get_page_diff` (line diff
  between two versions of a page).
- `confluence_search_pages` takes `labels` and `contributor`, and `query` is optional when one of them is given.
- `confluence_find_pages_for_issue` (pages that mention an issue key) and `confluence_get_page_issues` (Jira issues
  a page refers to, with summary and status).
- `jira_get_issue_context`: an issue with its newest comments, recent history, remote links and excerpts of the
  Confluence pages it links to, in one call.
- `jira_get_issue_links`: follows issue links, parent/epic and subtasks up to 3 levels and returns the issues with
  the relations between them in one call.
- `jira-mcp-add --stdin` reads the answers from piped input, for scripted setup.

### Changed

- **Keychain tokens are bound to their site.** `JIRA_API_TOKEN_KEYCHAIN` must equal `jira-mcp:<host of JIRA_BASE_URL>`
  (what the wizard writes); a service name set by hand for another site is refused at startup. Re-run
  `jira-mcp-add --keychain` or rename the item.
- Generated configs run `npx -y jira-readonly-mcp@<version>` of the release that wrote them instead of the newest one.
- `AtlassianHttp.get` accepts JSON only: a successful answer that is not JSON (an SSO or login page, a wrong base
  URL) is an error instead of being passed on as data.
- Under `JIRA_ALLOWED_PROJECTS`, an attachment is only downloaded when it was listed through an allowed issue.
- `jira_get_issue_context` describes its nested sections loosely in `outputSchema`; the `tools/list` payload is
  about 12% smaller and its order changed. Results carry `untrusted: true` in `structuredContent`, stated once in
  the server instructions.
- Comment walks with `since` stop after 20 pages. Build output no longer contains tests; they compile to `dist-test`.

### Performance

- `jira_get_issue_context`, `confluence_get_page` and the search tools run their independent requests concurrently.
- `jira_get_issue_links` reads only the fields it needs and looks up whole levels with one query.
- `jira_get_changelog` and the context tool read the newest history entries directly instead of walking all pages.
- Confluence pages and versions are cached for the short issue TTL; issue keys share a cache entry across letter case.
- Downloads are no longer cut off after 30 seconds: only the wait for headers and stalls in the stream time out.
- `structuredContent` obeys the same size cap as the Markdown and bodies are converted once per call.

### Security

- A Keychain item is read only for the site it belongs to, and `jira-mcp-add --list` sends nothing over plain http.
- Ids placed into API paths (issue, filter, sprint, board, comment, attachment, page ids) reject `.`, `..` and
  slashes; attachment downloads into the default directory are checked against symlinks like explicit paths.
- A page moved into a forbidden space stays readable for at most 60 seconds (was 10 minutes).

- `npm audit fix` for transitive dependencies (cross-spawn, body-parser, hono, fast-uri).
- `.mcp.json`, `.cursor/mcp.json` and `.vscode/mcp.json` are in `.gitignore`: the wizard writes the API token there.

### Fixed

- `jira_get_changelog` and `jira_get_issue_context` no longer lose the newest entries of long histories.
- The link graph only treats unreadable (403/404) issues as unavailable; an expired token or rate limit now fails the
  call instead of returning an empty graph.
- The `jira-mcp-add --list` test no longer reads the developer's real `~/.claude.json`.

## 0.3.0

### Added

- MCP resources `jira://issue/{key}` and `confluence://page/{id}`, and prompts `summarize_issue`,
  `release_notes` and `summarize_page`.
- Streamable HTTP transport (`MCP_TRANSPORT=http`) with bearer-token auth; the download tools are off there.
- Confluence tools: page children, comments, attachments (list and download), versions, lookup by URL or title,
  labels and breadcrumbs, cursor for search.
- Jira tools: changelog, worklogs, transitions, metadata (statuses, issue types, priorities), project details,
  saved filters, remote links, Agile boards, sprints and sprint issues, projects and users.
- `structuredContent` and `outputSchema` on every tool; `fields` and `includeTotal` for `jira_search_issues`.
- Short cache for issue and comment reads (`JIRA_ISSUE_CACHE_SECONDS`) and for reference data.
- `JIRA_ATTACHMENT_ROOTS` to allow extra download directories.

### Security

- `outputPath` of the download tools must be inside `JIRA_ATTACHMENT_DIR` or `JIRA_ATTACHMENT_ROOTS`
  (relative paths resolve in the download directory; symlinks are followed before the check).
- `structuredContent` carries `untrusted: true` for results with third-party text.
- The ADF and storage converters no longer throw on hostile content (huge character references, negative heading
  levels, malformed nodes, deep nesting).

### Changed

- Downloads are streamed to disk, limited to 100 MB.
- Requests are retried on 502 and 504 as well as 429 and 503.
- CQL special characters in `confluence_search_pages` are escaped.

## 0.2.0

- Initial public version: read-only Jira issue, search, comment and attachment tools, Confluence pages and search,
  interactive installer.
