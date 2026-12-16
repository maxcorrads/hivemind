import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskControlInput } from '../src/shared/task-control.ts';
import type { TaskOverview, TaskViewsPage } from '../src/shared/task-views.ts';
import type { AgentTrafficView, Agent, Channel, Project } from '../src/shared/types.ts';
import { agentRuntime } from './agent-runtime.ts';
import { api, ApiError } from './api.ts';
import { BackButton } from './MobileNav.tsx';
import { RelativeTime } from './RelativeTime.tsx';
import { SessionsSheet } from './SessionsSheet.tsx';
import { TaskChip, TaskStepper } from './TaskCard.tsx';
import { channelFilterOptions, controlBody, groupTaskViews, mergeTaskPages, refreshTaskPages, taskControls,
  workerTrafficLabel } from './task-views-model.ts';
import { useTerminalState } from './use-terminal.ts';

type Pending = { body: TaskControlInput; state: 'sending' | 'unknown'; message: string | null; checked: boolean };
type Props = {
  project: string | null;
  /** The channel filter of a project's tasks; null for All channels. */
  channel?: string | null;
  /** The project's channels, offered by the channel filter. */
  channels?: Channel[];
  /** Marked as archived in the filter. */
  archivedChannelIds?: string[];
  onChannel?: (channel: string | null) => void;
  projects: Project[];
  agents: Agent[];
  traffic: Record<string, AgentTrafficView>;
  tick: number;
  onProject: (slug: string) => void;
  onBack: () => void;
  onAll: () => void;
  onOpenThread: (item: TaskOverview) => void;
  onMessageBrain: (item: TaskOverview) => void;
  onOpenWorker?: (item: TaskOverview) => void;
};

/**
 * Cross-channel task list, filtered to one channel on request. Every card is server-projected, including historical
 * agent/template labels.
 */
