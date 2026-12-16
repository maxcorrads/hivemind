import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  DISCONNECTED_AFTER_HOURS, doneOutcome, noticeText, STALLED_AFTER_MINUTES, wakeUpLine, type NeedsYouBlocked, type NeedsYouDisconnected,
  type NeedsYouDone, type NeedsYouHost, type NeedsYouItem, type NeedsYouProject, type NeedsYouPrompt, type NeedsYouStalled,
  type NeedsYouView,
} from "../src/shared/needs-you.ts";
import type { Agent, Message, Project } from "../src/shared/types.ts";
import { stopTarget, type ExpectedSession } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { JobList, retryJobMarks, useJobsSeen } from "./JobStatus.tsx";
import { showHostsLog } from "./native-bridge.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
import { SessionsSheet } from "./SessionsSheet.tsx";
import { terminalHub, useTerminalState, type TerminalRequestError, type TerminalState } from "./use-terminal.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

type Props = {
  /** The revision the sidebar knows of; a new one reloads the view. */
  revision: string | undefined;
  /** The project in the sidebar: its group comes first. */
  current: string;
  agents: Agent[];
  /** For the terminal Open terminal shows (the Terminals sheet names each session's project). */
  projects: Project[];
  onOpenThread: (channelId: string, threadId: string | null) => void;
  onMessageBrain: (item: NeedsYouBlocked) => void;
  /** Opens Launch agent to resume `agent` on `host` (null for this Mac), where its stopped session ran. */
  onResume: (agent: Agent, host: string | null) => void;
  onOpenAgent: (agent: Agent) => void;
};

/** Groups that have something to show, the sidebar's project first; quiet projects are only named. */
export function needsYouGroups(view: NeedsYouView, current: string): { shown: NeedsYouProject[]; quiet: NeedsYouProject[] } {
  const busy = (group: NeedsYouProject) => group.items.length > 0 || group.moreQuestions > 0 || group.jobs.length > 0 ||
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
 * their worker needs, question sets answered on the card, agents that are not listening or wait at a prompt in their
 * terminal, sessions still open whose agent left long ago, and remote hosts with a problem. Each has its one-click
 * action; the server computes the list, this view only shows it. Jobs that finished since Human last looked follow,
 * under Finished: they wait for nothing.
 */
export function NeedsYou({ revision, current, agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent }: Props) {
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
      // The server answers again: seen markers that failed to reach it go now.
      retryJobMarks();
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
  // Every open job this view shows is opened: its changes since Human last looked stay marked while the view shows.
  const baselines = useJobsSeen(groups.shown.flatMap(group => group.jobs), view !== null);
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
        {group.jobs.length > 0 && <JobList jobs={group.jobs} baselines={baselines} showBrain onOpenThread={onOpenThread} />}
        {group.running.checkpoint && !inJob(group, group.running.checkpoint.taskId) &&
          <Checkpoint checkpoint={group.running.checkpoint} onOpenThread={onOpenThread} />}
        {group.items.length === 0 && group.moreQuestions === 0 && <p className="empty needs-you-none">Nothing waits for you here.</p>}
        {group.items.map(item => <ItemCard key={item.id} item={item} agents={agents} projects={projects} onOpenThread={onOpenThread}
          onMessageBrain={onMessageBrain} onResume={onResume} onOpenAgent={onOpenAgent} />)}
        {group.moreQuestions > 0 && <MoreQuestions key={group.project.id} group={group} revision={view?.revision ?? ""}
          onOpenThread={onOpenThread} />}
      </section>)}
      {view && groups.shown.length === 0 && view.hosts.length === 0 && <p className="empty">Nothing waits for you, and no work is running.</p>}
      {view && view.finished.length > 0 && <section className="needs-you-group" aria-label="Finished">
        <header className="needs-you-group-head">
          <h2>Finished</h2>
          <p>{plural(view.finished.length, "job")} done or cancelled · not counted in what waits</p>
        </header>
        {view.finished.map(item => <DoneCard key={item.id} item={item} onOpenThread={onOpenThread} onClosed={() => void load()} />)}
      </section>}
      {groups.quiet.length > 0 && <p className="needs-you-quiet">Quiet: {groups.quiet.map(group => group.project.name).join(", ")}.</p>}
      {view && <Settings view={view} onSaved={() => void load()} />}
    </div>
  </>;
}

