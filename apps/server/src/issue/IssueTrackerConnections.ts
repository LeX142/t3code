/**
 * Standalone issue trackers as Settings manages them: one credential per tracker account in the
 * secret store, and the per-project binding that puts an account's scope beside the project's
 * git-host issues. A tracker's first account predates accounts and has no id; each added one
 * gets its own. Disconnecting an account clears the bindings that pointed at it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  IssueTrackerAccountId,
  IssueTrackerConnectionError,
  IssueTrackerKind,
  McpServerName,
  type IssueTrackerBindProjectInput,
  type IssueTrackerProbeInput,
  type IssueTrackerProbeResult,
  type IssueTrackerConnectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts";
import {
  isStandaloneIssueTracker,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as IssueService from "./IssueService.ts";
import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
} from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import { materializeDraft, setupOf } from "./mcpTrackerSetup.ts";

const decoder = new TextDecoder();
const CUSTOM_STATUS_WAIT = Duration.seconds(15);
const isConnectionError = Schema.is(IssueTrackerConnectionError);

export class IssueTrackerConnections extends Context.Service<
  IssueTrackerConnections,
  {
    /** Every standalone tracker account, each probed against its stored credential, and the bindings. */
    readonly list: Effect.Effect<IssueTrackerConnectionList, IssueTrackerConnectionError>;
    /**
     * Vets the credential with the tracker and stores it only when the tracker accepts it. A null
     * token removes the stored one and unbinds every project that pointed at the account.
     */
    readonly connect: (
      input: IssueTrackerConnectInput,
    ) => Effect.Effect<IssueTrackerConnection, IssueTrackerConnectionError>;
    /** Binds a project to one of an account's scopes, or unbinds it with a null binding. */
    readonly bindProject: (
      input: IssueTrackerBindProjectInput,
    ) => Effect.Effect<void, IssueTrackerConnectionError>;
    /** Starts a draft tracker's server, asks it who it is, and stops it again. */
    readonly probeDraft: (
      input: IssueTrackerProbeInput,
    ) => Effect.Effect<IssueTrackerProbeResult, IssueTrackerConnectionError>;
  }
