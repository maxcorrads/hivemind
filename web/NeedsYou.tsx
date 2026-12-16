import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  DISCONNECTED_AFTER_HOURS, STALLED_AFTER_MINUTES, wakeUpLine, type NeedsYouAgentTask, type NeedsYouBlocked, type NeedsYouDisconnected,
  type NeedsYouHost, type NeedsYouItem, type NeedsYouProject, type NeedsYouStalled, type NeedsYouView,
} from "../src/shared/needs-you.ts";
import type { Agent, Message, Project, QueueEstimate } from "../src/shared/types.ts";
import { useNow } from "./AccountUsage.tsx";
import { AgentActionBar, type AgentAction } from "./AgentActions.tsx";
import { STATE_LABEL } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { showHostsLog } from "./native-bridge.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
import {
  disconnectedPresence, SessionActionConfirm, sessionActionBar, sessionKey, stalledPresence, useSessionActions,
  useTerminalFor,
} from "./session-actions.tsx";
import { SessionsSheet } from "./SessionsSheet.tsx";
import { StickyScope, useStickyState } from "./sticky-state.tsx";
import { terminalHub, useTerminalState, type TerminalRequestError, type TerminalState } from "./use-terminal.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

type Props = {
  /** The revision the sidebar knows of; a new one reloads the view. */
  revision: string | undefined;
  /** The project in the sidebar: its group comes first. Picking another one shows everything again. */
  current: string;
  agents: Agent[];
  /** For the terminal Open terminal shows (the Terminals sheet names each session's project). */
  projects: Project[];
  onOpenThread: (channelId: string, threadId: string | null) => void;
  onMessageBrain: (item: NeedsYouBlocked) => void;
  /** Opens Launch agent to resume `agent` on `host` (null for this Mac; undefined: where it last ran). */
  onResume: (agent: Agent, host: string | null | undefined) => void;
  onOpenAgent: (agent: Agent) => void;
  /** Opens a project's Tasks view (its running line). */
  onOpenTasks: (project: string) => void;
};

/** How the view lists what waits: a group per project (the sidebar's first), or every item in one list, oldest first. */
export type NeedsYouOrder = "project" | "oldest";
const ORDER_KEY = "hivemind-needs-you-order";

function loadOrder(): NeedsYouOrder {
  try { return localStorage.getItem(ORDER_KEY) === "oldest" ? "oldest" : "project"; } catch { return "project"; }
}

/** What a filter chip picks: one kind of item, authorization requests apart from other question sets. */
export type NeedsYouKind = "authorization" | "question" | "blocked" | "stalled" | "disconnected" | "host";
export type NeedsYouFilter = "all" | NeedsYouKind;
const FILTERS: Array<[NeedsYouKind, string]> = [["authorization", "Authorizations"], ["question", "Questions"], ["blocked", "Blocked"],
  ["stalled", "Not listening"], ["disconnected", "Disconnected"], ["host", "Hosts"]];

export function itemKind(item: NeedsYouItem): NeedsYouKind {
  return item.kind === "question" ? questionKind(item.message) : item.kind;
}
const questionKind = (message: Message): NeedsYouKind => message.questionSet?.authorization ? "authorization" : "question";

/** The question sets of a project the view has loaded beyond those listed inline (Show more). */
export type LoadedQuestions = { messages: Message[]; hasMore: boolean };

/**
 * A project as the view shows it: its inline items and the question sets loaded on demand, in one list oldest first, and
 * how many sets of each kind are still to load.
 */
export type ShownProject = NeedsYouProject & { left: { authorization: number; question: number }; canLoad: boolean };

