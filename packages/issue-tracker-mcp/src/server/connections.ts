/**
 * The MCP connection to one tracker's server, opened on first use and closed after sitting idle.
 * A failed connection is dropped so the next call opens another. Nothing is retried: a write that
 * was sent may have been applied.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as McpClient from "effect/ai/McpClient";
import * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { IssueTrackerKind, McpServerTransport } from "@t3tools/contracts";
import { mcpServerVariableRecord } from "@t3tools/contracts";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";

import { requestFailure, toolFailure, trackerError, UNKNOWN_OUTCOME } from "./errors.ts";
import { isSafeUrl } from "./issueUrlTemplates.ts";
import { CONTRACT_VERSION, ProbeVersion } from "./schemas.ts";

const READ_TIMEOUT = "30 seconds";
const WRITE_TIMEOUT = "60 seconds";
const IDLE_TIME_TO_LIVE = "5 minutes";
const PROTOCOL = McpProtocol.v2026_07_28;

export interface ToolRequest<A> {
  readonly operation: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly decode: (structuredContent: unknown) => Effect.Effect<A, Schema.SchemaError>;
  readonly write?: boolean;
}

/** The OAuth sign-in T3 holds for the server. */
export interface SignIn {
  /**
   * A token to send now, or undefined without a usable sign-in. `refused` is one the server just
   * turned down, which is refreshed first.
   */
  readonly token: (refused?: string) => Effect.Effect<string | undefined>;
}

interface Connection {
  readonly client: McpClient.McpClient;
  readonly tools: ReadonlyMap<string, McpSchema.Tool>;
  /** False once a local server's process is gone, before anything is sent to it. */
  readonly alive: Effect.Effect<boolean>;
}

const decodeProbeVersion = Schema.decodeUnknownOption(ProbeVersion);

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/** Values that must never reach a person: variables marked sensitive, and an authorization header. */
function secretsOf(transport: McpServerTransport): ReadonlyArray<string> {
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  return variables.flatMap((variable) => {
    const authorization = variable.name.toLowerCase() === "authorization";
    if (!variable.sensitive && !authorization) return [];
    const value = variable.value;
    // The credential alone, as a server echoes it without the scheme in front.
    const bare = authorization ? (value.split(" ").at(-1) ?? value) : value;
    return [value, bare].filter((secret) => secret.length >= 4);
  });
}

const commandName = (command: string) => command.split(/[\\/]/u).at(-1) || command;

const isSpawnFailure = (error: McpClientError.McpClientError) =>
  error.reason._tag === "TransportError" && error.reason.description === "Cannot spawn MCP server";

/** An older server does not know the first request of this protocol version. */
const refusesProtocol = ({ reason }: McpClientError.McpClientError) =>
  reason._tag === "UnsupportedError" ||
  reason._tag === "ProtocolError" ||
  (reason._tag === "HttpError" && reason.status === 400);