/** Whether a task is one of the open jobs' the group lists, with its own next action there. */
function inJob(group: NeedsYouProject, taskId: string): boolean {
  return group.jobs.some(job => job.tasks.some(task => task.id === taskId));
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

function ItemCard({ item, agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent }:
  { item: NeedsYouItem; agents: Agent[]; projects: Project[] } & Pick<Props, "onOpenThread" | "onMessageBrain" | "onResume" | "onOpenAgent">) {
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
  if (item.kind === "stalled") return <StalledCard item={item} agents={agents} projects={projects} onResume={onResume} />;
  if (item.kind === "prompt") return <PromptCard item={item} agents={agents} projects={projects} onResume={onResume} />;
  return <DisconnectedCard item={item} agents={agents} onResume={onResume} onOpenAgent={onOpenAgent} />;
}

/** The agent's presence a confirmation stands on: what, if it changes, withdraws the question. */
type Presence = (agent: Agent) => unknown[];
/** A disconnected agent: whether it came back, and when it was last seen. */
const disconnectedPresence: Presence = agent => [agent.online, agent.lastSeenAt, agent.terminalSession ?? null];
/** An agent that is not listening is online, and heard from every few minutes: whether it is still online and stalled. */
const stalledPresence: Presence = agent => [agent.online, agent.activity?.state ?? null, agent.terminalSession ?? null];
/** An agent waiting at a prompt: whether it is still online, in the same session (its activity may change with time alone). */
const promptPresence: Presence = agent => [agent.online, agent.terminalSession ?? null];

/** What a confirmation is about: the exact session, what vouches for it, and the agent's presence. */
function stopIdentity(agent: Agent, target: ReturnType<typeof stopTarget>, presence: Presence = disconnectedPresence): string | null {
  return target && JSON.stringify([target.authority, target.session.host ?? null, target.session.name, target.session.createdAt,
    ...presence(agent)]);
}

/** A confirmation withdrawn because what it was about changed. */
const SESSION_CHANGED = "The session changed while you were asked. Check it again before stopping it.";

/** Resuming on the session's host needs that host up: checked before anything is stopped. */
async function destinationProblem(host: { id: string; label: string } | null): Promise<string | null> {
  if (!host) return null;
  const known = (await api.hosts()).hosts.find(entry => entry.id === host.id);
  return known?.online ? null : `${host.label} is ${known ? "offline" : "no longer one of Hivemind Server's hosts"}: ` +
    "nothing was stopped. Retry the host first, or stop the session and launch the agent elsewhere.";
}

/**
 * The exact session a card names, and what Human may do to it after a confirmation: Stop it, or Resume (stop it, then
 * open Launch agent on its host). Each, and a stalled agent's Wake up and Open terminal, needs the app's broker to list exactly
 * that session as the agent's (stopTarget): the broker's record of the agent's name, or, for a session launched as a new
 * agent, Human's confirmation of that exact session. A confirmation lasts only while the session, its authority and the
 * agent's presence stay as they were, it is checked again on the broker's latest list right before the action, and the
 * broker checks it once more itself. `stillWaiting`, when given, asks the server right before the stop whether what the
 * card is about still holds (a reason when not); and once the card is gone, nothing is stopped.
 */
function useSessionActions(agent: Agent, agents: Agent[], session: NeedsYouDisconnected["session"] | null, presence: Presence,
  onResume: Props["onResume"], stillWaiting?: () => Promise<string | null>) {
  const terminals = useTerminalState();
  const expected: ExpectedSession | null = session && { name: session.name, host: session.host?.id ?? null, createdAt: session.createdAt };
  const target = expected && stopTarget(agent, agents, terminals, expected);
  const identity = stopIdentity(agent, target, presence);
  const latest = useRef({ agent, agents });
  latest.current = { agent, agents };
  // The card left the view (what it was about is resolved): an action under way stops before anything is stopped.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [confirm, setConfirm] = useState<{ action: SessionAction; identity: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The session, its owner's record or the agent changed while Human was asked: the question no longer stands.
  useEffect(() => {
    if (!confirm || confirm.identity === identity) return;
    setConfirm(null);
    setMessage(SESSION_CHANGED);
  }, [confirm, identity]);
  const listedRunning = Boolean(expected && terminals.sessions?.some(entry => entry.name === expected.name &&
    (entry.host ?? null) === expected.host && entry.alive));
  /** The confirmed identity still holds on the broker's latest list; throws otherwise. */
  const recheck = (hub: NonNullable<ReturnType<typeof terminalHub>>, confirmed: string, what: string) => {
    const now = latest.current;
    if (!expected || stopIdentity(now.agent, stopTarget(now.agent, now.agents, hub.state, expected), presence) !== confirmed)
      throw new Error(`the session changed while you were asked; nothing was ${what}`);
  };
  const stop = async (confirmed: string) => {
    const hub = terminalHub();
    if (!hub || !session || !expected) throw new Error("The native terminal broker is unavailable.");
    try { await api.agentRuntimeEvent(agent.id, "stop_requested", session.name); } catch { /* the stop still runs */ }
    // Right before the kill: what the card is about still holds on the server, and the card is still shown.
    const reason = stillWaiting ? await stillWaiting() : null;
    if (reason) throw new Error(`${reason}; nothing was stopped`);
    if (!mounted.current) throw new Error("the card left Needs you; nothing was stopped");
    recheck(hub, confirmed, "stopped");
    await hub.kill(session.name, { host: expected.host, createdAt: expected.createdAt });
    try { await api.agentRuntimeEvent(agent.id, "stop_observed", session.name); } catch { /* recorded best effort */ }
  };
  /** Runs the confirmed action. */
  const run = async (action: SessionAction) => {
    const confirmed = confirm?.identity;
    setConfirm(null); setMessage(null);
    if (!confirmed || confirmed !== identity) { setMessage(SESSION_CHANGED); return; }
    setBusy(true);
    try {
      if (action === "resume") {
        const problem = await destinationProblem(session?.host ?? null);
        if (problem) { setMessage(problem); return; }
      }
      await stop(confirmed);
      if (action === "resume") onResume(agent, expected?.host ?? null);
      else setMessage(`Session ${session?.name} stopped.`);
    } catch (failure) {
      setMessage(`Could not stop the session: ${String((failure as Error).message || failure)}`);
    } finally { setBusy(false); }
  };
  const ask = (action: SessionAction) => { if (identity) { setMessage(null); setConfirm({ action, identity }); } };
  /** The session as the broker's latest list has it, still the card's and the agent's (the page's own check before a wake). */
  const current = () => {
    const hub = terminalHub(), now = latest.current;
    return hub && expected && stopIdentity(now.agent, stopTarget(now.agent, now.agents, hub.state, expected), presence) === identity
      ? hub : null;
  };
  return { terminals, expected, target, identity, confirm, setConfirm, busy, message, setMessage, listedRunning, run, ask, current,
    unnamed: target?.authority === "unnamed", started: target ? new Date(target.session.createdAt).toLocaleString() : "" };
}

type SessionAction = "stop" | "resume";

/**
 * A session still open whose agent left: Resume stops the stale session first (a launch into a running session would
 * not run the agent again), then opens Launch agent on the host it ran on; Stop only ends the session. Both need the
 * app's broker to list exactly the session the card names (useSessionActions), and the broker refuses the kill when the
 * session it finds by that name is another (a later session of the same name).
 */
function DisconnectedCard({ item, agents, onResume, onOpenAgent }: { item: NeedsYouDisconnected; agents: Agent[] } &
  Pick<Props, "onResume" | "onOpenAgent">) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, disconnectedPresence, onResume);
  const { target, confirm, busy, ask } = actions;
  const where = item.session.host ? ` on ${item.session.host.label}` : "";
  // Resume without a stop only when the broker does not list the session running: Launch agent refuses a running one.
  const resumeBlocked = !target && actions.listedRunning;
  return <article className="needs-you-card" aria-label={`Disconnected: ${agent.name}`}>
    <div className="needs-you-card-top"><span className="tone-chip muted">Disconnected</span>
      <span>last seen <RelativeTime at={item.since} /></span></div>
    <h3>{agent.name} left Hivemind, but its session is still open</h3>
    <p className="needs-you-meta">Session {item.session.name}{where}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={busy || resumeBlocked}
        title={resumeBlocked ? "Hivemind cannot tell this running session is this agent's: end it from Terminal sessions first" : undefined}
        onClick={() => target ? ask("resume") : onResume(agent, actions.expected!.host)}>Resume…</button>
      <button type="button" className="btn btn-danger" disabled={busy || !target}
        title={target ? undefined : "Stop needs Hivemind.app, with this exact session listed by its broker"}
        onClick={() => ask("stop")}>Stop…</button>
      <button type="button" className="btn" onClick={() => onOpenAgent(agent)}>Open agent</button>
    </div>
    {confirm && target && <div className="needs-you-confirm" role="group" aria-label={confirm.action === "stop" ? "Confirm session stop" : "Confirm resume"}>
      <UnnamedWarning actions={actions} agent={agent} session={item.session.name} where={where} />
      <p>{confirm.action === "stop" ? `Stop ${item.session.name}${where}? The broker ends the session and whatever runs in it.`
        : `Resuming stops ${item.session.name}${where} first, then opens Launch agent for ${agent.name}${where}.`}</p>
      <button type="button" className="btn" onClick={() => actions.setConfirm(null)}>Keep running</button>
      <button type="button" className="btn btn-danger" disabled={busy || confirm.identity !== actions.identity}
        onClick={() => void actions.run(confirm.action)}>
        {confirm.action === "stop" ? "Confirm Stop" : "Stop and resume"}</button>
    </div>}
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
  </article>;
}

