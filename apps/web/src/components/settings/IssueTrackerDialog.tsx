import {
  issueTrackerConnectFailure,
  newIssueTrackerIdentity,
} from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { McpServerName, type EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useId, useState } from "react";

import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { Field, OAuthClientFields, VariableRow } from "./McpServerDialog";
import {
  configOf,
  draftOf,
  draftProblem,
  newVariableDraft,
  type McpServerDraft,
  type McpVariableDraft,
} from "./mcpServerForm.logic";

/** Adding a tracker, or changing one: the MCP server T3 Code reads its issues through. */
export function IssueTrackerDialog({
  open,
  onOpenChange,
  ...form
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  /** The environment's servers, whose names and kinds a new tracker must not repeat. */
  readonly servers: ServerSettings["mcpServers"];
  /** The server of the tracker being changed; without one, a tracker is added. */
  readonly server?: string;
  /** `signIn` names the server when the saved tracker still needs its OAuth sign-in. */
  readonly onSaved: (signIn: string | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        {open ? <IssueTrackerForm {...form} onClose={() => onOpenChange(false)} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

const isAuthorization = (variable: { readonly name: string }) =>
  variable.name.trim().toLowerCase() === "authorization";

function IssueTrackerForm({
  environmentId,
  servers,
  server,
  onSaved,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly servers: ServerSettings["mcpServers"];
  readonly server?: string;
  readonly onSaved: (signIn: string | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const agentsId = useId();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const probe = useAtomCommand(issueTrackerEnvironment.probe, { reportFailure: false });
  const saved = server === undefined ? undefined : servers[server];
  const [name, setName] = useState(saved?.issueTracker?.name ?? "");
  const [forAgents, setForAgents] = useState(saved?.enabled ?? false);
  const [edited, setDraft] = useState<McpServerDraft>(() =>
    draftOf(server ?? "", saved?.transport),
  );
  const [oauth, setOAuth] = useState(saved?.issueTracker?.signIn === "oauth");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  // Another client can remove the tracker while this is open, and saving would add it back.
  const removed = server !== undefined && saved?.issueTracker === undefined;

  const identity =
    server !== undefined && saved?.issueTracker !== undefined
      ? { server, issueTracker: { kind: saved.issueTracker.kind, name: name.trim() } }
      : newIssueTrackerIdentity(name, servers);
  const http = edited.kind === "http";
  const signsIn = http && oauth;
  // The sign-in takes the place of a token header, which comes back when OAuth is turned off.
  const draft = signsIn
    ? { ...edited, variables: edited.variables.filter((variable) => !isAuthorization(variable)) }
    : { ...edited, oauth: { ...edited.oauth, manual: false } };
  const named = { ...draft, name: identity.server };
  const problemOf = () => draftProblem(named, new Set());
  const problem = attempted ? problemOf() : undefined;
  const nameMissing = name.trim().length === 0;

  const update = (patch: Partial<McpServerDraft>) => {
    setOutcome(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    update({
      variables: edited.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    });
  const config = () =>
    configOf(named, {
      enabled: forAgents,
      issueTracker: { ...identity.issueTracker, ...(signsIn ? { signIn: "oauth" as const } : {}) },
    });

  const test = async () => {
    setAttempted(true);
    if (problemOf() !== undefined) return;
    setBusy("test");
    setOutcome(null);
    // The name is not needed to ask the server, which may suggest one.
    const asked = config();
    const result = await probe({
      environmentId,
      input: {
        ...(server === undefined ? {} : { server: McpServerName.make(server) }),
        config: {
          ...asked,
          issueTracker: {
            kind: identity.issueTracker.kind,
            name: identity.issueTracker.name || "-",
          },
        },
      },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      const failure = issueTrackerConnectFailure(squashAtomCommandFailure(result));
      setOutcome({ ok: false, text: failure ?? gt`The request failed.` });
      return;
    }
    const { account, displayName } = result.value;
    if (displayName !== null) setName((current) => current || displayName);
    setOutcome({ ok: true, text: gt`Connected as ${{ account }}.` });
  };

  const submit = async () => {
    setAttempted(true);
    if (removed || nameMissing || problemOf() !== undefined) return;
    setBusy("save");
    setOutcome(null);
    const next = config();
    const previous = saved?.transport;
    // A sign-in belongs to the server's address, so one left behind could no longer be ended.
    const moved =
      previous?.type === "http" &&
      (next.transport.type !== "http" || next.transport.url !== previous.url);
    const hadSignIn = saved?.issueTracker?.signIn === "oauth";
    const signedOut =
      moved || (hadSignIn && !signsIn)
        ? await signOut({ environmentId, input: { server: identity.server } })
        : undefined;
    const result =
      signedOut?._tag === "Failure"
        ? signedOut
        : await save({
            environmentId,
            input: { patch: { mcpServers: { [identity.server]: next } } },
          });
    setBusy(null);
    if (result._tag === "Failure") {
      setOutcome({ ok: false, text: formatEnvironmentQueryError(result.cause, m) });
      return;
    }
    onSaved(signsIn && (moved || !hadSignIn) ? identity.server : null);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {saved?.issueTracker === undefined
            ? gt`Add an issue tracker`
            : gt`Edit ${{ tracker: saved.issueTracker.name }}`}
        </DialogTitle>
        <DialogDescription>
          <T>
            Any tracker with an MCP server that offers T3 Code's issue tools. The server runs or is
            reached from this environment.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label={<T>Name</T>}>
            <Input
              value={name}
              autoComplete="off"
              maxLength={64}
              aria-invalid={attempted && nameMissing}
              onChange={(event) => setName(event.target.value)}
            />
            {attempted && nameMissing ? (
              <span role="alert" className="text-xs text-destructive-foreground">
                <T>Enter a name for the tracker.</T>
              </span>
            ) : null}
          </Field>
          {server === undefined ? (
            <ToggleGroup
              aria-label={gt`How T3 Code reaches it`}
              value={[draft.kind]}
              onValueChange={(values) => {
                const kind = values[0];
                if (kind === "stdio" || kind === "http") update({ kind });
              }}
            >
              <ToggleGroupItem value="stdio">
                <T>Command</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="http">
                <T>URL</T>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {http ? (
            <Field label={<T>URL</T>} problem={problem?.field === "url" ? problem : undefined}>
              <Input
                value={draft.url}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                aria-invalid={problem?.field === "url"}
                onChange={(event) => update({ url: event.target.value })}
              />
            </Field>
          ) : (
            <>
              <Field
                label={<T>Command</T>}
                problem={problem?.field === "command" ? problem : undefined}
              >
                <Input
                  dir="ltr"
                  value={draft.command}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="npx"
                  aria-invalid={problem?.field === "command"}
                  onChange={(event) => update({ command: event.target.value })}
                />
              </Field>
              <Field label={<T>Arguments, one per line</T>}>
                <Textarea
                  dir="ltr"
                  value={draft.args}
                  rows={3}
                  spellCheck={false}
                  onChange={(event) => update({ args: event.target.value })}
                />
              </Field>
            </>
          )}
          {http ? (
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label render={<span />}>
                  <T>Sign-in</T>
                </Label>
                <ToggleGroup
                  aria-label={gt`Sign-in`}
                  value={[oauth ? "oauth" : "token"]}
                  onValueChange={(values) => {
                    const choice = values[0];
                    if (choice !== "oauth" && choice !== "token") return;
                    setOutcome(null);
                    setOAuth(choice === "oauth");
                  }}
                >
                  <ToggleGroupItem value="token">
                    <T>Token</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="oauth">
                    <T>OAuth</T>
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
              <p className="text-xs text-muted-foreground">
                {oauth ? (
                  <T>After you save, approve the sign-in in your browser. T3 Code keeps it.</T>
                ) : (
                  <T>Add the header the server expects, such as Authorization.</T>
                )}
              </p>
            </div>
          ) : null}
          {signsIn ? (
            <OAuthClientFields
              oauth={draft.oauth}
              problem={problem}
              onChange={(next) => update({ oauth: next })}
            />
          ) : null}
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label render={<span />} className="grow basis-0">
                {http ? <T>Headers</T> : <T>Environment variables</T>}
              </Label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => update({ variables: [...edited.variables, newVariableDraft()] })}
              >
                <PlusIcon aria-hidden />
                {http ? <T>Add header</T> : <T>Add variable</T>}
              </Button>
            </div>
            {draft.variables.map((variable) => (
              <VariableRow
                key={variable.id}
                variable={variable}
                http={http}
                problem={
                  problem?.field === "variable" && problem.id === variable.id ? problem : undefined
                }
                onChange={(patch) => updateVariable(variable.id, patch)}
                onRemove={() =>
                  update({ variables: edited.variables.filter(({ id }) => id !== variable.id) })
                }
              />
            ))}
            <p className="text-xs text-muted-foreground">
              <T>
                Write <code>{"${NAME}"}</code> to read a value from the environment's variables
                instead of saving it here.
              </T>
            </p>
          </div>
          <div className="flex items-center justify-between gap-4">
            <div className="grid gap-1">
              <Label htmlFor={agentsId}>
                <T>Give the server to agents too</T>
              </Label>
              <p className="text-xs text-muted-foreground">
                <T>Agents read issues through T3 Code either way.</T>
              </p>
            </div>
            <Switch id={agentsId} checked={forAgents} onCheckedChange={setForAgents} />
          </div>
          {removed ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              <T>This issue tracker no longer exists.</T>
            </p>
          ) : null}
          {outcome === null ? null : (
            <p
              role={outcome.ok ? "status" : "alert"}
              className={outcome.ok ? "text-sm" : "text-sm text-destructive-foreground"}
            >
              {outcome.text}
            </p>
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        {signsIn ? null : (
          <Button
            type="button"
            variant="outline"
            className="sm:me-auto"
            disabled={busy !== null || removed}
            aria-busy={busy === "test"}
            onClick={() => void test()}
          >
            <T>Test connection</T>
          </Button>
        )}
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={busy !== null || removed}
          aria-busy={busy === "save"}
        >
          {server === undefined ? <T>Add tracker</T> : <T>Save</T>}
        </Button>
      </DialogFooter>
    </>
  );
}
