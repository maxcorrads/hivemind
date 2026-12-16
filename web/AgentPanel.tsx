import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type { Agent, Project } from '../src/shared/types.ts';
import type { AgentOverview, AgentRemoveImpact, AgentLifecycleEvent } from '../src/shared/agent-management.ts';
import { agentLabel } from '../src/shared/types.ts';
import { conversationSize, useAgentConversation, type AgentConversation } from './agent-conversation.ts';
import { agentRuntime, expectedSession, sameSession, verifiedStopEntry, type ExpectedSession } from './agent-runtime.ts';
import { api, ApiError } from './api.ts';
import { Modal } from './Modal.tsx';
import { RelativeTime } from './RelativeTime.tsx';
import { SessionsSheet } from './SessionsSheet.tsx';
import { TaskChip } from './TaskCard.tsx';
import { workerTrafficLabel } from './task-views-model.ts';
import { terminalHub, useTerminalState } from './use-terminal.ts';
import { hostLabel, useHosts } from './use-host-labels.ts';

type IdentityDraft = { focus: string; seniority: 'junior' | 'mid' | 'senior' | '' };

function identityDraft(agent: Agent): IdentityDraft {
  return { focus: agent.focus ?? '', seniority: agent.seniority ?? '' };
}

/** A Stop withdrawn because its session ended, or another took its name, while Human was asked. */
const SESSION_CHANGED = 'The session changed while you were asked: nothing was stopped. Check it again before stopping it.';

/**
 * The agent's CLI conversation and the size of its transcript file (docs/terminal-broker.md#conversation-size).
 * Information only: nothing warns or acts on it. The apps read it through the terminal broker, so a browser shows no
 * such line. `host` is the label of the remote host that has the conversation, null on this Mac.
 */
function ConversationLine({ conversation, host }: { conversation: AgentConversation; host: string | null }) {
  if (conversation.state === 'hidden') return null;
  if (conversation.state === 'looking') return <p>Conversation: looking…</p>;
  if (conversation.state === 'unknown') return <p>Conversation: unknown{conversation.reason ? ` · ${conversation.reason}` : ''}</p>;
  const { id, size, software } = conversation.conversation;
  return <p>Conversation: <code>{id}</code> · {size === undefined ? 'size unknown' : conversationSize(size)} · {software}
    {host ? ` on ${host}` : ''}</p>;
}

