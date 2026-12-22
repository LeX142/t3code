/**
 * Turns what a tool or the MCP transport reports into `IssueTrackerError`. Transport causes are
 * never attached: an HTTP cause holds the request, and with it the token.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as McpClientError from "effect/ai/McpClientError";
import type { IssueTrackerKind } from "@t3tools/contracts";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";

import { ToolFailure } from "./schemas.ts";

const DETAIL_LIMIT = 1_000;

export const UNKNOWN_OUTCOME =
  "The connection failed after the request was sent, so the result is unknown. Check the issue before repeating.";

export interface Failure {
  readonly reason: IssueTrackerError["reason"];
  readonly detail: string;
  readonly retryAt?: number | undefined;
}

export const trackerError = (kind: IssueTrackerKind, operation: string, failure: Failure) =>
  new IssueTrackerError({
    tracker: kind,
    operation,
    reason: failure.reason,
    detail: failure.detail.trim().slice(0, DETAIL_LIMIT) || "The MCP server request failed.",
    ...(failure.retryAt === undefined ? {} : { retryAt: failure.retryAt }),
  });

const decodeToolFailure = Schema.decodeUnknownOption(ToolFailure);

/** A tool answered `isError`. `text` is its content, for a refusal with no structured part. */
export function toolFailure(structured: unknown, text: string): Failure {
  const failure = Option.getOrUndefined(decodeToolFailure(structured));
  const detail = failure?.message ?? text;
  // Hidden by the server's policy (read-only, toolset off), which only its operator can change.
  if (failure?.code === "tool_disabled") return { reason: "missing-tool", detail };
  switch (failure?.reason) {
    case "unauthenticated":
    case "not-found":
    case "failed":
      return { reason: failure.reason, detail };
    case "rate-limited":
      return { reason: failure.reason, detail, retryAt: failure.retryAt ?? undefined };
    default:
      return { reason: "failed", detail };
  }
}

function retryAfter(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

/** A request on an open connection failed. A write may have reached the server all the same. */
export function requestFailure(
  error: McpClientError.McpClientError,
  input: { readonly write: boolean; readonly now: number },
): Failure {
  const cause = error.reason;
  const failed = (detail: string, sent: boolean): Failure => ({
    reason: "failed",
    detail: input.write && sent ? `${detail} ${UNKNOWN_OUTCOME}` : detail,
  });
  switch (cause._tag) {
    case "HttpError":
      if (cause.status === 401) {
        return { reason: "unauthenticated", detail: "The MCP server refused the token." };
      }
      if (cause.status === 429) {
        return {
          reason: "rate-limited",
          detail: "The MCP server is receiving too many requests.",
          retryAt: retryAfter(cause.retryAfter, input.now),
        };
      }
      return failed(`The MCP server answered HTTP ${cause.status}.`, cause.status >= 500);
    case "TimeoutError":
      return failed("The MCP server did not answer in time.", true);
    case "ProtocolError":
      // JSON-RPC's own refusals: the server never ran the tool.
      return failed(
        "The MCP server rejected the request.",
        cause.code === undefined || ![-32700, -32600, -32601, -32602].includes(cause.code),
      );
    default:
      return failed("The connection to the MCP server was lost.", true);
  }
}
