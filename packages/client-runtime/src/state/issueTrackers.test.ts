import { IssueTrackerAccountId, IssueTrackerKind, type McpServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addedIssueTrackerName,
  boundIssueTrackerScopes,
  issueTrackerBindingFor,
  newIssueTrackerIdentity,
} from "./issueTrackers.ts";

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});

describe("a tracker the user added", () => {
  const server = (kind: string, name: string): McpServerConfig => ({
    enabled: false,
    transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
    issueTracker: { kind, name },
  });

  it("gets a server name and kind of its own, whatever it is called", () => {
    const servers = { sample: server("mcp-sample", "Sample") };
    expect(newIssueTrackerIdentity(" Sample ", servers)).toEqual({
      server: "sample-2",
      issueTracker: { kind: "mcp-sample-2", name: "Sample" },
    });
    expect(newIssueTrackerIdentity("課題", servers).issueTracker.kind).toBe("mcp-tracker");
  });

  it("is called what the user called it, and by its kind once it is gone", () => {
    const environments = [
      { settings: { mcpServers: {} } },
      { settings: { mcpServers: { sample: server("mcp-help-desk", "Help desk (EU)") } } },
    ];
    expect(addedIssueTrackerName("mcp-help-desk", environments)).toBe("Help desk (EU)");
    expect(addedIssueTrackerName("mcp-help-desk", [])).toBe("help desk");
    expect(addedIssueTrackerName("linear", environments)).toBeNull();
  });
});
