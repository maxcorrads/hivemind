import { ArrowLeft, Play, SquareTerminal, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Agent, Project } from "../src/shared/types.ts";
import { buildLaunchCommand, codexSessionTitle, effectiveSoftware, launchBlockText, projectLaunchTools, softwareFamily,
  type LaunchContext } from "../src/shared/launch-prompt.ts";
import type { WorkerTemplate } from "../src/shared/worker-templates.ts";
import { accountDriverForSoftware, accountEnvironmentConflict, autoCommandNote, toLaunchAccount, type AccountDriver, type AgentAccount,
  type LaunchAccount } from "../src/shared/accounts.ts";
import type { AccountSelection } from "../src/shared/account-selection.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { permissionProfileSummary, templatePermissionProfile } from "../src/shared/permission-profiles.ts";
import { api, ApiError } from "./api.ts";
import { launchWithClone, useCloneFlow } from "./CloneLaunch.tsx";
import { rememberPlaces } from "./launch-settings.ts";
import { Modal } from "./Modal.tsx";
import { terminalSessionLaunchProblem } from "./native-bridge.ts";
import { relativeTime } from "./RelativeTime.tsx";
import { TerminalNotice } from "./TerminalNotice.tsx";
import { terminalBlocker, terminalHub, useTerminalState } from "./use-terminal.ts";

/** Stands in for the ticket in the preview: the real one exists only once Start reserves the worker. */
const PREVIEW_TICKET = `hmc_${"0".repeat(48)}`;

/** What a launch's account means for it: the account to attach and its line, or why the launch cannot start. */
export type AccountOutcome = { ok: true; account: LaunchAccount | null; text: string | null } | { ok: false; text: string };

const DRIVER_NAMES: Record<AccountDriver, string> = { codex: "Codex", claude: "Claude" };

/** The Launch sheet's and template launch's reading of a resolved account (docs/accounts.md). */
export function accountOutcome(selection: AccountSelection, driver: AccountDriver, now: number): AccountOutcome {
  if (selection.kind === "none") return { ok: true, account: null, text: null };
  if (selection.kind === "unknown-pin") return { ok: false, text: "That account was removed; pick another." };
  if (selection.kind === "exhausted") {
    const name = DRIVER_NAMES[driver];
    if (selection.earliestReset === null) return { ok: false, text: `Every ${name} account is used up.` };
    const reset = selection.earliestReset;
    return { ok: false, text: `Every ${name} account is used up. The first resets at ${new Date(reset).toLocaleString()} (${relativeTime(reset, now)}).` };
  }
  const account = toLaunchAccount(selection.account);
  // An account that names its own command says so: the session runs it in place of Software's (docs/accounts.md#command).
  const line = [`Account: ${selection.account.label}`, account.command ? `runs ${account.command}` : null, selection.warning,
    selection.stale ? "usage unknown" : null];
  return { ok: true, account, text: line.filter(Boolean).join(" · ") };
}

/** Start only: the account the worker runs under, from the template's pin or its driver's policy (the server records it). */
async function resolveTemplateAccount(template: WorkerTemplate): Promise<AccountOutcome> {
  const driver = accountDriverForSoftware(template.spec.software);
  if (!driver) return { ok: true, account: null, text: null };
  const { selection } = await api.resolveAccount({ driver, accountId: template.spec.accountId ?? null, record: true });
  return accountOutcome(selection, driver, Date.now());
}

/**
 * The command a reserved worker's launch runs: the template's CLI with a prompt that joins it with its ticket. Under
 * `account`, the account's own command runs in place of the template's Software (docs/accounts.md#command).
 */
