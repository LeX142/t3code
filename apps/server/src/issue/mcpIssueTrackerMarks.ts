/**
 * What an environment's MCP servers may say about being issue trackers. A mark is the tracker's
 * identity, so a write cannot give two servers one kind or move a server to another.
 */
import {
  mcpIssueTrackersOf,
  type McpIssueTracker,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts";

import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";

type Servers = Readonly<Record<string, McpServerConfig>>;

/** A reason a server written like this cannot be an issue tracker. */
export function transportProblem(
  transport: McpServerTransport,
  signIn: McpIssueTracker["signIn"],
): string | undefined {
  if (transport.type === "stdio") {
    return signIn === undefined
      ? undefined
      : "Only a server with a URL can sign in with OAuth. Give the command its token in a variable.";
  }
  if (transport.oauth !== undefined && signIn === undefined) {
    return "The server has an OAuth client, but the issue tracker does not sign in with OAuth.";
  }
  return parseCredentialDestination(transport.url) === undefined
    ? "The MCP server's address must be https, or http on this machine, and carry no credentials."
    : undefined;
}

/** The first reason `next` cannot replace `current`, or undefined when its marks are sound. */
export function issueTrackerMarkProblem(current: Servers, next: Servers): string | undefined {
  const seen = new Map<string, string>();
  for (const { server, tracker } of mcpIssueTrackersOf(next)) {
    const other = seen.get(tracker.kind);
    if (other !== undefined) {
      return `${server} and ${other} are both the issue tracker ${tracker.kind}. A tracker's kind is its own.`;
    }
    seen.set(tracker.kind, server);
    const problem = transportProblem(next[server]!.transport, tracker.signIn);
    if (problem !== undefined) return `${server}: ${problem}`;
    const before = current[server]?.issueTracker;
    if (before !== undefined && before.kind !== tracker.kind) {
      return `${server} is already the issue tracker ${before.kind}; its kind cannot change.`;
    }
  }
  return undefined;
}

/** The kinds `servers` hold, for telling which a write added or removed. */
export const issueTrackerKinds = (servers: Servers): ReadonlySet<string> =>
  new Set(mcpIssueTrackersOf(servers).map(({ tracker }) => tracker.kind));
