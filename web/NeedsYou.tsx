import { useCallback, useEffect, useRef, useState } from "react";
import {
  DISCONNECTED_AFTER_HOURS, type NeedsYouBlocked, type NeedsYouDisconnected, type NeedsYouHost, type NeedsYouItem,
  type NeedsYouProject, type NeedsYouView,
} from "../src/shared/needs-you.ts";
import type { Agent } from "../src/shared/types.ts";
import { verifiedStopSession } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { reconnectHosts } from "./native-bridge.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
import { terminalHub, useTerminalState } from "./use-terminal.ts";

const HOUR_MS = 60 * 60_000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

type Props = {
  /** The revision the sidebar knows of; a new one reloads the view. */
  revision: string | undefined;
  /** The project in the sidebar: its group comes first. */
  current: string;
  agents: Agent[];
  onOpenThread: (channelId: string, threadId: string | null) => void;
  onMessageBrain: (item: NeedsYouBlocked) => void;
  onResume: (agent: Agent) => void;
  onOpenAgent: (agent: Agent) => void;
};

/** Groups that have something to show, the sidebar's project first; quiet projects are only named. */
export function needsYouGroups(view: NeedsYouView, current: string): { shown: NeedsYouProject[]; quiet: NeedsYouProject[] } {
  const busy = (group: NeedsYouProject) => group.items.length > 0 || group.moreQuestions > 0 ||
    group.running.tasks + group.running.paused + group.running.workers > 0;
  const ordered = [...view.projects].sort((a, b) => Number(b.project.slug === current) - Number(a.project.slug === current) ||
    Number(b.items.length + b.moreQuestions > 0) - Number(a.items.length + a.moreQuestions > 0));
  return { shown: ordered.filter(busy), quiet: ordered.filter(group => !busy(group)) };
}

/** The running line of a project: open tasks, online agents and the newest checkpoint's age. */
export function runningLine(group: NeedsYouProject): string {
  const { tasks, paused, brains, workers } = group.running;
  return [plural(tasks, "active task"), ...(paused ? [`${paused} paused`] : []),
    `${plural(workers, "worker")} and ${plural(brains, "brain")} online`].join(" · ");
}

/**
 * Needs you (docs/needs-you.md): what waits for Human in every project, with what runs there. Blocked tasks with what
 * their worker needs, question sets answered on the card, sessions still open whose agent left long ago, and remote
 * hosts with a problem. Each has its one-click action; the server computes the list, this view only shows it.
 */
export function NeedsYou({ revision, current, agents, onOpenThread, onMessageBrain, onResume, onOpenAgent }: Props) {
  const [view, setView] = useState<NeedsYouView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++generation.current;
    setLoading(true);
    try {
      const next = await api.needsYou();
      if (ticket !== generation.current) return;
      setView(next); setError(null);
    } catch (failure) {
      if (ticket === generation.current) setError(String((failure as Error).message || failure));
    } finally { if (ticket === generation.current) setLoading(false); }
  }, []);
  // The first load, and one for each new revision the stream announces (and none for the revision this view shows).
  const shown = useRef<string | null>(null);
  shown.current = view?.revision ?? null;
  useEffect(() => { if (revision === undefined || revision !== shown.current) void load(); }, [revision, load]);
  useEffect(() => () => { generation.current++; }, []);

  const groups = view ? needsYouGroups(view, current) : { shown: [], quiet: [] };
  return <>
    <header className="desk-h needs-you-head">
      <div>
        <h1>Needs you</h1>
        <p>{view ? view.count === 0 ? "Nothing waits for you." : `${plural(view.count, "item")} wait for you.` : "What waits for you, per project."}</p>
      </div>
      <button type="button" className="btn" disabled={loading} onClick={() => void load()}>Refresh</button>
    </header>
    <div className="stream needs-you-stream">
      {error && <p className="err" role="alert">{error} <button type="button" onClick={() => void load()}>Retry</button></p>}
      {!view && loading && <p role="status" className="empty">Loading…</p>}
      {view && view.hosts.length > 0 && <section className="needs-you-group" aria-label="Hosts">
        <header className="needs-you-group-head"><h2>Hosts</h2></header>
        {view.hosts.map(host => <HostCard key={host.id} item={host} />)}
      </section>}
      {groups.shown.map(group => <section className="needs-you-group" key={group.project.id} aria-label={group.project.name}>
        <header className="needs-you-group-head">
          <h2>{group.project.name}</h2>
          <p>{runningLine(group)}</p>
        </header>
        {group.running.checkpoint && <p className="needs-you-checkpoint">
          Last checkpoint · {group.running.checkpoint.workerName} · <RelativeTime at={group.running.checkpoint.savedAt} />:{" "}
          <button type="button" className="needs-you-link" onClick={() => onOpenThread(group.running.checkpoint!.channelId, group.running.checkpoint!.taskId)}>
            {group.running.checkpoint.nextAction}</button>
        </p>}
        {group.items.length === 0 && group.moreQuestions === 0 && <p className="empty needs-you-none">Nothing waits for you here.</p>}
        {group.items.map(item => <ItemCard key={item.id} item={item} agents={agents} onOpenThread={onOpenThread}
          onMessageBrain={onMessageBrain} onResume={onResume} onOpenAgent={onOpenAgent} />)}
        {group.moreQuestions > 0 && <p className="needs-you-more">{plural(group.moreQuestions, "more question set")} in For you.</p>}
      </section>)}
      {view && groups.shown.length === 0 && view.hosts.length === 0 && <p className="empty">Nothing waits for you, and no work is running.</p>}
      {groups.quiet.length > 0 && <p className="needs-you-quiet">Quiet: {groups.quiet.map(group => group.project.name).join(", ")}.</p>}
      {view && <Settings view={view} onSaved={() => void load()} />}
    </div>
  </>;
}