/** Each project with the sets loaded for it merged into its items, oldest first, and the sets still to load by kind. */
export function withLoaded(view: NeedsYouView, loaded: Readonly<Record<string, LoadedQuestions>>): ShownProject[] {
  return view.projects.map(group => {
    const extra = loaded[group.project.id];
    const listed = new Set(group.items.map(item => item.id));
    const more: NeedsYouItem[] = (extra?.messages ?? []).map(message => ({ kind: "question" as const, id: `question:${message.id}`,
      since: message.createdAt, message })).filter(item => !listed.has(item.id));
    const items = [...group.items, ...more].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
    const authorizations = more.filter(item => itemKind(item) === "authorization").length;
    const moreAuthorizations = Math.min(group.moreAuthorizations ?? 0, group.moreQuestions);
    return { ...group, items, left: {
      authorization: Math.max(0, moreAuthorizations - authorizations),
      question: Math.max(0, group.moreQuestions - moreAuthorizations - (more.length - authorizations)),
    }, canLoad: !extra || extra.hasMore };
  });
}

/** How many of a project's unloaded sets a filter shows. */
const leftFor = (group: ShownProject, filter: NeedsYouFilter) => !group.canLoad ? 0
  : filter === "all" ? group.left.authorization + group.left.question
    : filter === "authorization" || filter === "question" ? group.left[filter] : 0;

/** The kinds the view has now, the sets still to load included by their kind. */
export function presentKinds(view: Pick<NeedsYouView, "hosts">, projects: readonly ShownProject[]): Set<NeedsYouKind> {
  const kinds = new Set<NeedsYouKind>();
  for (const group of projects) {
    for (const item of group.items) kinds.add(itemKind(item));
    if (group.canLoad && group.left.authorization > 0) kinds.add("authorization");
    if (group.canLoad && group.left.question > 0) kinds.add("question");
  }
  if (view.hosts.length) kinds.add("host");
  return kinds;
}

const shows = (filter: NeedsYouFilter, kind: NeedsYouKind) => filter === "all" || filter === kind;

const waiting = (group: NeedsYouProject) => group.items.length + group.moreQuestions > 0;
const running = (group: NeedsYouProject) => group.running.tasks + group.running.paused + group.running.workers + group.running.brains > 0;

/**
 * The projects with something waiting, the sidebar's project first, and those with only running work, which are named
 * in one line; a project with neither is left out.
 */
export function needsYouGroups<T extends NeedsYouProject>(view: { projects: readonly T[] }, current: string): { shown: T[]; runningOnly: T[] } {
  const ordered = [...view.projects].sort((a, b) => Number(b.project.slug === current) - Number(a.project.slug === current));
  return { shown: ordered.filter(waiting), runningOnly: ordered.filter(group => !waiting(group) && running(group)) };
}

/** Every listed item of every project in one list, oldest first, with its project. */
export function oldestFirst<T extends NeedsYouProject>(view: { projects: readonly T[] }): Array<{ item: NeedsYouItem; group: T }> {
  return view.projects.flatMap(group => group.items.map(item => ({ item, group })))
    .sort((a, b) => a.item.since - b.item.since || a.item.id.localeCompare(b.item.id));
}

/** The running line of a project: open tasks and online agents. */
export function runningLine(group: NeedsYouProject): string {
  const { tasks, paused, brains, workers } = group.running;
  return [plural(tasks, "active task"), ...(paused ? [`${paused} paused`] : []),
    `${plural(workers, "worker")} and ${plural(brains, "brain")} online`].join(" · ");
}

/** A project with only running work, in brief: "1 active task, 2 agents online". */
export function runningBrief(group: NeedsYouProject): string {
  const { tasks, paused, brains, workers } = group.running;
  return [tasks ? plural(tasks, "active task") : null, paused ? `${paused} paused` : null,
    brains + workers ? `${plural(brains + workers, "agent")} online` : null].filter(Boolean).join(", ");
}