/** A session launched as a new agent: the broker cannot vouch for its owner, so Human is told and decides. */
function UnnamedWarning({ actions, agent, session, where }: { actions: ReturnType<typeof useSessionActions>; agent: Agent;
  session: string; where: string }) {
  if (!actions.unnamed) return null;
  return <p className="needs-you-warn">Hivemind cannot confirm that {session}{where} is {agent.name}&apos;s: it
    was launched as a new agent, and {agent.name} reported it when it joined. It started {actions.started}. Go on only if that is
    {" "}{agent.name}&apos;s session.</p>;
}

/** How long Wake up stays off after a line may have been typed: time for the agent to take the turn and call wait. */
export const WAKE_PAUSE_MS = 30_000;

/** Why an action on the session of a stalled agent, or of one waiting at a prompt, cannot run, or null when it can. */
function sessionBlocker(item: NeedsYouStalled | NeedsYouPrompt, terminals: TerminalState, target: unknown, action: string): string | null {
  if (!item.session) return `Hivemind knows no terminal session of ${item.agent.name}: it may run outside Hivemind's terminals, ` +
    "or Hivemind Server has not reported its sessions yet";
  if (!terminals.native) return `${action} needs Hivemind.app`;
  if (terminals.broker !== "connected") return `${action} needs Hivemind Server's terminal broker`;
  if (!target) return `${action} needs this exact session listed by the broker as ${item.agent.name}'s`;
  return null;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * An agent that is not listening: online, with mail queued and no wait in flight (docs/needs-you.md). Wake up types one
 * line and Return into its own session, so its CLI takes a turn and calls wait: one click, no question, since the
 * broker types only while the CLI waits at its composer with no prompt on screen, and presses Return only once the
 * composer holds exactly the line. Resume stops the session after a confirmation, then opens Launch agent on its host,
 * which looks up its last conversation and account. Open terminal shows the session, to see what it is doing. Each acts
 * on the exact session the card names.
 */
function StalledCard({ item, agents, projects, onResume }: { item: NeedsYouStalled; agents: Agent[]; projects: Project[] } &
  Pick<Props, "onResume">) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, stalledPresence, onResume);
  const { target, confirm, busy, ask, terminals } = actions;
  const [terminal, setTerminal] = useState<string | null>(null);
  const [waking, setWaking] = useState(false);
  const [paused, setPaused] = useState(false);
  // One line per click, and a pause after any that may have typed: the agent needs a moment to take the turn and call wait.
  useEffect(() => {
    if (!paused) return;
    const timer = window.setTimeout(() => setPaused(false), WAKE_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [paused]);
  const where = item.session?.host ? ` on ${item.session.host.label}` : "";
  const line = wakeUpLine(item.queued);
  const wakeBlocker = agent.role === "human" ? "Human is never woken" : sessionBlocker(item, terminals, target, "Wake up");
  const resumeBlocker = sessionBlocker(item, terminals, target, "Resume");
  const opener = openBlocker(item, terminals, target);
  const wake = async () => {
    actions.setMessage(null);
    const hub = actions.current();
    const session = actions.expected;
    if (!hub || !session || !agent.project) {
      actions.setMessage(`The broker no longer lists ${item.session?.name ?? "the session"} as ${agent.name}'s: nothing was typed.`);
      return;
    }
    setWaking(true);
    try {
      const outcome = await hub.wake(session.name, { host: session.host, createdAt: session.createdAt },
        { project: agent.project, agent: agent.name }, line);
      setPaused(true);
      actions.setMessage(outcome === "sent"
        ? `Typed the wake-up line into ${session.name}${where} and pressed Return. ${agent.name} should call wait in a moment; ` +
          "if it does not, open its terminal."
        : outcome === "not-sent"
          ? `Typed the line into ${session.name}${where} but did not press Return: the composer did not show exactly the line, or ` +
            "a prompt appeared. Open its terminal to check, then press Return there or clear the line."
          : `${item.session?.host?.label ?? "Hivemind Server"} stopped answering while the line went: Hivemind cannot tell whether it ` +
            "was typed or sent. Open its terminal to check.");
    } catch (failure) {
      const error = failure as TerminalRequestError;
      if (error.code === "no-answer") {
        setPaused(true);
        actions.setMessage("No answer from Hivemind Server in time: Hivemind cannot tell whether the line was typed. " +
          "Open its terminal to check before waking it again.");
      } else if (error.code === "not-ready") actions.setMessage(`${capitalized(error.message)}.`);
      else actions.setMessage(`Could not wake ${agent.name}: ${String(error.message || failure)}`);
    } finally { setWaking(false); }
  };
  const mail = `${item.queued} message${item.queued === 1 ? "" : "s"}`;
  return <article className="needs-you-card" aria-label={`Not listening: ${agent.name}`}>
    <div className="needs-you-card-top"><span className="tone-chip warn">Not listening</span>
      <span>since <RelativeTime at={item.since} /></span></div>
    <h3>{agent.name} is online but not waiting for mail</h3>
    <p className="needs-you-needed">{mail} queued for {agent.name}, and no wait in flight.</p>
    <p className="needs-you-meta">{item.session ? `Session ${item.session.name}${where}` : "No terminal session known"}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={busy || waking || paused || Boolean(wakeBlocker)}
        title={wakeBlocker ?? (paused ? `Give ${agent.name} a moment to call wait` :
          `Types “${line}” into ${agent.name}'s terminal and presses Return, only while it waits at its prompt`)}
        onClick={() => void wake()}>{waking ? "Waking…" : paused ? "Woken" : "Wake up"}</button>
      <button type="button" className="btn" disabled={busy || waking || Boolean(resumeBlocker)} title={resumeBlocker ?? undefined}
        onClick={() => ask("resume")}>Resume…</button>
      <button type="button" className="btn" disabled={Boolean(opener)} title={opener ?? undefined}
        onClick={() => setTerminal(item.session!.name)}>Open terminal</button>
    </div>
    {confirm && target && item.session && <div className="needs-you-confirm" role="group" aria-label="Confirm resume">
      <UnnamedWarning actions={actions} agent={agent} session={item.session.name} where={where} />
      <p>Resuming stops {item.session.name}{where} first, then opens Launch agent for {agent.name}{where}, which looks up its last
        conversation and the account that holds it: check them there before you launch.</p>
      <button type="button" className="btn" onClick={() => actions.setConfirm(null)}>Keep running</button>
      <button type="button" className="btn btn-danger" disabled={busy || confirm.identity !== actions.identity}
        onClick={() => void actions.run("resume")}>Stop and resume</button>
    </div>}
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
    {terminal && <SessionsSheet agents={agents} projects={projects} project={agent.project ?? null} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
  </article>;
}

/** Why Open terminal is off for a card's session: another live session of its name could open instead, or the usual reasons. */
function openBlocker(item: NeedsYouStalled | NeedsYouPrompt, terminals: TerminalState, target: unknown): string | null {
  // The Terminals sheet attaches by name: only when the broker lists one live session of that name, the card's exact one.
  const namesakes = item.session ? terminals.sessions?.filter(entry => entry.name === item.session!.name && entry.alive).length ?? 0 : 0;
  return namesakes > 1 ? `Another session named ${item.session!.name} is listed too: open it from Terminals instead`
    : sessionBlocker(item, terminals, target, "Open terminal");
}

/**
 * An agent waiting at a prompt in its terminal (docs/needs-you.md#waiting-at-its-terminal): a permission, trust or update
 * question, or a menu, that its CLI shows and nobody answers. The card shows the prompt's words, as the agent's session
 * reported them (Claude Code's hook, through its MCP process: the session's own word) or as the broker read them on
 * screen. Open terminal shows the session, to answer it there; Resume stops the session after a confirmation, once the
 * server still lists this wait on this session, then opens Launch agent on its host. Nothing is ever typed from here: an
 * answer to a prompt is Human's own.
 */
function PromptCard({ item, agents, projects, onResume }: { item: NeedsYouPrompt; agents: Agent[]; projects: Project[] } &
  Pick<Props, "onResume">) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  // The prompt may have been answered at the terminal while Human was asked, and the agent works on in the same session:
  // the server's current view must still list this very wait, bound to this very session, before it is stopped.
  const stillWaiting = async () => {
    const view = await api.needsYou();
    const listed = view.projects.flatMap(group => group.items).find(entry => entry.id === item.id);
    const same = listed?.kind === "prompt" && listed.session !== null && item.session !== null &&
      listed.session.name === item.session.name && (listed.session.host?.id ?? null) === (item.session.host?.id ?? null) &&
      listed.session.createdAt === item.session.createdAt;
    return same ? null : `${agent.name} is no longer waiting at that prompt`;
  };
  const actions = useSessionActions(agent, agents, item.session, promptPresence, onResume, stillWaiting);
  const { target, confirm, busy, ask, terminals } = actions;
  const [terminal, setTerminal] = useState<string | null>(null);
  const where = item.session?.host ? ` on ${item.session.host.label}` : "";
  const resumeBlocker = sessionBlocker(item, terminals, target, "Resume");
  const opener = openBlocker(item, terminals, target);
  const mail = `${item.queued} message${item.queued === 1 ? "" : "s"}`;
  return <article className="needs-you-card" aria-label={`Waiting at its terminal: ${agent.name}`}>
    <div className="needs-you-card-top"><span className="tone-chip warn">Waiting at its terminal</span>
      <span>since <RelativeTime at={item.since} /></span></div>
    <h3>{agent.name} is waiting at a prompt in its terminal</h3>
    <blockquote className="needs-you-prompt">{item.text}</blockquote>
    {item.queued > 0 && <p className="needs-you-needed">{mail} queued for {agent.name} meanwhile.</p>}
    <p className="needs-you-meta">{item.source === "hook" ? "Reported by its session, not read on its screen yet" : "Read on its screen"} ·
      {" "}{item.session ? `Session ${item.session.name}${where}` : "No terminal session known"}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={Boolean(opener)} title={opener ?? "Answer the prompt there"}
        onClick={() => setTerminal(item.session!.name)}>Open terminal</button>
      <button type="button" className="btn" disabled={busy || Boolean(resumeBlocker)} title={resumeBlocker ?? undefined}
        onClick={() => ask("resume")}>Resume…</button>
    </div>
    {confirm && target && item.session && <div className="needs-you-confirm" role="group" aria-label="Confirm resume">
      <UnnamedWarning actions={actions} agent={agent} session={item.session.name} where={where} />
      <p>Resuming stops {item.session.name}{where} first, with the prompt still open, then opens Launch agent for {agent.name}{where},
        which looks up its last conversation and the account that holds it: check them there before you launch.</p>
      <button type="button" className="btn" onClick={() => actions.setConfirm(null)}>Keep running</button>
      <button type="button" className="btn btn-danger" disabled={busy || confirm.identity !== actions.identity}
        onClick={() => void actions.run("resume")}>Stop and resume</button>
    </div>}
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
    {terminal && <SessionsSheet agents={agents} projects={projects} project={agent.project ?? null} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
  </article>;
}

/**
 * A job that finished (done or cancelled) and is not closed, until Human sees it: what was accepted, each with a link to
 * its task's thread, where its result is, and what was cancelled. Open thread opens the job's thread (the Human
 * request's, else its last task's); once the app shows it, the finish is marked seen (useFinishedJobsSeen) and leaves
 * the view, however the thread was opened. Close job closes it at the revision the card shows, and it leaves too.
 */
function DoneCard({ item, onOpenThread, onClosed }: { item: NeedsYouDone; onClosed: () => void } & Pick<Props, "onOpenThread">) {
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = async () => {
    setClosing(true); setError(null);
    try {
      await api.closeJob(item.job.id, item.job.revision);
      onClosed();
    } catch (failure) {
      setError(String((failure as Error).message || failure));
      setClosing(false);
    }
  };
  const cancelled = item.job.state === "cancelled";
  return <article className="needs-you-card" aria-label={`Finished job: ${item.job.title}`}>
    <div className="needs-you-card-top"><span className={`tone-chip ${cancelled ? "muted" : "ok"}`}>{cancelled ? "Cancelled" : "Done"}</span>
      <span>finished <RelativeTime at={item.since} /></span></div>
    <h3>Job {item.job.title} finished · {item.project.name}</h3>
    {item.accepted.length === 0 ? <p className="needs-you-needed">{doneOutcome(item)}</p>
      : <p className="needs-you-needed">{item.accepted.length} of {plural(item.total, "task")} accepted:{" "}
        {item.accepted.map((task, index) => <Fragment key={task.id}>{index > 0 && " · "}
          <button type="button" className="needs-you-link" title={task.summary ? `Result: ${task.summary}` : "Open its thread"}
            onClick={() => onOpenThread(task.channelId, task.id)}>{noticeText(task.objective, 80)}</button></Fragment>)}
        {item.cancelled > 0 && ` · ${item.cancelled} cancelled`}</p>}
    <p className="needs-you-meta">Opened by {item.brain.name}</p>
    <div className="needs-you-actions">
      <button type="button" className="btn" disabled={closing} title="Its brain can add no task to a closed job"
        onClick={() => void close()}>{closing ? "Closing…" : "Close job"}</button>
      <button type="button" className="btn" disabled={!item.thread} title={item.thread ? undefined : "Its thread is no longer there"}
        onClick={() => item.thread && onOpenThread(item.thread.channelId, item.thread.threadId)}>Open thread</button>
    </div>
    {error && <p className="err" role="alert">{error}</p>}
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
  const minutes = Math.round(view.settings.stalledAfterMs / MINUTE_MS);
  const save = (settings: Parameters<typeof api.setNeedsYouSettings>[0]) => {
    setError(null);
    api.setNeedsYouSettings(settings).then(onSaved, failure => setError(String((failure as Error).message || failure)));
  };
  return <section className="needs-you-settings" aria-label="Needs you settings">
    <label>List an agent that is not listening (mail queued, no wait in flight) once it has been so for{" "}
      <select value={minutes} onChange={event => save({ stalledAfterMs: Number(event.target.value) * MINUTE_MS })}>
        {STALLED_AFTER_MINUTES.map(value => <option key={value} value={value}>{plural(value, "minute")}</option>)}
      </select>
    </label>
    <label>List an open session once its agent has been disconnected for{" "}
      <select value={hours} onChange={event => save({ disconnectedAfterMs: Number(event.target.value) * HOUR_MS })}>
        {DISCONNECTED_AFTER_HOURS.map(value => <option key={value} value={value}>{plural(value, "hour")}</option>)}
      </select>
    </label>
    {!view.sessionsKnown && <p className="needs-you-meta">Open sessions are known once Hivemind Server reports its terminal broker&apos;s list.</p>}
    {error && <p className="err" role="alert">{error}</p>}
  </section>;
}
