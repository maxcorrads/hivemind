import { X } from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MutableRefObject, type ReactNode } from "react";
import { APPROVE_LABEL, AUTHORIZATION_ACTION_NOUNS, isCatalogAction, type AuthorizationAction } from "../src/shared/authorization.ts";
import { backupHeadline, backupRemedy } from "../src/shared/backups.ts";
import {
  DISCONNECTED_AFTER_HOURS, doneOutcome, noticeText, STALLED_AFTER_MINUTES, wakeUpLine, type NeedsYouAgentTask, type NeedsYouBackup, type NeedsYouBlocked,
  type NeedsYouDisconnected, type NeedsYouDone, type NeedsYouHost, type NeedsYouItem, type NeedsYouProject, type NeedsYouPrompt, type NeedsYouQuestion, type NeedsYouSettings,
  type NeedsYouStalled, type NeedsYouUnjoined,
  type NeedsYouView,
} from "../src/shared/needs-you.ts";
import { DEFAULT_PROJECT_MAXIMUM, PERMISSION_PROFILE_LABELS } from "../src/shared/permission-profiles.ts";
import type { QuestionChoice, QuestionTask } from "../src/shared/questions.ts";
import type { WakeUpOutcome } from "../src/shared/supervision.ts";
import { BLOCK_REASON_LABELS } from "../src/shared/tasks.ts";
import type { Agent, Message, Project, QueueEstimate } from "../src/shared/types.ts";
import { useNow } from "./AccountUsage.tsx";
import { AGENT_ACTION_LABELS, AgentActionBar, type AgentAction } from "./AgentActions.tsx";
import { STATE_LABEL } from "./agent-runtime.ts";
import { api } from "./api.ts";
import { reasonOf } from "./error-text.ts";
import { JobList, retryJobMarks, useJobsSeen } from "./JobStatus.tsx";
import { showBackupsFolder, showHostsLog } from "./native-bridge.ts";
import { QuestionCard, focusFollows, type AnswerOptions, type DecisionKeys } from "./QuestionCard.tsx";
import { Elapsed, RelativeTime } from "./RelativeTime.tsx";
import { RuleChangeLine, type RuleNotice, type RulePrefill, type RuleProject } from "./RuleShortcuts.tsx";
import {
  disconnectedPresence, exactTerminalBlocker, listsExactly, promptPresence, SessionActionConfirm, sessionActionBar, sessionKey,
  stalledPresence, useSessionActions, useTerminalFor,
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
  /** Opens the brain's DM with a link to the task: "Ask <brain>". */
  onMessageBrain: (item: NeedsYouBlocked) => void;
  /** Opens Launch agent to resume `agent` on `host` (null for this Mac; undefined: where it last ran). */
  onResume: (agent: Agent, host: string | null | undefined) => void;
  onOpenAgent: (agent: Agent) => void;
  /** Opens a project's Tasks view (its running line). */
  onOpenTasks: (project: string) => void;
  /** Opens the project's authorization rules, with `prefill` drafted. */
  onRules: (project: RuleProject, prefill?: RulePrefill) => void;
  /** Opens the project's settings, where its permission maximum is. */
  onProjectSettings: (project: Project) => void;
  /** Opens the supervision statistics (docs/supervision.md). */
  onSupervision: () => void;
};

/** What Needs you's keyboard queue does to a card: `a` and `d` decide an authorization request, `o` opens the thread. */
type CardKeys = { approve?: () => void; deny?: () => void; open?: () => void };
/** Registers a card's keys; the function it returns takes them back, unless another card of that id registered since. */
type Register = (id: string, keys: CardKeys) => () => void;
/** The keys of the queue, lowercase and without modifiers. */
const QUEUE_KEYS = new Set(["j", "k", "a", "d", "o"]);
const APPROVE: QuestionChoice[] = [{ selected: [APPROVE_LABEL] }];

/** An open authorization request about a catalog action: the requests Approve all groups by action. */
function batchAction(item: NeedsYouItem): AuthorizationAction | null {
  if (item.kind !== "question") return null;
  const set = item.message.questionSet;
  return set?.status === "open" && set.authorization && isCatalogAction(set.authorization.action) ? set.authorization.action : null;
}

/**
 * A project's items in the order they are shown: oldest first, except that two or more open requests about the same
 * catalog action are listed together, where the first of them was, under one "Approve all" bar. `apart` names the
 * requests no bar may take (decided, or being decided, on their own card). In the list of every project, `scope` keeps
 * each project's requests apart: a bar only ever approves requests of one project.
 */
export function queueEntries(items: readonly NeedsYouItem[], apart: (item: NeedsYouQuestion) => boolean = () => false,
  scope: (item: NeedsYouItem) => string = () => ""):
  Array<{ kind: "item"; item: NeedsYouItem } | { kind: "batch"; action: AuthorizationAction; items: NeedsYouQuestion[] }> {
  const actionOf = (item: NeedsYouItem) => item.kind === "question" && apart(item) ? null : batchAction(item);
  const keyOf = (item: NeedsYouItem) => { const action = actionOf(item); return action ? `${scope(item)}\n${action}` : null; };
  const byAction = new Map<string, NeedsYouQuestion[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key) byAction.set(key, [...byAction.get(key) ?? [], item as NeedsYouQuestion]);
  }
  const entries: ReturnType<typeof queueEntries> = [];
  for (const item of items) {
    const action = actionOf(item), key = keyOf(item), batch = key ? byAction.get(key)! : null;
    if (!batch || batch.length < 2) { entries.push({ kind: "item", item }); continue; }
    if (batch[0] !== item) continue;
    entries.push({ kind: "batch", action: action!, items: batch });
    for (const member of batch) entries.push({ kind: "item", item: member });
  }
  return entries;
}


/** How the view lists what waits: a group per project (the sidebar's first), or every item in one list, oldest first. */
export type NeedsYouOrder = "project" | "oldest";
const ORDER_KEY = "hivemind-needs-you-order";

function loadOrder(): NeedsYouOrder {
  try { return localStorage.getItem(ORDER_KEY) === "oldest" ? "oldest" : "project"; } catch { return "project"; }
}

/** What a filter chip picks: one kind of item, authorization requests apart from other question sets. */
export type NeedsYouKind = "authorization" | "question" | "blocked" | "stalled" | "prompt" | "unjoined" | "disconnected" | "host" | "backup";
export type NeedsYouFilter = "all" | NeedsYouKind;
const FILTERS: Array<[NeedsYouKind, string]> = [["authorization", "Authorizations"], ["question", "Questions"], ["blocked", "Blocked"],
  ["stalled", "Not listening"], ["prompt", "At a prompt"], ["unjoined", "Not joined"], ["disconnected", "Disconnected"], ["host", "Hosts"],
  ["backup", "Backup"]];

export function itemKind(item: NeedsYouItem): NeedsYouKind {
  return item.kind === "question" ? questionKind(item.message) : item.kind;
}
const questionKind = (message: Message): NeedsYouKind => message.questionSet?.authorization ? "authorization" : "question";

/**
 * The question sets of a project the view has loaded beyond those listed inline (Show more), with the task each was
 * asked in, by message id. `stale`: loaded for an earlier revision, whose reload failed; what is left is not known, so
 * Show more loads them again from the inline ones.
 */
