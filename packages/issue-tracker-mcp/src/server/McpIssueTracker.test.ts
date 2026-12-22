// oxlint-disable effecttsgo/node-builtin-import -- the fake servers are real processes and sockets.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  IssueCommentsPage,
  IssueDetail,
  IssueListEntry,
  IssueTrackerKind,
  McpServerName,
  ProjectId,
  type McpServerTransport,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { answer, type Scenario } from "../testing/fakeServer.ts";
import {
  compileIssueUrlTemplate,
  compileIssueUrlTemplates,
  matchIssueUrl,
} from "./issueUrlTemplates.ts";
import * as McpIssueTracker from "./McpIssueTracker.ts";

const decodeIssueListEntry = Schema.decodeEffect(IssueListEntry);
const decodeIssueDetail = Schema.decodeEffect(IssueDetail);
const decodeIssueCommentsPage = Schema.decodeEffect(IssueCommentsPage);

const TOKEN = "tok_secret_value";
const FAKE = NodeURL.fileURLToPath(new URL("../testing/fakeServer.ts", import.meta.url));
const KIND = IssueTrackerKind.make("mcp-sample");
const SERVER = McpServerName.make("sample");
const NAME = "Sample Tracker";

const stdioTransport = (command = process.execPath): McpServerTransport => ({
  type: "stdio",
  command,
  args: [FAKE, "serve"],
  env: [
    { name: "TRACKER_TOKEN", value: TOKEN, sensitive: true },
    { name: "TRACKER_MODE", value: "t3", sensitive: false },
  ],
});

const httpTransport = (url: string, token = TOKEN): McpServerTransport => ({
  type: "http",
  url,
  headers: [{ name: "Authorization", value: `Bearer ${token}`, sensitive: true }],
});

/** A tracker whose server is the fake script, with its log and scenario on disk. */
const setup = Effect.fnUntraced(function* (
  transport: McpServerTransport = stdioTransport(),
  problem?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const children: ChildProcessSpawner.ChildProcessHandle[] = [];
  const spawned = ChildProcessSpawner.make((command) =>
    spawner
      .spawn(command)
      .pipe(Effect.tap((handle) => Effect.sync(() => void children.push(handle)))),
  );
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mcp-tracker-"))),
    (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
  );
  const logPath = NodePath.join(directory, "log");
  const scenarioPath = NodePath.join(directory, "scenario.json");
  const script = (scenario: Scenario) =>
    NodeFS.writeFileSync(scenarioPath, JSON.stringify(scenario));
  script({});
  const tracker = yield* McpIssueTracker.make({
    kind: KIND,
    name: NAME,
    server: SERVER,
    ...(problem === undefined ? { transport } : { problem }),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawned),
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          TRACKER_HOST_ONLY: "visible",
          FAKE_LOG: logPath,
          FAKE_SCENARIO: scenarioPath,
        }),
      ),
    ),
  );
  const log = () =>
    NodeFS.existsSync(logPath)
      ? NodeFS.readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return {
    tracker,
    script,
    children,
    starts: () => log().filter((entry) => entry.start),
    calls: (tool: string) => log().filter((entry) => entry.tool === tool),
  };
});

const platform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, NodeServices.layer);

const target = { cwd: "/w", host: KIND, scope: "5", key: "4217" };
const listInput = {
  ...target,
  involvement: "all",
  state: "open",
  limit: 2,
  sort: "updated",
} as const;

const written = {
  key: "4217",
  displayKey: "ACME-4217",
  url: "https://portal.example/tasks/4217",
};

const served = {
  tracker: KIND,
  host: KIND,
  scope: "5",
  projectId: ProjectId.make("web"),
  projectTitle: "web",
};

const apiOf = (tracker: McpIssueTracker.McpTracker): Effect.Effect<StandaloneApi> => tracker.api;
type StandaloneApi = Effect.Success<McpIssueTracker.McpTracker["api"]>;

