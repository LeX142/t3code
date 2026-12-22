import { useAtomValue } from "@effect/atom-react";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  isAddedIssueTracker,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerConnectFailure,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, PlusIcon, TicketIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ElementType } from "react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type ProjectId,
} from "@t3tools/contracts";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { JiraIcon, LinearIcon } from "../Icons";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { IssueTrackerDialog } from "./IssueTrackerDialog";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { RemoveMcpServer } from "./ToolsSettingsPanel";

type TrackerIcon = ElementType<{ className?: string }>;

/** Web art per tracker kind; the server supplies everything else about a tracker. */
const TRACKER_ICONS: Partial<Record<string, TrackerIcon>> = {
  jira: JiraIcon,
  linear: LinearIcon,
};

/**
 * Standalone issue trackers for one environment: connect each with a credential, and bind the
 * environment's projects to the tracker's scopes so their issues list beside the git
 * host's. Generic over the trackers the server reports; nothing here names Linear but its icon.
 */
export function IssueTrackerSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const title = gt`Issue trackers`;
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const canAdd =
    useServerConfigs().get(environmentId)?.environment.capabilities.customIssueTrackers === true;
  const access = useAddedTrackerAccess(environmentId);
  const [adding, setAdding] = useState(false);
  const [signInNext, setSignInNext] = useState<string | null>(null);
  const changed = (signIn: string | null) => {
    setSignInNext(signIn);
    query.refresh();
  };
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  if (query.data === null && query.isPending) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <SettingsRow
          title={gt`Could not load issue trackers`}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (trackers.length === 0) return null;
  return (
    <SettingsSection
      id={searchableSetting("issue-trackers").id}
      title={title}
      headerAction={
        canAdd && access.canChange ? (
          <>
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon aria-hidden />
              <T>Add tracker</T>
            </Button>
            <IssueTrackerDialog
              open={adding}
              onOpenChange={setAdding}
              environmentId={environmentId}
              servers={access.servers}
              onSaved={changed}
            />
          </>
        ) : null
      }
    >
      {trackers.flatMap((tracker) => {
        const added = accounts.filter((account) => account.tracker === tracker.tracker);
        // Another account is added from the first one's row, which stays while any is connected.
        const canAddAccount =
          canAddAccounts &&
          !isAddedIssueTracker(tracker) &&
          (tracker.connected || added.length > 0);
        return [tracker, ...added].map((account) => (
          <TrackerRow
            // Drafts belong to one environment; switching must not carry them over.
            key={`${tracker.tracker}-${account.accountId ?? ""}-${environmentId}`}
            environmentId={environmentId}
            tracker={account}
            bindings={issueTrackerBindings(query.data)}
            refreshing={query.isPending}
            refreshFailed={query.error !== null}
            canAddAccount={canAddAccount && account.accountId === undefined}
            signInNext={tracker.mcpServer !== undefined && tracker.mcpServer === signInNext}
            onChanged={changed}
          />
        ));
      })}
    </SettingsSection>
  );
}