export type LoadedQuestions = { messages: Message[]; tasks?: Readonly<Record<string, QuestionTask>>; hasMore: boolean; stale?: boolean };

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
    const more: NeedsYouItem[] = (extra?.messages ?? []).map((message): NeedsYouQuestion => {
      const task = extra?.tasks?.[message.id];
      return { kind: "question", id: `question:${message.id}`, since: message.createdAt, message, ...(task ? { task } : {}) };
    }).filter(item => !listed.has(item.id));
    const items = [...group.items, ...more].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
    const authorizations = more.filter(item => itemKind(item) === "authorization").length;
    const moreAuthorizations = Math.min(group.moreAuthorizations ?? 0, group.moreQuestions);
    return { ...group, items, left: {
      authorization: Math.max(0, moreAuthorizations - authorizations),
      question: Math.max(0, group.moreQuestions - moreAuthorizations - (more.length - authorizations)),
    }, canLoad: !extra || extra.hasMore || extra.stale === true };
  });
}

/** How many of a project's unloaded sets a filter shows. */
const leftFor = (group: ShownProject, filter: NeedsYouFilter) => !group.canLoad ? 0
  : filter === "all" ? group.left.authorization + group.left.question
    : filter === "authorization" || filter === "question" ? group.left[filter] : 0;

/** The kinds the view has now, the sets still to load included by their kind. */
export function presentKinds(view: Pick<NeedsYouView, "hosts" | "backup">, projects: readonly ShownProject[]): Set<NeedsYouKind> {
  const kinds = new Set<NeedsYouKind>();
  for (const group of projects) {
    for (const item of group.items) kinds.add(itemKind(item));
    if (group.canLoad && group.left.authorization > 0) kinds.add("authorization");
    if (group.canLoad && group.left.question > 0) kinds.add("question");
  }
  if (view.hosts.length) kinds.add("host");
  if (view.backup) kinds.add("backup");
  return kinds;
}

const shows = (filter: NeedsYouFilter, kind: NeedsYouKind) => filter === "all" || filter === kind;

const waiting = (group: NeedsYouProject) => group.items.length + group.moreQuestions > 0;
/** Work runs there: active tasks, agents online, or an open job (also before its first task). */
const running = (group: NeedsYouProject) =>
  group.running.tasks + group.running.workers + group.running.brains + group.jobs.length > 0;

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
  const { tasks, brains, workers } = group.running;
  return [plural(tasks, "active task"), `${plural(workers, "worker")} and ${plural(brains, "brain")} online`].join(" · ");
}