>()("t3/issue/IssueTrackerConnections") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const services = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
  >();
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  // Account checks, credential writes, and removals run one at a time, so a removal cannot land
  // between a check and the write that relied on it.
  const accountLock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;
  // Primary accounts have no DB row, so track disconnects to reject stale probes.
  const primaryDisconnectEpochs = new Map<IssueTrackerKind, number>();

  const requireTracker = (
    tracker: IssueTrackerKind,
  ): Effect.Effect<StandaloneIssueTrackerApi, IssueTrackerConnectionError> =>
    registry.get(tracker).pipe(
      Effect.filterOrFail(
        (found): found is StandaloneIssueTrackerApi =>
          found !== null && isStandaloneIssueTracker(found),
        () =>
          new IssueTrackerConnectionError({
            tracker,
            reason: "unknown-tracker",
            detail: "This server has no such issue tracker.",
          }),
      ),
    );

  /** The kind an error about no tracker in particular is filed under. */
  const anyTracker = IssueTrackerKind.make("linear");

  const secretFailure = (tracker: IssueTrackerKind, detail: string) => (cause: unknown) =>
    new IssueTrackerConnectionError({ tracker, reason: "failed", detail, cause });

  const accountFields = (accountId: IssueTrackerAccountId | null) =>
    accountId === null ? {} : { accountId };

  const disconnected = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ): IssueTrackerConnection => ({
    ...api.standalone,
    ...accountFields(accountId),
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  });

  const requireAccount = Effect.fn("IssueTrackerConnections.requireAccount")(function* (
    tracker: IssueTrackerKind,
    accountId: IssueTrackerAccountId | undefined,
  ) {
    if (accountId === undefined) return null;
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(tracker, "The saved accounts could not be read.")),
    );
    if (saved.some((account) => account.tracker === tracker && account.accountId === accountId))
      return accountId;
    return yield* new IssueTrackerConnectionError({
      tracker,
      reason: "failed",
      detail: "This account is not saved on the server.",
    });
  });

  /** The tracker's view of a stored credential; a refusal is status, not a failure. */
  const status = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) =>
    api.probeCredential(credential).pipe(
      Effect.map((probe): IssueTrackerConnection => ({
        ...api.standalone,
        ...accountFields(accountId),
        connected: true,
        account: probe.account,
        detail: null,
        ...(probe.workspace === undefined ? {} : { workspace: probe.workspace }),
        scopes: probe.scopes,
        fields: credential.fields,
      })),
      Effect.catch((error) =>
        Effect.succeed<IssueTrackerConnection>({
          ...api.standalone,
          ...accountFields(accountId),
          connected: true,
          account: null,
          detail: IssueService.trackerDetail(error),
          scopes: [],
          fields: credential.fields,
        }),
      ),
    );

  const current = (api: StandaloneIssueTrackerApi, accountId: IssueTrackerAccountId | null) =>
    secrets.get(issueTrackerSecretName(api.kind, accountId)).pipe(
      Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
      Effect.flatMap((stored) =>
        Option.isNone(stored)
          ? Effect.succeed(disconnected(api, accountId))
          : status(api, accountId, decodeIssueTrackerCredential(stored.value)),
      ),
    );

  /** A tracker the user added has no credential here: its server holds whatever it needs. */
  const customStatus = Effect.fn("IssueTrackerConnections.customStatus")(function* (
    entry: IssueTrackerRegistry.CustomIssueTracker,
  ) {
    const connection = yield* entry.api.pipe(
      Effect.flatMap((api) => status(api, null, { token: "", fields: {} })),
      // The list waits for every tracker, so a server that hangs must not hold up the others.
      Effect.timeoutOrElse({
        duration: CUSTOM_STATUS_WAIT,
        orElse: () =>
          Effect.succeed<IssueTrackerConnection>({
            tracker: entry.kind,
            displayName: entry.name,
            host: entry.kind,
            scopeNoun: "project",
            mcpServer: entry.server,
            credential: { label: "MCP server", helpUrl: null },
            connected: true,
            account: null,
            detail: "The MCP server did not answer in time.",
            scopes: [],
          }),
      }),
    );
    if (entry.signedIn === undefined) return connection;
    // Read last: a request can find the sign-in revoked and drop it.
    const signIn = (yield* entry.signedIn) ? ("signed-in" as const) : ("signed-out" as const);
    return { ...connection, signIn };
  });

  const list: IssueTrackerConnections["Service"]["list"] = Effect.all({
    trackers: Effect.all([registry.standalone, registry.custom]).pipe(
      Effect.flatMap(([trackers, custom]) =>
        Effect.all([
          Effect.forEach(trackers, (api) => current(api, null), { concurrency: 4 }),
          Effect.forEach(custom, customStatus, { concurrency: 4 }),
        ]),
      ),
      Effect.map(([own, added]) => [...own, ...added]),
    ),
    accounts: bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(anyTracker, "The saved accounts could not be read.")),
      Effect.flatMap((accounts) =>
        registry.standalone.pipe(
          Effect.flatMap((standalone) =>
            Effect.forEach(
              accounts.flatMap((account) => {
                const api = standalone.find((tracker) => tracker.kind === account.tracker);
                return api === undefined ? [] : [{ api, accountId: account.accountId }];
              }),
              ({ api, accountId }) => current(api, accountId),
              { concurrency: 4 },
            ),
          ),
        ),
      ),
    ),
    bindings: bindings.list().pipe(
      // No single tracker is at fault; the first registered one carries the report.
      Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
    ),
  }).pipe(
    Effect.map(({ trackers, accounts, bindings: bound }) => {
      const all = [...bound];
      return {
        trackers,
        accounts,
        bindings: Object.fromEntries(all.filter(([, binding]) => binding.accountId === undefined)),
        accountBindings: Object.fromEntries(
          all.filter(([, binding]) => binding.accountId !== undefined),
        ),
      };
    }),
  );

  const disconnect = Effect.fn("IssueTrackerConnections.disconnect")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ) {
    const secretName = issueTrackerSecretName(api.kind, accountId);
    const previous = yield* secrets.get(secretName).pipe(Effect.catch(() => Effect.succeedNone));
    yield* secrets
      .remove(secretName)
      .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be removed.")));
    // Bindings to an account nobody is signed into would only produce errors in every listing.
    yield* bindings.removeAccount({ tracker: api.kind, accountId }).pipe(
      Effect.mapError(secretFailure(api.kind, "The project bindings could not be cleared.")),
      Effect.tapCause((bindingCause) => {
        if (Option.isNone(previous)) return Effect.void;
        const restoreFailed = secretFailure(
          api.kind,
          "Could not clear project bindings or restore the credential. Reconnect this account.",
        );
        return secrets
          .set(secretName, previous.value)
          .pipe(
            Effect.mapError((error) => restoreFailed(new AggregateError([bindingCause, error]))),
          );
      }),
    );
    if (accountId === null) {
      primaryDisconnectEpochs.set(api.kind, (primaryDisconnectEpochs.get(api.kind) ?? 0) + 1);
    }
    return disconnected(api, accountId);
  }, Effect.uninterruptible);

  /** Whether another of the tracker's accounts already holds this exact credential. */
  const heldElsewhere = Effect.fn("IssueTrackerConnections.heldElsewhere")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) {
    const wanted = decoder.decode(encodeIssueTrackerCredential(credential));
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")),
    );
    const others = [
      null,
      ...saved
        .filter((account) => account.tracker === api.kind)
        .map((account) => account.accountId),
    ].filter((other) => other !== accountId);
    for (const other of others) {
      const stored = yield* secrets
        .get(issueTrackerSecretName(api.kind, other))
        .pipe(Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")));
      if (Option.isSome(stored) && decoder.decode(stored.value) === wanted) return true;
    }
    return false;
  });

  const connect: IssueTrackerConnections["Service"]["connect"] = Effect.fn(
    "IssueTrackerConnections.connect",
  )(function* (input) {
    const api = yield* requireTracker(input.tracker);
    if (api.standalone.mcpServer !== undefined) {
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "failed",
        detail: "This tracker is an MCP server. Change it in Settings → Source control & issues.",
      });
    }
    const addAccount = input.addAccount === true;
    const token = input.token;
    if (token === null) {
      if (addAccount) {
        return yield* new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "failed",
          detail: "A new account needs a credential.",
        });
      }
      return yield* accountLock.withPermits(1)(
        Effect.flatMap(requireAccount(api.kind, input.accountId), (existing) =>
          disconnect(api, existing),
        ),
      );
    }
    const wanted = api.standalone.credential.fields ?? [];
    const missing = wanted.find((field) => input.fields?.[field.key] === undefined);
    if (missing !== undefined) {
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "rejected",
        detail: `${api.standalone.displayName} needs its ${missing.label.toLowerCase()} too.`,
      });
    }
    const credential: IssueTrackerCredential = {
      token,
      fields: Object.fromEntries(wanted.map((field) => [field.key, input.fields![field.key]!])),
    };
    const disconnectEpoch =
      input.accountId === undefined && !addAccount
        ? (primaryDisconnectEpochs.get(api.kind) ?? 0)
        : undefined;
    // The tracker is asked before the lock, so a slow probe never holds up other settings.
    const probed = yield* api.probeCredential(credential).pipe(
      Effect.mapError(
        (error) =>
          new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: error.reason === "unauthenticated" ? "rejected" : "failed",
            detail: IssueService.trackerDetail(error),
            cause: error,
          }),
      ),
    );
    const accountId = yield* accountLock.withPermits(1)(
      Effect.gen(function* () {
        const accountId = addAccount
          ? IssueTrackerAccountId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError(secretFailure(api.kind, "The account could not be created.")),
                ),
            )
          : yield* requireAccount(api.kind, input.accountId);
        if (
          disconnectEpoch !== undefined &&
          (primaryDisconnectEpochs.get(api.kind) ?? 0) !== disconnectEpoch
        ) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This account was disconnected while checking the credential.",
          });
        }
        if (yield* heldElsewhere(api, accountId, credential)) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This credential is already connected as another account.",
          });
        }
        yield* secrets
          .set(
            issueTrackerSecretName(api.kind, accountId),
            encodeIssueTrackerCredential(credential),
          )
          .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be stored.")));
        if (addAccount && accountId !== null) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* bindings.addAccount({ tracker: api.kind, accountId, createdAt }).pipe(
            Effect.tapError(() =>
              Effect.ignore(secrets.remove(issueTrackerSecretName(api.kind, accountId))),
            ),
            Effect.mapError(secretFailure(api.kind, "The account could not be saved.")),
          );
        }
        return accountId;
      }),
    );
    return {
      ...api.standalone,
      ...accountFields(accountId),
      connected: true,
      account: probed.account,
      detail: null,
      ...(probed.workspace === undefined ? {} : { workspace: probed.workspace }),
      scopes: probed.scopes,
      fields: credential.fields,
    };
  });

  const bindProject: IssueTrackerConnections["Service"]["bindProject"] = Effect.fn(
    "IssueTrackerConnections.bindProject",
  )(function* (input) {
    if (input.binding === null) {
      // Older clients cannot see a project bound with an added account and offer it as unbound;
      // an unbind that does not name the binding's account leaves it alone.
      const current = (yield* bindings
        .list(input.projectId)
        .pipe(
          Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
        )).get(input.projectId);
      if (current !== undefined && current.accountId !== input.accountId) return;
    } else {
      yield* requireAccount(
        (yield* requireTracker(input.binding.tracker)).kind,
        input.binding.accountId,
      );
    }
    // Unbinding names no tracker; the first registered one carries any report.
    const tracker = input.binding?.tracker ?? anyTracker;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* bindings
      .set({ projectId: input.projectId, binding: input.binding, updatedAt })
      .pipe(Effect.mapError(secretFailure(tracker, "The project binding could not be saved.")));
  }, accountLock.withPermits(1));

  const probeDraft: IssueTrackerConnections["Service"]["probeDraft"] = Effect.fn(
    "IssueTrackerConnections.probeDraft",
  )(function* (input) {
    const tracker = IssueTrackerKind.make(input.config.issueTracker?.kind ?? "mcp-draft");
    const failed = (detail: string, reason: "rejected" | "failed" = "failed") =>
      new IssueTrackerConnectionError({ tracker, reason, detail });
    if (input.config.issueTracker?.signIn === "oauth") {
      return yield* failed("Save the tracker, then sign in to it.", "rejected");
    }
    const saved = yield* settings.getSettings.pipe(
      Effect.mapError(secretFailure(tracker, "The saved servers could not be read.")),
    );
    const draft = materializeDraft({
      config: input.config,
      server: input.server,
      saved: saved.mcpServers,
    });
    if ("problem" in draft) return yield* failed(draft.problem, "rejected");
    const setup = yield* setupOf(input.server ?? McpServerName.make("draft"), {
      ...draft.config,
      issueTracker: draft.config.issueTracker ?? { kind: tracker, name: "Draft" },
    }).pipe(Effect.provideContext(services));
    if (setup === null || setup.problem !== undefined) {
      return yield* failed(setup?.problem ?? "This is not an issue tracker.", "rejected");
    }
    const { make: makeTracker } = yield* Effect.promise(
      () => import("@t3tools/issue-tracker-mcp/server/driver"),
    );
    // The scope ends the server's process on any exit, a timeout or a cancelled request included.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const started = yield* makeTracker(setup);
        const probed = yield* started.probe;
        return {
          displayName: probed.displayName,
          scopeNoun: probed.scopeNoun,
          account: probed.account,
          scopes: probed.scopes,
        };
      }),
    ).pipe(
      Effect.provideContext(services),
      Effect.timeoutOrElse({
        duration: Duration.seconds(20),
        orElse: () => Effect.fail(failed("The MCP server did not answer in time.")),
      }),
      Effect.mapError((error) =>
        isConnectionError(error)
          ? error
          : failed(
              IssueService.trackerDetail(error),
              error.reason === "unauthenticated" ? "rejected" : "failed",
            ),
      ),
    );
  });

  return IssueTrackerConnections.of({ list, connect, bindProject, probeDraft });
});

export const layer = Layer.effect(IssueTrackerConnections, make);
