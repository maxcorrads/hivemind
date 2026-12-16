import { useCallback, useEffect, useRef, useState } from "react";
import {
  DISCONNECTED_AFTER_HOURS, type NeedsYouBlocked, type NeedsYouDisconnected, type NeedsYouHost, type NeedsYouItem,
  type NeedsYouProject, type NeedsYouView,
} from "../src/shared/needs-you.ts";
import type { Agent, Message } from "../src/shared/types.ts";
import { stopTarget, type ExpectedSession } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { showHostsLog } from "./native-bridge.ts";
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
  /** Opens Launch agent to resume `agent` on `host` (null for this Mac), where its stopped session ran. */
  onResume: (agent: Agent, host: string | null) => void;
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
        {group.running.checkpoint && <Checkpoint checkpoint={group.running.checkpoint} onOpenThread={onOpenThread} />}
        {group.items.length === 0 && group.moreQuestions === 0 && <p className="empty needs-you-none">Nothing waits for you here.</p>}
        {group.items.map(item => <ItemCard key={item.id} item={item} agents={agents} onOpenThread={onOpenThread}
          onMessageBrain={onMessageBrain} onResume={onResume} onOpenAgent={onOpenAgent} />)}
        {group.moreQuestions > 0 && <MoreQuestions key={group.project.id} group={group} revision={view?.revision ?? ""}
          onOpenThread={onOpenThread} />}
      </section>)}
      {view && groups.shown.length === 0 && view.hosts.length === 0 && <p className="empty">Nothing waits for you, and no work is running.</p>}
      {groups.quiet.length > 0 && <p className="needs-you-quiet">Quiet: {groups.quiet.map(group => group.project.name).join(", ")}.</p>}
      {view && <Settings view={view} onSaved={() => void load()} />}
    </div>
  </>;
}

/** The project's newest checkpoint, with the worker that saved it; one saved before a revision or reassignment says so. */
function Checkpoint({ checkpoint, onOpenThread }: { checkpoint: NonNullable<NeedsYouProject["running"]["checkpoint"]> } &
  Pick<Props, "onOpenThread">) {
  return <p className="needs-you-checkpoint">
    Last checkpoint · {checkpoint.workerName} · <RelativeTime at={checkpoint.savedAt} />
    {checkpoint.stale && <span className="needs-you-stale"> · saved before the task was revised or reassigned, so it may be out of date</span>}:{" "}
    <button type="button" className="needs-you-link" title={`Saved for: ${checkpoint.objective}`}
      onClick={() => onOpenThread(checkpoint.channelId, checkpoint.taskId)}>{checkpoint.nextAction}</button>
  </p>;
}

function QuestionItem({ message: m, since, onOpenThread }: { message: Message; since: number } & Pick<Props, "onOpenThread">) {
  const kind = m.questionSet?.authorization ? "Authorization" : "Question";
  return <article className="needs-you-card" aria-label={`${kind} from ${m.authorName}`}>
    <div className="needs-you-card-top"><span className="tone-chip accent">{kind}</span>
      <span>{m.authorName} asked <RelativeTime at={since} /></span></div>
    <QuestionCard m={m} />
    <div className="needs-you-actions">
      <button type="button" className="btn" onClick={() => onOpenThread(m.channelId, m.threadId ?? m.id)}>Open conversation</button>
    </div>
  </article>;
}

/**
 * The project's question sets beyond those listed inline, loaded on demand after the last listed one and answered on
 * their cards as well. A new revision reloads what was shown, so an answered set leaves and the rest stay in order.
 */
