import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { Agent, Project } from '../src/shared/types.ts';
import type { AgentOverview, AgentRemoveImpact, AgentLifecycleEvent } from '../src/shared/agent-management.ts';
import { agentLabel } from '../src/shared/types.ts';
import { conversationSize, useAgentConversation, type AgentConversation } from './agent-conversation.ts';
import { AgentActionBar, type AgentAction } from './AgentActions.tsx';
import { agentRuntime, expectedSession, sameSession, verifiedStopEntry, type ExpectedSession } from './agent-runtime.ts';
import { api, ApiError } from './api.ts';
import { reasonOf } from './error-text.ts';
import { Modal } from './Modal.tsx';
import { Elapsed, RelativeTime } from './RelativeTime.tsx';
import { panelPresence, SessionActionConfirm, sessionActionBar, useSessionActions, useTerminalFor, type ActionSession } from './session-actions.tsx';
import { SessionsSheet } from './SessionsSheet.tsx';
import { TaskChip } from './TaskCard.tsx';
import { trackUi, useSeenUsage } from './ui-usage.ts';
import { workerTrafficLabel } from './task-views-model.ts';
import { terminalHub, useTerminalState, type TerminalHub } from './use-terminal.ts';
import { hostLabel, useHosts } from './use-host-labels.ts';
import { seniorityLabel } from './labels.ts';

type IdentityDraft = { focus: string; seniority: 'junior' | 'mid' | 'senior' | '' };

/** Stands in for the agent while its overview loads: nothing can be done to it. */
const NO_AGENT: Agent = { id: '', name: '', role: 'worker', online: false, lastSeenAt: 0, createdAt: 0, removedAt: 0 } as Agent;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function identityDraft(agent: Agent): IdentityDraft {
  return { focus: agent.focus ?? '', seniority: agent.seniority ?? '' };
}

/**
 * A removal confirmed with a Stop never goes on without that Stop: when the session changed (ended, or another took its
 * name) while Human was asked, the removal is withdrawn (#481).
 */
const REMOVAL_WITHDRAWN = 'The session this removal would stop changed, so the removal is withdrawn and nothing was removed. ' +
  'Review it again.';

/** `expected` is not the session confirmed any more (checked by the panel, before anything is logged or killed). */
const replaced = (expected: ExpectedSession) =>
  new Error(`${expected.name} is no longer the session you confirmed: it ended, or another session took its name. Nothing was stopped.`);

/** One line of the overview's grid: a key, and its value beside it. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

/**
 * The agent's CLI conversation (docs/terminal-broker.md#conversation-size): "46.1 MB · last written 5m ago · codex ·
 * This Mac", then its id, secondary and copyable. The size is information only: nothing warns or acts on it. The apps
 * read it through the terminal broker, so a browser shows no such line. `host` is the label of the remote host that
 * has the conversation, null on this Mac.
 */
function ConversationFact({ conversation, host }: { conversation: AgentConversation; host: string | null }) {
  const [copied, setCopied] = useState<string | null>(null);
  if (conversation.state === 'hidden') return null;
  if (conversation.state === 'looking') return <Fact label="Conversation">Looking…</Fact>;
  if (conversation.state === 'unknown') return <Fact label="Conversation">Unknown{conversation.reason ? ` · ${conversation.reason}` : ''}</Fact>;
  const { id, size, software, at } = conversation.conversation;
  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    void clipboard?.writeText(id).then(() => setCopied(id), () => undefined);
  };
  return <Fact label="Conversation">
    <span className="fact-main">{size === undefined ? 'Size unknown' : conversationSize(size)} · last written <RelativeTime at={at} /> ·
      {' '}<span className="nobreak">{software}</span> · {host ?? 'This Mac'}</span>
    <span className="fact-secondary"><span className="sr-only">ID </span><code>{id}</code>
      <button type="button" className="text-btn" aria-label="Copy conversation ID" onClick={copy}>{copied === id ? 'Copied' : 'Copy'}</button></span>
  </Fact>;
}