describe("McpIssueTracker over stdio", () => {
  it.live("describes itself from the server and answers T3's shapes", () =>
    Effect.gen(function* () {
      const { tracker, starts, calls } = yield* setup();
      const api = yield* apiOf(tracker);
      expect(api.standalone).toEqual({
        tracker: KIND,
        displayName: NAME,
        host: KIND,
        scopeNoun: "project",
        mcpServer: SERVER,
        credential: { label: "MCP server", helpUrl: null },
      });
      expect(api.capabilities).toMatchObject({ create: true, search: true, labels: false });
      expect(yield* api.probeCredential({ token: "", fields: {} })).toEqual({
        account: "Alex Sample",
        workspace: "portal.example",
        scopes: [
          { key: "5", name: "Purchases 2026" },
          { key: "8", name: "IT requests" },
        ],
      });
      expect((yield* tracker.probe).displayName).toBe("Sample Tracker");

      const page = yield* api.listIssues(listInput);
      for (const item of page.items) {
        expect(item).not.toHaveProperty("scope");
        yield* decodeIssueListEntry({ ...item, ...served });
      }
      expect(page.nextCursor).not.toBeNull();

      const detail = yield* api.getIssue(target);
      yield* decodeIssueDetail({
        ...detail,
        ...served,
        writable: true,
        capabilities: api.capabilities,
      });
      expect(detail.comments.map((comment) => comment.id)).toEqual(["9001", "9004", "9003"]);
      expect(detail.comments[0]?.internal).toBe(true);
      expect(detail.comments[1]).not.toHaveProperty("internal");

      expect(yield* api.locateIssue!({ key: "ACME-4217" })).toEqual({ scope: "5", key: "4217" });
      expect(calls("issues_get").at(-1)?.args).toEqual({ key: "ACME-4217" });

      const older = yield* api.getComments({ ...target, cursor: "c" });
      yield* decodeIssueCommentsPage(older);
      expect(older.nextCursor).toBeNull();

      // What the tracker cannot search is an empty page, not a failed listing.
      expect(
        yield* api.listIssues({ ...listInput, involvement: "mentioned", viewer: "x" }),
      ).toEqual({ items: [], nextCursor: null });

      expect(calls("issues_list").map((call) => call.args)).toEqual([
        { scope: "5", state: "open", involvement: "all", sort: "updated", limit: 2 },
      ]);
      expect(calls("issues_comments")[0]?.args).toEqual({ key: "4217", cursor: "c" });
      // One process serves everything; it gets the saved variables beside the host's own.
      expect(starts()).toEqual([
        {
          start: true,
          pid: expect.any(Number),
          argv: ["serve"],
          env: { TRACKER_TOKEN: TOKEN, TRACKER_MODE: "t3", TRACKER_HOST_ONLY: "visible" },
        },
      ]);
    }).pipe(platform),
  );

  it.live("recognises the links its server describes, and no others", () =>
    Effect.gen(function* () {
      const { tracker } = yield* setup();
      const api = yield* apiOf(tracker);
      expect(api.parseIssueUrl(new URL("https://portal.example/tasks/4217?x=1"))).toEqual({
        host: KIND,
        workspace: "portal.example",
        scope: null,
        key: "4217",
      });
      expect(api.parseIssueUrl(new URL("https://github.com/acme/web/issues/1"))).toBeNull();
      expect(api.parseIssueUrl(new URL("https://elsewhere.example/tasks/1"))).toBeNull();
    }).pipe(platform),
  );

  it.live("keeps a half-done create, fails a half-done update, and reports failures", () =>
    Effect.gen(function* () {
      const { tracker, script } = yield* setup();
      const api = yield* apiOf(tracker);
      const create = { ...target, title: "Fix the form", body: "", labels: [], assignees: [] };
      expect(yield* api.create!(create)).toEqual({
        key: "9001",
        displayKey: "ACME-9001",
        url: "https://portal.example/tasks/9001",
      });

      const update = yield* Effect.flip(api.update!({ ...target, title: "Report" }));
      expect(update.reason).toBe("failed");
      expect(update.detail).toContain("Saved: title. Failed: assignees");

      const failureOf = (result: string | object) => {
        script({ results: { issues_get: result } });
        return Effect.flip(api.getIssue(target));
      };
      expect(yield* failureOf("error-unauthenticated")).toMatchObject({
        reason: "unauthenticated",
      });
      expect(yield* failureOf("error-rate-limited")).toMatchObject({
        reason: "rate-limited",
        retryAt: 1_790_000_000_000,
      });
      expect(yield* failureOf("error-not-found")).toMatchObject({ reason: "not-found" });
      expect(
        yield* failureOf({
          content: [{ type: "text", text: "read-only" }],
          structuredContent: { code: "tool_disabled", reason: "read_only_mode" },
          isError: true,
        }),
      ).toMatchObject({ reason: "missing-tool", detail: "read-only" });
      // Every secret the server echoes back is taken out: a variable marked sensitive, and the
      // credential of an authorization header.
      const plain = yield* failureOf({
        content: [{ type: "text", text: `bad parameters ${TOKEN} ${"x".repeat(5_000)}` }],
        isError: true,
      });
      expect(plain.reason).toBe("failed");
      expect(plain.detail).toMatch(/^bad parameters <secret> x+$/u);
      expect(plain.detail.length).toBeLessThanOrEqual(1_000);

      script({ results: { issues_comment: "error-unknown-outcome" } });
      const unknown = yield* Effect.flip(api.comment!({ ...target, body: "Hello" }));
      expect(unknown.detail).toContain("outcome is unknown");
    }).pipe(platform),
  );

  it.live("does not repeat a write when the server dies, and reconnects for the next call", () =>
    Effect.gen(function* () {
      const { tracker, script, starts, calls, children } = yield* setup();
      const api = yield* apiOf(tracker);
      yield* api.getViewer(target);
      // Gone while idle: noticed before anything is sent, so even a write goes through.
      yield* children[0]!.kill();
      script({
        results: { issues_comment: { content: [], structuredContent: written, isError: false } },
      });
      yield* api.comment!({ ...target, body: "Hello" });
      expect(starts()).toHaveLength(2);
      script({ die: ["issues_comment"] });
      const lost = yield* Effect.flip(api.comment!({ ...target, body: "Hello" }));
      expect(lost.reason).toBe("failed");
      expect(lost.detail).toContain("result is unknown");
      expect(JSON.stringify(lost)).not.toContain(TOKEN);

      expect(yield* api.getViewer(target)).toBe("Alex Sample");
      expect(calls("issues_comment")).toHaveLength(2);
      expect(starts()).toHaveLength(3);
    }).pipe(platform),
  );

  it.live("names a missing tool and a command that cannot start, without starting it again", () =>
    Effect.gen(function* () {
      const { tracker, script, starts } = yield* setup();
      script({ without: ["issues_set_state"] });
      const api = yield* apiOf(tracker);
      expect(yield* Effect.flip(api.setState!({ ...target, state: "Completed" }))).toMatchObject({
        reason: "missing-tool",
      });

      const outdated = yield* setup();
      outdated.script({ without: ["server/discover"] });
      expect(yield* Effect.flip(outdated.tracker.probe)).toMatchObject({
        detail: expect.stringContaining("did not accept MCP version 2026-07-28"),
      });

      const absent = yield* setup(stdioTransport("t3-no-such-command"));
      const degraded = yield* apiOf(absent.tracker);
      expect(degraded.capabilities.create).toBe(false);
      for (const _ of [1, 2, 3]) {
        expect(yield* Effect.flip(degraded.listIssues(listInput))).toMatchObject({
          reason: "missing-tool",
          detail: expect.stringContaining("t3-no-such-command could not be started"),
        });
      }
      expect(starts()).toHaveLength(1);
    }).pipe(platform),
  );

  it.live("keeps a server that cannot be described from being asked again until it is probed", () =>
    Effect.gen(function* () {
      const { tracker, script, starts } = yield* setup();
      script({ results: { issues_probe: "error-unauthenticated" } });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const api = yield* apiOf(tracker);
        expect(yield* Effect.flip(api.listIssues(listInput))).toMatchObject({
          reason: "unauthenticated",
        });
      }
      const asked = starts().length;
      expect(asked).toBeLessThanOrEqual(2);
      script({});
      yield* tracker.probe;
      const api = yield* apiOf(tracker);
      expect(api.capabilities.create).toBe(true);
      expect((yield* api.listIssues(listInput)).items.length).toBeGreaterThan(0);
    }).pipe(platform),
  );

  it.live("answers a tracker with an unusable setting with that setting, starting nothing", () =>
    Effect.gen(function* () {
      const { tracker, starts } = yield* setup(undefined, "OAuth sign-in is not supported here.");
      const api = yield* apiOf(tracker);
      expect(yield* Effect.flip(api.getViewer(target))).toMatchObject({
        reason: "unauthenticated",
        detail: "OAuth sign-in is not supported here.",
      });
      expect(starts()).toEqual([]);
    }).pipe(platform),
  );

  it.live("never sends a header over plain http to another machine", () =>
    Effect.gen(function* () {
      const { tracker, starts } = yield* setup(httpTransport("http://mcp.example/mcp"));
      const api = yield* apiOf(tracker);
      expect(yield* Effect.flip(api.getViewer(target))).toMatchObject({
        reason: "unauthenticated",
      });
      const withLogin = yield* setup(httpTransport("https://user:pass@mcp.example/mcp"));
      expect(yield* Effect.flip((yield* apiOf(withLogin.tracker)).getViewer(target))).toMatchObject(
        {
          reason: "unauthenticated",
        },
      );
      expect(starts()).toEqual([]);
    }).pipe(platform),
  );
});

