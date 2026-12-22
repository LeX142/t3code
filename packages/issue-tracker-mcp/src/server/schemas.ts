/**
 * What the `issues_*` tools answer, version 1 of the issue-provider contract. Fields the contract
 * adds beyond these are ignored; its nullable optional fields are mapped to T3's absent ones.
 */
import * as Schema from "effect/Schema";

export const CONTRACT_VERSION = 1;

const nullable = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

export const Actor = Schema.Struct({
  login: Schema.String,
  name: Schema.NullOr(Schema.String),
  avatarUrl: Schema.NullOr(Schema.String),
  isBot: nullable(Schema.Boolean),
});

const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  description: nullable(Schema.String),
});

const State = Schema.Struct({
  category: Schema.Literals(["open", "closed"]),
  name: Schema.String,
  closeReason: nullable(Schema.String),
});

const summaryFields = {
  key: Schema.String,
  displayKey: Schema.String,
  title: Schema.String,
  url: Schema.String,
  author: Schema.NullOr(Actor),
  state: State,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  assignees: Schema.Array(Actor),
  labels: Schema.Array(Label),
  commentCount: Schema.Number,
};
export const Summary = Schema.Struct(summaryFields);

export const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.NullOr(Actor),
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.NullOr(Schema.String),
  internal: nullable(Schema.Boolean),
});

const Event = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  actor: Schema.NullOr(Actor),
  createdAt: Schema.String,
  detail: Schema.NullOr(Schema.String),
});

export const Detail = Schema.Struct({
  ...summaryFields,
  scope: Schema.String,
  body: Schema.String,
  viewer: Schema.NullOr(Schema.String),
  viewerPermissions: Schema.Struct({
    setState: Schema.Boolean,
    comment: Schema.Boolean,
    edit: Schema.Boolean,
    labels: Schema.Boolean,
    assignees: Schema.Boolean,
  }),
  states: Schema.Array(State),
  comments: Schema.Array(Comment),
  commentsCursor: Schema.NullOr(Schema.String),
  commentsUnavailable: nullable(Schema.Boolean),
  events: Schema.Array(Event),
});

/** Read on its own first, so another contract version is named rather than a decode failure. */
export const ProbeVersion = Schema.Struct({ contractVersion: Schema.Number });

const flag = Schema.optional(Schema.Boolean);

export const Probe = Schema.Struct({
  account: Schema.String,
  workspace: nullable(Schema.String),
  scopeNoun: Schema.optional(Schema.String),
  scopes: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String })),
  capabilities: Schema.Struct({
    create: flag,
    edit: flag,
    comment: flag,
    labels: flag,
    assignees: flag,
    reactions: flag,
    templates: flag,
    linkedPullRequests: flag,
    events: flag,
    search: flag,
    internalComments: flag,
  }),
  /** Optional: a name to suggest when the tracker is added. */
  displayName: nullable(Schema.String),
  /** Optional: where the tracker's issues are, so a pasted link can be recognised. */
  issueUrlTemplates: nullable(Schema.Array(Schema.String)),
});

export const Viewer = Schema.Struct({ login: Schema.String });

export const IssuePage = Schema.Struct({
  items: Schema.Array(Summary),
  nextCursor: Schema.NullOr(Schema.String),
});

export const Summaries = Schema.Struct({ items: Schema.Array(Summary) });

export const CommentsPage = Schema.Struct({
  comments: Schema.Array(Comment),
  nextCursor: Schema.NullOr(Schema.String),
});

export const Candidates = Schema.Struct({
  assignees: Schema.Array(Schema.Struct({ ...Actor.fields, id: Schema.String })),
  labels: Schema.Array(Label),
  assigneeSearch: Schema.Boolean,
  truncated: Schema.Boolean,
});

const identityFields = {
  key: Schema.String,
  displayKey: Schema.String,
  url: Schema.String,
};

export const Written = Schema.Struct(identityFields);

export const Saved = Schema.Struct({
  ...identityFields,
  partial: Schema.Boolean,
  applied: Schema.Array(Schema.String),
  failed: Schema.Array(
    Schema.Struct({
      step: Schema.String,
      code: Schema.String,
      message: Schema.String,
      outcomeUnknown: nullable(Schema.Boolean),
    }),
  ),
});

/** `structuredContent` of a tool that answered `isError`. */
export const ToolFailure = Schema.Struct({
  code: nullable(Schema.String),
  reason: nullable(Schema.String),
  message: nullable(Schema.String),
  retryAt: nullable(Schema.Number),
  outcome: nullable(Schema.String),
});