export function AgentPanel({ agentId, agents, projects, tick, onClose, onMessage, onClear, onResume, onOpenTask, onOpenThread, onChanged }: {
  agentId: string; agents: Agent[]; projects: Project[]; tick: number; onClose: () => void; onMessage: (agent: Agent) => void;
  onClear: (agent: Agent) => void;
  onResume: (agent: Agent) => void; onOpenTask: (item: NonNullable<AgentOverview['currentTask']>) => void;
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
  // Each Stop Human confirms names the exact session it was asked about (host, name, creation time), never just its name.
  const [stopOnRemove, setStopOnRemove] = useState<ExpectedSession | null>(null);
  const [stopConfirm, setStopConfirm] = useState<ExpectedSession | null>(null);
  const [stopResult, setStopResult] = useState<string | null>(null);
  const [terminalSession, setTerminalSession] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState<AgentLifecycleEvent[]>([]);
  const [olderBefore, setOlderBefore] = useState<number | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const terminals = useTerminalState();
  const generation = useRef(0);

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
    } catch (failure) { if (ticket === generation.current) setError(String((failure as Error).message || failure)); }
    finally { if (ticket === generation.current) setLoading(false); }
  }, [agentId]);
  useEffect(() => { void load(true); return () => { generation.current++; }; }, [load]);
  // Realtime events refresh observations, but never replace an in-progress edit.
  useEffect(() => { if (tick) void load(); }, [tick, load]);

  const agent = overview?.agent;
  const active = agent && agent.removedAt === undefined && agent.archivedAt === undefined;
  const fixed = overview?.profile.type === 'fixed';
  const runtime = agent ? agentRuntime(agent, { agents }, terminals, overview?.work ?? undefined) : null;
  const stopEntry = agent ? verifiedStopEntry(agent, agents, terminals) : null;
  const stopSession = stopEntry?.name ?? null;
  const stopTarget = expectedSession(stopEntry);
  // The session ended, or another took its name, while a Stop was asked: the question no longer stands. An action under
  // way checks the session itself.
  useEffect(() => {
    if (busy) return;
    const changed = (asked: ExpectedSession | null) => asked !== null && !sameSession(asked, stopTarget);
    if (!changed(stopConfirm) && !changed(stopOnRemove)) return;
    if (changed(stopConfirm)) setStopConfirm(null);
    if (changed(stopOnRemove)) setStopOnRemove(null);
    setActionError(SESSION_CHANGED);
  }, [busy, stopConfirm, stopOnRemove, stopTarget]);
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
    setImpactLoading(true); setActionError(null);
    try { setImpact(await api.agentRemoveImpact(agentId)); }
    catch (failure) { setActionError(String((failure as Error).message || failure)); }
    finally { setImpactLoading(false); }
  };
  /** Stops exactly `expected`, still the agent's verified session on the broker's latest list; the broker checks it again. */
  const observeStop = async (expected: ExpectedSession) => {
    const logErrors: string[] = [];
    const session = expected.name;
    const hub = terminalHub();
    if (!hub) throw new Error('Native terminal broker is unavailable.');
    if (!agent || !sameSession(expected, expectedSession(verifiedStopEntry(agent, agents, hub.state))))
      throw new Error(`${session} is no longer the session you confirmed: it ended, or another session took its name. Nothing was stopped.`);
    try { await api.agentRuntimeEvent(agentId, 'stop_requested', session); }
    catch { logErrors.push('Could not record the stop request in the lifecycle log.'); }
    await hub.kill(session, { host: expected.host, createdAt: expected.createdAt });
    try { await api.agentRuntimeEvent(agentId, 'stop_observed', session); }
    catch { logErrors.push('Session closed, but the lifecycle log could not record the observation.'); }
    setStopResult(`Session ${session} closed by the native broker.${logErrors.length ? ` ${logErrors.join(' ')}` : ''}`);
  };
  const stop = async () => {
    const confirmed = stopConfirm;
    if (!confirmed || busy) return;
    setBusy('stop'); setActionError(null); setStopConfirm(null);
    try { await observeStop(confirmed); await load(); }
    catch (failure) { setActionError(`Session stop failed: ${String((failure as Error).message || failure)}`); }
    finally { setBusy(null); }
  };
  const remove = async () => {
    if (!impact || busy) return;
    setBusy('remove'); setActionError(null);
    try {
      if (stopOnRemove) {
        await observeStop(stopOnRemove);
        setStopOnRemove(null);
      }
      await api.removeAgentWithImpact(agentId, impact.impactToken);
      await onChanged(); onClose();
    } catch (failure) {
      setActionError(`Removal did not complete: ${String((failure as Error).message || failure)}`);
      // Impact can change while Stop runs; obtain a fresh token before another confirmation.
      try { setImpact(await api.agentRemoveImpact(agentId)); } catch { setImpact(null); }
    } finally { setBusy(null); }
  };
  const loadOlder = async () => {
    if (olderBefore === null || olderBusy) return;
    setOlderBusy(true);
    try { const page = await api.agentLifecycle(agentId, olderBefore);
      setLifecycle(current => [...current, ...page.items.filter(item => !current.some(old => old.seq === item.seq))]);
      setOlderBefore(page.hasMore ? page.nextBefore : null);
    } catch (failure) { setActionError(String((failure as Error).message || failure)); }
    finally { setOlderBusy(false); }
  };

  return <Modal onClose={() => { if (!busy) onClose(); }}>
    <section className="sheet sheet-wide agent-panel" role="dialog" aria-modal="true" aria-label={agent ? `Agent ${agent.name}` : 'Agent panel'}>
      <header className="sheet-head"><div><h2>{agent ? agentLabel(agent) : 'Agent'}</h2>
        <p>{agent?.project ?? 'No project'} · {agent?.role ?? 'Loading'}{agent?.seniority ? ` · ${agent.seniority}` : ''}</p></div>
        <button type="button" className="icon-btn" aria-label="Close dialog" onClick={onClose} disabled={Boolean(busy)}><X size={16} /></button></header>
      <div className="sheet-body">
        {loading && !overview && <p role="status">Loading agent…</p>}
        {error && <p className="err" role="alert">{error} <button type="button" onClick={() => void load()}>Retry</button></p>}
        {actionError && <p className="err" role="alert">{actionError}</p>}
        {stopResult && <p role="status">{stopResult}</p>}
        {overview && agent && <>
          <section aria-label="Agent status" className="agent-panel-section">
            <h3>Overview</h3>
            <p>{fixed ? 'Fixed agent' : 'Task-bound worker'} · {runtime?.statusLine ?? 'Status unknown'}
              {agent.activity?.hint ? ` · ${agent.activity.hint}` : ''}</p>
            <p>Session: {stopSession ? 'running' : runtime?.sessionState ?? 'unknown'}{sessionName ? ` · ${sessionName}` : ''}
              {sessionHost ? ` on ${sessionHost}` : ''}</p>
            <ConversationLine conversation={conversation} host={conversationHost} />
            {agent.activity && <p>Activity since <RelativeTime at={agent.activity.since} /></p>}
            {fixed ? <p>Software and model: unknown. Choose launch settings when you resume this agent.</p> :
              <p>{overview.profile.type === 'task_bound' && 'configurationSource' in overview.profile && overview.profile.configurationSource === 'current_template'
                ? 'Current template settings (the running process may differ)' : 'Template settings unavailable'} ·
                {' '}Template: {overview.profile.type === 'task_bound' ? overview.profile.label ?? overview.profile.templateId : 'unknown'} ·
                {' '}Software: {overview.profile.type === 'task_bound' ? overview.profile.software ?? 'unknown' : 'unknown'} ·
                {' '}Model: {overview.profile.type === 'task_bound' ? overview.profile.model ?? 'unknown' : 'unknown'} ·
                {' '}Effort: {overview.profile.type === 'task_bound' ? overview.profile.effort ?? 'unknown' : 'unknown'}</p>}
            <p>Inbox: {overview.inbox.queued.exact ? overview.inbox.queued.atLeast : `at least ${overview.inbox.queued.atLeast}`} queued ·
              {' '}{overview.inbox.awaitingReceipt} awaiting receipt · {overview.inbox.acknowledgedMessages} acknowledged</p>
            <p>{workerTrafficLabel(overview.traffic ?? undefined)}</p>
            {overview.work && <p>Work: {overview.work.assigned} assigned · {overview.work.delegated} delegated · {overview.work.toReview} to review</p>}
            {overview.currentTask && <div className="agent-panel-task"><TaskChip state={overview.currentTask.task.state} />
              <strong>{overview.currentTask.task.contract.objective}</strong>
              {overview.currentTask.task.checkpoint && <div><p>Checkpoint saved <RelativeTime at={overview.currentTask.task.checkpoint.savedAt} /></p>
                <p>Completed: {overview.currentTask.task.checkpoint.data.completedSteps.join('; ') || 'none reported'}</p>
                <p>Open questions: {overview.currentTask.task.checkpoint.data.unresolvedQuestions.join('; ') || 'none reported'}</p>
                <p>Next action: {overview.currentTask.task.checkpoint.data.nextAction}</p></div>}
              <button type="button" className="btn" onClick={() => onOpenTask(overview.currentTask!)}>Open task controls</button>
              <button type="button" className="btn" onClick={() => onOpenThread(overview.currentTask!)}>Open thread</button></div>}
          </section>
          <div className="agent-panel-actions">
            <button type="button" className="btn" disabled={!active} onClick={() => onMessage(agent)}>Message</button>
            {(stopSession || runtime?.sessionName && runtime.sessionState === 'reconnecting') &&
              <button type="button" className="btn" onClick={() => setTerminalSession(stopSession ?? runtime!.sessionName)}>Open terminal</button>}
            {active && agent.role === 'worker' && <button type="button" className="btn" onClick={() => onClear(agent)}>Clear context…</button>}
            {/* A task-bound worker resumes the same way: it rejoins by name, with launch settings chosen afresh. */}
            <button type="button" className="btn" disabled={!active || Boolean(stopSession) || runtime?.sessionState === 'running'}
              title={stopSession || runtime?.sessionState === 'running' ? 'A session is already running' : undefined}
              onClick={() => onResume(agent)}>Resume…</button>
            {fixed && <button type="button" className="btn btn-danger" disabled={!active || !stopSession || Boolean(busy)}
              title={!stopSession ? 'A uniquely owned live session is required' : undefined}
              onClick={() => setStopConfirm(stopTarget)}>Stop session…</button>}
          </div>
          {stopConfirm && <div className="agent-panel-confirm" role="group" aria-label="Confirm session stop">
            <p>Stop {stopSession}{sessionHost ? ` on ${sessionHost}` : ''}? The native broker will end this session.</p>
            <button type="button" className="btn" onClick={() => setStopConfirm(null)}>Keep running</button>
            <button type="button" className="btn btn-danger" disabled={!stopSession || Boolean(busy)} onClick={() => void stop()}>Confirm Stop</button>
          </div>}
          {active && identity && <form className="agent-panel-section" onSubmit={event => void saveIdentity(event)}>
            <h3>Identity</h3>
            <label>Focus<input value={identity.focus} maxLength={200} onChange={event => setIdentity({ ...identity, focus: event.target.value })} /></label>
            {agent.role === 'worker' && <label>Seniority<select value={identity.seniority} onChange={event => setIdentity({ ...identity, seniority: event.target.value as IdentityDraft['seniority'] })}>
              <option value="">Unspecified</option><option value="junior">Junior</option><option value="mid">Mid</option><option value="senior">Senior</option>
            </select></label>}
            {identityConflict && <p role="status">Current saved focus: {agent.focus ?? 'none'}; seniority: {agent.seniority ?? 'none'}.</p>}
            <div className="agent-panel-actions"><button type="submit" className="btn" disabled={Boolean(busy) || identityConflict}>Save identity</button>
              <button type="button" className="btn" onClick={() => { setIdentity(identityDraft(agent)); identityBase.current = overview.identityRevision;
                setIdentityConflict(false); }}>Reload saved values</button></div>
          </form>}
          <section className="agent-panel-section" aria-label="Lifecycle"><h3>Lifecycle</h3>
            {lifecycle.length === 0 && <p>No events recorded yet.</p>}
            <ol className="agent-panel-log">{lifecycle.map(event => <li key={event.seq}><strong>{event.summary}</strong>
              {' '}<small>{event.source === 'human_ui' ? 'Human UI observation' : 'Server'}
                {event.actorId ? ` · by ${agents.find(agent => agent.id === event.actorId)?.name ?? event.actorId}` : ''}
                {' '}· <RelativeTime at={event.at} /></small></li>)}</ol>
            {olderBefore !== null && <button type="button" className="btn" disabled={olderBusy} onClick={() => void loadOlder()}>{olderBusy ? 'Loading…' : 'Load older events'}</button>}
          </section>
          {active && <section className="agent-panel-section" aria-label="Remove agent"><h3>Remove agent</h3>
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
              {stopSession && <label className="check"><input type="checkbox" checked={stopOnRemove !== null}
                onChange={event => setStopOnRemove(event.target.checked ? stopTarget : null)} />
                Stop verified session {stopSession} before removal</label>}
              {impact.terminalSession && !stopSession && <p>Recorded session {impact.terminalSession} is not verified as running. It cannot be stopped from this panel.</p>}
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