/** The fake over Streamable HTTP on loopback, keeping each request's Authorization header. */
const httpServer = Effect.acquireRelease(
  Effect.callback<{ url: string; authorizations: string[]; server: NodeHttp.Server }>((resume) => {
    const authorizations: string[] = [];
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        authorizations.push(request.headers.authorization ?? "");
        if (request.headers.authorization !== `Bearer ${TOKEN}`) {
          response.writeHead(401).end();
          return;
        }
        const reply = answer(JSON.parse(body));
        if (reply === null) response.writeHead(202).end();
        else
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(reply));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resume(Effect.succeed({ url: `http://127.0.0.1:${port}/mcp`, authorizations, server }));
    });
  }),
  ({ server }) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

describe("McpIssueTracker over HTTP", () => {
  it.live("sends the configured headers and says a refused one without echoing it", () =>
    Effect.gen(function* () {
      const { url, authorizations } = yield* httpServer;
      const { tracker } = yield* setup(httpTransport(url));
      const api = yield* apiOf(tracker);
      expect(yield* api.getViewer(target)).toBe("Alex Sample");
      expect(new Set(authorizations)).toEqual(new Set([`Bearer ${TOKEN}`]));

      const refused = yield* setup(httpTransport(url, "wrong_token_value"));
      const failure = yield* Effect.flip((yield* apiOf(refused.tracker)).getViewer(target));
      expect(failure.reason).toBe("unauthenticated");
      expect(JSON.stringify(failure)).not.toContain("wrong_token_value");
    }).pipe(platform),
  );
});