export const make = Effect.fnUntraced(function* (input: {
  readonly kind: IssueTrackerKind;
  readonly transport: McpServerTransport;
  readonly signIn?: SignIn | undefined;
}) {
  const { kind, transport: configured, signIn } = input;
  const secrets = secretsOf(configured);
  let bearer: string | undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const plainClient = yield* HttpClient.HttpClient;
  const httpClient =
    signIn === undefined
      ? plainClient
      : HttpClient.transform(
          plainClient,
          Effect.fnUntraced(function* (_unsigned, request) {
            const send = (token: string) => {
              bearer = token;
              return plainClient.execute(HttpClientRequest.bearerToken(request, token)).pipe(
                // A redirect would carry the token to an address nobody configured.
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                Effect.provideService(HttpClient.TracerPropagationEnabled, false),
              );
            };
            const token = yield* signIn.token();
            if (token === undefined) return yield* plainClient.execute(request);
            const response = yield* send(token);
            // Refused before the tool ran, so even a write can be sent again.
            if (response.status !== 401) return response;
            const renewed = yield* signIn.token(token);
            return renewed === undefined || renewed === token ? response : yield* send(renewed);
          }),
        );
  const hostEnvironment = yield* HostProcess.Environment;
  // Not the server's own directory, which may hold a project's settings file for the binary.
  const home = yield* HostProcess.HomeDirectory;

  const fail = (operation: string, reason: IssueTrackerError["reason"], detail: string) =>
    Effect.fail(trackerError(kind, operation, { reason, detail }));

  /** Server text is shown to people, so a secret echoed back is taken out. */
  const scrub = (text: string) =>
    [...secrets, ...(bearer === undefined ? [] : [bearer])]
      .toSorted((left, right) => right.length - left.length)
      .reduce((clean, secret) => clean.replaceAll(secret, "<secret>"), text);

  const childCommand = (stdio: Extract<McpServerTransport, { type: "stdio" }>) => {
    const env: Record<string, string | Redacted.Redacted<string>> = {};
    for (const [variable, value] of Object.entries(hostEnvironment)) {
      if (value !== undefined) env[variable] = value;
    }
    for (const [variable, value] of Object.entries(mcpServerVariableRecord(stdio.env))) {
      const sensitive = stdio.env.some((entry) => entry.name === variable && entry.sensitive);
      env[variable] = sensitive ? Redacted.make(value) : value;
    }
    return ChildProcess.make(stdio.command, stdio.args, {
      cwd: home,
      extendEnv: false,
      env,
    });
  };

  const callTool = Effect.fnUntraced(function* <A>(
    connection: Connection,
    request: ToolRequest<A>,
    onBroken: Effect.Effect<void> = Effect.void,
  ) {
    const write = request.write === true;
    const tool = connection.tools.get(request.tool);
    if (tool === undefined) {
      return yield* fail(
        request.operation,
        "missing-tool",
        `The MCP server does not offer ${request.tool}. Its operator has to enable the issue tools, and the writes if it is read-only.`,
      );
    }
    const result = yield* connection.client
      .callTool(
        { tool, arguments: request.args },
        { timeout: write ? WRITE_TIMEOUT : READ_TIMEOUT },
      )
      .pipe(
        Effect.catchTags({
          McpClientError: Effect.fnUntraced(function* (error) {
            yield* onBroken;
            const now = yield* Clock.currentTimeMillis;
            return yield* trackerError(
              kind,
              request.operation,
              requestFailure(error, { write, now }),
            );
          }),
        }),
      );
    if (result.isError === true) {
      const failure = toolFailure(result.structuredContent, textOf(result));
      return yield* trackerError(kind, request.operation, {
        ...failure,
        detail: scrub(failure.detail),
      });
    }
    return yield* request.decode(result.structuredContent).pipe(
      Effect.mapError(() =>
        trackerError(kind, request.operation, {
          reason: "failed",
          detail: `The MCP server's answer does not match contract version ${CONTRACT_VERSION}.${write ? ` ${UNKNOWN_OUTCOME}` : ""}`,
        }),
      ),
    );
  });

  const connectFailure = (error: McpClientError.McpClientError) => {
    if (configured.type === "stdio") {
      const command = commandName(configured.command);
      if (isSpawnFailure(error)) {
        return trackerError(kind, "connect", {
          reason: "missing-tool",
          detail: `${command} could not be started. Check the command in Settings and that the T3 server can run it.`,
        });
      }
      if (error.reason._tag === "TransportError") {
        return trackerError(kind, "connect", {
          reason: "failed",
          detail: `${command} stopped while starting. Run it yourself with the same arguments to see why.`,
        });
      }
    } else if (error.reason._tag === "TransportError") {
      return trackerError(kind, "connect", {
        reason: "failed",
        detail: `Could not reach the MCP server at ${new URL(configured.url).host}.`,
      });
    }
    if (refusesProtocol(error)) {
      return trackerError(kind, "connect", {
        reason: "failed",
        detail: `The MCP server did not accept MCP version ${PROTOCOL.protocolVersion}, which T3 Code needs. Update the server.`,
      });
    }
    return trackerError(kind, "connect", requestFailure(error, { write: false, now: 0 }));
  };

  const connect = Effect.fn("McpTrackerConnections.connect")(function* () {
    let child: ChildProcessSpawner.ChildProcessHandle | undefined;
    const connection = yield* Effect.gen(function* () {
      const transport =
        configured.type === "stdio"
          ? yield* McpClient.stdio({ command: childCommand(configured), protocol: PROTOCOL }).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) =>
                  spawner.spawn(command).pipe(
                    Effect.tap((handle) =>
                      Effect.sync(() => {
                        child = handle;
                      }),
                    ),
                  ),
                ),
              ),
            )
          : yield* McpClient.http({
              url: configured.url,
              protocol: PROTOCOL,
              headers: mcpServerVariableRecord(configured.headers),
            }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      const client = yield* McpClient.make({
        name: "t3code",
        version: "1",
        timeout: READ_TIMEOUT,
      }).pipe(Effect.provideService(McpClient.Transport, transport));
      const tools = yield* client.listTools();
      return {
        client,
        tools: new Map(tools.map((tool) => [tool.name, tool])),
        alive: Effect.suspend(() =>
          child === undefined
            ? Effect.succeed(true)
            : child.isRunning.pipe(Effect.orElseSucceed(() => false)),
        ),
      } satisfies Connection;
    }).pipe(
      Effect.catchTags({
        McpClientError: (error) => Effect.fail(connectFailure(error)),
      }),
    );

    // Proves the credential and the contract.
    const probe = yield* callTool(connection, {
      operation: "connect",
      tool: "issues_probe",
      args: {},
      decode: Effect.succeed,
    });
    const answered = Option.getOrUndefined(decodeProbeVersion(probe));
    if (answered?.contractVersion !== CONTRACT_VERSION) {
      return yield* fail(
        "connect",
        "failed",
        `The MCP server speaks issue contract version ${answered?.contractVersion ?? "unknown"}; this T3 Code supports version ${CONTRACT_VERSION}. Update the older of the two.`,
      );
    }
    return connection;
  });

  // One server, so one entry.
  const ENTRY = "connection";
  const pool = yield* RcMap.make({ lookup: () => connect(), idleTimeToLive: IDLE_TIME_TO_LIVE });

  const borrow = RcMap.get(pool, ENTRY).pipe(Effect.tapError(() => RcMap.invalidate(pool, ENTRY)));

  const call = Effect.fn("McpTrackerConnections.call")(function* <A>(request: ToolRequest<A>) {
    if (configured.type === "http") {
      const url = URL.parse(configured.url);
      if (url === null || !isSafeUrl(url)) {
        return yield* fail(
          request.operation,
          "unauthenticated",
          "The MCP server's address must be https, or http on this machine, and carry no credentials.",
        );
      }
    }
    const notSignedIn = Effect.gen(function* () {
      // The next sign-in may be someone else's, who is offered other tools.
      yield* RcMap.invalidate(pool, ENTRY);
      return yield* fail(
        request.operation,
        "unauthenticated",
        "Not signed in. Sign in to the tracker in Settings → Source control & issues.",
      );
    });
    if (signIn !== undefined && (yield* signIn.token()) === undefined) return yield* notSignedIn;
    return yield* Effect.gen(function* () {
      let connection = yield* borrow;
      if (!(yield* connection.alive)) {
        yield* RcMap.invalidate(pool, ENTRY);
        connection = yield* borrow;
      }
      // A tool's own refusal keeps the connection; a transport failure drops it.
      return yield* callTool(connection, request, RcMap.invalidate(pool, ENTRY));
    }).pipe(
      // This request is the one that found the sign-in revoked: say what to do about it.
      Effect.tapError((error) =>
        signIn !== undefined && error.reason === "unauthenticated"
          ? signIn
              .token()
              .pipe(Effect.flatMap((token) => (token === undefined ? notSignedIn : Effect.void)))
          : Effect.void,
      ),
    );
  }, Effect.scoped);

  return { call };
});
