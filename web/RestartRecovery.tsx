import { RotateCcw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Project } from "../src/shared/types.ts";
import type { AgentWork } from "../src/shared/tasks.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { api, type AccountsView } from "./api.ts";
import { useCloneFlow } from "./CloneLaunch.tsx";
import { useLaunchMemory } from "./launch-memory.ts";
import { loadLaunchSettings, rememberPlaces, rememberTunes, type Place } from "./launch-settings.ts";
import { AGENT_ACTION_LABELS, AgentActionBar } from "./AgentActions.tsx";
import { Modal } from "./Modal.tsx";
import { inNativeApp } from "./native-bridge.ts";
import { recoveredAgents, recoveryKey, recoveryRow, resumeRecovered, resumedByDefault, type RecoveredAgent } from "./restart-recovery.ts";
import { RelativeTime } from "./RelativeTime.tsx";
import { recordKey, templateResume, type RecordedLaunchesView, type TemplateResume } from "../src/shared/recorded-launch.ts";
import { TemplateResumeNote } from "./TemplateResumeNote.tsx";
import { terminalHub, useTerminalState } from "./use-terminal.ts";

// Restart recovery (docs/terminal-broker.md#restart-recovery): after Hivemind Server.app, the Mac or a remote host
// restarted, Hivemind.app offers the agents whose sessions were running before: brains and workers with an open task
// selected, idle workers not. Resume N agents starts each selected one where it ran, and each row's Resume that one
// alone; Don't resume, and resuming, stop offering the rest; Not now asks again when the offer changes or the app opens
// again. Each row has the agent actions every view shares (docs/needs-you.md#agent-actions) that apply to a session that
// is gone. Only the apps have the broker that records them.

type Props = {
  projects: Project[];
  agents: Agent[];
  agentWork?: Record<string, AgentWork>;
  /** Opens an agent's panel above the offer, with the same agent actions as Needs you (docs/needs-you.md#agent-actions). */
  onOpenAgent: (agent: Agent) => void;
};

export function RestartRecovery(props: Props) {
  // Hivemind.app registers the bridge before the page loads, so this never changes.
  const [native] = useState(() => inNativeApp());
  return native ? <RecoveryOffer {...props} /> : null;
}

