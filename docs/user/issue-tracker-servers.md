# Issue tracker servers

T3 Code can show and change issues of any tracker through an MCP server that offers the `issues_*`
tools on this page. Write such a server for your tracker, then
[add it in Settings](./source-control.md#add-your-own-issue-tracker). T3 Code needs no update.

This page describes version 1 of the contract.

## The server

- It speaks MCP revision `2026-07-28`, over stdio or streamable HTTP.
- `tools/list` includes the tools below.
- A successful call answers in `structuredContent`. Fields that this page doesn't list are ignored.
- It signs in with a token from a variable or a header. An HTTP server can offer
  [OAuth](#oauth) too.
- An HTTP server needs `https`, unless it runs on the same machine as T3 Code.
- A stdio server starts in the home directory of the user T3 Code runs as and gets T3 Code's
  environment plus the variables from Settings. It writes only MCP messages to stdout.
- T3 Code starts the server when it needs it and stops it after five idle minutes, so keep no state
  that matters in memory.
- A read has 30 seconds to answer and a write has 60. T3 Code never repeats a write by itself.

Settings has a form for both kinds. These are the same servers in the JSON that MCP docs use:

```json
{
  "mcpServers": {
    "acme-tracker": {
      "command": "acme-tracker-mcp",
      "args": ["serve"],
      "env": { "ACME_TOKEN": "${ACME_TOKEN}" }
    }
  }
}
```

```json
{
  "mcpServers": {
    "acme-tracker": {
      "url": "https://tracker.example/mcp",
      "headers": { "Authorization": "Bearer ${ACME_TOKEN}" }
    }
  }
}
```

Add the server in **Settings → Source control & issues**. In **Settings → Tools** it would only be a
server for agents.

### OAuth

T3 Code signs in the way the MCP specification describes for authorization, with PKCE:

- The server names its authorization server in protected resource metadata, and that server publishes
  its own metadata. Without the first, T3 Code looks on the MCP server's own origin.
- T3 Code registers itself if there is a registration endpoint. Otherwise the user registers a client
  and enters its ID under **Client registration → Manual**.
- The redirect address is `http://127.0.0.1:<port>/callback`, on a different port each time.
- Issue a refresh token, or the user has to sign in again when the access token expires.
- Answer HTTP 401 only before a call has done anything. T3 Code then renews the token and sends the
  call again, writes included.

## Tools

A scope is the tracker's own container for issues, such as a project or a team. `key` is a string
that names one issue in the whole tracker, not only within its scope.

| Tool                | Needed for                       | Input                                                                                               | Output                                                       |
| ------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `issues_probe`      | Everything                       | None                                                                                                | [About the tracker](#issues_probe)                           |
| `issues_viewer`     | Listing your own issues          | None                                                                                                | `{ login }`, as issues name the signed-in person             |
| `issues_list`       | The Issues tab and agents        | `scope`, `state`, `involvement`, `sort`, `limit`, optional `query`, `assignee`, `cursor`, `refresh` | `{ items, nextCursor }` with [summaries](#issue-summary)     |
| `issues_get`        | Opening and linking an issue     | `key`, optional `scope`                                                                             | [An issue](#issue)                                           |
| `issues_summaries`  | Issues linked to threads         | `scope`, `keys`                                                                                     | `{ items }` with summaries, without the issues it can't find |
| `issues_comments`   | Older comments                   | `key`, `cursor`                                                                                     | `{ comments, nextCursor }`, older than those already read    |
| `issues_create`     | The `create` capability          | `scope`, `title`, `body`, optional `assignees`, `labels`                                            | [A saved change](#saved-changes)                             |
| `issues_update`     | `edit`, `labels` and `assignees` | `key`, `scope`, and any of `title`, `body`, `assignees`, `labels`                                   | [A saved change](#saved-changes)                             |
| `issues_comment`    | The `comment` capability         | `key`, `scope`, `body`                                                                              | `{ key, displayKey, url }` of the issue                      |
| `issues_set_state`  | Issues that list `states`        | `key`, `scope`, `state`: the `name` of one of the issue's `states`                                  | `{ key, displayKey, url }` of the issue                      |
| `issues_candidates` | `labels` and `assignees`         | `scope`, optional `query`                                                                           | [Labels and people](#issues_candidates)                      |

Input values:

- `state` in `issues_list` is `open`, `closed` or `all`.
- `involvement` is `all`, `assigned` or `authored`, and compares against the signed-in account.
- `sort` is `updated` or `created`, newest first.
- `limit` is at most 200. The server may return fewer, with a `nextCursor`.
- `assignee` is a person's `login`. In a write, `assignees` mixes the `login`s of people already on
  the issue with the `id`s from `issues_candidates`, so accept both.
- `assignees` and `labels` in `issues_update` are the whole new set.
- `refresh: true` asks for fresh data where the server keeps a cache.
- `key` in `issues_get` can be what a person typed, such as `ACME-12`. Without `scope`, find the issue
  by its key alone.

A cursor is any string the server understands. `null` means there is nothing more.

### issues_probe

T3 Code calls this first, and again when it checks the connection. It must fail if the token doesn't
work.

```json
{
  "contractVersion": 1,
  "account": "Alex Sample",
  "scopeNoun": "project",
  "scopes": [{ "key": "ACME", "name": "Website" }],
  "capabilities": {
    "create": true,
    "edit": true,
    "comment": true,
    "labels": false,
    "assignees": true,
    "events": true,
    "search": true
  },
  "displayName": "Acme Tracker",
  "issueUrlTemplates": ["https://tracker.example/projects/{scope}/issues/{key}"]
}
```

- `contractVersion`, `account`, `scopes` and `capabilities` are required. Up to 500 scopes are used.
- `capabilities` says what the tracker offers. A missing one counts as `false`.
- `scopeNoun` is what the tracker calls a scope. The default is `project`.
- `displayName` is a suggestion for the name. The person who adds the tracker chooses it.
- `workspace` can name the account's workspace.

`issueUrlTemplates` lets agents read and link an issue by its URL. Up to eight are used, and one that breaks
these rules is skipped:

- It starts with `https://` and a host, or `http://` and a local address.
- `{key}` appears once and `{scope}` at most once. Each fills a whole path segment.
- At least one fixed segment comes before `{key}`.
- It has no query, fragment, spaces or percent-encoded characters.

A link may have more segments, a query or a fragment after what the template describes. A link that
belongs to a git host, Linear or Jira never goes to an added tracker.

### Issue summary

```json
{
  "key": "12",
  "displayKey": "ACME-12",
  "title": "Fix the form",
  "url": "https://tracker.example/projects/ACME/issues/12",
  "author": { "login": "alex", "name": "Alex Sample", "avatarUrl": null },
  "state": { "category": "open", "name": "In progress" },
  "createdAt": "2026-02-27T09:00:00Z",
  "updatedAt": "2026-03-02T08:30:00Z",
  "closedAt": null,
  "assignees": [{ "login": "sam", "name": "Sam Example", "avatarUrl": null }],
  "labels": [{ "name": "bug", "color": "d73a4a" }],
  "commentCount": 3
}
```

Every field here is required. `author`, `closedAt`, a person's `name` and `avatarUrl`, and a label's
`color` can be `null`. `displayKey` is the key as people write it. A state's `category` is `open` or
`closed`, and a closed one can add a `closeReason`, such as `completed`. Dates are ISO 8601.

### Issue

A summary with these fields added:

```json
{
  "scope": "ACME",
  "body": "The form **loses** its text.",
  "viewer": "alex",
  "viewerPermissions": {
    "setState": true,
    "comment": true,
    "edit": true,
    "labels": false,
    "assignees": true
  },
  "states": [
    { "category": "open", "name": "In progress" },
    { "category": "closed", "name": "Done", "closeReason": "completed" }
  ],
  "comments": [
    {
      "id": "9001",
      "author": { "login": "sam", "name": "Sam Example", "avatarUrl": null },
      "body": "I can reproduce it.",
      "createdAt": "2026-03-02T06:00:00Z",
      "url": null
    }
  ],
  "commentsCursor": null,
  "events": [
    {
      "id": "e1",
      "kind": "assigned",
      "actor": { "login": "alex", "name": "Alex Sample", "avatarUrl": null },
      "createdAt": "2026-03-02T09:10:00Z",
      "detail": "Sam Example"
    }
  ]
}
```

- `scope` is required even when the call named one.
- `viewer` is the signed-in person's `login`, or `null`.
- Bodies are Markdown.
- `states` lists every state the issue can be in, in the order of the workflow, with the current one.
  An empty list means the state can't be changed.
- `comments` are the newest ones, oldest first. `commentsCursor` leads to the page before them, which
  is also oldest first. If comments can't be read, answer an empty list and
  `"commentsUnavailable": true`.
- A comment can have `"internal": true` if customers don't see it.
- An event's `kind` is `closed`, `reopened`, `labeled`, `unlabeled`, `assigned`, `unassigned`,
  `renamed`, `referenced` or `state-changed`. Others are skipped.

### issues_candidates

```json
{
  "assignees": [{ "id": "43", "login": "sam", "name": "Sam Example", "avatarUrl": null }],
  "labels": [{ "name": "bug", "color": "d73a4a", "description": null }],
  "assigneeSearch": true,
  "truncated": false
}
```

Set `assigneeSearch` if `query` finds people by name. Set `truncated` if there are more than you
returned.

### Saved changes

`issues_create` and `issues_update` can take several steps in the tracker. Report one that was only
partly done as a success, so that nobody files the issue twice:

```json
{
  "key": "12",
  "displayKey": "ACME-12",
  "url": "https://tracker.example/projects/ACME/issues/12",
  "partial": true,
  "applied": ["title"],
  "failed": [
    {
      "step": "assignees",
      "code": "forbidden",
      "message": "You can't assign people in this project."
    }
  ]
}
```

When everything was saved, `partial` is `false` and `failed` is empty. Add `"outcomeUnknown": true` to
a step that may have been applied after all.

## Errors

Answer a failed call with `isError: true` and this `structuredContent`:

```json
{
  "reason": "rate-limited",
  "message": "Too many requests. Try again in a minute.",
  "retryAt": 1790000000000
}
```

| `reason`          | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `unauthenticated` | The token is missing, wrong or expired.                          |
| `not-found`       | The issue or scope doesn't exist, or the account can't see it.   |
| `rate-limited`    | Try later. `retryAt` is optional, in milliseconds since 1970.    |
| `failed`          | Anything else. A missing or unknown `reason` counts as this too. |

People and agents read `message`, so say what went wrong and what to do about it. Never put a token in
it. If a write may have been applied although it failed, say that in the message.

Over HTTP, status 401 counts as `unauthenticated` and 429 as `rate-limited`, with `Retry-After` in
seconds.

A read-only server can leave out the write tools. Set their capabilities to `false` and return no
`states`, so that T3 Code doesn't offer those actions.

## Check your server

1. Click **Test connection** in the form. It calls `issues_probe` and shows the account or the error.
2. Link a project, then open **Issues** and one of its issues.
3. Ask an agent to read an issue by its URL. That checks `issueUrlTemplates`.
4. Change the title, the state and a comment on a test issue.
