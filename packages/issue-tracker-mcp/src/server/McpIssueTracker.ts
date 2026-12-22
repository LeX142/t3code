/**
 * An issue tracker that is a thin MCP client: each `IssueTrackerApi` method calls one `issues_*`
 * tool, and the answer is reshaped into T3's types.
 */
import * as Effect from "effect/Effect";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueEvent,
  IssueLabel,
  IssueState,
  IssueTrackerKind,
  IssueTrackerScope,
  McpServerName,
  McpServerTransport,
} from "@t3tools/contracts";
import { IssueEventKind } from "@t3tools/contracts";
import type {
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as Connections from "./connections.ts";
import { trackerError, UNKNOWN_OUTCOME } from "./errors.ts";
import {
  compileIssueUrlTemplates,
  matchIssueUrl,
  type IssueUrlTemplate,
} from "./issueUrlTemplates.ts";
import * as Contract from "./schemas.ts";

/** The most keys or rows one call asks for; the server pages at 100 and says where to carry on. */
const MAX_LIMIT = 200;

const decodeProbe = Schema.decodeUnknownEffect(Contract.Probe);
const decodeViewer = Schema.decodeUnknownEffect(Contract.Viewer);
const decodeIssuePage = Schema.decodeUnknownEffect(Contract.IssuePage);
const decodeSummaries = Schema.decodeUnknownEffect(Contract.Summaries);
const decodeDetail = Schema.decodeUnknownEffect(Contract.Detail);
const decodeCommentsPage = Schema.decodeUnknownEffect(Contract.CommentsPage);
const decodeCandidates = Schema.decodeUnknownEffect(Contract.Candidates);
const decodeWritten = Schema.decodeUnknownEffect(Contract.Written);
const decodeSaved = Schema.decodeUnknownEffect(Contract.Saved);

const present = (value: string | null | undefined) => value?.trim() || undefined;

/** The server's own words in a label or name: one line, bounded, with nothing a terminal obeys. */
const clean = (value: string | null | undefined, max: number) =>
  present(value?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")?.slice(0, max));

const MAX_SCOPES = 500;
const PROBE_TTL = Duration.minutes(5);
/** A server that cannot be reached is not asked again for every listing. */
const PROBE_FAILURE_TTL = Duration.seconds(30);
const PROBE_KEY = "probe";

function toActor(actor: typeof Contract.Actor.Type): IssueActor | null {
  const login = present(actor.login);
  if (login === undefined) return null;
  return {
    login,
    name: actor.name,
    avatarUrl: actor.avatarUrl,
    ...(actor.isBot == null ? {} : { isBot: actor.isBot }),
  };
}

const actorOf = (actor: typeof Contract.Actor.Type | null) =>
  actor === null ? null : toActor(actor);

const actorsOf = (actors: ReadonlyArray<typeof Contract.Actor.Type>) =>
  actors.flatMap((actor) => toActor(actor) ?? []);

function toLabel(label: (typeof Contract.Summary.Type)["labels"][number]): IssueLabel {
  return {
    name: label.name.trim(),
    color: label.color,
    ...(label.description === undefined ? {} : { description: label.description }),
  };
}

function toState(state: (typeof Contract.Summary.Type)["state"]): IssueState {
  const closeReason = present(state.closeReason);
  return {
    category: state.category,
    name: state.name.trim(),
    ...(closeReason === undefined ? {} : { closeReason }),
  };
}

function toSummary(issue: typeof Contract.Summary.Type): TrackerIssueSummary {
  return {
    key: issue.key,
    displayKey: issue.displayKey,
    title: present(issue.title) ?? issue.displayKey,
    url: issue.url,
    author: actorOf(issue.author),
    state: toState(issue.state),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
    assignees: actorsOf(issue.assignees),
    labels: issue.labels.map(toLabel),
    commentCount: Math.max(0, Math.trunc(issue.commentCount)),
  };
}

function toComment(comment: typeof Contract.Comment.Type): IssueComment {
  return {
    id: comment.id,
    author: actorOf(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    url: comment.url,
    ...(comment.internal == null ? {} : { internal: comment.internal }),
  };
}

const isEventKind = (kind: string): kind is IssueEvent["kind"] =>
  (IssueEventKind.literals as ReadonlyArray<string>).includes(kind);

function toEvents(events: (typeof Contract.Detail.Type)["events"]): IssueEvent[] {
  return events.flatMap((event) =>
    isEventKind(event.kind)
      ? [
          {
            id: event.id,
            kind: event.kind,
            actor: actorOf(event.actor),
            createdAt: event.createdAt,
            detail: present(event.detail) ?? null,
          },
        ]
      : [],
  );
}

/**
 * One tracker as the user saved it: the MCP server T3 reaches it through, and the name and kind
 * it is known by. A `problem` is a setting that cannot be used; the tracker then answers every
 * request with it.
 */
export interface McpTrackerSetup {
  readonly kind: IssueTrackerKind;
  readonly name: string;
  readonly server: McpServerName;
  readonly transport?: McpServerTransport;
  readonly problem?: string;
  /** Set when T3 signs in to the server with OAuth instead of sending the saved headers' token. */
  readonly signIn?: Connections.SignIn;
}

/** What the server said about itself, bounded and cleaned. */
export interface ProbedTracker {
  readonly account: string;
  readonly workspace: string | undefined;
  readonly scopeNoun: string;
  readonly scopes: ReadonlyArray<IssueTrackerScope>;
  readonly capabilities: IssueCapabilities;
  readonly displayName: string | null;
  readonly templates: ReadonlyArray<IssueUrlTemplate>;
}

export interface McpTracker {
  readonly kind: IssueTrackerKind;
  /**
   * The tracker as the server last described it. A server that cannot be reached gives a tracker
   * with no capabilities whose calls fail with the reason, so one down tracker never blocks
   * another. Cached; a failure for a short while only.
   */
  readonly api: Effect.Effect<StandaloneIssueTrackerApi>;
  /** Asks the server now, and keeps the answer. */
  readonly probe: Effect.Effect<ProbedTracker, IssueTrackerError>;
}

const NO_CAPABILITIES: IssueCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: false,
  internalComments: false,
};

/** The contract has no tools for the rest, so a server that claims them is not believed. */
const capabilitiesOf = (offered: (typeof Contract.Probe.Type)["capabilities"]) => ({
  ...NO_CAPABILITIES,
  create: offered.create === true,
  edit: offered.edit === true,
  comment: offered.comment === true,
  labels: offered.labels === true,
  assignees: offered.assignees === true,
  events: offered.events === true,
  search: offered.search === true,
  internalComments: offered.internalComments === true,
});

export const make = Effect.fnUntraced(function* (setup: McpTrackerSetup) {
  const kind = setup.kind;
  const connections =
    setup.transport === undefined
      ? undefined
      : yield* Connections.make({ kind, transport: setup.transport, signIn: setup.signIn });

  const fail = (operation: string, reason: "unauthenticated" | "failed", detail: string) =>
    Effect.fail(trackerError(kind, operation, { reason, detail }));

  const callServer = <A>(request: Connections.ToolRequest<A>) =>
    connections === undefined
      ? fail(request.operation, "unauthenticated", setup.problem ?? "The tracker is not set up.")
      : connections.call(request);

  const probeNow: Effect.Effect<ProbedTracker, IssueTrackerError> = callServer({
    operation: "probe",
    tool: "issues_probe",
    args: {},
    decode: decodeProbe,
  }).pipe(
    Effect.map((probe) => ({
      account: clean(probe.account, 200) ?? setup.name,
      workspace: clean(probe.workspace, 200),
      scopeNoun: clean(probe.scopeNoun, 32) ?? "project",
      scopes: probe.scopes.slice(0, MAX_SCOPES).flatMap((scope) => {
        const [key, name] = [clean(scope.key, 128), clean(scope.name, 200)];
        return key === undefined || name === undefined ? [] : [{ key, name }];
      }),
      capabilities: capabilitiesOf(probe.capabilities),
      displayName: clean(probe.displayName, 64) ?? null,
      templates: compileIssueUrlTemplates(probe.issueUrlTemplates),
    })),
  );

  const probes = yield* Cache.makeWith((_key: string) => probeNow, {
    capacity: 1,
    timeToLive: (exit) => {
      if (Exit.isSuccess(exit)) return PROBE_TTL;
      // The next request may follow a sign-in, and without one nothing is sent.
      const waitsForSignIn =
        setup.signIn !== undefined &&
        Option.exists(Exit.findErrorOption(exit), (error) => error.reason === "unauthenticated");
      return waitsForSignIn ? Duration.zero : PROBE_FAILURE_TTL;
    },
  });

  const build = (
    probed: ProbedTracker | null,
    failure: IssueTrackerError | null,
  ): StandaloneIssueTrackerApi => {
    // A tracker that could not be described does not open a connection for every request.
    const call = <A>(request: Connections.ToolRequest<A>) =>
      failure === null ? callServer(request) : Effect.fail(failure);
    const api: StandaloneIssueTrackerApi = {
      kind,
      capabilities: probed?.capabilities ?? NO_CAPABILITIES,
      standalone: {
        tracker: kind,
        displayName: setup.name,
        host: kind,
        scopeNoun: probed?.scopeNoun ?? "project",
        mcpServer: setup.server,
        credential: { label: "MCP server", helpUrl: null },
      },
      parseIssueUrl: (url) => {
        const matched = probed === null ? null : matchIssueUrl(probed.templates, url);
        return matched === null ? null : { host: kind, ...matched };
      },

      probeCredential: () =>
        Cache.refresh(probes, PROBE_KEY).pipe(
          Effect.map((probe) => ({
            account: probe.account,
            ...(probe.workspace === undefined ? {} : { workspace: probe.workspace }),
            scopes: probe.scopes,
          })),
        ),

      getViewer: () =>
        call({
          operation: "getViewer",
          tool: "issues_viewer",
          args: {},
          decode: decodeViewer,
        }).pipe(Effect.map((viewer) => viewer.login.trim())),

      listIssues: Effect.fn("McpIssueTracker.listIssues")(function* (input) {
        // The contract has no filter by mention or label. An empty page says so without failing
        // the listing that other trackers share.
        if (input.involvement === "mentioned" || (input.labels?.length ?? 0) > 0) {
          return { items: [], nextCursor: null };
        }
        const page = yield* call({
          operation: "listIssues",
          tool: "issues_list",
          args: {
            scope: input.scope,
            state: input.state,
            involvement: input.involvement,
            sort: input.sort,
            limit: Math.min(input.limit, MAX_LIMIT),
            ...(present(input.query) === undefined ? {} : { query: input.query }),
            ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.refresh === undefined ? {} : { refresh: input.refresh }),
          },
          decode: decodeIssuePage,
        });
        return { items: page.items.map(toSummary), nextCursor: page.nextCursor };
      }),

      getIssueSummaries: (input) =>
        call({
          operation: "getIssueSummaries",
          tool: "issues_summaries",
          args: { scope: input.scope, keys: input.keys },
          decode: decodeSummaries,
        }).pipe(Effect.map(({ items }) => items.map(toSummary))),

      getIssue: Effect.fn("McpIssueTracker.getIssue")(function* (input) {
        const issue = yield* call({
          operation: "getIssue",
          tool: "issues_get",
          // Empty for an issue named by a URL, which does not say the project.
          args: { key: input.key, ...(input.scope === "" ? {} : { scope: input.scope }) },
          decode: decodeDetail,
        });
        const scope = present(issue.scope);
        return {
          ...toSummary(issue),
          ...(scope === undefined ? {} : { scope }),
          body: issue.body,
          viewer: present(issue.viewer) ?? null,
          viewerPermissions: issue.viewerPermissions,
          states: issue.states.map(toState),
          comments: issue.comments.map(toComment),
          commentsCursor: present(issue.commentsCursor) ?? null,
          ...(issue.commentsUnavailable == null
            ? {}
            : { commentsUnavailable: issue.commentsUnavailable }),
          events: toEvents(issue.events),
          linkedPullRequests: [],
        };
      }),

      // `ACME-7` and `7` are one issue, and neither says its project.
      locateIssue: Effect.fn("McpIssueTracker.locateIssue")(function* ({ key }) {
        const issue = yield* call({
          operation: "locateIssue",
          tool: "issues_get",
          args: { key },
          decode: decodeDetail,
        });
        const scope = present(issue.scope);
        return scope === undefined
          ? yield* fail("locateIssue", "failed", "The MCP server did not say the issue's project.")
          : { scope, key: issue.key };
      }),

      // A page reads oldest first and goes before what is held, which is how T3 pages older ones.
      getComments: (input) =>
        call({
          operation: "getComments",
          tool: "issues_comments",
          args: { key: input.key, cursor: input.cursor },
          decode: decodeCommentsPage,
        }).pipe(
          Effect.map((page) => ({
            comments: page.comments.map(toComment),
            nextCursor: present(page.nextCursor) ?? null,
          })),
        ),

      create: Effect.fn("McpIssueTracker.create")(function* (input) {
        const created = yield* call({
          operation: "create",
          tool: "issues_create",
          args: {
            scope: input.scope,
            title: input.title,
            body: input.body,
            ...(input.assignees.length === 0 ? {} : { assignees: input.assignees }),
            ...(input.labels.length === 0 ? {} : { labels: input.labels }),
          },
          decode: decodeSaved,
          write: true,
        });
        // The issue exists, so failing here would have it filed twice. Step names and messages
        // can name people, so only codes are logged.
        if (created.partial) {
          yield* Effect.logWarning("issue created with steps left undone", {
            tracker: kind,
            codes: created.failed.map((step) => step.code),
          });
        }
        return { key: created.key, displayKey: created.displayKey, url: created.url };
      }),

      comment: (input) =>
        call({
          operation: "comment",
          tool: "issues_comment",
          args: {
            key: input.key,
            scope: input.scope,
            body: input.body,
            ...(input.audience === undefined ? {} : { audience: input.audience }),
          },
          decode: decodeWritten,
          write: true,
        }).pipe(Effect.asVoid),

      update: Effect.fn("McpIssueTracker.update")(function* (input) {
        const saved = yield* call({
          operation: "update",
          tool: "issues_update",
          args: {
            key: input.key,
            scope: input.scope,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
            ...(input.labels === undefined ? {} : { labels: input.labels }),
          },
          decode: decodeSaved,
          write: true,
        });
        if (!saved.partial) return;
        // T3's update answers nothing, so a half-done one has to be a failure to be seen.
        const failed = saved.failed.map((step) => `${step.step}: ${step.message}`).join("; ");
        const unknown = saved.failed.some((step) => step.outcomeUnknown === true);
        return yield* fail(
          "update",
          "failed",
          `Only part of the change was saved. Saved: ${saved.applied.join(", ") || "nothing"}. Failed: ${failed}${unknown ? ` ${UNKNOWN_OUTCOME}` : ""}`,
        );
      }),

      setState: (input) =>
        call({
          operation: "setState",
          tool: "issues_set_state",
          args: { key: input.key, scope: input.scope, state: input.state },
          decode: decodeWritten,
          write: true,
        }).pipe(Effect.asVoid),

      listCandidates: (input) =>
        call({
          operation: "listCandidates",
          tool: "issues_candidates",
          args: {
            scope: input.scope,
            ...(input.query === undefined ? {} : { query: input.query }),
          },
          decode: decodeCandidates,
        }).pipe(
          Effect.map((candidates) => ({
            assignees: candidates.assignees.flatMap((person) => {
              const actor = toActor(person);
              return actor === null ? [] : [{ ...actor, id: person.id }];
            }),
            labels: candidates.labels.map((label) => ({
              ...toLabel(label),
              description: label.description ?? null,
            })),
            assigneeSearch: candidates.assigneeSearch,
            truncated: candidates.truncated,
          })),
        ),
    };
    return api;
  };

  const tracker: McpTracker = {
    kind,
    api: Cache.get(probes, PROBE_KEY).pipe(
      Effect.map((probed) => build(probed, null)),
      Effect.catch((failure) => Effect.succeed(build(null, failure))),
    ),
    probe: Cache.refresh(probes, PROBE_KEY),
  };
  return tracker;
});