function TrackerRow({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
  signInNext,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
  /** It was just saved: start its sign-in once it asks for one. */
  readonly signInNext: boolean;
  /** After an added tracker's server was changed; names the server when a sign-in comes next. */
  readonly onChanged: (signIn: string | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = TRACKER_ICONS[tracker.tracker] ?? TicketIcon;
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const [busy, setBusy] = useState(false);
  // Which form failed, so the new account's error is not shown under the saved one too.
  const [failure, setFailure] = useState<{
    readonly adding: boolean;
    readonly text: string;
  } | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const fields = tracker.credential.fields ?? [];
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(tracker.fields ?? {});

  const submit = async (token: string | null, values = drafts, addAccount = false) => {
    const missing = fields.find((field) => !values[field.key]?.trim());
    if (token !== null && missing !== undefined) {
      setFailure({
        adding: addAccount,
        text: gt`Enter the ${{ field: missing.label.toLowerCase() }} first.`,
      });
      return false;
    }
    setBusy(true);
    setFailure(null);
    const result = await connect({
      environmentId,
      input: {
        tracker: tracker.tracker,
        token,
        ...(addAccount ? { addAccount } : { accountId: tracker.accountId }),
        ...(token === null || fields.length === 0
          ? {}
          : {
              fields: Object.fromEntries(
                fields.map((field) => [field.key, values[field.key]!.trim()]),
              ),
            }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    setFailure({
      adding: addAccount,
      text: issueTrackerConnectFailure(error) ?? gt`The request failed.`,
    });
    return false;
  };

  const inputId = `issue-tracker-${tracker.tracker}-${tracker.accountId ?? ""}-${environmentId}`;
  const usable = tracker.connected && tracker.account !== null;
  const summary = issueTrackerSummary(tracker, bindings, messages);

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              <Icon className="size-4.5 text-foreground/80" />
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
            {tracker.workspace ? (
              <span className="truncate text-xs text-muted-foreground">{tracker.workspace}</span>
            ) : null}
            {tracker.connected && tracker.account === null && tracker.signIn !== "signed-out" ? (
              <Badge variant="destructive" size="sm">
                {isAddedIssueTracker(tracker) ? <T>Not working</T> : <T>Credential rejected</T>}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        {tracker.mcpServer !== undefined && tracker.signIn === "signed-out" ? (
          <TrackerSignIn
            environmentId={environmentId}
            name={tracker.displayName}
            server={tracker.mcpServer}
            startNow={signInNext}
            onSettled={() => onChanged(null)}
          />
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setIsExpanded((open) => !open)}
          aria-expanded={isExpanded}
          aria-label={gt`Toggle ${{ tracker: tracker.displayName }} details`}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        {/* Kept mounted so a pick awaiting its refresh stays locked when the panel is reopened. */}
        <CollapsibleContent keepMounted>
          {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
          <fieldset disabled={!canEdit || busy} className="contents">
            <div className="px-3 pb-4 pt-1 sm:px-4">
              {tracker.mcpServer === undefined ? (
                <>
                  <CredentialFieldRows
                    tracker={tracker}
                    inputId={inputId}
                    values={drafts}
                    onChange={setDrafts}
                  />
                  <SettingsRow
                    title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
                    description={
                      <>
                        <T>Stored on the server.</T>
                        {tracker.credential.helpUrl ? (
                          <>
                            {" "}
                            <InlineButton
                              render={
                                <a
                                  href={tracker.credential.helpUrl}
                                  target="_blank"
                                  rel="noreferrer noopener"
                                />
                              }
                            >
                              <T>Create one</T>
                              <ExternalLinkIcon aria-hidden className="size-3" />
                            </InlineButton>
                          </>
                        ) : null}
                        {failure && !failure.adding ? (
                          <span role="alert" className="block text-destructive">
                            {failure.text}
                          </span>
                        ) : null}
                      </>
                    }
                    control={
                      <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
                        <SecretInput
                          id={inputId}
                          size="sm"
                          className="min-w-0 flex-1"
                          configured={tracker.connected}
                          value=""
                          onCommit={(next) => {
                            if (next.trim()) void submit(next.trim());
                          }}
                        />
                        {tracker.connected ? (
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost-destructive"
                            onClick={() => void submit(null)}
                            aria-label={gt`Disconnect ${{ tracker: tracker.displayName }}`}
                          >
                            <XIcon className="size-3.5" />
                          </Button>
                        ) : null}
                      </div>
                    }
                  />
                </>
              ) : (
                <AddedTrackerRow
                  environmentId={environmentId}
                  tracker={tracker}
                  server={tracker.mcpServer}
                  onChanged={onChanged}
                />
              )}
              {usable ? (
                <ProjectBindings
                  environmentId={environmentId}
                  tracker={tracker}
                  bindings={bindings}
                  refreshing={refreshing}
                  refreshFailed={refreshFailed}
                />
              ) : null}
              {canAddAccount ? (
                <AddAccountRow
                  tracker={tracker}
                  failure={failure?.adding ? failure.text : null}
                  onAdd={(token, values) => submit(token, values, true)}
                />
              ) : null}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** The environment's servers, and whether this client may change them: it runs their commands. */
function useAddedTrackerAccess(environmentId: EnvironmentId) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canRun = useAtomValue(issueTrackerEnvironment.probe.permissionAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return {
    servers: settings?.mcpServers ?? {},
    canChange: canRun && canWrite && settings !== null,
  };
}

/** Signs T3 Code in to an added tracker's server. */
function TrackerSignIn({
  environmentId,
  name,
  server,
  startNow,
  onSettled,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly server: string;
  readonly startNow: boolean;
  readonly onSettled: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canSignIn = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const { begin, dialog } = useMcpSignInDialog({
    server: name,
    start: async () => {
      const result = await start({ environmentId, input: { server } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, messages) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { server, callbackUrl } });
      if (result._tag === "Failure") {
        return { ok: false, message: formatEnvironmentQueryError(result.cause, messages) };
      }
      onSettled();
      return { ok: true, value: result.value };
    },
  });
  const started = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment lists the tracker as signed out
  useEffect(() => {
    if (!startNow || started.current || !canSignIn) return;
    started.current = true;
    void begin();
  }, [startNow, canSignIn, begin]);
  return (
    <>
      <Button
        size="sm"
        disabled={!canSignIn}
        aria-label={gt`Sign in to ${{ server: name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
      {dialog}
    </>
  );
}

/** The MCP server behind a tracker the user added, in place of a credential. */
function AddedTrackerRow({
  environmentId,
  tracker,
  server,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly server: string;
  readonly onChanged: (signIn: string | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [editing, setEditing] = useState(false);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input: { server } });
    setSigningOut(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't sign out of ${{ server: tracker.displayName }}`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
      return;
    }
    onChanged(null);
  };
  const { servers, canChange } = useAddedTrackerAccess(environmentId);
  const config = servers[server];
  if (config === undefined) return null;
  return (
    <SettingsRow
      title={gt`MCP server`}
      description={
        config.transport.type === "http" ? config.transport.url : config.transport.command
      }
      control={
        <div className="flex items-center gap-2">
          {tracker.signIn === "signed-in" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canChange || signingOut}
              aria-busy={signingOut}
              aria-label={gt`Sign out of ${{ server: tracker.displayName }}`}
              onClick={() => void leave()}
            >
              {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canChange}
            aria-label={gt`Edit ${{ tracker: tracker.displayName }}`}
            onClick={() => setEditing(true)}
          >
            <T>Edit</T>
          </Button>
          <RemoveMcpServer
            environmentId={environmentId}
            name={server}
            source={{ transport: config.transport }}
            disabled={!canChange}
            onRemoved={() => onChanged(null)}
          />
          <IssueTrackerDialog
            open={editing}
            onOpenChange={setEditing}
            environmentId={environmentId}
            servers={servers}
            server={server}
            onSaved={onChanged}
          />
        </div>
      }
    />
  );
}

/** One picker per project of this environment: which of the tracker's scopes it reads, if any. */
function ProjectBindings({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const bind = useAtomCommand(issueTrackerEnvironment.bindProject, {
    label: `bind project to ${tracker.displayName}`,
  });
  const [picks, setPicks] = useState<Partial<Record<ProjectId, ReadonlyArray<string>>>>({});
  const [saving, setSaving] = useState(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = saving || (held && refreshing);
  const bound = (projectId: ProjectId) =>
    picks[projectId] ?? boundIssueTrackerScopes(tracker, bindings[projectId]);
  if (projects.length === 0 || !hasIssueTrackerTeams(tracker, bindings)) return null;

  const change = async (projectId: ProjectId, scopes: ReadonlyArray<string>) => {
    if (busy) return;
    const binding = issueTrackerBindingFor(tracker, bound(projectId), scopes);
    const before = picks[projectId];
    setSaving(true);
    setPicks((current) => ({
      ...current,
      [projectId]: boundIssueTrackerScopes(tracker, binding ?? undefined),
    }));
    const result = await bind({
      environmentId,
      input: issueTrackerBindInput(projectId, tracker, binding),
    });
    if (result._tag !== "Success") setPicks((current) => ({ ...current, [projectId]: before }));
    setSaving(false);
  };

  return (
    <>
      <SettingsRow
        title={gt`Projects`}
        description={gt`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`}
      />
      {projects.map((project) => {
        // A project bound to another tracker or account keeps that binding; this picker shows it unbound.
        const value = bound(project.id);
        const options = issueTrackerScopeOptions(tracker, value);
        return (
          <SettingsRow
            key={project.id}
            title={project.title}
            control={
              <Select
                multiple
                value={[...value]}
                disabled={busy}
                onValueChange={(next) => void change(project.id, next)}
              >
                <SelectTrigger
                  aria-label={gt`${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }} for ${{ project: project.title }}`}
                  className="w-full @min-[32rem]/settings-row:w-56"
                  size="sm"
                >
                  <SelectValue>
                    {value.length === 0
                      ? gt`Not bound`
                      : value
                          .map(
                            (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                          )
                          .join(", ")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {options.map((scope) => (
                    <SelectItem
                      key={scope.key}
                      value={scope.key}
                      disabled={!scope.addable}
                      // The checkbox marks each pick; Base UI's shading of selected rows reads as a cursor.
                      data-selected={undefined}
                    >
                      <span className="flex items-center gap-2">
                        <CheckboxMark checked={value.includes(scope.key)} />
                        {scope.name} ({scope.key})
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        );
      })}
    </>
  );
}

/** A credential for another account of the tracker, kept beside this one. */
/** What a tracker needs beside its secret, such as a Jira site and email. */
function CredentialFieldRows({
  tracker,
  inputId,
  values,
  onChange,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly inputId: string;
  readonly values: Readonly<Record<string, string>>;
  readonly onChange: (values: Readonly<Record<string, string>>) => void;
}) {
  return (tracker.credential.fields ?? []).map((field) => (
    <SettingsRow
      key={field.key}
      title={<label htmlFor={`${inputId}-${field.key}`}>{field.label}</label>}
      control={
        <div className="w-full min-w-0 @min-[32rem]/settings-row:w-56">
          <Input
            id={`${inputId}-${field.key}`}
            size="sm"
            autoComplete="off"
            spellCheck={false}
            placeholder={field.placeholder ?? undefined}
            value={values[field.key] ?? ""}
            onChange={(event) => onChange({ ...values, [field.key]: event.target.value })}
          />
        </div>
      }
    />
  ));
}

function AddAccountRow({
  tracker,
  failure,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly failure: string | null;
  readonly onAdd: (token: string, values: Readonly<Record<string, string>>) => Promise<boolean>;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const inputId = `issue-tracker-${tracker.tracker}-add-account`;
  if (!adding) {
    return (
      <SettingsRow
        title={gt`Another account`}
        description={gt`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`}
        control={
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
            <T>Add account</T>
          </Button>
        }
      />
    );
  }
  return (
    <>
      <CredentialFieldRows
        tracker={tracker}
        inputId={inputId}
        values={values}
        onChange={setValues}
      />
      <SettingsRow
        title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
        description={
          <>
            {gt`For the new ${{ tracker: tracker.displayName }} account.`}
            {failure ? (
              <span role="alert" className="block text-destructive">
                {failure}
              </span>
            ) : null}
          </>
        }
        control={
          <SecretInput
            id={inputId}
            size="sm"
            className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
            value=""
            onCommit={(next) => {
              if (!next.trim()) return;
              void onAdd(next.trim(), values).then((added) => {
                if (!added) return;
                setAdding(false);
                setValues({});
              });
            }}
          />
        }
      />
    </>
  );
}