export function AgentPanel({ agentId, agents, projects, tick, onClose, onMessage, onResume, onOpenTask, onOpenThread, onChanged }: {
  agentId: string; agents: Agent[]; projects: Project[]; tick: number; onClose: () => void; onMessage: (agent: Agent) => void;
  /** Opens Launch agent to resume `agent`: on `host` where its session ran (null for this Mac), or where it last ran. */
  onResume: (agent: Agent, host?: string | null) => void; onOpenTask: (item: NonNullable<AgentOverview['currentTask']>) => void;
  onOpenThread: (item: NonNullable<AgentOverview['currentTask']>) => void;
  onChanged: () => Promise<unknown>;
}) {
  const [overview, setOverview] = useState<AgentOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [identity, setIdentity] = useState<IdentityDraft | null>(null);
  const [identityConflict, setIdentityConflict] = useState(false);
  const identityBase = useRef<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [impact, setImpact] = useState<AgentRemoveImpact | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  /** The exact session Human chose to stop with the removal; null when not chosen. */
  const [stopOnRemove, setStopOnRemove] = useState<ExpectedSession | null>(null);
  /** Why the last removal did not complete, beside Remove agent. */
  const [removeError, setRemoveError] = useState<string | null>(null);
  /** The agent was removed, but the view did not refresh after it: what to say, with Refresh. */
  const [removedNote, setRemovedNote] = useState<string | null>(null);
  const [stopResult, setStopResult] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState<AgentLifecycleEvent[]>([]);
  const [olderBefore, setOlderBefore] = useState<number | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const terminals = useTerminalState();
  const generation = useRef(0);
  const lifecycleSeen = useSeenUsage('screen.agent.lifecycle');

  const load = useCallback(async (resetDraft = false) => {
    const ticket = ++generation.current;
    setLoading(true);
    try {
      const result = await api.agentOverview(agentId);
      if (ticket !== generation.current) return;
      setOverview(result);
      setLifecycle(result.lifecycle);
      setOlderBefore(result.lifecycle.at(-1)?.seq ?? null);
      if (resetDraft) {
        setIdentity(identityDraft(result.agent)); identityBase.current = result.identityRevision; setIdentityConflict(false);
      } else {
        setIdentity(value => value ?? identityDraft(result.agent));
        if (identityBase.current !== null && identityBase.current !== result.identityRevision) setIdentityConflict(true);
      }
      setError(null);
    } catch (failure) {
      if (ticket === generation.current) setError(`Could not load this agent: ${reasonOf(failure)}. Check that Hivemind Server is running.`);
    }
    finally { if (ticket === generation.current) setLoading(false); }
  }, [agentId]);
  useEffect(() => { void load(true); return () => { generation.current++; }; }, [load]);
  // Realtime events refresh observations, but never replace an in-progress edit.
  useEffect(() => { if (tick) void load(); }, [tick, load]);

  const agent = overview?.agent;
  const active = agent && agent.removedAt === undefined && agent.archivedAt === undefined;
  const fixed = overview?.profile.type === 'fixed';
  const task = overview?.profile.type === 'task_bound' ? overview.profile : null;
  const runtime = agent ? agentRuntime(agent, { agents }, terminals, overview?.work ?? undefined) : null;
  const stopEntry = agent ? verifiedStopEntry(agent, agents, terminals) : null;
  const stopSession = stopEntry?.name ?? null;
  // Only a creation time tmux listed names the session exactly: one just started on a host waits for its list.
  const stopTarget = stopEntry?.provisional ? null : expectedSession(stopEntry);
  // The agent and roster of the latest render, for the checks right before a kill (as Needs you's).
  const latest = useRef({ agent, agents });
  latest.current = { agent, agents };
  /** The agent's verified session on the broker's latest list, as the latest render knows the agent; null when none. */
  const currentTarget = (hub: TerminalHub) => {
    const now = latest.current;
    const entry = now.agent ? verifiedStopEntry(now.agent, now.agents, hub.state) : null;
    return entry?.provisional ? null : expectedSession(entry);
  };
  // The session's host when it runs on one (docs/remote-hosts.md#sessions-and-terminals); Stop ends it there.
  const sessionName = stopSession ?? runtime?.sessionName ?? null;
  const sessionHostId = stopEntry ? stopEntry.host
    : (terminals.sessions ?? terminals.lastKnownSessions)?.find(item => item.name === sessionName)?.host;
  // The agent's CLI conversation and its size, read where it lives (docs/terminal-broker.md#conversation-size).
  const conversation = useAgentConversation(active && agent && agent.role !== 'human' ? agent : null, agents,
    projects.find(item => item.id === agent?.projectId)?.worktree ?? null, terminals);
  const found = conversation.state === 'found' ? conversation.conversation : null;
  const hosts = useHosts(Boolean(sessionHostId ?? found?.host));
  const sessionHost = hostLabel(hosts, sessionHostId);
  const conversationHost = hostLabel(hosts, found?.host);
  // The agent's session as the broker lists it now, with its host and creation time: the shared agent actions act on
  // that exact session, so one replaced under the same name withdraws a confirmation (docs/needs-you.md#agent-actions).
  const listed = sessionName ? (terminals.sessions ?? []).filter(item => item.name === sessionName && item.alive) : [];
  const live = listed.length === 1 ? listed[0]! : null;
  const actionSession: ActionSession | null = sessionName ? { name: sessionName,
    host: live?.host ? { id: live.host, label: sessionHost ?? 'a remote host' } : null, createdAt: live?.createdAt ?? null } : null;
  // Resume on the host of the session it stops; with none running, Launch agent resumes it where it last ran.
  const actions = useSessionActions(agent ?? NO_AGENT, agents, actionSession, panelPresence,
    (target, host) => onResume(target, live ? host : undefined), { onStopped: () => {
      // The session stopped here was the one ticked to stop with the removal: that choice is fulfilled, not withdrawn.
      setStopOnRemove(null);
      void load();
    } });
  const [terminalSession, setTerminalSession] = useTerminalFor(actions);
  /**
   * The verified session the removal may stop: the one the broker lists for the agent, exactly, and the only live one of
   * its name. None while it is provisional (#481): just started on a host, its creation time is only an estimate.
   */
  const removable: ExpectedSession | null = stopTarget && live && sameSession(expectedSession(live), stopTarget) ? stopTarget : null;

  const saveIdentity = async (event: FormEvent) => {
    event.preventDefault();
    if (!agent || !identity || !overview || identityConflict) return;
    const body: { expectedRevision: number; focus?: string | null; seniority?: 'junior' | 'mid' | 'senior' } =
      { expectedRevision: identityBase.current ?? overview.identityRevision };
    if (identity.focus.trim() !== (agent.focus ?? '')) body.focus = identity.focus.trim() || null;
    if (identity.seniority && identity.seniority !== agent.seniority) body.seniority = identity.seniority;
    if (Object.keys(body).length === 1) return;
    setBusy('identity'); setActionError(null);
    try {
      await api.editAgentIdentity(agentId, body);
      await onChanged(); await load(true);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        setIdentityConflict(true); await load();
        setActionError('Identity changed elsewhere. Review the current values, then reload the form before editing again.');
      } else setActionError(String((failure as Error).message || failure));
    } finally { setBusy(null); }
  };
  const requestImpact = async () => {
    setImpactLoading(true); setActionError(null); setRemoveError(null);
    try { setImpact(await api.agentRemoveImpact(agentId)); }
    catch (failure) { setActionError(String((failure as Error).message || failure)); }
    finally { setImpactLoading(false); }
  };
  /**
   * Stops exactly `expected`, the session chosen with the removal, while it is still the agent's verified session on the
   * broker's latest list: checked before anything is logged, and again right before the kill, after that wait. The
   * broker checks it once more itself, and kills it only while it is still that session (#481).
   */
  const observeStop = async (hub: TerminalHub, expected: ExpectedSession) => {
    const logErrors: string[] = [];
    const session = expected;
    if (!sameSession(expected, currentTarget(hub))) throw replaced(expected);
    try { await api.agentRuntimeEvent(agentId, 'stop_requested', session.name); }
    catch { logErrors.push('Could not record the stop request in the lifecycle log.'); }
    if (!sameSession(expected, currentTarget(hub))) throw replaced(expected);
    await hub.kill(expected);
    try { await api.agentRuntimeEvent(agentId, 'stop_observed', session.name); }
    catch { logErrors.push('Session closed, but the lifecycle log could not record the observation.'); }
    setStopResult(`Session ${session.name} closed by the native broker.${logErrors.length ? ` ${logErrors.join(' ')}` : ''}`);
  };
  /** After the agent was removed: the views again, then the panel closes. A refresh that fails removes nothing twice. */
  const refreshAfterRemoval = async (name: string) => {
    setBusy('refresh'); setRemovedNote(null);
    try { await onChanged(); onClose(); }
    catch (failure) { setRemovedNote(`${name} was removed, but the view could not refresh: ${reasonOf(failure)}.`); }
    finally { setBusy(null); }
  };
  // The session chosen with the removal changed (ended, or replaced under the same name) while Human was asked: the
  // removal never goes on without its Stop, so it is withdrawn (#481). A removal under way settles its own.
  useEffect(() => {
    if (busy || actions.busy || !stopOnRemove || sameSession(stopOnRemove, removable)) return;
    setStopOnRemove(null); setImpact(null);
    setRemoveError(REMOVAL_WITHDRAWN);
  }, [busy, actions.busy, stopOnRemove, removable?.name, removable?.host, removable?.createdAt]);
  const remove = async () => {
    if (!impact || busy) return;
    const stopFirst = stopOnRemove;
    setBusy('remove'); setActionError(null); setRemoveError(null); setStopResult(null);
    let stopped = false;
    try {
      if (stopFirst) {
        const hub = terminalHub();
        if (!hub) throw new Error('Native terminal broker is unavailable.');
        await observeStop(hub, stopFirst);
        stopped = true;
        setStopOnRemove(null);
        // A session of the agent that started while the old one was stopped would outlive a removal confirmed with a Stop.
        const now = latest.current;
        if ((now.agent && verifiedStopEntry(now.agent, now.agents, hub.state)) ||
            hub.state.sessions?.some(item => item.alive && item.name === stopFirst.name && (item.host ?? null) === stopFirst.host))
          throw new Error(`${stopFirst.name} was stopped, but another session of the agent started meanwhile. Nothing was removed: review the removal again`);
      }
      await api.removeAgentWithImpact(agentId, impact.impactToken);
    } catch (failure) {
      // Not removed. When its Stop did not happen and the session is not the one confirmed any more, the removal no
      // longer stands (#481). Otherwise impact can change while Stop runs: another confirmation only on a fresh one.
      const hub = terminalHub();
      let fresh: AgentRemoveImpact | null = null;
      if (stopFirst && !stopped && !(hub && sameSession(stopFirst, currentTarget(hub)))) setStopOnRemove(null);
      else try { fresh = await api.agentRemoveImpact(agentId); } catch { /* no impact to confirm */ }
      setImpact(fresh);
      setRemoveError(`Removal did not complete: ${reasonOf(failure)}. ${fresh ? 'Review the impact below, then confirm again.'
        : 'Review the removal impact again before removing.'}`);
      setBusy(null);
      return;
    }
    setImpact(null);
    void load();
    await refreshAfterRemoval(impact.name);
  };
  const loadOlder = async () => {
    if (olderBefore === null || olderBusy) return;
    trackUi('action.agent.lifecycle.load-older');
    setOlderBusy(true);
    try { const page = await api.agentLifecycle(agentId, olderBefore);
      setLifecycle(current => [...current, ...page.items.filter(item => !current.some(old => old.seq === item.seq))]);
      setOlderBefore(page.hasMore ? page.nextBefore : null);
    } catch (failure) { setActionError(String((failure as Error).message || failure)); }
    finally { setOlderBusy(false); }
  };

  /**
   * The agent actions every view shares (docs/needs-you.md#agent-actions), by the same rules and through the same
   * confirmation and stop as Needs you's cards (session-actions.tsx), with the panel's own Message and no Open agent:
   * each that is off says why under the buttons. A task-bound worker resumes the same way: it rejoins by name,
   * with launch settings chosen afresh; its session ends when it is removed, below.
   */
  const panelActions = (agent: Agent): AgentAction[] => {
    const [terminal, resume, stop] = sessionActionBar(actions, agent, { onTerminal: setTerminalSession });
    return [
      { id: 'message', label: 'Message', blocked: active ? null : actions.terminalBlocker, onClick: () => onMessage(agent) },
      terminal!, resume!,
      { ...stop!, busy: stop!.busy || Boolean(busy) },
    ];
  };

  return <Modal usage="screen.agent" onClose={() => { if (!busy) onClose(); }}>
    <section className="sheet sheet-wide agent-panel" role="dialog" aria-modal="true" aria-label={agent ? `Agent ${agent.name}` : 'Agent panel'}>
      <header className="sheet-head"><div><h2>{agent ? agentLabel(agent) : 'Agent'}</h2>
        <p>{agent?.project ?? 'No project'} · {agent?.role ?? 'Loading'}{agent?.seniority ? ` · ${seniorityLabel(agent.seniority)}` : ''}</p></div>
        <button type="button" className="icon-btn" aria-label="Close dialog" onClick={onClose} disabled={Boolean(busy)}><X size={16} /></button></header>
      <div className="sheet-body">
        {loading && !overview && <p role="status">Loading agent…</p>}
        {error && <p className="err with-actions" role="alert"><span>{error}</span>
          <button type="button" className="text-btn" onClick={() => void load()}>Retry</button></p>}
        {actionError && <p className="err" role="alert">{actionError}</p>}
        {stopResult && <p role="status">{stopResult}</p>}
        {overview && agent && <>
          <section aria-label="Agent status" className="agent-panel-section">
            <h3>Overview</h3>
            <dl className="agent-panel-facts">
              <Fact label="Status">{fixed ? 'Fixed agent' : 'Task-bound worker'} · {runtime?.statusLine ?? 'Status unknown'}
                {agent.activity?.hint ? ` · ${agent.activity.hint}` : ''}</Fact>
              {agent.activity && <Fact label="Activity">{capitalize(agent.activity.state)} for <Elapsed at={agent.activity.since} /></Fact>}
              <Fact label="Session">{stopSession ? 'Running' : capitalize(runtime?.sessionState ?? 'unknown')}
                {sessionName ? <> · <span className="nobreak">{sessionName}</span></> : ''}{sessionHost ? ` on ${sessionHost}` : ''}</Fact>
              <ConversationFact conversation={conversation} host={conversationHost} />
              {fixed ? <Fact label="Software and model">Unknown. Choose launch settings when you resume this agent.</Fact> : <>
                <Fact label="Template">{task?.label ?? task?.templateId ?? 'Unknown'}
                  <span className="fact-secondary">{task?.configurationSource === 'current_template'
                    ? 'Current template settings: the running process may differ' : 'Template settings unavailable'}</span></Fact>
                <Fact label="Software"><span className="nobreak">{task?.software ?? 'unknown'}</span></Fact>
                <Fact label="Model"><span className="nobreak">{task?.model ?? 'unknown'}</span></Fact>
                <Fact label="Effort">{task?.effort ?? 'unknown'}</Fact>
              </>}
              <Fact label="Inbox">{overview.inbox.queued.exact ? overview.inbox.queued.atLeast : `at least ${overview.inbox.queued.atLeast}`} queued ·
                {' '}{overview.inbox.awaitingReceipt} awaiting receipt · {overview.inbox.acknowledgedMessages} acknowledged</Fact>
              <Fact label="Traffic">{workerTrafficLabel(overview.traffic ?? undefined)}</Fact>
              {overview.work && <Fact label="Work">{overview.work.assigned} assigned · {overview.work.delegated} delegated · {overview.work.toReview} to review</Fact>}
            </dl>
            {overview.currentTask && <div className="agent-panel-task"><TaskChip state={overview.currentTask.task.state} />
              <strong>{overview.currentTask.task.contract.objective}</strong>
              {overview.currentTask.task.checkpoint && <div><p>Checkpoint saved <RelativeTime at={overview.currentTask.task.checkpoint.savedAt} /></p>
                <p>Completed: {overview.currentTask.task.checkpoint.data.completedSteps.join('; ') || 'none reported'}</p>
                <p>Open questions: {overview.currentTask.task.checkpoint.data.unresolvedQuestions.join('; ') || 'none reported'}</p>
                <p>Next action: {overview.currentTask.task.checkpoint.data.nextAction}</p></div>}
              <button type="button" className="btn" onClick={() => onOpenTask(overview.currentTask!)}>Open task controls</button>
              <button type="button" className="btn" onClick={() => onOpenThread(overview.currentTask!)}>Open thread</button></div>}
          </section>
          <AgentActionBar className="agent-panel-actions" actions={panelActions(agent)} />
          <SessionActionConfirm actions={actions} agent={agent} className="agent-panel-confirm" />
          {actions.message && <p role="status">{actions.message}</p>}
          {active && identity && <form className="agent-panel-section" onSubmit={event => void saveIdentity(event)}>
            <h3>Identity</h3>
            <label>Focus<input value={identity.focus} maxLength={200} onChange={event => setIdentity({ ...identity, focus: event.target.value })} /></label>
            {agent.role === 'worker' && <label>Seniority<select value={identity.seniority} onChange={event => setIdentity({ ...identity, seniority: event.target.value as IdentityDraft['seniority'] })}>
              <option value="">Unspecified</option><option value="junior">Junior</option><option value="mid">Mid</option><option value="senior">Senior</option>
            </select></label>}
            {identityConflict && <p role="status">Current saved focus: {agent.focus ?? 'none'}; seniority: {agent.seniority ? seniorityLabel(agent.seniority) : 'none'}.</p>}
            <div className="agent-panel-actions"><button type="submit" className="btn" disabled={Boolean(busy) || identityConflict}>Save identity</button>
              <button type="button" className="btn" onClick={() => { setIdentity(identityDraft(agent)); identityBase.current = overview.identityRevision;
                setIdentityConflict(false); }}>Reload saved values</button></div>
          </form>}
          <section className="agent-panel-section" aria-label="Lifecycle" ref={lifecycleSeen}><h3>Lifecycle</h3>
            {lifecycle.length === 0 && <p>No events recorded yet.</p>}
            <ol className="agent-panel-log">{lifecycle.map(event => <li key={event.seq}><strong>{event.summary}</strong>
              {' '}<small>{event.source === 'human_ui' ? 'Human UI observation' : 'Server'}
                {event.actorId ? ` · by ${agents.find(agent => agent.id === event.actorId)?.name ?? event.actorId}` : ''}
                {' '}· <RelativeTime at={event.at} /></small></li>)}</ol>
            {olderBefore !== null && <button type="button" className="btn" disabled={olderBusy} onClick={() => void loadOlder()}>{olderBusy ? 'Loading…' : 'Load older events'}</button>}
          </section>
          {removedNote ? <section className="agent-panel-section" aria-label="Remove agent"><h3>Remove agent</h3>
            <p className="err" role="alert">{removedNote} <button type="button" className="text-btn" disabled={Boolean(busy)}
              onClick={() => void refreshAfterRemoval(agent.name)}>Refresh</button></p>
          </section> : active && <section className="agent-panel-section" aria-label="Remove agent"><h3>Remove agent</h3>
            {removeError && <p className="err" role="alert">{removeError}</p>}
            {!impact ? <button type="button" className="btn btn-danger" disabled={impactLoading || Boolean(busy)} onClick={() => void requestImpact()}>
              {impactLoading ? 'Checking impact…' : 'Review removal impact…'}</button> : <div className="agent-panel-confirm">
              <p>Removing {impact.name} will cancel {impact.cancelled.count} tasks and leave {impact.unreviewed.count} tasks without a reviewer.</p>
              {impact.pendingLaunch && <p>A worker launch is still pending. Removal will cancel its launch request.</p>}
              {impact.pendingNativeCleanup && <p>A known native session has no confirmed close. Removal will queue or retain server-managed cleanup for this task-bound worker.</p>}
              {impact.launch && <p>Launch request {impact.launch.requestId}: {impact.launch.state}
                {impact.launch.session ? ` · session ${impact.launch.session}` : ''}
                {impact.launch.closeState ? ` · close ${impact.launch.closeState}` : ''}</p>}
              {impact.cancelled.taskIds.length > 0 && <p>Cancelled tasks: {impact.cancelled.taskIds.join(', ')}</p>}
              {impact.unreviewed.taskIds.length > 0 && <p>Tasks needing another reviewer: {impact.unreviewed.taskIds.join(', ')}</p>}
              <p>Messages and task history remain. The server will validate this impact again at removal.</p>
              {removable && <label className="check"><input type="checkbox" checked={stopOnRemove !== null}
                onChange={event => { setRemoveError(null); setStopOnRemove(event.target.checked ? removable : null); }} />
                Stop verified session {removable.name}{sessionHost ? ` on ${sessionHost}` : ''} before removal</label>}
              {impact.terminalSession && !removable && <p>Recorded session {impact.terminalSession} is not verified as running. It cannot be stopped from this panel.</p>}
              <div className="agent-panel-actions"><button type="button" className="btn" onClick={() => { setImpact(null); setStopOnRemove(null); }}>Cancel</button>
                <button type="button" className="btn btn-danger" disabled={Boolean(busy)} onClick={() => void remove()}>{busy === 'remove' ? 'Removing…' : 'Confirm removal'}</button></div>
            </div>}
          </section>}
        </>}
      </div>
      {terminalSession && <SessionsSheet agents={agents} projects={projects} project={agent?.project ?? null}
        initialSession={terminalSession} onClose={() => setTerminalSession(null)} />}
    </section>
  </Modal>;
}
