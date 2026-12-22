// oxlint-disable effecttsgo/node-builtin-import -- a child process outside the Effect runtime.
/**
 * A stand-in for a tracker's MCP server that answers the `issues_*` tools of contract version 1
 * with the made-up data in `fixtures/`.
 */
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

/** The script logs starts and calls to `FAKE_LOG` and reads `FAKE_SCENARIO` on every request. */
export interface Scenario {
  /** Tool to the fixture or literal result that answers it instead of the default. */
  readonly results?: Readonly<Record<string, string | object>>;
  /** Tools at which the process exits without answering. */
  readonly die?: ReadonlyArray<string>;
  /** Tools that never answer. */
  readonly hang?: ReadonlyArray<string>;
  /** Tools left out of `tools/list`, or protocol methods the server does not know. */
  readonly without?: ReadonlyArray<string>;
}

const DEFAULTS: Readonly<Record<string, string>> = {
  issues_probe: "probe",
  issues_viewer: "viewer",
  issues_list: "list-first-page",
  issues_get: "get-task",
  issues_comments: "comments-older-page",
  issues_create: "create-partial",
  issues_update: "update-partial",
  issues_comment: "error-unknown-outcome",
  issues_candidates: "candidates",
  issues_summaries: "list-first-page",
  issues_set_state: "error-not-found",
};

export function fixture(name: string): {
  readonly isError: boolean;
  readonly structuredContent: Record<string, unknown>;
} {
  return JSON.parse(
    NodeFS.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
}

interface Request {
  readonly id?: number;
  readonly method: string;
  readonly params?: { readonly name?: string; readonly arguments?: unknown };
}

function resultOf(request: Request, scenario: Scenario): object | null {
  if (scenario.without?.includes(request.method)) return null;
  switch (request.method) {
    case "server/discover":
      return {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: "private",
      };
    case "tools/list":
      return {
        tools: Object.keys(DEFAULTS)
          .filter((name) => !scenario.without?.includes(name))
          .map((name) => ({ name, inputSchema: { type: "object" } })),
        ttlMs: 0,
        cacheScope: "private",
      };
    case "tools/call": {
      const name = request.params?.name ?? "";
      const chosen = scenario.results?.[name] ?? DEFAULTS[name]!;
      if (typeof chosen !== "string") return chosen;
      const { isError, structuredContent } = fixture(chosen);
      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError,
      };
    }
    default:
      return null;
  }
}

/** The JSON-RPC response to one message, or null for a notification. */
export function answer(request: Request, scenario: Scenario = {}): object | null {
  if (request.id === undefined) return null;
  const result = resultOf(request, scenario);
  return result === null
    ? { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } }
    : { jsonrpc: "2.0", id: request.id, result: { resultType: "complete", ...result } };
}

if (process.argv[2] === "serve") {
  const log = (entry: object) =>
    NodeFS.appendFileSync(process.env["FAKE_LOG"]!, `${JSON.stringify(entry)}\n`);
  log({
    start: true,
    pid: process.pid,
    argv: process.argv.slice(2),
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith("TRACKER_")),
    ),
  });
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const request: Request = JSON.parse(line);
    const scenario: Scenario = JSON.parse(
      NodeFS.readFileSync(process.env["FAKE_SCENARIO"]!, "utf8"),
    );
    if (request.method === "tools/call") {
      log({ tool: request.params?.name, args: request.params?.arguments });
      if (scenario.die?.includes(request.params?.name ?? "")) process.exit(1);
      if (scenario.hang?.includes(request.params?.name ?? "")) return;
    }
    const response = answer(request, scenario);
    if (response !== null) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}