describe("issue URL templates", () => {
  const compile = (...texts: string[]) => compileIssueUrlTemplates(texts);
  const match = (templates: ReturnType<typeof compile>, url: string) =>
    matchIssueUrl(templates, new URL(url));

  it.each([
    ["https://t.example/tasks/{key}", true],
    ["https://t.example/app/{scope}/tasks/{key}", true],
    ["https://t.example/chats/{key}/task", true],
    ["http://127.0.0.1:8000/tasks/{key}", true],
    ["http://t.example/tasks/{key}", false],
    ["https://user:pw@t.example/tasks/{key}", false],
    ["https://t.example/{key}", false],
    ["https://t.example/{scope}/{key}", false],
    ["https://t.example/tasks/{key}/{key}", false],
    ["https://t.example/tasks/{scope}", false],
    ["https://t.example/tasks/{key}?q=1", false],
    ["https://t.example/tasks/{key}#x", false],
    ["https://t.example/tasks/prefix-{key}", false],
    ["https://t.example/(a+)+/{key}", true],
    ["https://t.example/tasks/../{key}", false],
    ["https://t.example", false],
    ["https:///tasks/{key}", false],
    ["not a url", false],
    [`https://t.example/${"a/".repeat(300)}{key}`, false],
  ])("%s -> %s", (template, kept) => {
    expect(compileIssueUrlTemplate(template) !== null).toBe(kept);
  });

  it("keeps at most eight templates", () => {
    const many = Array.from({ length: 12 }, (_, index) => `https://t.example/p${index}/{key}`);
    expect(compile(...many)).toHaveLength(8);
  });

  it("matches the origin exactly and reads the key and scope", () => {
    const templates = compile(
      "https://t.example/tasks/{key}",
      "https://t.example/p/{scope}/tasks/{key}",
      "https://t.example/chats/{key}/task",
    );
    expect(match(templates, "https://T.Example/tasks/ACME-7?x=1#y")).toEqual({
      workspace: "t.example",
      scope: null,
      key: "ACME-7",
    });
    expect(match(templates, "https://t.example/p/5/tasks/7/files")).toEqual({
      workspace: "t.example",
      scope: "5",
      key: "7",
    });
    expect(match(templates, "https://t.example/chats/3/task")).toMatchObject({ key: "3" });
    expect(match(templates, "https://t.example/chats/3")).toBeNull();
    expect(match(templates, "https://t.example:8443/tasks/7")).toBeNull();
    expect(match(templates, "https://other.example/tasks/7")).toBeNull();
    expect(match(templates, "http://t.example/tasks/7")).toBeNull();
    expect(match(templates, "https://t.example/tasks")).toBeNull();
    expect(match(templates, "https://t.example/tasks/%E0%A4%A")).toBeNull();
    expect(match(templates, `https://t.example/tasks/${"k".repeat(200)}`)).toBeNull();
  });

  it("prefers the template with the most fixed segments, whatever the order", () => {
    const texts = ["https://t.example/tasks/{key}", "https://t.example/tasks/archived/{key}"];
    for (const templates of [compile(...texts), compile(...texts.toReversed())]) {
      expect(match(templates, "https://t.example/tasks/archived/55")).toMatchObject({ key: "55" });
      expect(match(templates, "https://t.example/tasks/archived/55/x")).toMatchObject({
        key: "55",
      });
      expect(match(templates, "https://t.example/tasks/55/files")).toMatchObject({ key: "55" });
    }
  });

  it("reads a hostile path as plain segments", () => {
    const templates = compile("https://t.example/(a+)+/{key}", "https://t.example/a/{key}/b");
    const url = `https://t.example/${"a/".repeat(5_000)}!`;
    expect(match(templates, url)).toBeNull();
  });
});