function ItemCard({ item, agents, onOpenThread, onMessageBrain, onResume, onOpenAgent }: { item: NeedsYouItem; agents: Agent[] } &
  Pick<Props, "onOpenThread" | "onMessageBrain" | "onResume" | "onOpenAgent">) {
  if (item.kind === "question") {
    const m = item.message;
    return <article className="needs-you-card" aria-label={`Question from ${m.authorName}`}>
      <div className="needs-you-card-top"><span className="tone-chip accent">Question</span>
        <span>{m.authorName} asked <RelativeTime at={item.since} /></span></div>
      <QuestionCard m={m} />
      <div className="needs-you-actions">
        <button type="button" className="btn" onClick={() => onOpenThread(m.channelId, m.threadId ?? m.id)}>Open conversation</button>
      </div>
    </article>;
  }
  if (item.kind === "blocked") {
    const brain = agents.find(agent => agent.id === item.brain.id);
    const gone = !brain || brain.removedAt !== undefined || brain.archivedAt !== undefined;
    return <article className="needs-you-card" aria-label={`Blocked task: ${item.task.objective}`}>
      <div className="needs-you-card-top"><span className="tone-chip warn">Blocked</span>
        <span>since <RelativeTime at={item.since} /></span></div>
      <h3>{item.task.objective}</h3>
      <p className="needs-you-needed"><strong>{item.worker.name} needs:</strong> {item.needed || "no reason given"}</p>
      <p className="needs-you-meta">Assigned by {item.brain.name}</p>
      <div className="needs-you-actions">
        <button type="button" className="btn" onClick={() => onOpenThread(item.task.channelId, item.task.id)}>Open thread</button>
        <button type="button" className="btn" disabled={gone} title={gone ? "This brain is no longer available for direct messages" : undefined}
          onClick={() => onMessageBrain(item)}>Message brain</button>
      </div>
    </article>;
  }
  return <DisconnectedCard item={item} agents={agents} onResume={onResume} onOpenAgent={onOpenAgent} />;
}

/**
 * A session still open whose agent left: Resume stops the stale session first (a launch into a running session would
 * not run the agent again), then opens Launch agent to resume it; Stop only ends the session. Both need the app's
 * broker to vouch for the session, as the agent panel's Stop does.
 */
