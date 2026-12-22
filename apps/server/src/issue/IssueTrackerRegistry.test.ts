// oxlint-disable effecttsgo/node-builtin-import -- the fake servers are real processes and sockets.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import {
  IssueTrackerKind,
  McpServerName,
  ProjectId,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { answer, type Scenario } from "@t3tools/issue-tracker-mcp/testing/fakeServer";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import { makeSaveMcpServers } from "./saveMcpServers.ts";

const TOKEN = "tok_secret_value";
const FAKE = NodeURL.fileURLToPath(
  import.meta.resolve("@t3tools/issue-tracker-mcp/testing/fakeServer"),
);
const SAMPLE = IssueTrackerKind.make("mcp-sample");
const WEB = ProjectId.make("web");
const listInput = {
  cwd: "/w",
  host: SAMPLE,
  scope: "5",
  involvement: "all",
  state: "open",
  limit: 2,
  sort: "updated",
} as const;

const mark = (name = "Sample", kind: string = SAMPLE) => ({ issueTracker: { kind, name } });

/** The fake server's settings, its scenario and its log, which hold one line per start and call. */
const fakeServer = Effect.acquireRelease(
  Effect.sync(() => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tracker-registry-"));
    const logPath = NodePath.join(directory, "log");
    const scenarioPath = NodePath.join(directory, "scenario.json");
    const script = (scenario: Scenario) =>
      NodeFS.writeFileSync(scenarioPath, JSON.stringify(scenario));
    script({});
    const transport: McpServerTransport = {
      type: "stdio",
      command: process.execPath,
      args: [FAKE, "serve"],
      env: [
        { name: "FAKE_LOG", value: logPath, sensitive: false },
        { name: "FAKE_SCENARIO", value: scenarioPath, sensitive: false },
        { name: "TRACKER_TOKEN", value: TOKEN, sensitive: true },
      ],
    };
    const log = () =>
      NodeFS.existsSync(logPath)
        ? NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    const starts = () => log().filter((entry) => entry.start);
    /** Resolves once the servers have been sent `count` calls of a tool in all. */
    const called = (tool: string, count: number) =>
      Effect.callback<void>((resume) => {
        const check = () => {
          if (log().filter((entry) => entry.tool === tool).length >= count) resume(Effect.void);
        };
        const watcher = NodeFS.watch(directory, check);
        check();
        return Effect.sync(() => watcher.close());
      });
    return { directory, transport, script, starts, called };
  }),
  ({ directory }) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
);

