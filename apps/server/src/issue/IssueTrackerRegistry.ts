import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  IssueTrackerKind,
  SourceControlProviderKind,
  type McpServerName,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  isStandaloneIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { McpTracker } from "@t3tools/issue-tracker-mcp/server/driver";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";
import { setupOf } from "./mcpTrackerSetup.ts";

/** A tracker the user added: one of the environment's MCP servers, marked as an issue tracker. */
export interface CustomIssueTracker {
  readonly kind: IssueTrackerKind;
  readonly name: string;
  readonly server: McpServerName;
  /** Never fails: a server that cannot be reached gives a tracker whose calls fail with why. */
  readonly api: Effect.Effect<StandaloneIssueTrackerApi>;
  /** Whether T3 is signed in to the server; absent for one that needs no OAuth sign-in. */
  readonly signedIn?: Effect.Effect<boolean>;
}

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => Effect.Effect<IssueTrackerApi | null>;
    /** The trackers a user connects with a credential of their own: Linear and Jira. */
    readonly standalone: Effect.Effect<ReadonlyArray<StandaloneIssueTrackerApi>>;
    /** The MCP servers the user made trackers, in the order Settings lists them. */
    readonly custom: Effect.Effect<ReadonlyArray<CustomIssueTracker>>;
    /** Whether a project can be bound to the kind: a built-in standalone tracker or a custom one. */
    readonly isStandalone: (kind: IssueTrackerKind) => Effect.Effect<boolean>;
  }
>()("t3/issue/IssueTrackerRegistry") {}

const isCustomKind = (kind: IssueTrackerKind) => kind.startsWith("mcp-");

/** Exported for tests, which stand a registry up from trackers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<IssueTrackerApi>,
): IssueTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  const standalone = trackers.filter(isStandaloneIssueTracker);
  const custom = standalone.flatMap((api) =>
    api.standalone.mcpServer === undefined
      ? []
      : [
          {
            kind: api.kind,
            name: api.standalone.displayName,
            server: api.standalone.mcpServer,
            api: Effect.succeed(api),
          },
        ],
  );
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    standalone: Effect.succeed(standalone.filter((api) => api.standalone.mcpServer === undefined)),
    custom: Effect.succeed(custom),
    isStandalone: (kind) => Effect.succeed(standalone.some((api) => api.kind === kind)),
  };
}

/** Trackers that are not a git host's own and ship with T3 Code. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = new Map([
  [IssueTrackerKind.make("linear"), () => import("@t3tools/issue-tracker-linear/server/driver")],
  [IssueTrackerKind.make("jira"), () => import("@t3tools/issue-tracker-jira/server/driver")],
]);

/** Calls in flight when a tracker's settings change end well within this. */
const RETIRE_AFTER = Duration.seconds(75);

