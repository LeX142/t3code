/**
 * Turns an environment's MCP server, marked as an issue tracker, into what the tracker package
 * runs: references to the server's own environment filled in, and a plain reason when the entry
 * cannot be used as an issue tracker.
 */
import {
  IssueTrackerKind,
  type McpServerConfig,
  type McpServerName,
  type McpServerTransport,
} from "@t3tools/contracts";
import type { McpTrackerSetup } from "@t3tools/issue-tracker-mcp/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { transportProblem } from "./mcpIssueTrackerMarks.ts";
import { readLoginShellVariables } from "../os-jank.ts";

/** The `${NAME}` references of a server filled in as an agent's session fills them in. */
const expanded = Effect.fn("mcpTrackerSetup.expanded")(function* (
  name: McpServerName,
  transport: McpServerTransport,
) {
  const server = { name, transport };
  const names = environmentReferenceNames([server]);
  if (names.length === 0) return { transport, missing: [] as ReadonlyArray<string> };
  const environment = yield* HostProcess.Environment;
  const unset = names.filter((variable) => environment[variable] === undefined);
  const shell: Partial<Record<string, string>> =
    unset.length === 0
      ? {}
      : yield* readLoginShellVariables(unset).pipe(Effect.orElseSucceed(() => ({})));
  const result = expandEnvironmentReferences(
    [server],
    (variable) => environment[variable] ?? shell[variable],
  );
  const found = result.servers[0];
  return {
    transport: found?.transport ?? transport,
    missing: found === undefined ? names.filter((variable) => unset.includes(variable)) : [],
  };
});

/**
 * The setup for one marked server, or null for an entry that is not a tracker. An entry that
 * cannot be used still gives a setup, carrying the reason.
 */
export const setupOf = Effect.fn("mcpTrackerSetup.setupOf")(function* (
  server: McpServerName,
  config: McpServerConfig,
): Effect.fn.Return<McpTrackerSetup | null, never, ChildProcessSpawner.ChildProcessSpawner> {
  const mark = config.issueTracker;
  if (mark === undefined) return null;
  const base = { kind: IssueTrackerKind.make(mark.kind), name: mark.name, server };
  const problem = transportProblem(config.transport, mark.signIn);
  if (problem !== undefined) return { ...base, problem };
  const { transport, missing } = yield* expanded(server, config.transport);
  if (missing.length > 0) {
    return {
      ...base,
      problem: `Set ${missing.join(", ")} in the environment of the T3 server, or write the value in the server's settings.`,
    };
  }
  const afterExpansion = transportProblem(transport, mark.signIn);
  return afterExpansion === undefined
    ? { ...base, transport }
    : { ...base, problem: afterExpansion };
});

/** A server's variables with the values a draft keeps, for a draft whose secrets are still redacted. */
export function materializeDraft(input: {
  readonly config: McpServerConfig;
  readonly server: McpServerName | undefined;
  readonly saved: Readonly<Record<string, McpServerConfig>>;
}): { readonly config: McpServerConfig } | { readonly problem: string } {
  const { config, saved } = input;
  const transport = config.transport;
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  const sameKind = (existing: McpServerTransport | undefined) =>
    existing === undefined ? [] : existing.type === "stdio" ? existing.env : existing.headers;
  const missing: string[] = [];
  const filled = variables.map((variable) => {
    if (!(variable.sensitive && variable.valueRedacted === true && variable.value === "")) {
      return variable;
    }
    const from = variable.storedAs?.server ?? input.server;
    const name = variable.storedAs?.variable ?? variable.name;
    const kept = Option.fromNullishOr(from === undefined ? undefined : saved[from]).pipe(
      Option.flatMap((existing) =>
        Option.fromNullishOr(
          sameKind(existing.transport).find((candidate) => candidate.name === name),
        ),
      ),
    );
    if (Option.isNone(kept) || kept.value.value === "") {
      missing.push(variable.name);
      return variable;
    }
    return { name: variable.name, value: kept.value.value, sensitive: true };
  });
  if (missing.length > 0) {
    return { problem: `Enter ${missing.join(", ")} again: no saved value could be found.` };
  }
  return {
    config: {
      ...config,
      transport:
        transport.type === "stdio"
          ? { ...transport, env: filled }
          : { ...transport, headers: filled },
    },
  };
}