export function TaskViews({ project, channel = null, channels = [], archivedChannelIds, onChannel, projects, agents, traffic, tick, onProject,
  onBack, onAll, onOpenThread, onMessageBrain, onOpenWorker }: Props) {
  // A channel filters a project's tasks only.
  const filter = project ? channel : null;
  const scopeKey = JSON.stringify([project, filter]);
  const [page, setPage] = useState<TaskViewsPage | null>(null);
  const [pageScope, setPageScope] = useState<string>(scopeKey);
  const [loading, setLoading] = useState(true);
  const [olderLoading, setOlderLoading] = useState(false);
  const [error, setError] = useState<{ scope: number; message: string } | null>(null);
  const [pending, setPending] = useState<Record<string, Pending>>({});
  const generation = useRef(0);
  const scopeVersion = useRef(0);
  const lastScope = useRef(scopeKey);
  if (lastScope.current !== scopeKey) { lastScope.current = scopeKey; scopeVersion.current++; }
  const terminals = useTerminalState();
  const [terminalSession, setTerminalSession] = useState<string | null>(null);
  const projectName = projects.find(item => item.slug === project)?.name ?? project;
  const channelOptions = channelFilterOptions(channels, archivedChannelIds);
  const channelLabel = channelOptions.find(option => option.id === filter)?.label ?? filter;

  /** Loads the first page, or with `cursor` the next one; with `keep`, a refresh keeps the older pages loaded. */
  const load = useCallback(async (cursor: string | null = null, keep = false) => {
    const scope = scopeVersion.current;
    const ticket = ++generation.current;
    if (cursor) setOlderLoading(true); else setLoading(true);
    try {
      const result = await api.tasks(project, cursor, filter);
      if (ticket !== generation.current || scope !== scopeVersion.current) return;
      setPageScope(scopeKey);
      setPage(previous => !previous ? result : cursor ? mergeTaskPages(previous, result) : keep ? refreshTaskPages(previous, result) : result);
      setError(null);
    } catch (failure) {
      if (ticket === generation.current && scope === scopeVersion.current)
        setError({ scope, message: String((failure as Error).message || failure) });
    } finally {
      if (ticket === generation.current && scope === scopeVersion.current) { setLoading(false); setOlderLoading(false); }
    }
  }, [project, filter, scopeKey]);

  // A new scope starts over. A background refresh of the same one (`tick`: a task, job or agent changed) keeps the cards
  // shown, and what they hold, such as a cancellation reason being typed, and the older pages loaded.
  const loadedScope = useRef<string | null>(null);
  useEffect(() => {
    const same = loadedScope.current === scopeKey;
    loadedScope.current = scopeKey;
    if (!same) setPage(null);
    void load(null, same);
    return () => { generation.current++; };
  }, [load, tick]);

  const refreshItem = useCallback(async (id: string) => {
    const scope = scopeVersion.current;
    const { item } = await api.task(id);
    if (scope === scopeVersion.current)
      setPage(current => current ? { ...current, items: current.items.map(old => old.task.id === id ? item : old) } : current);
    return item;
  }, []);

  const submit = async (id: string, body: TaskControlInput) => {
    const scope = scopeVersion.current;
    setPending(current => ({ ...current, [id]: { body, state: 'sending', message: null, checked: false } }));
    try {
      const result = await api.controlTask(id, body);
      if (scope === scopeVersion.current) setPage(current => current ? { ...current, items: current.items.map(item => item.task.id === id
        ? { ...item, task: result.task, controls: { retryClose: false, resume: false } } : item) } : current);
      setPending(current => { const next = { ...current }; delete next[id]; return next; });
      if (scope === scopeVersion.current) void load(null, true);
    } catch (failure) {
      const message = String((failure as Error).message || failure);
      // Network loss or a server error may have happened after commit. Reuse the exact body on an explicit retry.
      const unknown = () => setPending(current => ({ ...current, [id]: { body, state: 'unknown', message, checked: false } }));
      if (scope !== scopeVersion.current) { unknown(); return; }
      let changed = false;
      try { changed = (await refreshItem(id)).task.revision !== body.expectedRevision; } catch { /* keep unknown outcome */ }
      // The scope changed while the task was checked (another project or channel): its card waits for Check status.
      if (scope !== scopeVersion.current) { unknown(); return; }
      if (changed || failure instanceof ApiError && failure.status < 500) {
        setPending(current => { const next = { ...current }; delete next[id]; return next; });
        setError({ scope, message: changed ? 'Task changed. Review its current state before another action.' : message });
      } else unknown();
    }
  };

  const checkUnknown = async (id: string, entry: Pending) => {
    const scope = scopeVersion.current;
    try {
      const item = await refreshItem(id);
      if (scope !== scopeVersion.current) return;
      if (item.task.revision !== entry.body.expectedRevision) {
        setPending(current => { const next = { ...current }; delete next[id]; return next; });
        setError({ scope, message: 'Task changed. Review its current state before another action.' });
      } else setPending(current => ({ ...current, [id]: { ...entry, checked: true,
        message: 'No change recorded. Retry will reuse this request ID.' } }));
    } catch (failure) {
      if (scope !== scopeVersion.current) return;
      setPending(current => ({ ...current, [id]: { ...entry, checked: false,
        message: `Could not check the task: ${String((failure as Error).message || failure)}` } }));
    }
  };

  const act = (item: TaskOverview, action: TaskControlInput['action']) =>
    void submit(item.task.id, controlBody(item.task, action, crypto.randomUUID()));
  const visiblePage = pageScope === scopeKey ? page : null;
  const visibleError = error?.scope === scopeVersion.current ? error.message : null;
  const groups = visiblePage ? groupTaskViews(visiblePage) : [];
  return <>
    <header className="desk-h task-view-head">
      {project && <BackButton label="Back to project" onBack={onBack} />}
      <div><h1>{project ? `Tasks · ${projectName}` : 'All tasks'}</h1>
        <p>{filter ? `Jobs and work in ${channelLabel}.` : `Jobs and work across ${project ? 'this project' : 'all projects'}.`}</p></div>
      <button type="button" className="btn" disabled={loading} onClick={() => void load()}>Refresh</button>
    </header>
    <div className="stream task-view-stream">
      <nav className="task-scope" aria-label="Task scope">
        {project ? <>
          <button type="button" className="btn" onClick={onAll}>All tasks</button>
          {onChannel && <label className="task-channel-filter">Channel
            <select value={filter ?? ''} onChange={event => onChannel(event.target.value || null)}>
              <option value="">All channels</option>
              {channelOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </label>}
        </> : projects.map(item => <button type="button" className="btn" key={item.id} onClick={() => onProject(item.slug)}>{item.name}</button>)}
      </nav>
      {visibleError && <p className="err" role="alert">{visibleError} <button type="button" onClick={() => void load()}>Refresh</button></p>}
      {/* A scope whose load failed shows its error, not a loading line that never ends. */}
      {(loading || (pageScope !== scopeKey && !visibleError)) && !visiblePage && <p role="status" className="empty">Loading tasks…</p>}
      {!loading && !visiblePage && visibleError && <p className="empty">Tasks could not be loaded. Refresh to try again.</p>}
      {!loading && visiblePage && groups.length === 0 && <p className="empty">
        {filter ? 'No tasks in this channel yet.' : 'No tasks or active jobs in this scope.'}</p>}
      {groups.map(group => <section className="task-view-group" key={group.job?.id ?? 'ungrouped'}
        aria-label={group.job?.title ?? 'Tasks without a job'}>
        <header className="task-view-group-head">
          <div><h2>{group.job?.title ?? 'Tasks without a job'}</h2>
            {group.job && <p>{group.items[0]?.task.assignerName ?? agents.find(agent => agent.id === group.job!.brainId)?.name ?? 'Brain'} · {group.job.state} ·
              {' '}{group.job.counts.completed}/{group.job.counts.total} complete · {group.job.counts.active} active</p>}</div>
        </header>
        {group.items.length === 0 && <p className="empty">No tasks in this job yet.</p>}
        {group.items.map(item => <TaskOverviewCard key={item.task.id} item={item} project={project}
          traffic={item.traffic ?? traffic[item.worker.id]} runtime={agentRuntime(agents.find(agent => agent.id === item.worker.id) ?? item.worker,
            { agents }, terminals)} pending={pending[item.task.id]} actionDisabled={loading || Boolean(visibleError)}
          onAct={action => act(item, action)}
          onCheck={() => void checkUnknown(item.task.id, pending[item.task.id]!)}
          onRetry={() => void submit(item.task.id, pending[item.task.id]!.body)}
          onOpenThread={() => onOpenThread(item)} onMessageBrain={() => onMessageBrain(item)}
          onOpenWorker={onOpenWorker ? () => onOpenWorker(item) : undefined}
          onTerminal={name => setTerminalSession(name)} />)}
      </section>)}
      {visiblePage?.hasMore && <button type="button" className="btn task-more" disabled={olderLoading || !visiblePage.nextCursor}
        onClick={() => void load(visiblePage.nextCursor)}>{olderLoading ? 'Loading…' : 'Load older tasks'}</button>}
    </div>
    {terminalSession && <SessionsSheet agents={agents} projects={projects} project={project}
      initialSession={terminalSession} onClose={() => setTerminalSession(null)} />}
  </>;
}

function TaskOverviewCard({ item, project, traffic, runtime, pending, actionDisabled, onAct, onCheck, onRetry, onOpenThread,
  onMessageBrain, onOpenWorker, onTerminal }: {
  item: TaskOverview; project: string | null; traffic: AgentTrafficView | undefined;
  runtime: ReturnType<typeof agentRuntime>; pending?: Pending;
  actionDisabled: boolean;
  onAct: (action: TaskControlInput['action']) => void; onCheck: () => void; onRetry: () => void;
  onOpenThread: () => void; onMessageBrain: () => void; onTerminal: (name: string) => void;
  onOpenWorker?: () => void;
}) {
  const { task, brain, template } = item;
  const controls = taskControls(item);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const busy = Boolean(pending) || actionDisabled;
  return <article className="task-view-card" aria-label={`Task ${task.id}`}>
    <div className="task-view-card-top"><TaskChip state={task.state} />
      <span>Updated <RelativeTime at={task.updatedAt} /></span></div>
    <h3>{task.contract.objective}</h3>
    <p className="task-view-meta">{!project && <>{item.project} · </>}{task.workerName} · {template?.label ?? 'No template'} · Brain {task.assignerName}</p>
    <TaskStepper state={task.state} />
    {task.checkpoint && <div className="task-view-checkpoint">
      <strong>Latest checkpoint · <RelativeTime at={task.checkpoint.savedAt} /></strong>
      <p>Completed: {task.checkpoint.data.completedSteps.join('; ') || 'none reported'}</p>
      <p>Open questions: {task.checkpoint.data.unresolvedQuestions.join('; ') || 'none reported'}</p>
      <p>Next action: {task.checkpoint.data.nextAction}</p>
      <small>Worker report; later unsaved work may exist.</small>
    </div>}
    {task.pause && <p className="task-view-pause" role="status">{task.pause.mode === 'hard' ? 'Hard' : 'Soft'} pause ·
      {' '}{item.controls.retryClose ? 'worker session close failed; retry needed' :
        task.pause.closedAt ? 'worker session closed' : task.pause.stopRequestedAt ? 'waiting for worker session to close' :
        task.pause.graceUntil ? <>grace ends <RelativeTime at={task.pause.graceUntil} /></> : 'worker asked to stop'}
      {task.pause.resumeRequestId ? ' · resume requested' : ''}</p>}
    <p className="task-view-traffic" title={traffic ? `Counter started ${new Date(traffic.since).toLocaleString()}` : undefined}>
      {task.workerName} · {workerTrafficLabel(traffic)} <small>(agent-wide, not task-specific)</small>
    </p>
    {runtime.sessionName && (runtime.sessionState === 'running' || runtime.sessionState === 'reconnecting') && <p className="task-view-terminal">
      Terminal · {runtime.sessionState} · <button type="button" onClick={() => onTerminal(runtime.sessionName!)}>Open {runtime.sessionName}</button>
    </p>}
    <div className="task-view-actions">
      <button type="button" className="btn" onClick={onOpenThread}>Open thread</button>
      {onOpenWorker && <button type="button" className="btn" onClick={onOpenWorker}>View worker</button>}
      <button type="button" className="btn" disabled={brain.removedAt !== undefined || brain.archivedAt !== undefined}
        title={brain.removedAt !== undefined || brain.archivedAt !== undefined ? 'This brain is no longer available for direct messages' : undefined}
        onClick={onMessageBrain}>Ask {brain.name}</button>
      {controls.pauseSoft && <button type="button" className="btn" disabled={busy} onClick={() => onAct({ type: 'pause', mode: 'soft' })}>Pause soft</button>}
      {controls.pauseHard && <button type="button" className="btn" disabled={busy} onClick={() => onAct({ type: 'pause', mode: 'hard' })}>Pause hard</button>}
      {controls.retryClose && <button type="button" className="btn" disabled={busy} onClick={() => onAct({ type: 'pause', mode: 'hard' })}>Retry close</button>}
      {controls.resume && <button type="button" className="btn" disabled={busy} onClick={() => onAct({ type: 'resume' })}>Resume</button>}
      {controls.cancel && <button type="button" className="btn btn-danger" disabled={busy} aria-expanded={cancelOpen}
        onClick={() => setCancelOpen(value => !value)}>Cancel task</button>}
    </div>
    {cancelOpen && controls.cancel && <form className="task-view-cancel" onSubmit={event => {
      event.preventDefault();
      if (!cancelReason.trim()) return;
      onAct({ type: 'cancel', reason: cancelReason.trim() });
      setCancelOpen(false);
    }}>
      <label>Reason for cancellation <textarea required maxLength={700} value={cancelReason}
        onChange={event => setCancelReason(event.target.value)} /></label>
      <button type="submit" className="btn btn-danger" disabled={busy || !cancelReason.trim()}>Confirm cancellation</button>
    </form>}
    {pending?.state === 'sending' && <p role="status">Sending task control…</p>}
    {pending?.state === 'unknown' && <div className="task-view-unknown" role="alert">
      <p>Outcome unknown: {pending.message}. Check the task before retrying.</p>
      <button type="button" className="btn" onClick={onCheck}>Check status</button>
      <button type="button" className="btn" disabled={!pending.checked} onClick={onRetry}>Retry same request</button>
    </div>}
  </article>;
}