function RecoveryOffer({ projects, agents, agentWork = {}, onOpenAgent }: Props) {
  const terminals = useTerminalState();
  // Where each employee runs is kept on its Resume card, whatever launched it (docs/remote-hosts.md#launch).
  useLaunchMemory(agents);
  const connected = terminals.broker === "connected";
  // Asked once per connection to the broker; it pushes every change after that.
  useEffect(() => {
    if (connected) terminalHub()?.recovery().catch(() => undefined);
  }, [connected]);
  const offered = useMemo(() => recoveredAgents(terminals.recovery, agents, terminals), [terminals.recovery, terminals.sessions, agents]);
  // Each lost session by its name, host, creation and loss: a name reused by a later session is another occurrence.
  const offerKey = offered.map(entry => recoveryKey(entry.session)).join(" ");
  // Human's own choices by occurrence; the others follow resumedByDefault. One that left the offer is forgotten.
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const live = new Set(offered.map(entry => recoveryKey(entry.session)));
    setChoices(old => Object.keys(old).every(key => live.has(key)) ? old
      : Object.fromEntries(Object.entries(old).filter(([key]) => live.has(key))));
  }, [offerKey]);
  // Closed without a choice: hidden until the offer changes, or the app opens again.
  const [notNow, setNotNow] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  // What each worker started from a template ran (docs/worker-templates.md#resuming-a-template-worker), read for each
  // offer, and the ones Human switched to their template's current settings, each with the record it was chosen for:
  // Resume selected launches exactly the plans shown.
  const [recorded, setRecorded] = useState<{ view: RecordedLaunchesView | null; error: string | null; loading: boolean }>(
    { view: null, error: null, loading: false });
  const [useCurrent, setUseCurrent] = useState<Readonly<Record<string, string>>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const cloneFlow = useCloneFlow(hosts);
  const showing = offered.length > 0;
  const templateWorkers = offered.some(({ agent }) => agent.role === "worker" && agent.templateId);
  // Each read's number: only the latest one's answer is shown.
  const reads = useRef(0);
  const readRecorded = () => {
    const read = ++reads.current;
    setRecorded(old => ({ ...old, error: null, loading: true }));
    return api.recordedLaunches().then(view => { if (read === reads.current) setRecorded({ view, error: null, loading: false }); },
      (reason: Error) => { if (read === reads.current) setRecorded({ view: null, error: String(reason.message || reason), loading: false }); });
  };
  useEffect(() => {
    if (!showing) return;
    let active = true;
    api.hosts().then(view => { if (active) setHosts(view.hosts); }).catch(() => undefined);
    api.accounts().then(view => { if (active) setAccounts(view); }).catch(() => undefined);
    return () => { active = false; };
  }, [showing]);
  // A new offer (each lost session as it was lost) starts from the recorded settings again, read for it.
  const offerId = offered.map(entry => `${entry.session.name}@${entry.session.lostAt}`).join(" ");
  const startOver = () => {
    setUseCurrent({});
    if (templateWorkers) void readRecorded();
  };
  useEffect(startOver, [templateWorkers, offerId]);

  if (!showing || (notNow === offerKey && !busy)) return <>{cloneFlow.element}</>;

  const hostLabel = (id: string | undefined) => id ? hosts.find(entry => entry.id === id)?.label ?? "a remote host" : "This Mac";
  const accountLabel = (id: string | undefined) => id ? accounts?.accounts.find(account => account.id === id)?.label : undefined;
  const chosen = (entry: (typeof offered)[number]) => choices[recoveryKey(entry.session)] ?? resumedByDefault(entry.agent, agentWork[entry.agent.id]);
  const picked = offered.filter(chosen);
  const count = offered.length;
  /** What a template worker resumes with, as shown; undefined while its record is not read or it has none. */
  const planOf = (agent: Agent): TemplateResume | undefined => {
    const entry = agent.role === "worker" && agent.templateId ? recorded.view?.workers[agent.id] : undefined;
    return entry ? templateResume(entry, { useCurrent: useCurrent[agent.id] === recordKey(entry) }) : undefined;
  };
  const reading = recorded.loading && picked.some(({ agent }) => agent.role === "worker" && agent.templateId);

  /**
   * The broker stops offering `keep`'s complement: what was resumed, left unchecked, or not anyone's any more. Each
   * employee's card keeps where it ran and what it started with, so Resume same agents still starts it so.
   */
  const dismissAllBut = async (keep: Set<string>, started: ReadonlySet<string> = new Set()) => {
    const places: Record<string, Place> = {};
    for (const { agent, session } of offered) {
      if (keep.has(session.name) || started.has(agent.id)) continue;
      places[agent.name] = { host: session.host ?? "", ...(session.account ? { account: session.account } : {}),
        ...(session.profile ? { profile: session.profile } : {}) };
    }
    rememberPlaces(places);
    const names = (terminals.recovery ?? []).map(item => item.name).filter(name => !keep.has(name));
    if (names.length) await terminalHub()?.dismissRecovery(names);
  };
  const dismiss = () => {
    setError(null);
    setBusy("Stopping the offer…");
    dismissAllBut(new Set())
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setBusy(null));
  };
  /**
   * Resumes `entries` where they ran; the ones that could not start stay offered, with why. A row's Resume (`"row"`)
   * leaves the others offered; Resume N agents (`"checklist"`) stops offering those left unchecked, even when one was chosen.
   */
  const resume = (entries: RecoveredAgent[], from: "row" | "checklist") => {
    const hub = terminalHub();
    if (!hub || entries.length === 0) return;
    setError(null);
    setFailed({});
    setNotes({});
    setBusy("Resuming…");
    const plans = Object.fromEntries(entries.flatMap(({ agent }) => {
      const plan = planOf(agent);
      return plan ? [[agent.id, plan]] : [];
    }));
    // The hosts' state and the catalog as they are now, not as the offer first found them.
    Promise.all([api.hosts().then(view => view.hosts, () => hosts), api.accounts().then((view): AccountsView | null => view, () => accounts)])
      .then(([nowHosts, nowAccounts]) => resumeRecovered({ picked: entries, projects, hub, hosts: nowHosts, accounts: nowAccounts,
        settings: loadLaunchSettings(), clone: cloneFlow.ui, plans, progress: setBusy }))
      .then(async (result) => {
        rememberTunes(result.tunes);
        setFailed(result.failed);
        setNotes(result.notes);
        // The ones that could not start stay offered, still selected, to try again; a row's Resume leaves the others offered.
        const resumed = new Set(entries.map(entry => entry.session.name));
        const others = offered.map(entry => entry.session.name).filter(name => !resumed.has(name));
        const keep = new Set([...entries.filter(entry => result.failed[entry.agent.id]).map(entry => entry.session.name),
          ...(from === "row" ? others : [])]);
        await dismissAllBut(keep, new Set(result.started));
      })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => {
        setBusy(null);
        // What is still offered is offered afresh: what started is recorded now.
        startOver();
      });
  };

  const resumeLabel = picked.length === 1 ? "Resume 1 agent" : `Resume ${picked.length} agents`;
  return (
    <>
      <Modal usage="screen.restart-recovery" onClose={busy ? undefined : () => setNotNow(offerKey)}>
        <div className="sheet recovery-sheet" role="dialog" aria-modal="true" aria-labelledby="recovery-title" onClick={event => event.stopPropagation()}>
          <header className="sheet-head">
            <span className="sheet-icon" aria-hidden="true"><RotateCcw size={18} /></span>
            <div>
              <h2 id="recovery-title">{count === 1 ? "1 agent was running" : `${count} agents were running`} before Hivemind stopped</h2>
              <p>Choose the ones to resume. Each one resumes where it ran, with its account, its permissions and its last
                conversation; a worker started from a template, with the settings it was running with.</p>
            </div>
            <button type="button" className="icon-btn" aria-label="Close dialog" title="Not now" disabled={Boolean(busy)}
              onClick={() => setNotNow(offerKey)}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="sheet-body">
            <ul className="recovery-list" aria-label="Agents to resume">
              {offered.map(entry => {
                const { agent, session } = entry;
                const project = projects.find(item => item.slug === agent.project);
                const account = accountLabel(session.account);
                const where = [project?.name ?? agent.project, hosts.length > 0 || session.host ? hostLabel(session.host) : null, account]
                  .filter(Boolean).join(" · ");
                const row = recoveryRow(agent, session, agentWork[agent.id]);
                const template = agent.role === "worker" && Boolean(agent.templateId);
                const plan = planOf(agent);
                return (
                  <li key={session.name}>
                    <label className="check">
                      <input type="checkbox" checked={chosen(entry)} disabled={Boolean(busy)}
                        onChange={event => setChoices(old => ({ ...old, [recoveryKey(session)]: event.target.checked }))} />
                      <span className="recovery-row">
                        <span><strong>{agent.name}</strong> <span className="recovery-where">{agent.role} · {where}</span></span>
                        <span className="recovery-task">
                          {row.task ?? "No open task"}
                          {row.taskChangedAt !== null && <> · last changed <RelativeTime at={row.taskChangedAt} /></>}
                        </span>
                        {/* It stopped between its last contact and when the broker found its session gone. */}
                        <span className="recovery-when">
                          {row.heardAt === null ? "Never heard from"
                            : <>Last heard from <RelativeTime at={row.heardAt} />{row.heardBeforeSession ? ", before this session started" : ""}</>}
                          {row.lostAt !== null && <> · session found gone <RelativeTime at={row.lostAt} /></>}
                        </span>
                      </span>
                    </label>
                    <AgentActionBar className="recovery-actions" actions={[
                      // Resumes this one now, where it ran, with its account and its last conversation, as Resume N agents.
                      { id: "resume", label: "Resume", busy: Boolean(busy), hint: `Resume ${agent.name} alone, where it ran`,
                        onClick: () => resume([{ agent, session }], "row") },
                      { id: "open", label: AGENT_ACTION_LABELS.open, onClick: () => onOpenAgent(agent) },
                    ]} />
                    {plan && (
                      <TemplateResumeNote plan={plan} disabled={Boolean(busy)}
                        onChoose={current => setUseCurrent(old => {
                          const next = { ...old };
                          const entry = recorded.view?.workers[agent.id];
                          if (current && entry) next[agent.id] = recordKey(entry); else delete next[agent.id];
                          return next;
                        })} />
                    )}
                    {template && !plan && (recorded.loading
                      ? <p className="help-p" role="status">Reading the settings it was running with…</p>
                      : recorded.view || recorded.error ? (
                        <p className="err" role="alert">
                          {recorded.error ? `Cannot read the settings it was running with (${recorded.error}). `
                            : "Hivemind has no record of the settings it was running with. "}
                          <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void readRecorded()}>Retry</button>
                        </p>
                      ) : null)}
                    {failed[agent.id] && <p className="err" role="alert">{agent.name}: {failed[agent.id]}</p>}
                    {notes[agent.id] && <p className="err" role="alert">{agent.name}: {notes[agent.id]}</p>}
                  </li>
                );
              })}
            </ul>
            <p className="help-p">
              <strong>Don't resume</strong> stops offering them, as resuming does for those left unchecked; Launch agent → Resume same
              agents can still start them. <strong>Not now</strong> asks again the next time Hivemind.app opens. Open terminal and
              Stop session are not offered here: these sessions ended when Hivemind stopped.
            </p>
            {busy && <p className="help-p" role="status">{busy}</p>}
            {error && <p className="err" role="alert">{error}</p>}
          </div>
          <div className="row sheet-footer recovery-footer">
            <button type="button" className="recovery-dismiss" disabled={Boolean(busy)} onClick={dismiss}>Don't resume</button>
            <button type="button" disabled={Boolean(busy)} onClick={() => setNotNow(offerKey)}>Not now</button>
            <button type="button" className="primary" disabled={Boolean(busy) || picked.length === 0 || reading}
              title={reading ? "Reading the settings it was running with…" : undefined} onClick={() => resume(picked, "checklist")}>
              {resumeLabel}
            </button>
          </div>
        </div>
      </Modal>
      {cloneFlow.element}
    </>
  );
}