/** An HTTP server on a free port, and its address. `handle` gets each request with its body. */
const httpServer = (
  handle: (
    request: NodeHttp.IncomingMessage,
    body: string,
    send: (status: number, value?: object) => void,
  ) => void,
) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const created = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () =>
          handle(request, body, (status, value) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(value === undefined ? "" : JSON.stringify(value));
          }),
        );
      });
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
    }),
    (created) =>
      Effect.sync(() => {
        created.closeAllConnections();
        created.close();
      }),
  ).pipe(
    Effect.map((created) => {
      const address = created.address();
      return `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    }),
  );

const layerTrackers = () =>
  IssueTrackerConnections.layer.pipe(
    Layer.provideMerge(IssueTrackerRegistry.layer),
    Layer.provideMerge(McpClientOAuth.layer),
    Layer.provideMerge(Layer.mergeAll(GitVcsDriver.layer, VcsDriverRegistry.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        IssueTrackerBindings.layer,
        ServerSettings.layer,
        VcsProcess.layer,
        VcsProjectConfig.layer,
        SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(ServerSecretStore.layer, ProcessRunner.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.fresh(SqlitePersistence.layerMemory),
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tracker-registry-" })),
        ManagedPolicy.layerTest(),
        FetchHttpClient.layer,
        FeatureFlags.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** Saves servers the way the settings request does, with the bindings that go with them. */
const save = Effect.fnUntraced(function* (servers: Record<string, McpServerConfig | null>) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const saveMcpServers = yield* makeSaveMcpServers;
  return yield* saveMcpServers(servers, settings.updateSettings({ mcpServers: servers }));
});

const api = (kind = SAMPLE) =>
  Effect.gen(function* () {
    const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
    const tracker = yield* registry.get(kind);
    if (tracker === null) return yield* Effect.die(new Error(`No tracker ${kind}`));
    return tracker;
  });

const added = Effect.gen(function* () {
  const { trackers } = yield* (yield* IssueTrackerConnections.IssueTrackerConnections).list;
  return trackers.filter((tracker) => tracker.mcpServer !== undefined);
});

describe("trackers added in Settings", () => {
  it.effect("lists issues over stdio, follows a rename, and unbinds a removed tracker", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
      const bindings = connections.list.pipe(Effect.map((list) => list.bindings));

      // Off for agents, still a tracker.
      yield* save({ sample: { enabled: false, transport: fake.transport, ...mark() } });
      const listed = yield* (yield* api()).listIssues(listInput);
      expect(listed.items.length).toBeGreaterThan(0);
      expect(fake.starts()).toHaveLength(1);
      expect(fake.starts()[0].env.TRACKER_TOKEN).toBe(TOKEN);

      yield* connections.bindProject({
        projectId: WEB,
        binding: { tracker: SAMPLE, scope: "5" },
      });
      yield* save({ sample: { enabled: false, transport: fake.transport, ...mark("Renamed") } });
      expect(yield* added).toMatchObject([
        { tracker: SAMPLE, displayName: "Renamed", mcpServer: "sample", connected: true },
      ]);
      expect(yield* bindings).toMatchObject({ web: { tracker: SAMPLE, scope: "5" } });
      expect(JSON.stringify(yield* connections.list)).not.toContain(TOKEN);

      yield* save({ sample: null });
      expect(yield* added).toEqual([]);
      expect(yield* registry.get(SAMPLE)).toBeNull();
      expect(yield* bindings).toEqual({});

      // A file edited by hand leaves its bindings, which a new tracker of the kind must not take.
      const repository = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
      yield* repository.set({
        projectId: WEB,
        binding: { tracker: SAMPLE, scope: "5" },
        updatedAt: "2026-07-01T00:00:00Z",
      });
      yield* save({ other: { enabled: true, transport: fake.transport, ...mark() } });
      expect(yield* bindings).toEqual({});
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("lists issues over http, and a server that is down leaves the others alone", () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const base = yield* httpServer((request, body, send) => {
        seen.push(request.headers.authorization);
        const result = answer(JSON.parse(body));
        if (result === null) send(202);
        else send(200, result);
      });
      yield* save({
        sample: {
          enabled: true,
          transport: {
            type: "http",
            url: `${base}/mcp`,
            headers: [{ name: "Authorization", value: `Bearer ${TOKEN}`, sensitive: true }],
          },
          ...mark(),
        },
        down: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/nonexistent/tracker-mcp",
            args: [],
            env: [{ name: "KEY", value: TOKEN, sensitive: true }],
          },
          ...mark("Down", "mcp-down"),
        },
      });

      expect((yield* (yield* api()).listIssues(listInput)).items.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set([`Bearer ${TOKEN}`]));

      const { trackers } = yield* (yield* IssueTrackerConnections.IssueTrackerConnections).list;
      expect(trackers.map(({ tracker, detail }) => [tracker, detail === null])).toEqual([
        ["linear", true],
        ["jira", true],
        [SAMPLE, true],
        ["mcp-down", false],
      ]);
      const failure = yield* (yield* api(IssueTrackerKind.make("mcp-down")))
        .listIssues(listInput)
        .pipe(Effect.flip);
      expect(JSON.stringify([trackers, failure, failure.message])).not.toContain(TOKEN);
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("signs in with OAuth, renews a refused token, and asks again once it is revoked", () =>
    Effect.gen(function* () {
      const accepted = new Set(["token-one"]);
      const seen: Array<string> = [];
      let toolLists = 0;
      let revoked = false;
      const base: string = yield* httpServer((request, body, send) => {
        switch ((request.url ?? "").split("?")[0]) {
          case "/mcp": {
            // Discovery asks without a token where to sign in.
            if (request.headers.authorization !== undefined) {
              seen.push(request.headers.authorization);
            }
            if (!accepted.has(request.headers.authorization?.replace("Bearer ", "") ?? "")) {
              return send(401, {});
            }
            if (body.includes('"tools/list"')) toolLists += 1;
            const result = answer(JSON.parse(body));
            return result === null ? send(202) : send(200, result);
          }
          case "/.well-known/oauth-authorization-server":
            return send(200, {
              issuer: base,
              authorization_endpoint: `${base}/authorize`,
              token_endpoint: `${base}/token`,
              registration_endpoint: `${base}/register`,
            });
          case "/register":
            return send(201, { client_id: "registered" });
          case "/token":
            if (revoked) return send(400, { error: "invalid_grant" });
            return body.includes("grant_type=refresh_token")
              ? send(200, { access_token: "token-two", expires_in: 3600 })
              : send(200, { access_token: "token-one", expires_in: 3600, refresh_token: "renew" });
          default:
            return send(404, {});
        }
      });
      const transport = {
        type: "http" as const,
        url: `${base}/mcp`,
        // Left from signing in with a token, and not what is sent any more.
        headers: [{ name: "Authorization", value: `Bearer ${TOKEN}`, sensitive: true }],
      };
      const config: McpServerConfig = {
        enabled: false,
        transport,
        issueTracker: { kind: SAMPLE, name: "Sample", signIn: "oauth" },
      };
      yield* save({ sample: config });
      expect(yield* added).toMatchObject([{ account: null, signIn: "signed-out" }]);
      expect(seen).toEqual([]);

      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server = { name: McpServerName.make("sample"), transport };
      const signIn = Effect.gen(function* () {
        const { authorizationUrl } = yield* oauth.start(server);
        const asked = new URL(authorizationUrl).searchParams;
        yield* oauth.complete(
          server,
          `${asked.get("redirect_uri")}?code=code&state=${asked.get("state")}`,
        );
      });
      yield* signIn;
      expect(yield* added).toMatchObject([
        { account: expect.any(String), detail: null, signIn: "signed-in" },
      ]);
      expect(new Set(seen)).toEqual(new Set(["Bearer token-one"]));

      accepted.clear();
      accepted.add("token-two");
      expect((yield* (yield* api()).listIssues(listInput)).items.length).toBeGreaterThan(0);
      expect(seen.at(-1)).toBe("Bearer token-two");

      accepted.clear();
      revoked = true;
      const failure = yield* (yield* api()).listIssues(listInput).pipe(Effect.flip);
      expect(failure).toMatchObject({
        reason: "unauthenticated",
        detail: expect.stringContaining("Sign in to the tracker"),
      });
      const [after] = yield* added;
      expect(after).toMatchObject({ account: null, signIn: "signed-out" });
      expect(JSON.stringify([failure, failure.message, after])).not.toMatch(/token-|renew/);

      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const draft = yield* connections.probeDraft({ config }).pipe(Effect.flip);
      expect(draft.detail).toContain("then sign in");

      revoked = false;
      accepted.add("token-one");
      yield* signIn;
      yield* added;
      // Signing out ends the connection: someone else may sign in next.
      const listed = toolLists;
      yield* oauth.signOut(server);
      expect(yield* added).toMatchObject([{ account: null, signIn: "signed-out" }]);
      yield* signIn;
      expect(yield* added).toMatchObject([{ detail: null, signIn: "signed-in" }]);
      expect(toolLists).toBe(listed + 1);

      // The same when the request that finds out has to connect first.
      yield* oauth.signOut(server);
      expect(yield* added).toMatchObject([{ signIn: "signed-out" }]);
      yield* signIn;
      accepted.clear();
      revoked = true;
      const connecting = yield* (yield* api()).listIssues(listInput).pipe(Effect.flip);
      expect(connecting.detail).toContain("Sign in to the tracker");
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("keeps the first of two hand-written servers with one kind and says why", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const config = { enabled: true, transport: fake.transport };
      const settings = ServerSettings.ServerSettingsService.layerTest({
        mcpServers: {
          first: { ...config, ...mark("First") },
          second: { ...config, ...mark("Second") },
          "sign-in": {
            enabled: true,
            transport: {
              type: "http",
              url: "https://tracker.example/mcp",
              headers: [],
              oauth: { clientId: "client" },
            },
            ...mark("Sign in", "mcp-sign-in"),
          },
        },
      });
      const trackers = yield* added.pipe(
        Effect.provide(
          Layer.fresh(
            IssueTrackerConnections.layer.pipe(
              Layer.provide(IssueTrackerRegistry.layer),
              Layer.provide(settings),
            ),
          ),
        ),
      );
      expect(trackers).toMatchObject([
        { displayName: "First", detail: null },
        { displayName: "Second", detail: "Another server already uses this tracker." },
        { displayName: "Sign in", detail: expect.stringContaining("has an OAuth client") },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("refuses to save a tracker whose identity is not its own", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const config = { enabled: true, transport: fake.transport };
      yield* save({ sample: { ...config, ...mark() } });
      const refused = (servers: Record<string, McpServerConfig>) =>
        save(servers).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

      expect(
        yield* refused({ sample: { ...config, ...mark() }, twin: { ...config, ...mark("Twin") } }),
      ).toContain("are both the issue tracker mcp-sample");
      expect(yield* refused({ sample: { ...config, ...mark("Sample", "mcp-other") } })).toContain(
        "its kind cannot change",
      );
      const http = (transport: object) => ({
        remote: {
          enabled: true,
          transport: {
            type: "http" as const,
            url: "https://t.example/mcp",
            headers: [],
            ...transport,
          },
          ...mark("Remote", "mcp-remote"),
        },
      });
      expect(yield* refused(http({ url: "http://tracker.example/mcp" }))).toContain(
        "must be https",
      );
      expect(yield* refused(http({ oauth: { clientId: "client" } }))).toContain("OAuth");
      const signIn = { issueTracker: { ...mark().issueTracker, signIn: "oauth" as const } };
      expect(yield* refused({ sample: { ...config, ...signIn } })).toContain(
        "Only a server with a URL can sign in",
      );

      const settings = yield* ServerSettings.ServerSettingsService;
      expect(Object.keys((yield* settings.getSettings).mcpServers)).toEqual(["sample"]);
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("saves other settings beside a mistake made in the file", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const twin = { enabled: true, transport: { ...fake.transport, env: [] } };
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
        NodeFS.writeFileSync(
          settingsPath,
          JSON.stringify({
            mcpServers: { first: { ...twin, ...mark("First") }, second: { ...twin, ...mark() } },
          }),
        );
      });
      const settings = yield* ServerSettings.ServerSettingsService;
      const { defaultThreadEnvMode } = yield* settings.getSettings;
      const other = defaultThreadEnvMode === "local" ? "worktree" : "local";
      const saved = yield* settings.updateSettings({ defaultThreadEnvMode: other });
      expect(saved.defaultThreadEnvMode).toBe(other);
      expect(Object.keys(saved.mcpServers)).toEqual(["first", "second"]);

      yield* save({ second: null });
      expect(Object.keys((yield* settings.getSettings).mcpServers)).toEqual(["first"]);
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("ignores a tracker that a project's own servers declare", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const settings = yield* ServerSettings.ServerSettingsService;
      const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [WEB]: {
            mcpServers: { sample: { enabled: true, transport: fake.transport, ...mark() } },
          },
        },
      });
      expect(yield* registry.custom).toEqual([]);
      expect(yield* registry.isStandalone(SAMPLE)).toBe(false);
      expect(fake.starts()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );

  it.effect("tests a draft with the saved secret and ends its server", () =>
    Effect.gen(function* () {
      const fake = yield* fakeServer;
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const server = McpServerName.make("sample");
      yield* save({ sample: { enabled: false, transport: fake.transport, ...mark() } });
      const settings = yield* ServerSettings.ServerSettingsService;
      const redacted = ServerSettings.redactServerSettingsForClient(yield* settings.getSettings, {
        secretReferences: true,
      }).mcpServers.sample!;
      expect(JSON.stringify(redacted)).not.toContain(TOKEN);

      const probed = yield* connections.probeDraft({ server, config: redacted });
      expect(probed).toMatchObject({ displayName: "Sample Tracker" });
      expect(JSON.stringify(probed)).not.toContain(TOKEN);
      const [start] = fake.starts();
      expect(start.env.TRACKER_TOKEN).toBe(TOKEN);
      expect(() => process.kill(start.pid, 0)).toThrow();

      // A secret with no saved value is asked for again instead of being sent empty.
      const unknown = yield* connections.probeDraft({ config: redacted }).pipe(Effect.flip);
      expect(unknown.detail).toContain("Enter TRACKER_TOKEN again");

      // Cancelling the test ends the server too.
      fake.script({ hang: ["issues_probe"] });
      const hanging = yield* connections
        .probeDraft({ server, config: redacted })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* fake.called("issues_probe", 3);
      yield* Fiber.interrupt(hanging);
      expect(() => process.kill(fake.starts()[1].pid, 0)).toThrow();
    }).pipe(Effect.scoped, Effect.provide(layerTrackers())),
  );
});