/** A project with only running work, in brief: "1 active task, 2 agents online". */
export function runningBrief(group: NeedsYouProject): string {
  const { tasks, brains, workers } = group.running;
  return [tasks ? plural(tasks, "active task") : null,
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
  const times = [...view.projects.flatMap(group => group.items.map(item => item.since)), ...view.hosts.map(host => host.since),
    ...(view.backup ? [view.backup.since] : [])];
  return times.length ? Math.min(...times) : null;
}

/** The header's line: "3 things need you · oldest 52 min". */
export function needsYouHeadline(view: NeedsYouView | null, now: number): string {
  if (!view) return "What waits for you, in every project.";
  if (view.count === 0) return "Nothing needs you.";
  const oldest = oldestWait(view);
  const age = oldest === null ? "" : ` · ${view.count === 1 ? "waiting" : "oldest"} ${waitedFor(Math.max(0, now - oldest))}`;
  return `${view.count === 1 ? "1 thing needs" : `${view.count} things need`} you${age}`;
}

/**
 * Needs you (docs/needs-you.md): what waits for Human in every project, with what runs there. Blocked tasks with what
 * their worker needs, question sets answered on the card, agents that are not listening or wait at a prompt in their
 * terminal, launches no agent joined from, sessions still open whose agent left long ago, remote hosts with a
 * problem and daily backups that fail. Each has its one-click action; the server computes the list,
 * this view only shows it, and a new revision announced by the stream reloads it. What a card holds (a draft answer, a
 * request in flight, a confirmation, a pause) is kept by the item's identity, so changing the order or a filter, which
 * mounts the cards again, loses none of it.
 *
 * It is a keyboard queue too: `j` and `k` move between cards, `a` and `d` approve or deny the focused authorization
 * request, `o` opens its thread. When a card is resolved the focus moves on to the next one. Jobs that finished since
 * Human last looked follow, under Finished: they wait for nothing.
 */
export function NeedsYou(props: Props) {
  return <StickyScope><NeedsYouPage {...props} /></StickyScope>;
}

function NeedsYouPage({ revision, current, agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent, onOpenTasks, onRules,
  onProjectSettings, onSupervision }: Props) {
  const [view, setView] = useState<NeedsYouView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [notices, setNotices] = useState<Array<RuleNotice | BatchNotice>>([]);
  const dismiss = (key: string) => setNotices(list => list.filter(entry => entry.key !== key));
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
      // The server answers again: seen markers that failed to reach it go now.
      retryJobMarks();
    } catch (failure) {
      if (ticket === generation.current) setError(`Could not load Needs you: ${reasonOf(failure)}. ` +
        "Check that Hivemind Server is running.");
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

  const queue = useQueue();
  useLayoutEffect(() => queue.settle());
  const decisions = useDecisions(notice => { setNotices(list => [notice, ...list]); void load(); });
  /** Requests no Approve all bar may take: decided, or being decided, on their own card. */
  const apart = (item: NeedsYouQuestion) => { const state = decisions.state.get(item.message.id); return state === "card" || state === "done"; };
  const groups = needsYouGroups({ projects: all }, current);
  const cards: Shared = { agents, projects, onOpenThread, onMessageBrain, onResume, onOpenAgent, onRules, onProjectSettings,
    register: queue.register, onDeciding: queue.deciding, onResolved: queue.resolved,
    onRuleChange: notice => setNotices(list => [notice, ...list]), decisions };
  /** The cards of `rows`, in their order, with an Approve all bar over two or more requests of one project about one action. */
  const entries = (rows: ReadonlyArray<{ item: NeedsYouItem; group: ShownProject }>, label: boolean) => {
    const groupOf = new Map(rows.map(row => [row.item.id, row.group]));
    return queueEntries(rows.map(row => row.item), apart, item => groupOf.get(item.id)!.project.id).map(entry => {
      if (entry.kind === "item") {
        const group = groupOf.get(entry.item.id)!;
        return <ItemCard key={entry.item.id} item={entry.item} group={group} project={label ? group.project.name : undefined} {...cards} />;
      }
      const group = groupOf.get(entry.items[0]!.id)!;
      // A bar is keyed by the exact requests it approves: when they change, it is a new bar that needs a new click.
      return <ApproveAll key={`batch:${group.project.id}:${entry.action}:${entry.items.map(item => item.id).join(",")}`}
        project={group.project} label={label ? group.project.name : undefined} action={entry.action} items={entry.items} decisions={decisions} />;
    });
  };
  // What belongs to no project (the hosts, the backups) comes after what waits in the projects.
  const noProject = <>
    {view && view.hosts.length > 0 && shows(filter, "host") && <HostsCard hosts={view.hosts} />}
    {view?.backup && shows(filter, "backup") && <BackupCard item={view.backup} />}
  </>;
  const moreLine = (group: ShownProject, project?: string) => {
    // A failed load says so, with a way to try again, under every filter that shows question sets.
    const error = filter === "all" || filter === "authorization" || filter === "question" ? more.errors[group.project.id] ?? null : null;
    return (leftFor(group, filter) > 0 || error !== null) && <MoreLine key={`more-${group.project.id}`} group={group} filter={filter}
      project={project} busy={more.busy[group.project.id] ?? false} error={error} onMore={() => more.fetch(group)} />;
  };
  // Every open job is listed while no filter narrows the view (each project that has one shows it), and opening it there
  // marks it seen: its changes since Human last looked stay marked while the view shows.
  const shownJobs = view && filter === "all" ? view.projects.flatMap(group => group.jobs) : [];
  const baselines = useJobsSeen(shownJobs, view !== null);
  const jobs = (group: NeedsYouProject) => filter === "all" && group.jobs.length > 0 &&
    <JobList jobs={group.jobs} baselines={baselines} showBrain onOpenThread={onOpenThread} />;
  return <>
    <header className="desk-h inbox-header needs-you-head">
      <div className="inbox-title">
        <div>
          <h1>Needs you</h1>
          <p>{needsYouHeadline(view, now)}</p>
        </div>
        <button type="button" className="btn" title="Supervision statistics: is supervision getting lighter?" onClick={onSupervision}>
          Statistics</button>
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
    {/* Focusable by script only: where the focus goes when the field Human typed in leaves the view (no card, so no key acts). */}
    <div className="stream needs-you-stream" ref={queue.stream} tabIndex={-1} onFocus={queue.focused}>
      {error && <p className="err with-actions" role="alert"><span>{error}</span>
        <button type="button" className="text-btn" disabled={loading} onClick={() => void load()}>Retry</button></p>}
      {!view && loading && <p role="status" className="empty">Loading…</p>}
      {view && view.count > 0 && <p className="needs-you-keys">Keys: <kbd className="kbd">j</kbd> <kbd className="kbd">k</kbd> move between
        cards · <kbd className="kbd">a</kbd> approve · <kbd className="kbd">d</kbd> deny · <kbd className="kbd">o</kbd> open its thread</p>}
      {notices.map(notice => <div className="needs-you-notice" key={notice.key}>
        {"rule" in notice ? <RuleChangeLine notice={notice} onEditRules={() => onRules(notice.project)} onDismiss={() => dismiss(notice.key)} />
          : <BatchLine notice={notice} onDismiss={() => dismiss(notice.key)} />}
      </div>)}
      {view && order === "project" && <>
        {groups.shown.map(group => {
          const items = group.items.filter(item => shows(filter, itemKind(item)));
          const line = moreLine(group);
          if (!items.length && !line) return null;
          return <section className="needs-you-group" key={group.project.id} aria-label={group.project.name}>
            <ProjectHead group={group} onOpenTasks={onOpenTasks} onOpenThread={onOpenThread} />
            {jobs(group)}
            {group.rules.count === 0 && <p className="needs-you-rules-hint">{group.project.name} asks you for every merge, push and PR ·{" "}
              <button type="button" className="needs-you-link" onClick={() => onRules(group.project)}>Set up rules</button></p>}
            {entries(items.map(item => ({ item, group })), false)}
            {line}
          </section>;
        })}
        {noProject}
        {/* A project where only work runs shows its open jobs in a section of its own; the others are named in one line. */}
        {filter === "all" && groups.runningOnly.filter(group => group.jobs.length > 0).map(group =>
          <section className="needs-you-group" key={group.project.id} aria-label={group.project.name}>
            <ProjectHead group={group} onOpenTasks={onOpenTasks} onOpenThread={onOpenThread} />
            {jobs(group)}
          </section>)}
        {filter === "all" && groups.runningOnly.some(group => group.jobs.length === 0) &&
          <RunningOnly groups={groups.runningOnly.filter(group => group.jobs.length === 0)} onOpenTasks={onOpenTasks} />}
      </>}
      {view && order === "oldest" && <>
        {view.count > 0 && <section className="needs-you-group" aria-label="Oldest first">
          {entries(oldestFirst({ projects: all }).filter(({ item }) => shows(filter, itemKind(item))), true)}
          {all.map(group => moreLine(group, group.project.name))}
        </section>}
        {noProject}
        {filter === "all" && view.projects.some(running) && <section className="needs-you-group needs-you-running" aria-label="Running">
          <h2 className="needs-you-running-title">Running</h2>
          {view.projects.filter(running).map(group => <div key={group.project.id}>
            <ProjectHead group={group} level={3} onOpenTasks={onOpenTasks} onOpenThread={onOpenThread} />
            {jobs(group)}
          </div>)}
        </section>}
      </>}
      {view && filter === "all" && view.finished.length > 0 && <section className="needs-you-group" aria-label="Finished">
        <header className="needs-you-group-head">
          <h2>Finished</h2>
          <p>{plural(view.finished.length, "job")} done or cancelled · not counted in what waits</p>
        </header>
        {view.finished.map(item => <DoneCard key={item.id} item={item} onOpenThread={onOpenThread} />)}
      </section>}
      {view && <Settings view={view} onSaved={() => void load()} />}
    </div>
  </>;
}

/** Whether a task is one of the open jobs' the group lists, with its own next action there. */
function inJob(group: NeedsYouProject, taskId: string): boolean {
  return group.jobs.some(job => job.tasks.some(task => task.id === taskId));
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
  /** Loads the page after `from`, following `keep`; with nothing kept, it is the first page, loaded again. */
  const fetchPage = useCallback(async (group: NeedsYouProject, from: number, keep: Message[]) => {
    const id = group.project.id;
    const mine = tickets.current[id] = (tickets.current[id] ?? 0) + 1;
    setBusy(current => ({ ...current, [id]: true })); setErrors(current => ({ ...current, [id]: null }));
    try {
      const page = await api.openQuestions({ project: group.project.slug, afterSeq: from });
      if (mine === tickets.current[id]) {
        const tasks = Object.fromEntries(page.items.flatMap(entry => entry.task ? [[entry.message.id, entry.task]] : []));
        setLoaded(current => ({ ...current, [id]: { messages: [...keep, ...page.items.map(entry => entry.message)],
          tasks: { ...(keep.length ? current[id]?.tasks : {}), ...tasks }, hasMore: page.hasMore } }));
      }
    } catch (failure) {
      if (mine !== tickets.current[id]) return;
      setErrors(current => ({ ...current, [id]: `Could not load more question sets: ${reasonOf(failure)}. Try again.` }));
      // A reload for a new revision failed: what was loaded is an earlier revision's, and its end says nothing of now.
      if (!keep.length) setLoaded(current => current[id] ? { ...current, [id]: { ...current[id], stale: true } } : current);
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
  /**
   * Show more: the next page after those loaded, or the first again, after the sets listed inline, when they are stale
   * (`group` may hold the loaded ones too: the inline ones are the view's).
   */
  const fetch = (group: NeedsYouProject) => {
    const shown = latest.current[group.project.id];
    const inline = view?.projects.find(entry => entry.project.id === group.project.id) ?? group;
    if (!shown || shown.stale) void fetchPage(inline, after(inline), []);
    else void fetchPage(inline, shown.messages.at(-1)?.seq ?? after(inline), shown.messages);
  };
  return { loaded, busy, errors, fetch };
}

/** "2 more question sets waiting in Alpha. Show more": what a project has beyond what is listed, for the filter. */
function MoreLine({ group, filter, project, busy, error, onMore }: { group: ShownProject; filter: NeedsYouFilter; project?: string;
  busy: boolean; error: string | null; onMore: () => void }) {
  const left = leftFor(group, filter);
  const what = filter === "authorization" ? plural(left, "more authorization request") : plural(left, "more question set");
  return <>
    {left > 0 && <p className="needs-you-more">
      {what} waiting{project ? ` in ${project}` : ""}.{" "}
      <button type="button" className="btn" disabled={busy} onClick={onMore}>{busy ? "Loading…" : "Show more"}</button>
    </p>}
    {/* With nothing counted as left to load (the sets loaded before may have been answered), Retry loads them again. */}
    {error && <p className="err with-actions" role="alert"><span>{error}</span>
      {left === 0 && <button type="button" className="text-btn" disabled={busy} onClick={onMore}>Retry</button>}</p>}
  </>;
}

/** Whether a key press is the user typing, or meant for an open sheet or menu, rather than for the queue. */
function typing(event: KeyboardEvent): boolean {
  const target = event.target as Partial<Element> | null;
  return Boolean(target?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'))
    || Boolean(document.querySelector("[data-modal-root]"));
}
const FIELDS = 'input, textarea, select, [contenteditable="true"]';

/**
 * The keyboard queue over the stream's cards (every `[data-card]`, in the order they are shown): `j`/`k` focus the
 * next or previous card, `a`/`d`/`o` act on the focused one through what it registered (once per press: a key held
 * down repeats only `j` and `k`). A resolved card hands the focus to the next one while it still has it; a focused
 * card that leaves the view does too, rather than dropping it on the page, except from a field Human was typing in:
 * that focus goes to the stream itself, where no key decides anything.
 */
function useQueue() {
  const stream = useRef<HTMLDivElement>(null);
  const keys = useRef(new Map<string, CardKeys>());
  const last = useRef<{ id: string; index: number; editing: boolean } | null>(null);
  const cards = () => Array.from(stream.current?.querySelectorAll<HTMLElement>("[data-card]") ?? []);
  const focus = (card: HTMLElement | undefined) => {
    if (!card) return;
    card.focus();
    card.scrollIntoView?.({ block: "nearest" });
  };
  /** For each card being decided, the card shown after it (before it, when it was the last) when the decision began. */
  const upcoming = useRef(new Map<string, string>());
  const register: Register = useCallback((id, entry) => {
    keys.current.set(id, entry);
    return () => { if (keys.current.get(id) === entry) keys.current.delete(id); };
  }, []);
  /**
   * A decision on card `id` begins: the card shown next to it now is the one the focus goes to once it is resolved, as
   * Human saw the list when deciding. Deciding a request on its card takes it out of its Approve all group, which can
   * put another kind of request after it by the time the answer comes.
   */
  const deciding = useCallback((id: string) => {
    const list = cards(), index = list.findIndex(card => card.dataset.card === id);
    const next = index < 0 ? undefined : (list[index + 1] ?? list[index - 1])?.dataset.card;
    if (next) upcoming.current.set(id, next); else upcoming.current.delete(id);
  }, []);
  /** The card `id` was resolved: the card next to it when its decision began takes the focus, if it had it. */
  const resolved = useCallback((id: string) => {
    const list = cards(), index = list.findIndex(card => card.dataset.card === id);
    const planned = upcoming.current.get(id);
    upcoming.current.delete(id);
    if (index < 0 || !focusFollows(list[index]!)) return;
    focus((planned ? list.find(card => card.dataset.card === planned) : undefined) ?? list[index + 1] ?? list[index - 1]);
  }, []);
  const focused = (event: { target: EventTarget }) => {
    const target = event.target as Element;
    const card = target.closest?.("[data-card]") as HTMLElement | null;
    if (card) last.current = { id: card.dataset.card!, index: cards().indexOf(card), editing: Boolean(target.closest?.(FIELDS)) };
  };
  // The focused card left the view (answered elsewhere, resolved by its event): the card now in its place takes the focus.
  const settle = useCallback(() => {
    const before = last.current, list = cards();
    if (!before || list.some(card => card.dataset.card === before.id)) return;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected) return;
    if (before.editing) { last.current = null; stream.current?.focus(); return; }
    if (list.length) focus(list[Math.min(before.index, list.length - 1)]);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !QUEUE_KEYS.has(event.key)
        || typing(event)) return;
      const list = cards();
      if (!list.length) return;
      const at = list.findIndex(card => card.contains(document.activeElement));
      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        focus(list[at < 0 ? (event.key === "j" ? 0 : list.length - 1)
          : Math.max(0, Math.min(list.length - 1, at + (event.key === "j" ? 1 : -1)))]);
        return;
      }
      // A held key repeats: never a second decision on the card the focus moved on to.
      if (event.repeat) { event.preventDefault(); return; }
      const entry = at < 0 ? undefined : keys.current.get(list[at]!.dataset.card!);
      const act = event.key === "a" ? entry?.approve : event.key === "d" ? entry?.deny : entry?.open;
      if (!act) return;
      event.preventDefault();
      act();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return { stream, register, deciding, resolved, focused, settle };
}

/** What every card of the queue takes: its id for the keys, and focus by script only (Tab still goes through its buttons). */
const queued = (id: string) => ({ "data-card": id, tabIndex: -1 });

/** What Approve all did, kept at the top of the view after its requests left it. */
type BatchNotice = { key: string; text: string; failed: string[] };
let batches = 0;

/** Where a request decided from this view stands: being decided on its card or by Approve all, or decided. */
type Decision = "card" | "batch" | "done";
type Decisions = ReturnType<typeof useDecisions>;

/**
 * The decisions this view sends, shared by the cards (buttons and keys) and Approve all, so that one request never gets
 * two: a card refuses while Approve all decides its request, Approve all leaves out what a card is deciding or decided,
 * and a request decided here leaves its bar at once, before the next revision removes it.
 */
function useDecisions(onBatchDone: (notice: BatchNotice) => void) {
  const [state, setState] = useState<ReadonlyMap<string, Decision>>(new Map());
  const current = useRef(state);
  const [runs, setRuns] = useState<ReadonlyMap<string, { at: number; of: number }>>(new Map());
  const running = useRef(new Set<string>());
  const mark = (ids: readonly string[], value: Decision | null) => {
    const next = new Map(current.current);
    for (const id of ids) if (value) next.set(id, value); else next.delete(id);
    current.current = next;
    setState(next);
  };
  const progress = (key: string, value: { at: number; of: number } | null) => setRuns(list => {
    const next = new Map(list);
    if (value) next.set(key, value); else next.delete(key);
    return next;
  });
  /**
   * A card's decision, with Human's files and the channel the card showed the set in (a set whose thread moved since is
   * refused): refused while Approve all decides the request, or once it was decided here.
   */
  const submit = useCallback(async (id: string, answers: QuestionChoice[], options?: AnswerOptions) => {
    const now = current.current.get(id);
    if (now) throw new Error(now === "batch" ? "Approve all is deciding this request" : "This request is already being decided");
    mark([id], "card");
    try {
      const result = await api.answerQuestions(id, answers, options);
      mark([id], "done");
      return result;
    } catch (failure) { mark([id], null); throw failure; }
  }, []);
  /**
   * Approves each of `items` on its own, in order, so each is its own decision in its thread and on its task's timeline;
   * a request decided meanwhile is left out, and one refused (closed, or answered elsewhere) is reported.
   */
  const approveAll = async (project: { id: string; name: string }, action: AuthorizationAction, items: NeedsYouQuestion[]) => {
    const key = `${project.id}:${action}`;
    const chosen = items.filter(item => !current.current.has(item.message.id));
    if (running.current.has(key) || !chosen.length) return;
    running.current.add(key);
    mark(chosen.map(item => item.message.id), "batch");
    const [singular, many] = AUTHORIZATION_ACTION_NOUNS[action].request;
    const failed: string[] = [];
    let done = 0;
    for (const [index, item] of chosen.entries()) {
      progress(key, { at: index + 1, of: chosen.length });
      try {
        // In the channel the bar showed it in: a request whose thread moved since is refused, never approved elsewhere.
        await api.answerQuestions(item.message.id, APPROVE, { channelId: item.message.channelId });
        done++;
        mark([item.message.id], "done");
      } catch (failure) {
        mark([item.message.id], null);
        failed.push(`#${item.message.seq} from ${item.message.authorName}: ${String((failure as Error).message || failure)}`);
      }
    }
    progress(key, null);
    running.current.delete(key);
    onBatchDone({ key: `batch-${++batches}`, failed,
      text: `Approved ${done} ${done === 1 ? singular : many} in ${project.name}${failed.length ? `; ${failed.length} could not be approved` : ""}.` });
  };
  return { state, runs, submit, approveAll };
}

/**
 * "3 merge requests · Approve all" above two or more open requests of one project about the same action, not decided
 * on their own cards. It approves exactly the requests it shows (see useDecisions); while it runs, their cards wait.
 */
function ApproveAll({ project, label, action, items, decisions }: { project: { id: string; name: string }; label?: string;
  action: AuthorizationAction; items: NeedsYouQuestion[]; decisions: Decisions }) {
  const many = AUTHORIZATION_ACTION_NOUNS[action].request[1];
  const run = decisions.runs.get(`${project.id}:${action}`);
  return <div className="needs-you-batch" role="group" aria-label={`${items.length} ${many}${label ? ` in ${label}` : ""}`}>
    <p><strong>{items.length} {many}</strong>{label && <span className="needs-you-project">{label}</span>}{" · "}
      <button type="button" className="btn btn-primary" disabled={run !== undefined}
        onClick={() => void decisions.approveAll(project, action, items)}>
        {run ? `Approving ${run.at} of ${run.of}…` : "Approve all"}</button>
    </p>
  </div>;
}

function BatchLine({ notice, onDismiss }: { notice: BatchNotice; onDismiss: () => void }) {
  return <div className="rule-notice" role="status">
    <p className="rule-notice-text">{notice.text}</p>
    {notice.failed.map(reason => <p key={reason} className="inline-err">{reason}</p>)}
    <button type="button" className="icon-btn rule-notice-close" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
      <X size={14} aria-hidden="true" /></button>
  </div>;
}

/**
 * A project's header, in one line: what runs there (a link to its Tasks view) and its newest checkpoint, tied to its
 * task. One saved before the task was revised or reassigned says so, since its next action may no longer hold.
 */
function ProjectHead({ group, level = 2, onOpenTasks, onOpenThread }: { group: NeedsYouProject; level?: 2 | 3 } &
  Pick<Props, "onOpenTasks" | "onOpenThread">) {
  // A checkpoint whose task is in a listed job shows there, with its job.
  const checkpoint = group.running.checkpoint && !inJob(group, group.running.checkpoint.taskId) ? group.running.checkpoint : null;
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

/** What the cards share: the app's callbacks, the queue's, and the decisions this view sends. */
type Shared = Pick<Props, "agents" | "projects" | "onOpenThread" | "onMessageBrain" | "onResume" | "onOpenAgent" | "onRules" | "onProjectSettings"> & {
  register: Register;
  onDeciding: (id: string) => void;
  onResolved: (id: string) => void;
  onRuleChange: (notice: RuleNotice) => void;
  decisions: Decisions;
};

/** A card's props: its project's group and, in the list of every project, the project's name on the card. */
type CardProps = Shared & { group: NeedsYouProject; project?: string };

/** The top line of a card: its kind, the project (in the list of every project), and how long it has waited. */
function CardTop({ tone, kind, project, children }: { tone: string; kind: string; project?: string; children?: ReactNode }) {
  return <div className="needs-you-card-top">
    <span className="needs-you-kind"><span className={`tone-chip ${tone}`}>{kind}</span>
      {project && <span className="needs-you-project">{project}</span>}</span>
    <span>{children}</span>
  </div>;
}

/** The task a question set was asked in: its objective, which opens the thread, and the brain it is from. */
function TaskLine({ task, onOpenThread }: { task: QuestionTask } & Pick<Props, "onOpenThread">) {
  return <p className="needs-you-meta needs-you-task">Task{" "}
    <button type="button" className="needs-you-link" onClick={() => onOpenThread(task.channelId, task.id)}>{task.objective}</button>
    {" "}· task from {task.brain.name}</p>;
}

/** Registers a card's keys with the queue while it is shown. */
function useCardKeys(id: string, register: Register, keys: CardKeys) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => register(id, { approve: () => latest.current.approve?.(), deny: () => latest.current.deny?.(),
    open: () => latest.current.open?.() }), [id, register]);
}

function QuestionItem({ id, message: m, since, task, group, project, onOpenThread, register, onDeciding, onResolved, onRuleChange,
  decisions }: { id: string; message: Message; since: number; task?: QuestionTask } & CardProps) {
  const kind = m.questionSet?.authorization ? "Authorization" : "Question";
  const decide: MutableRefObject<DecisionKeys | null> = useRef(null);
  const open = () => onOpenThread(m.channelId, m.threadId ?? m.id);
  const submit = (messageId: string, answers: QuestionChoice[], options?: AnswerOptions) => {
    onDeciding(id);
    return decisions.submit(messageId, answers, options);
  };
  useCardKeys(id, register, { approve: () => decide.current?.approve(), deny: () => decide.current?.deny(), open });
  // The card is embedded (no frame or chip of its own): Submit, or Approve, is this card's one primary action, and Open
  // thread sits beside it.
  return <article className="needs-you-card tone-accent" aria-label={`${kind} from ${m.authorName}`} {...queued(id)}>
    <CardTop tone="accent" kind={kind} project={project}>{m.authorName} asked <RelativeTime at={since} /></CardTop>
    {task && <TaskLine task={task} onOpenThread={onOpenThread} />}
    <QuestionCard m={m} embedded actions={<button type="button" className="btn" onClick={open}>Open thread</button>}
      project={{ id: group.project.id, name: group.project.name }} decide={decide} submit={submit}
      locked={decisions.state.get(m.id) === "batch"} onResolved={() => onResolved(id)} onRuleChange={onRuleChange} />
  </article>;
}

function ItemCard({ item, ...props }: { item: NeedsYouItem } & CardProps) {
  if (item.kind === "question") return <QuestionItem id={item.id} message={item.message} since={item.since} task={item.task} {...props} />;
  if (item.kind === "blocked") return <BlockedCard item={item} {...props} />;
  if (item.kind === "stalled") return <StalledCard item={item} {...props} />;
  if (item.kind === "prompt") return <PromptCard item={item} {...props} />;
  if (item.kind === "unjoined") return <UnjoinedCard item={item} {...props} />;
  return <DisconnectedCard item={item} {...props} />;
}

/**
 * A blocked task: why (the block reason as a chip) and what its worker needs, with the fix that matches the reason: the
 * project's permission maximum for a permission block, its authorization rules for an authorization block. Human can
 * reply to the worker in the task thread from here, where the brain sees it too, or ask the brain in its DM.
 */
function BlockedCard({ item, group, project: label, agents, projects, onOpenThread, onMessageBrain, onRules, onProjectSettings, register }:
  { item: NeedsYouBlocked } & CardProps) {
  const brain = agents.find(agent => agent.id === item.brain.id);
  const gone = !brain || brain.removedAt !== undefined || brain.archivedAt !== undefined;
  const open = () => onOpenThread(item.task.channelId, item.task.id);
  useCardKeys(item.id, register, { open });
  const project = projects.find(entry => entry.id === group.project.id);
  const maximum = project?.maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM;
  const rules = group.rules.count === 0 ? "No authorization rules" : plural(group.rules.count, "authorization rule");
  return <article className="needs-you-card tone-warn" aria-label={`Blocked task: ${item.task.objective}`} {...queued(item.id)}>
    <CardTop tone="warn" kind={item.reason ? `Blocked · ${BLOCK_REASON_LABELS[item.reason]}` : "Blocked"} project={label}>
      for <Elapsed at={item.since} /></CardTop>
    <h3>{item.task.objective}</h3>
    {item.needed ? <p className="needs-you-needed"><strong>{item.worker.name} needs:</strong> {item.needed}</p>
      : <p className="needs-you-needed">{item.worker.name} blocked without saying why. Open the thread to see what it was doing.</p>}
    <p className="needs-you-meta">Assigned by {item.brain.name}</p>
    {item.reason === "permission" && <p className="needs-you-fix">Permission maximum in {group.project.name}:{" "}
      <strong>{PERMISSION_PROFILE_LABELS[maximum]}</strong>
      {project && <> · <button type="button" className="needs-you-link" onClick={() => onProjectSettings(project)}>Change…</button></>}</p>}
    {item.reason === "authorization" && <p className="needs-you-fix">{rules} in {group.project.name} ·{" "}
      <button type="button" className="needs-you-link" onClick={() => onRules(group.project)}>Authorization rules</button></p>}
    <ReplyField item={item} />
    <div className="needs-you-actions">
      <button type="button" className="btn btn-primary" onClick={open}>Open thread</button>
      <button type="button" className="btn" disabled={gone} title={gone ? "This brain is no longer available for direct messages" : undefined}
        onClick={() => onMessageBrain(item)}>Ask {item.brain.name}</button>
    </div>
  </article>;
}

/**
 * One line to answer a blocked worker: posted in the task thread and addressed to the worker, so it wakes it and the
 * brain sees the reply in the same thread. The draft, a send in flight and its request id are kept by the block, so they
 * hold however the view is ordered or filtered meanwhile.
 */
function ReplyField({ item }: { item: NeedsYouBlocked }) {
  const key = `reply:${item.id}`;
  const [text, setText] = useStickyState(`${key}:text`, "");
  const [busy, setBusy] = useStickyState(`${key}:busy`, false);
  const [status, setStatus] = useStickyState<{ ok: boolean; text: string } | null>(`${key}:status`, null);
  // One request id per reply until it is known sent: sending the same words again after a lost answer posts them once.
  const [operation, setOperation] = useStickyState<{ body: string; requestId: string } | null>(`${key}:operation`, null);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    const current = operation?.body === body ? operation : { body, requestId: crypto.randomUUID() };
    setOperation(current);
    setBusy(true); setStatus(null);
    try {
      await api.send(item.task.channelId, body, item.task.id, undefined, current.requestId, [item.worker.name]);
      setOperation(null);
      setText("");
      setStatus({ ok: true, text: `Sent to ${item.worker.name} in the task thread, where ${item.brain.name} sees it too.` });
    } catch (failure) {
      setStatus({ ok: false, text: `Not sent: ${String((failure as Error).message || failure)}` });
    } finally { setBusy(false); }
  };
  return <form className="needs-you-reply" onSubmit={event => void send(event)}>
    <input type="text" value={text} disabled={busy} placeholder={`Reply to ${item.worker.name}…`} aria-label={`Reply to ${item.worker.name} in the task thread`}
      onChange={event => setText(event.target.value)} />
    <button type="submit" className="btn" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send"}</button>
    {status && <p className={status.ok ? "needs-you-meta" : "inline-err"} role={status.ok ? "status" : "alert"}>{status.text}</p>}
  </form>;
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
  CardProps) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, disconnectedPresence, onResume);
  const [terminal, setTerminal] = useTerminalFor(actions);
  // Resume is the card's one primary action.
  const bar = sessionActionBar(actions, agent, { onTerminal: setTerminal, onOpenAgent })
    .map(action => action.id === "resume" ? { ...action, primary: true } : action);
  return <article className="needs-you-card tone-muted" aria-label={`Disconnected: ${agent.name}`} {...queued(item.id)}>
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
function StalledCard({ item, agents, projects, project, onResume, onOpenAgent }: { item: NeedsYouStalled } & CardProps) {
  const agent = agents.find(entry => entry.id === item.agent.id) ?? item.agent;
  const actions = useSessionActions(agent, agents, item.session, stalledPresence, onResume, { running: true });
  const { busy, where } = actions;
  const [terminal, setTerminal] = useTerminalFor(actions);
  // One line per click, and a pause after any that may have typed: the agent needs a moment to take the turn and call
  // wait. Both are kept by the session, so they hold however the view is ordered or filtered meanwhile.
  const [pausedUntil, setPausedUntil] = useStickyState(`${sessionKey(agent, item.session)}:wake-pause`, 0);
  const [waking, setWaking] = useStickyState(`${sessionKey(agent, item.session)}:waking`, false);
  const paused = useUntil(pausedUntil);
  const line = wakeUpLine(item.queued);
  /**
   * Supervision statistics count each click, when it was made and what it came to (docs/supervision.md); best effort, the
   * wake stands.
   */
  const record = (outcome: WakeUpOutcome, at: number) => { api.recordWakeUp(item.id, outcome, at).catch(() => undefined); };
  const wake = async () => {
    // The click's own time: the broker may take a while to answer, and the agent may listen again meanwhile.
    const clickedAt = Date.now();
    actions.setMessage(null);
    const hub = actions.current();
    const session = actions.expected, project = agent.project;
    if (!hub || !session || !project) {
      actions.setMessage(`The broker no longer lists ${item.session?.name ?? "the session"} as ${agent.name}'s: nothing was typed.`);
      return;
    }
    // Stop and Resume wait for it: a confirmation open meanwhile is withdrawn, and none runs while the line goes.
    await actions.exclusive(async () => {
      setWaking(true);
      try {
        const outcome = await hub.wake(session.name, { host: session.host, createdAt: session.createdAt },
          { project, agent: agent.name }, line);
        record(outcome, clickedAt);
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
        // No answer in time: the line may have been typed. Any other failure typed nothing.
        record(error.code === "no-answer" ? "unknown" : "refused", clickedAt);
        if (error.code === "no-answer") {
          setPausedUntil(Date.now() + WAKE_PAUSE_MS);
          actions.setMessage("No answer from Hivemind Server in time: Hivemind cannot tell whether the line was typed. " +
            "Open its terminal to check before waking it again.");
        } else if (error.code === "not-ready") actions.setMessage(`${capitalized(error.message)}.`);
        else actions.setMessage(`Could not wake ${agent.name}: ${reasonOf(failure)}. Open its terminal to see what it is doing.`);
      } finally { setWaking(false); }
    });
  };
  const bar: AgentAction[] = [
    { id: "wake", label: waking ? "Waking…" : paused ? "Woken" : "Wake up", primary: true, busy: busy || waking || paused,
      blocked: agent.role === "human" ? "Human is never woken" : actions.blocker,
      hint: paused ? `Give ${agent.name} a moment to call wait`
        : `Types “${line}” into ${agent.name}'s terminal and presses Return, only while it waits at its prompt`,
      onClick: () => void wake() },
    // Nothing else acts on the session while a wake runs: it holds the session's actions (actions.exclusive).
    ...sessionActionBar(actions, agent, { onTerminal: setTerminal, onOpenAgent }),
  ];
  const mail = `${item.queued} message${item.queued === 1 ? "" : "s"}`;
  return <article className="needs-you-card tone-warn" aria-label={`Not listening: ${agent.name}`} {...queued(item.id)}>
    <CardTop tone="warn" kind="Not listening" project={project}>for <Elapsed at={item.since} /></CardTop>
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

/**
 * An agent waiting at a prompt in its terminal (docs/needs-you.md#waiting-at-its-terminal): a permission, trust or update
 * question, or a menu, that its CLI shows and nobody answers. The card shows the prompt's words, as the agent's session
 * reported them (Claude Code's hook, through its MCP process: the session's own word) or as the broker read them on
 * screen. Open terminal, its one primary action, shows the session to answer it there; the agent's other actions are as
 * everywhere, and a stop (Resume, Stop session) runs only while the server still lists this wait on this session.
 * Nothing is ever typed from here: an answer to a prompt is Human's own.
 */
function PromptCard({ item, agents, projects, project, onResume, onOpenAgent }: { item: NeedsYouPrompt } & CardProps) {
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
  // The agent still runs in that session, at its prompt: Resume stops it first, never launching beside it.
  const actions = useSessionActions(agent, agents, item.session, promptPresence, onResume, { running: true, stillWaiting });
  const [terminal, setTerminal] = useTerminalFor(actions);
  const bar = sessionActionBar(actions, agent, { onTerminal: setTerminal, onOpenAgent })
    .map(action => action.id === "terminal" ? { ...action, primary: true, hint: "Answer the prompt there" } : action);
  const mail = `${item.queued} message${item.queued === 1 ? "" : "s"}`;
  return <article className="needs-you-card tone-warn" aria-label={`Waiting at its terminal: ${agent.name}`} {...queued(item.id)}>
    <CardTop tone="warn" kind="Waiting at its terminal" project={project}>for <Elapsed at={item.since} /></CardTop>
    <h3>{agent.name} is waiting at a prompt in its terminal</h3>
    <blockquote className="needs-you-prompt">{item.text}</blockquote>
    {item.queued > 0 && <p className="needs-you-needed">{mail} queued for {agent.name} meanwhile.</p>}
    <p className="needs-you-meta">{item.source === "hook" ? "Reported by its session, not read on its screen yet" : "Read on its screen"} ·
      {" "}{item.session ? `Session ${item.session.name}${actions.where}` : "No terminal session known"}</p>
    <AgentActionBar actions={bar} className="needs-you-actions" />
    <SessionActionConfirm actions={actions} agent={agent} />
    {actions.message && <p role="status" className="needs-you-meta">{actions.message}</p>}
    {terminal && <SessionsSheet agents={agents} projects={projects} project={agent.project ?? null} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
  </article>;
}

/** Why a launch has not joined, as the broker read it on its screen, in the card's words. */
function unjoinedWhy(item: NeedsYouUnjoined): string {
  switch (item.reason?.state) {
    case "login": return "Its terminal shows a login problem:";
    case "prompt": return "Its terminal shows a prompt:";
    case "exited": return "Its CLI exited: only a shell is left in its session.";
    default: return "Its session started, but nothing joined from it. Open its terminal to see why.";
  }
}

/**
 * A launch no agent has joined from (docs/needs-you.md#not-joined): its CLI stopped before it joined (not logged in, a
 * prompt, an exit), so its agent was never online and nothing else says so. The card names the exact session and when
 * it started, and why, when the broker read it on its screen. Open terminal, its one primary action, shows that session,
 * to see or fix it there, or end it from the Terminals sheet; Open agent opens the agent the launch was for, when it had
 * one (a new agent's had none). Nothing is typed from here.
 */
function UnjoinedCard({ item, agents, projects, group, project, onOpenAgent }: { item: NeedsYouUnjoined } & CardProps) {
  const terminals = useTerminalState();
  const agent = item.agent ? agents.find(entry => entry.id === item.agent!.id) ?? item.agent : null;
  const expected = { name: item.session.name, host: item.session.host?.id ?? null, createdAt: item.session.createdAt };
  const [terminal, setTerminal] = useTerminalFor({ terminals, expected, listedExact: listsExactly(terminals, item.session) });
  const who = agent?.name ?? "A new agent";
  const bar: AgentAction[] = [
    { id: "terminal", label: AGENT_ACTION_LABELS.terminal, primary: true, blocked: exactTerminalBlocker(terminals, item.session),
      hint: "See why it has not joined", onClick: () => setTerminal(item.session.name) },
    ...(agent ? [{ id: "open", label: AGENT_ACTION_LABELS.open, onClick: () => onOpenAgent(agent) }] : []),
  ];
  const reason = item.reason;
  return <article className="needs-you-card tone-warn" aria-label={`Not joined: ${who}`} {...queued(item.id)}>
    <CardTop tone="warn" kind="Not joined" project={project}>started <RelativeTime at={item.since} /></CardTop>
    <h3>{who} has not joined</h3>
    <p className="needs-you-needed">{unjoinedWhy(item)}</p>
    {reason && reason.state !== "exited" && <blockquote className="needs-you-prompt">{reason.text}</blockquote>}
    <p className="needs-you-meta">{reason ? "Read on its screen · " : ""}Session {item.session.name}
      {item.session.host ? ` on ${item.session.host.label}` : ""}</p>
    <AgentActionBar actions={bar} className="needs-you-actions" />
    {terminal && <SessionsSheet agents={agents} projects={projects} project={group.project.slug} initialSession={terminal}
      onClose={() => setTerminal(null)} />}
  </article>;
}

/**
 * A job that finished (done or cancelled), until Human sees it: what was accepted, each with a link to its task's
 * thread, where its result is, and what was cancelled. Open thread opens the job's thread (the Human request's, else
 * its last task's); once the app shows it, the finish is marked seen (useFinishedJobsSeen) and leaves the view, however
 * the thread was opened. (Closing a job went in #475.)
 */
function DoneCard({ item, onOpenThread }: { item: NeedsYouDone } & Pick<Props, "onOpenThread">) {
  const cancelled = item.job.state === "cancelled";
  const tone = cancelled ? "muted" : "ok";
  // Open thread is the card's one primary action: showing the thread marks the finish seen.
  const actions: AgentAction[] = [
    { id: "thread", label: "Open thread", primary: true, blocked: item.thread ? null : "Its thread is no longer there",
      onClick: () => { if (item.thread) onOpenThread(item.thread.channelId, item.thread.threadId); } },
  ];
  return <article className={`needs-you-card tone-${tone}`} aria-label={`Finished job: ${item.job.title}`}>
    <CardTop tone={tone} kind={cancelled ? "Cancelled" : "Done"} project={item.project.name}>finished <RelativeTime at={item.since} /></CardTop>
    <h3>Job {item.job.title} finished</h3>
    {item.accepted.length === 0 ? <p className="needs-you-needed">{doneOutcome(item)}</p>
      : <p className="needs-you-needed">{item.accepted.length} of {plural(item.total, "task")} accepted:{" "}
        {item.accepted.map((task, index) => <Fragment key={task.id}>{index > 0 && " · "}
          <button type="button" className="needs-you-link" title={task.summary ? `Result: ${task.summary}` : "Open its thread"}
            onClick={() => onOpenThread(task.channelId, task.id)}>{noticeText(task.objective, 80)}</button></Fragment>)}
        {item.cancelled > 0 && ` · ${item.cancelled} cancelled`}</p>}
    <p className="needs-you-meta">Opened by {item.brain.name}</p>
    <AgentActionBar actions={actions} className="needs-you-actions" />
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
  return <article className="needs-you-card needs-you-hosts tone-bad" aria-label="Hosts" {...queued("hosts")}>
    <CardTop tone="bad" kind={hosts.length === 1 ? "Host" : `${hosts.length} hosts`} />
    {/* Retry is the card's one primary action while it holds one host; beside others, each host's Retry is plain. */}
    <ul className="needs-you-host-list">{hosts.map(host => <HostRow key={host.id} item={host} terminals={terminals}
      primary={hosts.length === 1} />)}</ul>
    <p className="needs-you-meta">Hosts are set up in the Hivemind Server menu, under Hosts; its log has the details.</p>
    {terminals.native && <div className="needs-you-actions">
      <button type="button" className="btn" onClick={() => showHostsLog()}>Show host log</button>
    </div>}
  </article>;
}

/**
 * A host with a problem. Retry goes to this host only, through the terminal broker's authenticated connection: a
 * failed list is asked again over the connection it has, a host that cannot be reached reconnects. Its request and the
 * pause after it are kept by the host, so they hold however the view is ordered or filtered meanwhile.
 */
function HostRow({ item, terminals, primary }: { item: NeedsYouHost; terminals: TerminalState; primary: boolean }) {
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
      setError(`Could not ask Hivemind Server to retry: ${reasonOf(failure)}. ` +
        "Try again in a moment, or choose Reconnect for this host in the Hivemind Server menu, under Hosts.");
    } finally { setAsking(false); }
  };
  const canRetry = terminals.native && terminals.broker === "connected";
  return <li aria-label={`Host ${item.host.label}`}>
    <div className="needs-you-host-text">
      <strong>{item.host.label} {HOST_PROBLEM[item.problem.kind]}</strong>
      <span className="needs-you-meta"> · <RelativeTime at={item.since} /></span>
      <p className="needs-you-needed">{item.problem.message}</p>
    </div>
    {terminals.native && <button type="button" className={primary ? "btn btn-primary" : "btn"} disabled={!canRetry || asking || paused}
      title={canRetry ? undefined : "Retry needs Hivemind Server's terminal broker"} onClick={() => void retry()}>
      {asking ? "Asking…" : paused ? "Retrying…" : "Retry"}</button>}
    {error && <p className="err" role="alert">{error}</p>}
  </li>;
}

/**
 * The daily backups, while they fail (docs/needs-you.md#backup): what went wrong, the command's reason, what to do and
 * when the last backup was made. Hivemind Server runs the backups, so the fix is made there, and Try Backup Again in its
 * menu runs one at once; in Hivemind.app, Show backups folder opens the folder in Finder, as the menu's Show Backups in
 * Finder does. The card leaves once a backup succeeds.
 */
function BackupCard({ item }: { item: NeedsYouBackup }) {
  const terminals = useTerminalState();
  return <article className="needs-you-card tone-bad" aria-label="Backup" {...queued(item.id)}>
    <CardTop tone="bad" kind="Backup">failing for <Elapsed at={item.since} /></CardTop>
    <h3>{backupHeadline(item.problem)}</h3>
    {/* A folder in use is said in fixed words; any other reason is the command's own. */}
    {item.problem.kind !== "folder-in-use" && <p className="needs-you-needed">{item.problem.message}</p>}
    <p className="needs-you-needed">{backupRemedy(item.problem)}</p>
    <p className="needs-you-meta">{item.lastBackupAt === null ? "No backup has been made yet."
      : <>Last backup <RelativeTime at={item.lastBackupAt} /></>}</p>
    {terminals.native && <div className="needs-you-actions">
      <button type="button" className="btn" onClick={() => showBackupsFolder()}>Show backups folder</button>
    </div>}
  </article>;
}

/** How long the saved confirmation beside a threshold stays. */
const SAVED_MS = 4_000;

/**
 * When an agent that is not listening, and an open session whose agent left, come here. Each select saves at once and
 * shows the value the server took, which the view's next load may not have yet; "Saved." stands beside that value. One
 * save runs at a time: both selects wait for it, and a failure puts the value back as it was saved and says what to do.
 */
function Settings({ view, onSaved }: { view: NeedsYouView; onSaved: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<"stalled" | "disconnected" | null>(null);
  const [saving, setSaving] = useState(false);
  /** The settings as the server last said: from the view, or from a save that answered after it. */
  const [settings, setSettings] = useState<NeedsYouSettings>(view.settings);
  const { stalledAfterMs, disconnectedAfterMs } = view.settings;
  // A new load of the view (another window may have saved) is the latest word, unless a save is on its way; "Saved."
  // went with the value it replaces.
  useEffect(() => {
    if (saving || (settings.stalledAfterMs === stalledAfterMs && settings.disconnectedAfterMs === disconnectedAfterMs)) return;
    setSettings({ stalledAfterMs, disconnectedAfterMs }); setSaved(null);
  }, [stalledAfterMs, disconnectedAfterMs]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);
  const hours = Math.round(settings.disconnectedAfterMs / HOUR_MS);
  const minutes = Math.round(settings.stalledAfterMs / MINUTE_MS);
  const save = (which: "stalled" | "disconnected", input: Partial<NeedsYouSettings>) => {
    if (saving) return;
    const before = settings;
    setError(null); setSaved(null); setSaving(true);
    setSettings({ ...before, ...input });
    api.setNeedsYouSettings(input).then(result => {
      setSettings({ ...before, ...input, ...result.settings });
      setSaved(which); onSaved();
    }, failure => {
      setSettings(before);
      setError(`Could not save the setting: ${reasonOf(failure)}. Choose the value again to retry.`);
    }).finally(() => setSaving(false));
  };
  const done = (which: "stalled" | "disconnected") => saved === which && <span className="needs-you-saved" role="status">Saved.</span>;
  return <section className="needs-you-settings" aria-label="Needs you settings">
    <p><label>Show an agent that is not listening (mail queued, no wait in flight) here after{" "}
      <select value={minutes} disabled={saving} onChange={event => save("stalled", { stalledAfterMs: Number(event.target.value) * MINUTE_MS })}>
        {STALLED_AFTER_MINUTES.map(value => <option key={value} value={value}>{plural(value, "minute")}</option>)}
      </select>
    </label>{done("stalled")}</p>
    <p><label>Show a disconnected agent&apos;s session here after{" "}
      <select value={hours} disabled={saving} onChange={event => save("disconnected", { disconnectedAfterMs: Number(event.target.value) * HOUR_MS })}>
        {DISCONNECTED_AFTER_HOURS.map(value => <option key={value} value={value}>{plural(value, "hour")}</option>)}
      </select>
    </label>{done("disconnected")}</p>
    {!view.sessionsKnown && <p className="needs-you-meta">Open sessions are known once Hivemind Server reports its terminal broker&apos;s list.</p>}
    {error && <p className="err" role="alert">{error}</p>}
  </section>;
}