function MoreQuestions({ group, revision, onOpenThread }: { group: NeedsYouProject; revision: string } & Pick<Props, "onOpenThread">) {
  const listed = group.items.flatMap(item => item.kind === "question" ? [item.message.seq] : []);
  const after = listed.length ? Math.max(...listed) : 0;
  const [loaded, setLoaded] = useState<{ messages: Message[]; hasMore: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ticket = useRef(0);
  const fetchPage = useCallback(async (from: number, keep: Message[]) => {
    const mine = ++ticket.current;
    setBusy(true); setError(null);
    try {
      const page = await api.openQuestions({ project: group.project.slug, afterSeq: from });
      if (mine === ticket.current) setLoaded({ messages: [...keep, ...page.items.map(entry => entry.message)], hasMore: page.hasMore });
    } catch (failure) {
      if (mine === ticket.current) setError(String((failure as Error).message || failure));
    } finally { if (mine === ticket.current) setBusy(false); }
  }, [group.project.slug]);
  const shown = useRef(false);
  shown.current = loaded !== null;
  useEffect(() => { if (shown.current) void fetchPage(after, []); }, [revision, after, fetchPage]);
  useEffect(() => () => { ticket.current++; }, []);
  const left = group.moreQuestions - (loaded?.messages.length ?? 0);
  return <>
    {loaded?.messages.map(message => <QuestionItem key={message.id} message={message} since={message.createdAt} onOpenThread={onOpenThread} />)}
    {(!loaded || loaded.hasMore) && left > 0 && <p className="needs-you-more">
      {plural(left, "more question set")} waiting.{" "}
      <button type="button" className="btn" disabled={busy}
        onClick={() => void fetchPage(loaded?.messages.at(-1)?.seq ?? after, loaded?.messages ?? [])}>
        {busy ? "Loading…" : "Show more"}</button>
    </p>}
    {error && <p className="err" role="alert">{error}</p>}
  </>;
}

function ItemCard({ item, agents, onOpenThread, onMessageBrain, onResume, onOpenAgent }: { item: NeedsYouItem; agents: Agent[] } &
  Pick<Props, "onOpenThread" | "onMessageBrain" | "onResume" | "onOpenAgent">) {
  if (item.kind === "question") return <QuestionItem message={item.message} since={item.since} onOpenThread={onOpenThread} />;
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

/** What a Stop confirmation is about: the exact session, what vouches for it, and the agent's presence. */
function stopIdentity(agent: Agent, target: ReturnType<typeof stopTarget>): string | null {
  return target && JSON.stringify([target.authority, target.session.host ?? null, target.session.name, target.session.createdAt,
    agent.online, agent.lastSeenAt, agent.terminalSession ?? null]);
}

/**
 * A session still open whose agent left: Resume stops the stale session first (a launch into a running session would
 * not run the agent again), then opens Launch agent on the host it ran on; Stop only ends the session. Both need the
 * app's broker to list exactly the session the card names (stopTarget): the broker's record of the agent's name, or,
 * for a session launched as a new agent, Human's confirmation of that exact session. A confirmation lasts only while
 * the session, its authority and the agent's presence stay as they were, and the broker refuses the kill when the
 * session it finds by that name is another (a later session of the same name).
 */
function DisconnectedCard({ item, agents, onResume, onOpenAgent }: { item: NeedsYouDisconnected; agents: Agent[] } &
  Pick<Props, "onResume" | "onOpenAgent">) {
  const terminals = useTerminalState();
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const expected: ExpectedSession = { name: item.session.name, host: item.session.host?.id ?? null, createdAt: item.session.createdAt };
  const target = stopTarget(agent, agents, terminals, expected);
  const identity = stopIdentity(agent, target);
  const latest = useRef({ agent, agents });
  latest.current = { agent, agents };
  const [confirm, setConfirm] = useState<{ action: "stop" | "resume"; identity: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The session, its owner's record or the agent changed while Human was asked: the question no longer stands.
  useEffect(() => {
    if (!confirm || confirm.identity === identity) return;
    setConfirm(null);
    setMessage("The session changed while you were asked. Check it again before stopping it.");
  }, [confirm, identity]);
  const listedRunning = terminals.sessions?.some(entry => entry.name === expected.name && (entry.host ?? null) === expected.host &&
    entry.alive) ?? false;
  const where = item.session.host ? ` on ${item.session.host.label}` : "";

  const stop = async (confirmed: string) => {
    const hub = terminalHub();
    if (!hub) throw new Error("The native terminal broker is unavailable.");
    try { await api.agentRuntimeEvent(agent.id, "stop_requested", item.session.name); } catch { /* the stop still runs */ }
    // Checked again on the broker's latest list right before the kill, which the broker checks once more itself.
    const now = latest.current;
    if (stopIdentity(now.agent, stopTarget(now.agent, now.agents, hub.state, expected)) !== confirmed)
      throw new Error("the session changed while you were asked; nothing was stopped");
    await hub.kill(item.session.name, { host: expected.host, createdAt: expected.createdAt });
    try { await api.agentRuntimeEvent(agent.id, "stop_observed", item.session.name); } catch { /* recorded best effort */ }
  };
  /** Resuming on the session's host needs that host up: checked before anything is stopped. */
  const destinationProblem = async (): Promise<string | null> => {
    if (!item.session.host) return null;
    const host = (await api.hosts()).hosts.find(entry => entry.id === item.session.host!.id);
    return host?.online ? null : `${item.session.host.label} is ${host ? "offline" : "no longer one of Hivemind Server's hosts"}: ` +
      "nothing was stopped. Retry the host first, or stop the session and launch the agent elsewhere.";
  };
  const run = async (action: "stop" | "resume") => {
    const confirmed = confirm?.identity;
    setConfirm(null); setMessage(null);
    if (!confirmed || confirmed !== identity) { setMessage("The session changed while you were asked. Check it again before stopping it."); return; }
    setBusy(true);
    try {
      if (action === "resume") {
        const problem = await destinationProblem();
        if (problem) { setMessage(problem); return; }
      }
      await stop(confirmed);
      if (action === "resume") onResume(agent, expected.host);
      else setMessage(`Session ${item.session.name} stopped.`);
    } catch (failure) { setMessage(`Could not stop the session: ${String((failure as Error).message || failure)}`); }
    finally { setBusy(false); }
  };
  const ask = (action: "stop" | "resume") => { if (identity) { setMessage(null); setConfirm({ action, identity }); } };
  // Resume without a stop only when the broker does not list the session running: Launch agent refuses a running one.
  const resumeBlocked = !target && listedRunning;
  const unnamed = target?.authority === "unnamed";
  const started = target ? new Date(target.session.createdAt).toLocaleString() : "";
  return <article className="needs-you-card" aria-label={`Disconnected: ${agent.name}`}>
    <div className="needs-you-card-top"><span className="tone-chip muted">Disconnected</span>
      <span>last seen <RelativeTime at={item.since} /></span></div>
    <h3>{agent.name} left Hivemind, but its session is still open</h3>
    <p className="needs-you-meta">Session {item.session.name}{where}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={busy || resumeBlocked}
        title={resumeBlocked ? "Hivemind cannot tell this running session is this agent's: end it from Terminal sessions first" : undefined}
        onClick={() => target ? ask("resume") : onResume(agent, expected.host)}>Resume…</button>
      <button type="button" className="btn btn-danger" disabled={busy || !target}
        title={target ? undefined : "Stop needs Hivemind.app, with this exact session listed by its broker"}
        onClick={() => ask("stop")}>Stop…</button>
      <button type="button" className="btn" onClick={() => onOpenAgent(agent)}>Open agent</button>
    </div>
    {confirm && target && <div className="needs-you-confirm" role="group" aria-label={confirm.action === "stop" ? "Confirm session stop" : "Confirm resume"}>
      {unnamed && <p className="needs-you-warn">Hivemind cannot confirm that {item.session.name}{where} is {agent.name}&apos;s: it
        was launched as a new agent, and {agent.name} reported it when it joined. It started {started}. Go on only if that is
        {" "}{agent.name}&apos;s session.</p>}
      <p>{confirm.action === "stop" ? `Stop ${item.session.name}${where}? The broker ends the session and whatever runs in it.`
        : `Resuming stops ${item.session.name}${where} first, then opens Launch agent for ${agent.name}${where}.`}</p>
      <button type="button" className="btn" onClick={() => setConfirm(null)}>Keep running</button>
      <button type="button" className="btn btn-danger" disabled={busy || confirm.identity !== identity}
        onClick={() => void run(confirm.action)}>
        {confirm.action === "stop" ? "Confirm Stop" : "Stop and resume"}</button>
    </div>}
    {message && <p role="status" className="needs-you-meta">{message}</p>}
  </article>;
}

const HOST_PROBLEM: Record<NeedsYouHost["problem"]["kind"], string> = {
  unreachable: "cannot be reached",
  runtime: "could not install the Hivemind runtime",
  listing: "cannot list its sessions",
};

/** How long Retry stays off after Hivemind Server took it: the reconnect and the host's first list take a few seconds. */
const RETRY_PAUSE_MS = 15_000;

/**
 * A host with a problem. Retry goes to this host only, through the terminal broker's authenticated connection: a
 * failed list is asked again over the connection it has, a host that cannot be reached reconnects. Show Hosts Log
 * opens the details, which stay in Hivemind Server; hosts are set up in its menu.
 */
function HostCard({ item }: { item: NeedsYouHost }) {
  const terminals = useTerminalState();
  const [state, setState] = useState<"idle" | "asking" | "asked">("idle");
  const [error, setError] = useState<string | null>(null);
  // A host that fails again stays listed: Retry comes back after a pause.
  useEffect(() => {
    if (state !== "asked") return;
    const timer = window.setTimeout(() => setState("idle"), RETRY_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  const retry = async () => {
    const hub = terminalHub();
    if (!hub) return;
    setState("asking"); setError(null);
    try {
      await hub.retryHost(item.host.id);
      setState("asked");
    } catch (failure) {
      setError(`Could not ask Hivemind Server to retry: ${String((failure as Error).message || failure)}`);
      setState("idle");
    }
  };
  const canRetry = terminals.native && terminals.broker === "connected";
  return <article className="needs-you-card" aria-label={`Host ${item.host.label}`}>
    <div className="needs-you-card-top"><span className="tone-chip bad">Host</span>
      <span>since <RelativeTime at={item.since} /></span></div>
    <h3>{item.host.label} {HOST_PROBLEM[item.problem.kind]}</h3>
    <p className="needs-you-needed">{item.problem.message}</p>
    <p className="needs-you-meta">Hosts are set up in the Hivemind Server menu, under Hosts; its log has the details.</p>
    <div className="needs-you-actions">
      {terminals.native && <button type="button" className="btn" disabled={!canRetry || state !== "idle"}
        title={canRetry ? undefined : "Retry needs Hivemind Server's terminal broker"} onClick={() => void retry()}>
        {state === "asking" ? "Asking…" : state === "asked" ? "Retrying…" : "Retry"}</button>}
      {terminals.native && <button type="button" className="btn" onClick={() => showHostsLog()}>Show Hosts Log</button>}
    </div>
    {error && <p className="err" role="alert">{error}</p>}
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