interface CustomEntry extends CustomIssueTracker {
  readonly fingerprint: string;
  readonly scope: Scope.Closeable;
}

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const digest = yield* Digest.Digest;
  const services = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
  >();
  // A tracker's connections outlive the request that first loads it.
  const scope = yield* Effect.scope;
  const standaloneKinds = [...STANDALONE_TRACKERS.keys()];
  const trackers = yield* Cache.makeWith(
    (kind: IssueTrackerKind) =>
      Effect.promise(STANDALONE_TRACKERS.get(kind)!).pipe(
        Effect.flatMap((module) => module.make.pipe(Scope.provide(scope))),
      ),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  // Rebuilt from settings on every read, so adding, changing or removing a tracker needs no
  // restart. Only a changed entry is rebuilt; building one opens nothing.
  const reconcileLock = yield* Semaphore.make(1);
  let entries: ReadonlyArray<CustomEntry> = [];
  let byKind: ReadonlyMap<IssueTrackerKind, CustomEntry> = new Map();

  const retire = (entry: CustomEntry) =>
    Effect.sleep(RETIRE_AFTER).pipe(
      Effect.andThen(Scope.close(entry.scope, Exit.void)),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  const fingerprintOf = (input: unknown) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(input)))
      .pipe(Effect.map(Hex.encode));

  const build = Effect.fn("IssueTrackerRegistry.build")(function* (
    server: McpServerName,
    config: ServerSettings["mcpServers"][string],
    fingerprint: string,
    duplicate: boolean,
  ) {
    const setup = yield* setupOf(server, config).pipe(Effect.provideContext(services));
    if (setup === null) return null;
    const { make: makeTracker } = yield* Effect.promise(
      () => import("@t3tools/issue-tracker-mcp/server/driver"),
    );
    const entryScope = yield* Scope.fork(scope, "sequential");
    const signInTo =
      config.issueTracker?.signIn === "oauth" && setup.transport !== undefined
        ? { name: server, transport: setup.transport }
        : undefined;
    const tracker: McpTracker = yield* makeTracker(
      duplicate
        ? {
            kind: setup.kind,
            name: setup.name,
            server,
            problem: "Another server already uses this tracker.",
          }
        : signInTo === undefined
          ? setup
          : { ...setup, signIn: { token: (refused) => oauth.accessToken(signInTo, refused) } },
    ).pipe(Scope.provide(entryScope), Effect.provideContext(services));
    return {
      kind: setup.kind,
      name: setup.name,
      server,
      api: tracker.api,
      ...(signInTo === undefined ? {} : { signedIn: oauth.holdsToken(signInTo) }),
      fingerprint,
      scope: entryScope,
    } satisfies CustomEntry;
  });

  const reconcile = reconcileLock.withPermits(1)(
    settings.getSettings.pipe(
      Effect.flatMap((current) =>
        Effect.gen(function* () {
          const previous = new Map(entries.map((entry) => [entry.server, entry]));
          const next: CustomEntry[] = [];
          const kinds = new Map<IssueTrackerKind, CustomEntry>();
          for (const [server, config] of Object.entries(current.mcpServers)) {
            if (config.issueTracker === undefined) continue;
            const kind = IssueTrackerKind.make(config.issueTracker.kind);
            const duplicate = kinds.has(kind);
            const fingerprint = yield* fingerprintOf({ server, duplicate, config });
            const kept = previous.get(server as McpServerName);
            previous.delete(server as McpServerName);
            const entry =
              kept?.fingerprint === fingerprint
                ? kept
                : yield* build(server as McpServerName, config, fingerprint, duplicate);
            if (kept !== undefined && kept !== entry) yield* retire(kept);
            if (entry === null) continue;
            next.push(entry);
            if (!duplicate) kinds.set(kind, entry);
          }
          for (const gone of previous.values()) yield* retire(gone);
          entries = next;
          byKind = kinds;
        }),
      ),
      // Unreadable settings leave the trackers as they were.
      Effect.ignoreCause({ log: true }),
    ),
  );

  return IssueTrackerRegistry.of({
    get: Effect.fn("IssueTrackerRegistry.get")(function* (kind) {
      if (STANDALONE_TRACKERS.has(kind)) return yield* Cache.get(trackers, kind);
      if (isCustomKind(kind)) {
        yield* reconcile;
        const entry = byKind.get(kind);
        return entry === undefined ? null : yield* entry.api;
      }
      return yield* drivers
        .get(SourceControlProviderKind.make(kind))
        .pipe(Effect.map((instance) => instance?.issues ?? null));
    }),
    standalone: Effect.forEach(standaloneKinds, (kind) => Cache.get(trackers, kind)),
    custom: reconcile.pipe(Effect.map(() => entries)),
    isStandalone: Effect.fn("IssueTrackerRegistry.isStandalone")(function* (kind) {
      if (STANDALONE_TRACKERS.has(kind)) return true;
      if (!isCustomKind(kind)) return false;
      yield* reconcile;
      return byKind.has(kind);
    }),
  });
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(Layer.merge(BuiltInDrivers.layer, IssueTrackerHostLive.layer)),
);
