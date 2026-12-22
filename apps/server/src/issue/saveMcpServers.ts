import {
  IssueTrackerKind,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { issueTrackerKinds } from "./mcpIssueTrackerMarks.ts";

/**
 * Runs a save of the environment's MCP servers. An issue tracker it adds or removes ends with no
 * projects bound, so a new one never inherits those of an earlier one that had its kind.
 */
export const makeSaveMcpServers = Effect.gen(function* () {
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const { settingsPath } = yield* ServerConfig.ServerConfig;

  const forgetBindings = (kinds: ReadonlyArray<string>) =>
    Effect.forEach(
      kinds,
      (kind) => bindings.removeAccount({ tracker: IssueTrackerKind.make(kind), accountId: null }),
      { discard: true },
    ).pipe(
      Effect.mapError(
        () =>
          new ServerSettingsError({
            settingsPath,
            operation: "write-issue-tracker",
            cause: new Error("The tracker's project bindings could not be cleared."),
          }),
      ),
    );

  return Effect.fn("saveMcpServers")(function* <A extends Pick<ServerSettings, "mcpServers">, E, R>(
    servers: NonNullable<ServerSettingsPatch["mcpServers"]>,
    save: Effect.Effect<A, E, R>,
  ) {
    const before = issueTrackerKinds((yield* settings.getSettings).mcpServers);
    const written = issueTrackerKinds(
      Object.fromEntries(
        Object.entries(servers).flatMap(([name, server]) =>
          server === null ? [] : [[name, server]],
        ),
      ),
    );
    yield* forgetBindings([...written].filter((kind) => !before.has(kind)));
    const saved = yield* save;
    const after = issueTrackerKinds(saved.mcpServers);
    // The save already happened, and a tracker added later under this kind is unbound first.
    yield* forgetBindings([...before].filter((kind) => !after.has(kind))).pipe(
      Effect.ignore({ log: true }),
    );
    return saved;
  });
});