export function templateLaunch(template: WorkerTemplate, project: Project, context: LaunchContext | undefined, workspacePath: string,
  claim: { ticket: string; name: string }, account: LaunchAccount | null = null) {
  return buildLaunchCommand({
    software: template.spec.software, model: template.spec.model, effort: template.spec.effort, extraFlags: template.spec.extraFlags,
    ...projectLaunchTools(context, project), workspacePath, cdWorktree: Boolean(workspacePath.trim()), projectSlug: project.slug,
    hiveName: project.name, passProject: true, role: "worker", seniority: template.spec.seniority, focus: template.spec.focus || null,
    adoptUntrusted: true, claim: claim.ticket, claimName: claim.name, account, permissionProfile: template.spec.permissionProfile,
  });
}

/**
 * Launch agent → From a template: Human reserves a worker from one of the project's templates, named after the task,
 * and starts it in its own tmux session. Only the apps open this sheet (LaunchSheet).
 */
export function TemplateLaunchSheet({ projects, agents, defaultProject, onBack, onClose }: {
  projects: Project[];
  agents: Agent[];
  defaultProject: string;
  onBack: () => void;
  onClose: () => void;
}) {
  const terminals = useTerminalState();
  const [projectSlug, setProjectSlug] = useState(defaultProject);
  const project = projects.find(item => item.slug === projectSlug) ?? projects[0];
  const [templates, setTemplates] = useState<WorkerTemplate[] | null>(null);
  const [context, setContext] = useState<LaunchContext | undefined>();
  const [templateId, setTemplateId] = useState("");
  const [label, setLabel] = useState("");
  const [workspacePath, setWorkspacePath] = useState(project?.worktree ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [catalog, setCatalog] = useState<AgentAccount[]>([]);
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const cloneFlow = useCloneFlow(hosts);

  useEffect(() => {
    let active = true;
    // Only the conflict check reads the catalog; the server still resolves the account when Start is pressed.
    api.accounts().then(view => { if (active) setCatalog(view.accounts); }).catch(() => undefined);
    api.hosts().then(view => { if (active) setHosts(view.hosts); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  /** The project's templates that can launch, keeping the chosen one while it still can. */
  const showTemplates = (all: WorkerTemplate[]) => {
    const usable = all.filter(item => item.spec.enabled);
    setTemplates(usable);
    setTemplateId(old => usable.some(item => item.id === old) ? old : usable[0]?.id ?? "");
  };

  useEffect(() => {
    if (!project) return;
    let active = true;
    setTemplates(null);
    setContext(undefined);
    setError("");
    setWorkspacePath(project.worktree ?? "");
    api.workerTemplates(project.slug).then(result => { if (active) showTemplates(result.templates); })
      .catch(failure => { if (active) setError(String(failure.message || failure)); });
    return () => { active = false; };
  }, [project?.id]);

  const template = templates?.find(item => item.id === templateId);
  // A template on a remote host (docs/remote-hosts.md#launch) starts there, with that host's MCP; none: this Mac.
  const hostId = template?.spec.hostId ?? null;
  const host = hostId ? hosts.find(entry => entry.id === hostId) : undefined;
  const hostProblem = hostId
    ? !host ? "This template's host is not connected to Hivemind Server." : !host.online ? `${host.label} is offline.` : null
    : null;
  useEffect(() => {
    if (!project) return;
    let active = true;
    setContext(undefined);
    api.launchContext(project.slug, hostId).then(next => { if (active) setContext(next); })
      .catch(failure => { if (active) setError(String(failure.message || failure)); });
    return () => { active = false; };
  }, [project?.id, hostId]);
  const running = template ? agents.filter(agent => agent.templateId === template.id && agent.removedAt === undefined).length : 0;
  const full = template ? running >= template.spec.maxConcurrent : false;
  const templateDriver = template ? accountDriverForSoftware(template.spec.software) : null;
  const driverAccounts = templateDriver ? catalog.filter(account => account.driver === templateDriver) : [];
  // The template's pin decides the command the preview shows; without one the policy picks at Start.
  const pinned = driverAccounts.find(account => account.id === template?.spec.accountId);
  const preview = useMemo(() => {
    if (!template || !project) return null;
    try {
      return { ok: true as const, text: launchBlockText(templateLaunch(template, project, context, workspacePath,
        { ticket: PREVIEW_TICKET, name: "<assigned name>" }, pinned ? toLaunchAccount(pinned) : null), template.spec.environment) };
    } catch (failure) {
      return { ok: false as const, error: String((failure as Error).message || failure) };
    }
  }, [template, project, context, workspacePath, pinned]);
  const commandNote = templateDriver && !pinned ? autoCommandNote(driverAccounts, templateDriver) : null;
  const blocker = terminalBlocker(terminals);
  const canStart = Boolean(template && project && preview?.ok && !full && !busy && !blocker && !hostProblem);
  // The conflict depends on the driver only, so the pinned account (else the first) stands in for the policy's pick.
  const accountForConflict = pinned ?? driverAccounts[0];
  const accountConflict = template && accountForConflict
    ? accountEnvironmentConflict(template.spec.environment, template.spec.secretNames, toLaunchAccount(accountForConflict)) : null;

  /**
   * Reserves the worker, then starts it in tmux. A project folder missing on the template's host is cloned once Human
   * agrees (docs/remote-hosts.md#launch): the reservation is given back while Human decides and the clone runs (it
   * would count against the template's limit, and its ticket can expire meanwhile), and a new one is made right before
   * the launch again.
   */
  const go = async (openInTerminal: boolean) => {
    if (!template || !project) return;
    setBusy(true);
    setError("");
    setNotice("");
    // The worker reserved now, if any: a failure while it is reserved says when it gives up.
    const held: { worker: Agent | null } = { worker: null };
    try {
      // Before the reservation, so an account that cannot run the worker leaves no reserved worker behind.
      const account = await resolveTemplateAccount(template);
      if (!account.ok) throw new Error(account.text);
      const hub = terminalHub();
      if (!hub) throw new Error("Terminals are available only in Hivemind.app");
      const environment = Object.keys(template.spec.environment).length ? template.spec.environment : undefined;
      const reserve = async () => {
        // Against the revision the command below is built from: a template edited since (its permissions included) is refused.
        const { agent, ticket } = await api.reserveWorker(template.id, label.trim() || null, template.revision);
        held.worker = agent;
        const launch = templateLaunch(template, project, context, workspacePath, { ticket, name: agent.name }, account.account);
        const item = { project: project.slug, agent: agent.name, title: codexSessionTitle(project.name, agent.name) || agent.name, ...launch,
          ...(environment ? { environment } : {}), template: template.id, ...(account.account ? { account: account.account } : {}),
          ...(hostId ? { host: hostId } : {}) };
        const problem = terminalSessionLaunchProblem([item]);
        if (problem) throw new Error(problem);
        return item;
      };
      const first = await reserve();
      const result = await launchWithClone(hub, [first], openInTerminal, cloneFlow.ui, {
        release: async () => {
          const waiting = held.worker;
          held.worker = null;
          if (waiting) await api.removeAgent(waiting.name).catch(() => undefined);
        },
        rebuild: async () => [await reserve()],
      });
      if (result.errors.length) throw new Error(result.errors.map(item => item.message).join("\n"));
      const started = held.worker;
      if (started) rememberPlaces({ [started.name]: { host: hostId ?? "", ...(account.account ? { account: account.account.id } : {}) } });
      setNotice([`Started ${started?.name ?? "the worker"}.`, account.text].filter(Boolean).join(" "));
    } catch (failure) {
      const message = String((failure as Error).message || failure);
      // Edited since the sheet loaded it (docs/worker-templates.md#statistics): nothing was reserved. Show the template
      // as it is now, so the next Start launches, and records, what the sheet shows.
      if (failure instanceof ApiError && failure.status === 409 && /Worker template changed/.test(message)) {
        try {
          showTemplates((await api.workerTemplates(project.slug)).templates);
          setNotice("The template changed since this sheet loaded it, so nothing was started. It now shows the current " +
            "settings: check them and press Start again.");
        } catch (reload) {
          setError(`${message}. ${String((reload as Error).message || reload)}`);
        }
        return;
      }
      setError(`${message}${held.worker ? " A worker already reserved gives up after 30 minutes." : ""}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <Modal usage="screen.launch.template" onClose={() => { if (!busy) onClose(); }}>
      <div className="sheet sheet-wide launch-sheet" role="dialog" aria-modal="true" aria-label="Launch from a template"
        onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <button type="button" className="icon-btn" aria-label="Back to Launch agent" title="Back" onClick={onBack}>
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <div>
            <h2>Launch from a template</h2>
            <p>A worker for one task, from the project's worker templates. It is named after the task and joins with a one-time ticket.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          <label>
            Project
            <select value={project?.slug ?? ""} onChange={event => setProjectSlug(event.target.value)}>
              {projects.map(item => <option key={item.id} value={item.slug}>{item.name}</option>)}
            </select>
          </label>
          {templates?.length === 0 && (
            <p className="help-p">No enabled worker templates in this project. Add them in Project settings → Worker templates.</p>
          )}
          {templates && templates.length > 0 && (
            <label>
              Template
              <select value={templateId} onChange={event => setTemplateId(event.target.value)}>
                {templates.map(item => <option key={item.id} value={item.id}>{item.spec.label}</option>)}
              </select>
            </label>
          )}
          {template && (
            <p className="help-p">
              {template.spec.description} {running} of at most {template.spec.maxConcurrent} running.
              {full ? " Wait for one to finish, or raise the limit in the template." : ""}
              {host ? ` Runs on ${host.label}.` : ""}
              {` ${permissionProfileSummary(effectiveSoftware(template.spec.software), softwareFamily(template.spec.software),
                templatePermissionProfile(template.spec))}.`}
            </p>
          )}
          {hostProblem && <p className="err" role="alert">{hostProblem}</p>}
          <label>
            Task
            <input value={label} maxLength={200} onChange={event => setLabel(event.target.value)}
              placeholder="short name, e.g. settings page (becomes part of the worker's name)" />
          </label>
          <label className="launch-workspace">
            Workspace path
            <input className="mono" value={workspacePath} onChange={event => setWorkspacePath(event.target.value)}
              placeholder="optional — where the worker starts" autoComplete="off" spellCheck={false} />
          </label>
          {preview && (preview.ok ? (
            <section className="launch-preview" aria-label="Command preview">
              <header><span>Command preview</span></header>
              <pre className="launch-pre">{preview.text}</pre>
              <p className="help-p">The name and the one-time ticket are filled in when the worker is reserved.</p>
              {commandNote && <p className="help-p">{commandNote}</p>}
            </section>
          ) : <p className="help-p">{preview.error}</p>)}
          {blocker && <TerminalNotice blocker={blocker} compact />}
          {accountConflict && <p className="err" role="alert">{accountConflict}</p>}
          {error && <p className="err" role="alert">{error}</p>}
          {notice && <p className="help-p" role="status">{notice}</p>}
        </div>
        <div className="row sheet-footer launch-footer">
          <button type="button" className="launch-close" onClick={onClose}>Close</button>
          <button type="button" className="btn" disabled={!canStart || Boolean(accountConflict)}
            onClick={() => void go(false)}>
            <Play size={14} aria-hidden="true" /> {busy ? "Launching…" : "Start in background"}
          </button>
          <button type="button" className="primary" disabled={!canStart || Boolean(accountConflict)} onClick={() => void go(true)}>
            <SquareTerminal size={14} aria-hidden="true" /> Open in Terminal
          </button>
        </div>
      </div>
    </Modal>
    {cloneFlow.element}
    </>
  );
}
