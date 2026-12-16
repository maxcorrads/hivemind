import { RotateCcw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Project } from "../src/shared/types.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { api, type AccountsView } from "./api.ts";
import { useCloneFlow } from "./CloneLaunch.tsx";
import { useLaunchMemory } from "./launch-memory.ts";
import { loadLaunchSettings, rememberPlaces, rememberTunes, type Place } from "./launch-settings.ts";
import { Modal } from "./Modal.tsx";
import { inNativeApp } from "./native-bridge.ts";
import { recoveredAgents, resumeRecovered } from "./restart-recovery.ts";
import { recordKey, templateResume, type RecordedLaunchesView, type TemplateResume } from "../src/shared/recorded-launch.ts";
import { TemplateResumeNote } from "./TemplateResumeNote.tsx";
import { terminalHub, useTerminalState } from "./use-terminal.ts";

// Restart recovery (docs/terminal-broker.md#restart-recovery): after Hivemind Server.app, the Mac or a remote host
// restarted, Hivemind.app offers the agents whose sessions were running before, all selected. Resume selected starts
// each where it ran; Dismiss, and resuming, stop offering the rest. Only the apps have the broker that records them.

type Props = { projects: Project[]; agents: Agent[] };

export function RestartRecovery(props: Props) {
  // Hivemind.app registers the bridge before the page loads, so this never changes.
  const [native] = useState(() => inNativeApp());
  return native ? <RecoveryOffer {...props} /> : null;
}

function RecoveryOffer({ projects, agents }: Props) {
  const terminals = useTerminalState();
  // Where each employee runs is kept on its Resume card, whatever launched it (docs/remote-hosts.md#launch).
  useLaunchMemory(agents);
  const connected = terminals.broker === "connected";
  // Asked once per connection to the broker; it pushes every change after that.
  useEffect(() => {
    if (connected) terminalHub()?.recovery().catch(() => undefined);
  }, [connected]);
  const offered = useMemo(() => recoveredAgents(terminals.recovery, agents, terminals), [terminals.recovery, terminals.sessions, agents]);
  const offerKey = offered.map(entry => entry.session.name).join(" ");
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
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
  const picked = offered.filter(entry => !unchecked.has(entry.session.name));
  const count = offered.length;
  /** What a template worker resumes with, as shown; undefined while its record is not read or it has none. */
  const planOf = (agent: Agent): TemplateResume | undefined => {
    const entry = agent.role === "worker" && agent.templateId ? recorded.view?.workers[agent.id] : undefined;
    return entry ? templateResume(entry, { useCurrent: useCurrent[agent.id] === recordKey(entry) }) : undefined;
  };
  const reading = recorded.loading && picked.some(({ agent }) => agent.role === "worker" && agent.templateId);

  /**
   * The broker stops offering `keep`'s complement: what was resumed, left unchecked, or not anyone's any more. Each
   * employee's card keeps where it ran, so Resume same employees still starts it there.
   */
  const dismissAllBut = async (keep: Set<string>, started: ReadonlySet<string> = new Set()) => {
    const places: Record<string, Place> = {};
    for (const { agent, session } of offered) {
      if (keep.has(session.name) || started.has(agent.id)) continue;
      places[agent.name] = { host: session.host ?? "", ...(session.account ? { account: session.account } : {}) };
    }
    rememberPlaces(places);
    const names = (terminals.recovery ?? []).map(item => item.name).filter(name => !keep.has(name));
    if (names.length) await terminalHub()?.dismissRecovery(names);
  };
  const dismiss = () => {
    setError(null);
    setBusy("Dismissing…");
    dismissAllBut(new Set())
      .catch((reason: Error) => setError(reason.message))
      .finally(() => setBusy(null));
  };
  const resume = () => {
    const hub = terminalHub();
    if (!hub || picked.length === 0) return;
    setError(null);
    setFailed({});
    setNotes({});
    setBusy("Resuming…");
    const plans = Object.fromEntries(picked.flatMap(({ agent }) => {
      const plan = planOf(agent);
      return plan ? [[agent.id, plan]] : [];
    }));
    // The hosts' state and the catalog as they are now, not as the offer first found them.
    Promise.all([api.hosts().then(view => view.hosts, () => hosts), api.accounts().then((view): AccountsView | null => view, () => accounts)])
      .then(([nowHosts, nowAccounts]) => resumeRecovered({ picked, projects, hub, hosts: nowHosts, accounts: nowAccounts,
        settings: loadLaunchSettings(), clone: cloneFlow.ui, plans, progress: setBusy }))
      .then(async (result) => {
        rememberTunes(result.tunes);
        setFailed(result.failed);
        setNotes(result.notes);
        // The ones that could not start stay offered, still selected, to try again.
        const keep = new Set(picked.filter(entry => result.failed[entry.agent.id]).map(entry => entry.session.name));
        await dismissAllBut(keep, new Set(result.started));
      })
      .catch((reason: Error) => setError(reason.message))
      .finally(() => {
        setBusy(null);
        // What is still offered is offered afresh: what started is recorded now.
        startOver();
      });
  };

  return (
    <>
      <Modal onClose={busy ? undefined : () => setNotNow(offerKey)}>
        <div className="sheet recovery-sheet" role="dialog" aria-modal="true" aria-labelledby="recovery-title" onClick={event => event.stopPropagation()}>
          <header className="sheet-head">
            <span className="sheet-icon" aria-hidden="true"><RotateCcw size={18} /></span>
            <div>
              <h2 id="recovery-title">{count === 1 ? "1 agent was running" : `${count} agents were running`} before Hivemind stopped</h2>
              <p>Choose the ones to resume. Each one resumes where it ran, with its account and its last conversation; a worker
                started from a template, with the settings it was running with.</p>
            </div>
            <button type="button" className="icon-btn" aria-label="Not now" title="Not now" disabled={Boolean(busy)} onClick={() => setNotNow(offerKey)}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="sheet-body">
            <ul className="recovery-list" aria-label="Agents to resume">
              {offered.map(({ agent, session }) => {
                const project = projects.find(item => item.slug === agent.project);
                const account = accountLabel(session.account);
                const where = [project?.name ?? agent.project, hosts.length > 0 || session.host ? hostLabel(session.host) : null, account]
                  .filter(Boolean).join(" · ");
                const template = agent.role === "worker" && Boolean(agent.templateId);
                const plan = planOf(agent);
                return (
                  <li key={session.name}>
                    <label className="check">
                      <input type="checkbox" checked={!unchecked.has(session.name)} disabled={Boolean(busy)}
                        onChange={event => setUnchecked(old => {
                          const next = new Set(old);
                          if (event.target.checked) next.delete(session.name); else next.add(session.name);
                          return next;
                        })} />
                      <span><strong>{agent.name}</strong> <span className="recovery-where">{agent.role} · {where}</span></span>
                    </label>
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
            <p className="help-p">Those you leave unchecked are not offered again; Launch agent → Resume same employees can still start them.</p>
            {busy && <p className="help-p" role="status">{busy}</p>}
            {error && <p className="err" role="alert">{error}</p>}
          </div>
          <div className="row sheet-footer">
            <button type="button" className="launch-close" disabled={Boolean(busy)} onClick={dismiss}>Dismiss</button>
            <button type="button" className="primary" disabled={Boolean(busy) || picked.length === 0 || reading}
              title={reading ? "Reading the settings it was running with…" : undefined} onClick={resume}>
              Resume selected
            </button>
          </div>
        </div>
      </Modal>
      {cloneFlow.element}
    </>
  );
}
