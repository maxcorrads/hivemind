import { ArrowLeft, ChevronRight, CircleCheck, Play, SquareTerminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { launchWithClone, RELAUNCH_GAP_MS, useCloneFlow, type CloneHub } from "./CloneLaunch.tsx";
import { rememberPlaces } from "./launch-settings.ts";
import { Modal } from "./Modal.tsx";
import { terminalSessionLaunchProblem } from "./native-bridge.ts";
import { relativeTime } from "./RelativeTime.tsx";
import { TerminalNotice } from "./TerminalNotice.tsx";
import { TerminalRequestError, THROTTLED_MESSAGE, terminalBlocker, terminalHub, useTerminalState } from "./use-terminal.ts";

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

/**
 * Whether a launch's failure came before anything ran: the page refused the launch itself, could not post it, or the app
 * refused it within a second of another. The worker reserved for it is then given back at once.
 */
function refusedBeforeRunning(failure: unknown): boolean {
  return failure instanceof TerminalRequestError &&
    (failure.code === "bad-message" || failure.code === "not-sent" || failure.message === THROTTLED_MESSAGE);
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
export function TemplateLaunchSheet({ projects, agents, defaultProject, onBack, onClose, onOpenAgent }: {
  projects: Project[];
  agents: Agent[];
  defaultProject: string;
  onBack: () => void;
  onClose: () => void;
  /** Opens the started worker's panel (the sheet closes). */
  onOpenAgent?: (agentId: string) => void;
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
  // Why the project's templates, or the launch's Hivemind connection, could not be read: each for its own selection.
  const [templatesError, setTemplatesError] = useState("");
  const [contextError, setContextError] = useState("");
  // Why the last Start failed; choosing another project or template clears it.
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // When this sheet last posted a launch: the app takes one a second per window, so another Start waits that out first.
  const lastLaunch = useRef(0);
  // The project shown now: a launch's late answer for another one must not replace its templates.
  const shownProject = useRef<string | undefined>(undefined);
  shownProject.current = project?.id;
  // The worker the last Start launched: the sheet then says so, with Open agent and Launch another.
  const [started, setStarted] = useState<{ agent: Agent; where: string; account: string | null } | null>(null);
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
    setTemplatesError("");
    setError("");
    setNotice("");
    setWorkspacePath(project.worktree ?? "");
    api.workerTemplates(project.slug).then(result => { if (active) showTemplates(result.templates); })
      .catch(failure => { if (active) setTemplatesError(String(failure.message || failure)); });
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
    setContextError("");
    api.launchContext(project.slug, hostId).then(next => { if (active) setContext(next); })
      .catch(failure => { if (active) setContextError(String(failure.message || failure)); });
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
  // The conflict depends on the driver only, so the pinned account (else the first) stands in for the policy's pick.
  const accountForConflict = pinned ?? driverAccounts[0];
  const accountConflict = template && accountForConflict
    ? accountEnvironmentConflict(template.spec.environment, template.spec.secretNames, toLaunchAccount(accountForConflict)) : null;
  // The first reason Start is off, in the order Human would fix them, and the only one shown: a host that is gone is
  // said once, not again as the connection that could not be read for it. The terminal's own notice keeps its button.
  const startProblem: string | null = !project ? "Add a project first."
    : templates === null ? templatesError ? `The project's templates could not be read: ${templatesError}` : "Loading the project's templates…"
    : !template ? templates.length === 0
      ? "No enabled worker templates in this project. Add them in Project settings → Worker templates." : "Choose a template."
    : template.projectId !== project.id ? "Loading the project's templates…"
    : hostProblem ?? (full ? `${running} of at most ${template.spec.maxConcurrent} running: wait for one to finish, or raise the limit in the template.` : null)
      ?? (contextError ? `The Hivemind connection for this launch could not be read: ${contextError}` : null)
      ?? (preview && !preview.ok ? preview.error : null) ?? accountConflict;
  const canStart = Boolean(template && project && template.projectId === project.id && preview?.ok && !busy && !startProblem && !blocker);

  /**
   * Reserves the worker, then starts it in tmux. A project folder missing on the template's host is cloned once Human
   * agrees (docs/remote-hosts.md#launch): the reservation is given back while Human decides and the clone runs (it
   * would count against the template's limit, and its ticket can expire meanwhile), and a new one is made right before
   * the launch again.
   */
  const go = async (openInTerminal: boolean) => {
    // The project and template are those the command is built for: the selects stay locked until the launch ends.
    if (!template || !project || template.projectId !== project.id) return;
    setBusy(true);
    setError("");
    setNotice("");
    // The worker reserved now, if any: a failure while it is reserved says when it gives up.
    const held: { worker: Agent | null } = { worker: null };
    const giveBack = async () => {
      const waiting = held.worker;
      held.worker = null;
      if (waiting) await api.removeAgent(waiting.name).catch(() => undefined);
    };
    try {
      // Before the reservation, so an account that cannot run the worker leaves no reserved worker behind.
      const account = await resolveTemplateAccount(template);
      if (!account.ok) throw new Error(account.text);
      const hub = terminalHub();
      if (!hub) throw new Error("Terminals are available only in Hivemind.app");
      // Each launch this sheet posts is timed, so the next one waits out the app's interval before it reserves a worker.
      const paced: CloneHub = {
        clone: (host, cwd, progress) => hub.clone(host, cwd, progress),
        launch: (launches, inTerminal) => { lastLaunch.current = Date.now(); return hub.launch(launches, inTerminal); },
      };
      const environment = Object.keys(template.spec.environment).length ? template.spec.environment : undefined;
      const reserve = async () => {
        const wait = lastLaunch.current + RELAUNCH_GAP_MS - Date.now();
        if (lastLaunch.current && wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        // Against the revision the command below is built from: a template edited since (its permissions included) is refused.
        const { agent, ticket } = await api.reserveWorker(template.id, label.trim() || null, template.revision);
        held.worker = agent;
        const launch = templateLaunch(template, project, context, workspacePath, { ticket, name: agent.name }, account.account);
        const item = { project: project.slug, agent: agent.name, title: codexSessionTitle(project.name, agent.name) || agent.name, ...launch,
          ...(environment ? { environment } : {}), template: template.id, ...(account.account ? { account: account.account } : {}),
          ...(hostId ? { host: hostId } : {}) };
        const problem = terminalSessionLaunchProblem([item]);
        if (problem) {
          await giveBack();
          throw new Error(problem);
        }
        return item;
      };
      const first = await reserve();
      const result = await launchWithClone(paced, [first], openInTerminal, cloneFlow.ui, {
        release: giveBack,
        rebuild: async () => [await reserve()],
      });
      if (result.errors.length) throw new Error(result.errors.map(item => item.message).join("\n"));
      const worker = held.worker;
      if (worker) {
        rememberPlaces({ [worker.name]: { host: hostId ?? "", ...(account.account ? { account: account.account.id } : {}) } });
        setStarted({ agent: worker, where: host?.label ?? "This Mac", account: account.text });
        setLabel("");
      }
    } catch (failure) {
      const message = String((failure as Error).message || failure);
      // Edited since the sheet loaded it (docs/worker-templates.md#statistics): nothing was reserved. Show the template
      // as it is now, so the next Start launches, and records, what the sheet shows.
      if (failure instanceof ApiError && failure.status === 409 && /Worker template changed/.test(message)) {
        try {
          const current = (await api.workerTemplates(project.slug)).templates;
          // Only into the project it was read for.
          if (shownProject.current === project.id) showTemplates(current);
          setNotice("The template changed since this sheet loaded it, so nothing was started. It now shows the current " +
            "settings: check them and press Start again.");
        } catch (reload) {
          setError(`${message}. ${String((reload as Error).message || reload)}`);
        }
        return;
      }
      // Refused before anything ran: nothing will claim the worker reserved for it, so it is given back now.
      if (held.worker && refusedBeforeRunning(failure)) await giveBack();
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
        {started ? (
          <div className="sheet-body template-started" role="status">
            <p className="template-started-line">
              <CircleCheck size={18} aria-hidden="true" />
              <span>Started <strong>{started.agent.name}</strong> on {started.where}.</span>
            </p>
            {started.account && <p className="help-p">{started.account}</p>}
            <p className="help-p">It joins its task with its one-time ticket; its terminal is in Terminal sessions.</p>
          </div>
        ) : (
        <div className="sheet-body">
          <label>
            Project
            <select value={project?.slug ?? ""} disabled={busy} onChange={event => setProjectSlug(event.target.value)}>
              {projects.map(item => <option key={item.id} value={item.slug}>{item.name}</option>)}
            </select>
          </label>
          {templates && templates.length > 0 && (
            <label>
              Template
              <select value={templateId} disabled={busy} onChange={event => {
                setTemplateId(event.target.value);
                // The last Start's error and notice were about the template it had.
                setError("");
                setNotice("");
              }}>
                {templates.map(item => <option key={item.id} value={item.id}>{item.spec.label}</option>)}
              </select>
            </label>
          )}
          {template && (
            <p className="help-p">
              {template.spec.description}{full ? "" : ` ${running} of at most ${template.spec.maxConcurrent} running.`}
              {host ? ` Runs on ${host.label}.` : ""}
              {` ${permissionProfileSummary(effectiveSoftware(template.spec.software), softwareFamily(template.spec.software),
                templatePermissionProfile(template.spec))}.`}
            </p>
          )}
          <label>
            <span>Task <small className="optional">(optional)</small></span>
            <input value={label} maxLength={200} onChange={event => setLabel(event.target.value)}
              placeholder="short name, e.g. settings page (becomes part of the worker's name)" />
          </label>
          <label className="launch-workspace">
            Workspace path
            <input className="mono" value={workspacePath} onChange={event => setWorkspacePath(event.target.value)}
              placeholder="optional — where the worker starts" autoComplete="off" spellCheck={false} />
          </label>
          {preview?.ok && (
            <details className="settings-disclosure sheet-disclosure">
              <summary><ChevronRight size={14} aria-hidden="true" /><span>Command preview</span></summary>
              <section className="launch-preview" aria-label="Command preview">
                <pre className="launch-pre" tabIndex={0}>{preview.text}</pre>
                <p className="help-p">The name and the one-time ticket are filled in when the worker is reserved.</p>
                {commandNote && <p className="help-p">{commandNote}</p>}
              </section>
            </details>
          )}
          {startProblem ? <p className="launch-status" role="status">{startProblem}</p>
            : blocker && <TerminalNotice blocker={blocker} compact />}
          {error && <p className="err" role="alert">{error}</p>}
          {notice && <p className="help-p" role="status">{notice}</p>}
        </div>
        )}
        <div className="row sheet-footer launch-footer">
          <button type="button" className="launch-close" onClick={onClose}>Close</button>
          {started ? <>
            {onOpenAgent && (
              <button type="button" className="btn" onClick={() => onOpenAgent(started.agent.id)}>Open agent</button>
            )}
            <button type="button" className="primary" onClick={() => setStarted(null)}>Launch another</button>
          </> : <>
            <button type="button" className="btn" disabled={!canStart} onClick={() => void go(false)}>
              <Play size={14} aria-hidden="true" /> {busy ? "Launching…" : "Start in background"}
            </button>
            <button type="button" className="primary" disabled={!canStart} onClick={() => void go(true)}>
              <SquareTerminal size={14} aria-hidden="true" /> Open in Terminal
            </button>
          </>}
        </div>
      </div>
    </Modal>
    {cloneFlow.element}
    </>
  );
}