function DisconnectedCard({ item, agents, onResume, onOpenAgent }: { item: NeedsYouDisconnected; agents: Agent[] } &
  Pick<Props, "onResume" | "onOpenAgent">) {
  const terminals = useTerminalState();
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const verified = verifiedStopSession(agent, agents, terminals) === item.session.name;
  const [confirm, setConfirm] = useState<"stop" | "resume" | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const stop = async () => {
    const hub = terminalHub();
    if (!hub) throw new Error("The native terminal broker is unavailable.");
    try { await api.agentRuntimeEvent(agent.id, "stop_requested", item.session.name); } catch { /* the stop still runs */ }
    await hub.kill(item.session.name);
    try { await api.agentRuntimeEvent(agent.id, "stop_observed", item.session.name); } catch { /* recorded best effort */ }
  };
  const run = async (action: "stop" | "resume") => {
    setBusy(true); setMessage(null); setConfirm(null);
    try {
      if (action === "stop" || verified) await stop();
      if (action === "resume") onResume(agent);
      else setMessage(`Session ${item.session.name} stopped.`);
    } catch (failure) { setMessage(`Could not stop the session: ${String((failure as Error).message || failure)}`); }
    finally { setBusy(false); }
  };
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  return <article className="needs-you-card" aria-label={`Disconnected: ${agent.name}`}>
    <div className="needs-you-card-top"><span className="tone-chip muted">Disconnected</span>
      <span>last seen <RelativeTime at={item.since} /></span></div>
    <h3>{agent.name} left Hivemind, but its session is still open</h3>
    <p className="needs-you-meta">Session {item.session.name}{where}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={busy} onClick={() => verified ? setConfirm("resume") : void run("resume")}>Resume…</button>
      <button type="button" className="btn btn-danger" disabled={busy || !verified}
        title={verified ? undefined : "Stop needs Hivemind.app, with the session listed by its broker"}
        onClick={() => setConfirm("stop")}>Stop…</button>
      <button type="button" className="btn" onClick={() => onOpenAgent(agent)}>Open agent</button>
    </div>
    {confirm && <div className="needs-you-confirm" role="group" aria-label={confirm === "stop" ? "Confirm session stop" : "Confirm resume"}>
      <p>{confirm === "stop" ? `Stop ${item.session.name}${where}? The broker ends the session and whatever runs in it.`
        : `Resuming stops ${item.session.name}${where} first, then opens Launch agent for ${agent.name}.`}</p>
      <button type="button" className="btn" onClick={() => setConfirm(null)}>Keep running</button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void run(confirm)}>
        {confirm === "stop" ? "Confirm Stop" : "Stop and resume"}</button>
    </div>}
    {message && <p role="status" className="needs-you-meta">{message}</p>}
  </article>;
}

const HOST_PROBLEM: Record<NeedsYouHost["problem"]["kind"], string> = {
  unreachable: "cannot be reached",
  runtime: "could not install the Hivemind runtime",
  listing: "cannot list its sessions",
};

/** How long Retry stays off after a click: the reconnect and the host's first list take a few seconds. */
const RETRY_PAUSE_MS = 15_000;

function HostCard({ item }: { item: NeedsYouHost }) {
  const [asked, setAsked] = useState(false);
  const native = useTerminalState().native;
  // A host that fails again stays listed: Retry comes back after a pause.
  useEffect(() => {
    if (!asked) return;
    const timer = window.setTimeout(() => setAsked(false), RETRY_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [asked]);
  return <article className="needs-you-card" aria-label={`Host ${item.host.label}`}>
    <div className="needs-you-card-top"><span className="tone-chip bad">Host</span>
      <span>since <RelativeTime at={item.since} /></span></div>
    <h3>{item.host.label} {HOST_PROBLEM[item.problem.kind]}</h3>
    <p className="needs-you-needed"><code>{item.problem.message}</code></p>
    <p className="needs-you-meta">Hosts are set up in the Hivemind Server menu, under Hosts; its Show Hosts Log has the details.</p>
    <div className="needs-you-actions">
      {native && <button type="button" className="btn" disabled={asked} onClick={() => setAsked(reconnectHosts())}>
        {asked ? "Reconnecting…" : "Retry"}</button>}
    </div>
  </article>;
}

function Settings({ view, onSaved }: { view: NeedsYouView; onSaved: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const hours = Math.round(view.settings.disconnectedAfterMs / HOUR_MS);
  return <section className="needs-you-settings" aria-label="Needs you settings">
    <label>List an open session once its agent has been disconnected for{" "}
      <select value={hours} onChange={event => {
        setError(null);
        api.setNeedsYouSettings({ disconnectedAfterMs: Number(event.target.value) * HOUR_MS })
          .then(onSaved, failure => setError(String((failure as Error).message || failure)));
      }}>
        {DISCONNECTED_AFTER_HOURS.map(value => <option key={value} value={value}>{plural(value, "hour")}</option>)}
      </select>
    </label>
    {!view.sessionsKnown && <p className="needs-you-meta">Open sessions are known once Hivemind Server reports its terminal broker&apos;s list.</p>}
    {error && <p className="err" role="alert">{error}</p>}
  </section>;
}