/** How long something has waited: "under a minute", "52 min", "8 h", "3 days". */
export function waitedFor(ms: number): string {
  if (ms < MINUTE_MS) return "under a minute";
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)} min`;
  if (ms < 2 * DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  return `${Math.floor(ms / DAY_MS)} days`;
}

/** When the oldest item that waits began, or null with nothing waiting. Unlisted question sets are newer than the listed. */
export function oldestWait(view: NeedsYouView): number | null {
  const times = [...view.projects.flatMap(group => group.items.map(item => item.since)), ...view.hosts.map(host => host.since)];
  return times.length ? Math.min(...times) : null;
}

/** The header's line: "3 things need you · oldest 52 min". */
export function needsYouHeadline(view: NeedsYouView | null, now: number): string {
  if (!view) return "What waits for you, in every project.";
  if (view.count === 0) return "Nothing waits for you.";
  const oldest = oldestWait(view);
  const age = oldest === null ? "" : ` · ${view.count === 1 ? "waiting" : "oldest"} ${waitedFor(Math.max(0, now - oldest))}`;
  return `${view.count === 1 ? "1 thing needs" : `${view.count} things need`} you${age}`;
}

/**
 * Needs you (docs/needs-you.md): what waits for Human in every project, with what runs there. Blocked tasks with what
 * their worker needs, question sets answered on the card, agents that are not listening, sessions still open whose
 * agent left long ago, and remote hosts with a problem. Each has its one-click action; the server computes the list,
 * this view only shows it, and a new revision announced by the stream reloads it. What a card holds (a draft answer, a
 * request in flight, a confirmation, a pause) is kept by the item's identity, so changing the order or a filter, which
 * mounts the cards again, loses none of it.
 */
export function NeedsYou(props: Props) {
  return <StickyScope><NeedsYouPage {...props} /></StickyScope>;
}

function NeedsYouPage({ revision, current, agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent, onOpenTasks }: Props) {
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
  const now = useNow();
  const [order, setOrder] = useState(loadOrder);
  const pickOrder = (next: NeedsYouOrder) => {
    setOrder(next);
    try { localStorage.setItem(ORDER_KEY, next); } catch { /* storage unavailable: the choice holds for this view */ }
  };

  const more = useLoadedQuestions(view);
  const all = view ? withLoaded(view, more.loaded) : [];
  const kinds = view ? presentKinds(view, all) : new Set<NeedsYouKind>();
  const [picked, setPicked] = useState<NeedsYouFilter>("all");
  // Picking a project shows everything again: a filter chosen for another project could hide what made the view open.
  const shownFor = useRef(current);
  useEffect(() => { if (shownFor.current !== current) { shownFor.current = current; setPicked("all"); } }, [current]);
  // A kind that left the view takes its chip with it, for good: it does not come back on its own with a later item.
  const lost = view !== null && picked !== "all" && !kinds.has(picked);
  useEffect(() => { if (lost) setPicked("all"); }, [lost]);
  const filter = lost ? "all" : picked;

  const groups = needsYouGroups({ projects: all }, current);
  const cards = { agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent };
  const hosts = view && view.hosts.length > 0 && shows(filter, "host") ? <HostsCard hosts={view.hosts} /> : null;
  const moreLine = (group: ShownProject, project?: string) => leftFor(group, filter) > 0 &&
    <MoreLine key={`more-${group.project.id}`} group={group} filter={filter} project={project} busy={more.busy[group.project.id] ?? false}
      error={more.errors[group.project.id] ?? null} onMore={() => more.fetch(group)} />;
  return <>
    <header className="desk-h inbox-header needs-you-head">
      <div className="inbox-title">
        <div>
          <h1>Needs you</h1>
          <p>{needsYouHeadline(view, now)}</p>
        </div>
      </div>
      {view && view.count > 0 && <div className="inbox-bar">
        <div className="seg inbox-tabs" role="group" aria-label="Order">
          <button type="button" className={order === "project" ? "on" : ""} aria-pressed={order === "project"}
            onClick={() => pickOrder("project")}>By project</button>
          <button type="button" className={order === "oldest" ? "on" : ""} aria-pressed={order === "oldest"}
            onClick={() => pickOrder("oldest")}>All, oldest first</button>
        </div>
        <i className="inbox-bar-rule" aria-hidden="true" />
        <div className="inbox-filters" role="group" aria-label="Item type">
          <button type="button" className={`filter-chip ${filter === "all" ? "on" : ""}`} aria-pressed={filter === "all"}
            onClick={() => setPicked("all")}>All</button>
          {FILTERS.filter(([kind]) => kinds.has(kind)).map(([kind, label]) =>
            <button key={kind} type="button" className={`filter-chip ${filter === kind ? "on" : ""}`} aria-pressed={filter === kind}
              onClick={() => setPicked(kind)}>{label}</button>)}
        </div>
      </div>}
    </header>
    <div className="stream needs-you-stream">
      {error && <p className="err with-actions" role="alert"><span>{error}</span>
        <button type="button" className="text-btn" disabled={loading} onClick={() => void load()}>Retry</button></p>}
      {!view && loading && <p role="status" className="empty">Loading…</p>}
      {view && order === "project" && <>
        {groups.shown.map(group => {
          const items = group.items.filter(item => shows(filter, itemKind(item)));
          const line = moreLine(group);
          if (!items.length && !line) return null;
          return <section className="needs-you-group" key={group.project.id} aria-label={group.project.name}>
            <ProjectHead group={group} onOpenTasks={onOpenTasks} onOpenThread={onOpenThread} />
            {items.map(item => <ItemCard key={item.id} item={item} {...cards} />)}
            {line}
          </section>;
        })}
        {hosts}
        {filter === "all" && groups.runningOnly.length > 0 && <RunningOnly groups={groups.runningOnly} onOpenTasks={onOpenTasks} />}
      </>}
      {view && order === "oldest" && <>
        {view.count > 0 && <section className="needs-you-group" aria-label="Oldest first">
          {oldestFirst({ projects: all }).filter(({ item }) => shows(filter, itemKind(item))).map(({ item, group }) =>
            <ItemCard key={item.id} item={item} project={group.project.name} {...cards} />)}
          {all.map(group => moreLine(group, group.project.name))}
        </section>}
        {hosts}
        {filter === "all" && view.projects.some(running) && <section className="needs-you-group needs-you-running" aria-label="Running">
          <h2 className="needs-you-running-title">Running</h2>
          {view.projects.filter(running).map(group =>
            <ProjectHead key={group.project.id} group={group} level={3} onOpenTasks={onOpenTasks} onOpenThread={onOpenThread} />)}
        </section>}
      </>}
      {view && view.count === 0 && !view.projects.some(running) && <p className="empty">Nothing waits for you, and no work is running.</p>}
      {view && <Settings view={view} onSaved={() => void load()} />}
    </div>
  </>;
}

/**
 * The question sets of each project beyond those listed inline, loaded on demand after the last listed one (Show more)
 * and merged into the view's items, so they take their place by age and under every filter. A new revision reloads
 * what was shown, so an answered set leaves and the rest stay in order.
 */
function useLoadedQuestions(view: NeedsYouView | null) {
  const [loaded, setLoaded] = useState<Record<string, LoadedQuestions>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const tickets = useRef<Record<string, number>>({});
  const after = (group: NeedsYouProject) =>
    Math.max(0, ...group.items.flatMap(item => item.kind === "question" ? [item.message.seq] : []));
  const fetchPage = useCallback(async (group: NeedsYouProject, from: number, keep: Message[]) => {
    const id = group.project.id;
    const mine = tickets.current[id] = (tickets.current[id] ?? 0) + 1;
    setBusy(current => ({ ...current, [id]: true })); setErrors(current => ({ ...current, [id]: null }));
    try {
      const page = await api.openQuestions({ project: group.project.slug, afterSeq: from });
      if (mine === tickets.current[id])
        setLoaded(current => ({ ...current, [id]: { messages: [...keep, ...page.items.map(entry => entry.message)], hasMore: page.hasMore } }));
    } catch (failure) {
      if (mine === tickets.current[id]) setErrors(current => ({ ...current, [id]: String((failure as Error).message || failure) }));
    } finally { if (mine === tickets.current[id]) setBusy(current => ({ ...current, [id]: false })); }
  }, []);
  const latest = useRef(loaded);
  latest.current = loaded;
  const revision = view?.revision;
  useEffect(() => {
    if (!view) return;
    for (const id of Object.keys(latest.current)) {
      const group = view.projects.find(entry => entry.project.id === id);
      if (group && group.moreQuestions > 0) void fetchPage(group, after(group), []);
      else setLoaded(({ [id]: _gone, ...rest }) => rest);
    }
    // Only a new revision reloads; the view it belongs to comes with it.
  }, [revision, fetchPage]);
  useEffect(() => () => { for (const id of Object.keys(tickets.current)) tickets.current[id]!++; }, []);
  const fetch = (group: NeedsYouProject) => {
    const shown = latest.current[group.project.id];
    void fetchPage(group, shown?.messages.at(-1)?.seq ?? after(group), shown?.messages ?? []);
  };
  return { loaded, busy, errors, fetch };
}

/** "2 more question sets waiting in Alpha. Show more": what a project has beyond what is listed, for the filter. */
function MoreLine({ group, filter, project, busy, error, onMore }: { group: ShownProject; filter: NeedsYouFilter; project?: string;
  busy: boolean; error: string | null; onMore: () => void }) {
  const left = leftFor(group, filter);
  const what = filter === "authorization" ? plural(left, "more authorization request") : plural(left, "more question set");
  return <>
    <p className="needs-you-more">
      {what} waiting{project ? ` in ${project}` : ""}.{" "}
      <button type="button" className="btn" disabled={busy} onClick={onMore}>{busy ? "Loading…" : "Show more"}</button>
    </p>
    {error && <p className="err" role="alert">{error}</p>}
  </>;
}

/**
 * A project's header, in one line: what runs there (a link to its Tasks view) and its newest checkpoint, tied to its
 * task. One saved before the task was revised or reassigned says so, since its next action may no longer hold.
 */
function ProjectHead({ group, level = 2, onOpenTasks, onOpenThread }: { group: NeedsYouProject; level?: 2 | 3 } &
  Pick<Props, "onOpenTasks" | "onOpenThread">) {
  const checkpoint = group.running.checkpoint;
  const Heading = level === 2 ? "h2" : "h3";
  return <header className="needs-you-group-head">
    <Heading>{group.project.name}</Heading>
    <p>
      <button type="button" className="needs-you-link" title={`Open the tasks of ${group.project.name}`}
        onClick={() => onOpenTasks(group.project.slug)}>{runningLine(group)}</button>
      {checkpoint && <span className="needs-you-checkpoint">
        {" · "}Last checkpoint <RelativeTime at={checkpoint.savedAt} /> by {checkpoint.workerName} on{" "}
        <button type="button" className="needs-you-link"
          title={checkpoint.objective === checkpoint.task ? "Open the task's thread" : `Saved for: ${checkpoint.objective}`}
          onClick={() => onOpenThread(checkpoint.channelId, checkpoint.taskId)}>{checkpoint.task}</button>
        : {checkpoint.nextAction}
        {checkpoint.stale && <span className="needs-you-stale"> (saved before the task was revised or reassigned, so it may be out of date)</span>}
      </span>}
    </p>
  </header>;
}

/** The projects where work runs and nothing waits, named in one line, each a link to its Tasks view. */
function RunningOnly({ groups, onOpenTasks }: { groups: NeedsYouProject[] } & Pick<Props, "onOpenTasks">) {
  return <p className="needs-you-running-only">Running, nothing waits:{" "}
    {groups.map((group, index) => <span key={group.project.id}>
      {index > 0 && "; "}
      <button type="button" className="needs-you-link" title={`Open the tasks of ${group.project.name}`}
        onClick={() => onOpenTasks(group.project.slug)}>{group.project.name}</button> ({runningBrief(group)})
    </span>)}.
  </p>;
}

type CardProps = { agents: Agent[]; projects: Project[]; project?: string } &
  Pick<Props, "onOpenThread" | "onMessageBrain" | "onResume" | "onOpenAgent">;

/** The top line of a card: its kind, the project (in the list of every project), and how long it has waited. */
function CardTop({ tone, kind, project, children }: { tone: string; kind: string; project?: string; children?: ReactNode }) {
  return <div className="needs-you-card-top">
    <span className="needs-you-kind"><span className={`tone-chip ${tone}`}>{kind}</span>
      {project && <span className="needs-you-project">{project}</span>}</span>
    <span>{children}</span>
  </div>;
}

function QuestionItem({ message: m, since, project, onOpenThread }: { message: Message; since: number; project?: string } &
  Pick<Props, "onOpenThread">) {
  const kind = m.questionSet?.authorization ? "Authorization" : "Question";
  return <article className="needs-you-card" aria-label={`${kind} from ${m.authorName}`}>
    <CardTop tone="accent" kind={kind} project={project}>{m.authorName} asked <RelativeTime at={since} /></CardTop>
    <QuestionCard m={m} />
    <div className="needs-you-actions">
      <button type="button" className="btn" onClick={() => onOpenThread(m.channelId, m.threadId ?? m.id)}>Open conversation</button>
    </div>
  </article>;
}

function ItemCard({ item, agents, projects, project, onOpenThread, onMessageBrain, onResume, onOpenAgent }: { item: NeedsYouItem } & CardProps) {
  if (item.kind === "question") return <QuestionItem message={item.message} since={item.since} project={project} onOpenThread={onOpenThread} />;
  if (item.kind === "blocked") {
    const brain = agents.find(agent => agent.id === item.brain.id);
    const gone = !brain || brain.removedAt !== undefined || brain.archivedAt !== undefined;
    return <article className="needs-you-card" aria-label={`Blocked task: ${item.task.objective}`}>
      <CardTop tone="warn" kind="Blocked" project={project}>since <RelativeTime at={item.since} /></CardTop>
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
  if (item.kind === "stalled") return <StalledCard item={item} agents={agents} projects={projects} project={project}
    onResume={onResume} onOpenAgent={onOpenAgent} />;
  return <DisconnectedCard item={item} agents={agents} projects={projects} project={project} onResume={onResume}
    onOpenAgent={onOpenAgent} onOpenThread={onOpenThread} />;
}

/** The mail queued for an agent as the server could count it: exactly, at least so many, or not at all. */
export function queuedMail(queued: QueueEstimate | number, agent: string): string {
  const estimate = typeof queued === "number" ? { atLeast: queued, exact: true } : queued;
  if (estimate.exact) return estimate.atLeast ? `${plural(estimate.atLeast, "message")} queued for ${agent}` : "no mail queued";
  return estimate.atLeast ? `at least ${plural(estimate.atLeast, "message")} queued for ${agent}`
    : `mail queued for ${agent} not counted`;
}

/** An open task as a card names it: what the agent does with it, as its worker or as the brain that delegated it. */
const taskState = (task: NeedsYouAgentTask) => task.as === "assigner"
  ? `delegated · ${task.state === "result_submitted" ? "waiting for its review" : STATE_LABEL[task.state]}` : STATE_LABEL[task.state];

/**
 * "Open tasks: Ship the importer (working), Write the docs (delegated · waiting for its review) and 1 more · 3 messages
 * queued": what the agent leaves behind, the tasks it works on and those it delegated and reviews.
 */
function LeftBehind({ item, onOpenThread }: { item: NeedsYouDisconnected } & Pick<Props, "onOpenThread">) {
  const mail = queuedMail(item.queued, item.agent.name);
  if (!item.tasks.length) return <p className="needs-you-needed">No open tasks · {mail}</p>;
  return <p className="needs-you-needed">
    <strong>Open tasks:</strong>{" "}
    {item.tasks.map((task, index) => <span key={`${task.as ?? "worker"}:${task.id}`}>
      {index > 0 && (index === item.tasks.length - 1 && !item.moreTasks ? " and " : ", ")}
      <button type="button" className="needs-you-link" onClick={() => onOpenThread(task.channelId, task.id)}>{task.objective}</button>
      {" "}({taskState(task)})
    </span>)}
    {item.moreTasks > 0 && ` and ${item.moreTasks} more`} · {mail}
  </p>;
}

/**
 * A session still open whose agent left: the agent's actions as everywhere (session-actions.tsx). Resume stops the stale
 * session first (a launch into a running session would not run the agent again), then opens Launch agent on the host it
 * ran on. The card says what the agent leaves behind: its open tasks and its queued mail.
 */
function DisconnectedCard({ item, agents, projects, project, onResume, onOpenAgent, onOpenThread }: { item: NeedsYouDisconnected } &
  Omit<CardProps, "onMessageBrain">) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, disconnectedPresence, onResume);
  const [terminal, setTerminal] = useTerminalFor(actions);
  const bar = sessionActionBar(actions, agent, { onTerminal: setTerminal, onOpenAgent });
  return <article className="needs-you-card" aria-label={`Disconnected: ${agent.name}`}>
    <CardTop tone="muted" kind="Disconnected" project={project}>last seen <RelativeTime at={item.since} /></CardTop>
    <h3>{agent.name} left Hivemind, but its session is still open</h3>
    <LeftBehind item={item} onOpenThread={onOpenThread} />
    <p className="needs-you-meta">Session {item.session.name}{actions.where}</p>
    <AgentActionBar actions={bar} className="needs-you-actions" />
    <SessionActionConfirm actions={actions} agent={agent} />
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
    {terminal && <SessionsSheet agents={agents} projects={projects} project={agent.project ?? null} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
  </article>;
}

/** How long Wake up stays off after a line may have been typed: time for the agent to take the turn and call wait. */
export const WAKE_PAUSE_MS = 30_000;

/** Re-renders when `until` passes. */
function useUntil(until: number): boolean {
  const [, tick] = useState(0);
  const waiting = until > Date.now();
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [until, waiting]);
  return waiting;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * An agent that is not listening: online, with mail queued and no wait in flight (docs/needs-you.md). Wake up types one
 * line and Return into its own session, so its CLI takes a turn and calls wait: one click, no question, since the
 * broker types only while the CLI waits at its composer with no prompt on screen, and presses Return only once the
 * composer holds exactly the line. Then the agent's actions as everywhere, on the exact session the card names; Resume
 * and Stop session after a confirmation. The pause after Wake up is kept by that session, so it holds however the view is
 * ordered or filtered meanwhile.
 */
function StalledCard({ item, agents, projects, project, onResume, onOpenAgent }: { item: NeedsYouStalled; agents: Agent[];
  projects: Project[]; project?: string } & Pick<Props, "onResume" | "onOpenAgent">) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, stalledPresence, onResume);
  const { busy, where } = actions;
  const [terminal, setTerminal] = useTerminalFor(actions);
  // One line per click, and a pause after any that may have typed: the agent needs a moment to take the turn and call
  // wait. Both are kept by the session, so they hold however the view is ordered or filtered meanwhile.
  const [pausedUntil, setPausedUntil] = useStickyState(`${sessionKey(agent, item.session)}:wake-pause`, 0);
  const [waking, setWaking] = useStickyState(`${sessionKey(agent, item.session)}:waking`, false);
  const paused = useUntil(pausedUntil);
  const line = wakeUpLine(item.queued);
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
      setPausedUntil(Date.now() + WAKE_PAUSE_MS);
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
        setPausedUntil(Date.now() + WAKE_PAUSE_MS);
        actions.setMessage("No answer from Hivemind Server in time: Hivemind cannot tell whether the line was typed. " +
          "Open its terminal to check before waking it again.");
      } else if (error.code === "not-ready") actions.setMessage(`${capitalized(error.message)}.`);
      else actions.setMessage(`Could not wake ${agent.name}: ${String(error.message || failure)}`);
    } finally { setWaking(false); }
  };
  const bar: AgentAction[] = [
    { id: "wake", label: waking ? "Waking…" : paused ? "Woken" : "Wake up", busy: busy || waking || paused,
      blocked: agent.role === "human" ? "Human is never woken" : actions.blocker,
      hint: paused ? `Give ${agent.name} a moment to call wait`
        : `Types “${line}” into ${agent.name}'s terminal and presses Return, only while it waits at its prompt`,
      onClick: () => void wake() },
    // Nothing else acts on the session while a wake runs.
    ...sessionActionBar(actions, agent, { onTerminal: setTerminal, onOpenAgent })
      .map(action => waking && (action.id === "resume" || action.id === "stop") ? { ...action, busy: true } : action),
  ];
  const mail = `${item.queued} message${item.queued === 1 ? "" : "s"}`;
  return <article className="needs-you-card" aria-label={`Not listening: ${agent.name}`}>
    <CardTop tone="warn" kind="Not listening" project={project}>since <RelativeTime at={item.since} /></CardTop>
    <h3>{agent.name} is online but not waiting for mail</h3>
    <p className="needs-you-needed">{mail} queued for {agent.name}, and no wait in flight.</p>
    <p className="needs-you-meta">{item.session ? `Session ${item.session.name}${where}` : "No terminal session known"}</p>
    <AgentActionBar actions={bar} className="needs-you-actions" />
    <SessionActionConfirm actions={actions} agent={agent} />
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
    {terminal && <SessionsSheet agents={agents} projects={projects} project={agent.project ?? null} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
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
 * Every host with a problem, in one card after what waits in the projects: each says what went wrong and has its own
 * Retry; where hosts are set up, and the log with the details, are said once.
 */
function HostsCard({ hosts }: { hosts: NeedsYouHost[] }) {
  const terminals = useTerminalState();
  return <article className="needs-you-card needs-you-hosts" aria-label="Hosts">
    <CardTop tone="bad" kind={hosts.length === 1 ? "Host" : `${hosts.length} hosts`} />
    <ul className="needs-you-host-list">{hosts.map(host => <HostRow key={host.id} item={host} terminals={terminals} />)}</ul>
    <p className="needs-you-meta">Hosts are set up in the Hivemind Server menu, under Hosts; its log has the details.</p>
    {terminals.native && <div className="needs-you-actions">
      <button type="button" className="btn" onClick={() => showHostsLog()}>Show Hosts Log</button>
    </div>}
  </article>;
}

/**
 * A host with a problem. Retry goes to this host only, through the terminal broker's authenticated connection: a
 * failed list is asked again over the connection it has, a host that cannot be reached reconnects. Its request and the
 * pause after it are kept by the host, so they hold however the view is ordered or filtered meanwhile.
 */
function HostRow({ item, terminals }: { item: NeedsYouHost; terminals: TerminalState }) {
  const key = `host:${item.host.id}`;
  const [asking, setAsking] = useStickyState(`${key}:asking`, false);
  const [pausedUntil, setPausedUntil] = useStickyState(`${key}:retry-pause`, 0);
  const [error, setError] = useStickyState<string | null>(`${key}:error`, null);
  // A host that fails again stays listed: Retry comes back after a pause.
  const paused = useUntil(pausedUntil);
  const retry = async () => {
    const hub = terminalHub();
    if (!hub) return;
    setAsking(true); setError(null);
    try {
      await hub.retryHost(item.host.id);
      setPausedUntil(Date.now() + RETRY_PAUSE_MS);
    } catch (failure) {
      setError(`Could not ask Hivemind Server to retry: ${String((failure as Error).message || failure)}`);
    } finally { setAsking(false); }
  };
  const canRetry = terminals.native && terminals.broker === "connected";
  return <li aria-label={`Host ${item.host.label}`}>
    <div className="needs-you-host-text">
      <strong>{item.host.label} {HOST_PROBLEM[item.problem.kind]}</strong>
      <span className="needs-you-meta"> · since <RelativeTime at={item.since} /></span>
      <p className="needs-you-needed">{item.problem.message}</p>
    </div>
    {terminals.native && <button type="button" className="btn" disabled={!canRetry || asking || paused}
      title={canRetry ? undefined : "Retry needs Hivemind Server's terminal broker"} onClick={() => void retry()}>
      {asking ? "Asking…" : paused ? "Retrying…" : "Retry"}</button>}
    {error && <p className="err" role="alert">{error}</p>}
  </li>;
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
