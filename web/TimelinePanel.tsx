import { useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import type { TimelineExport, TimelineView } from '../src/shared/timeline.ts';
import { api } from './api.ts';
import { Disclosure } from './Disclosure.tsx';
import { trackUi } from './ui-usage.ts';

function label(event: TimelineView['events'][number]) {
  if (event.kind === 'delivery') return `${event.stage} → ${event.agentName} · ${event.wakeReason}`;
  const action = event.taskAction ? ` · ${event.taskAction}` : '';
  // An authorization request and the decision on it, by Human or the assigning brain (docs/authorization-rules.md): who,
  // when (the time) and what. Both name the request by its seq, so two alike requests in one task and their decisions
  // stay apart. A request the rules leave to a brain names it.
  const auth = event.authorization;
  const state = !auth?.decision ? 'requested' : auth.decision === 'other' ? 'answered in words' : auth.decision;
  const authorization = auth ? ` · authorization ${state}: ${auth.action} (request #${auth.questionSeq ?? event.seq})` : '';
  const approver = auth?.approver ? ` · for ${auth.approver.name}` : '';
  return `${event.authorName} · ${event.eventType ?? 'message'}${action}${authorization}${approver}`;
}

/** When and why a request the rules leave to a brain went to Human instead. */
function escalation(escalated: { at: number; reason: 'timeout' | 'offline' }) {
  return `${new Date(escalated.at).toLocaleTimeString()} · escalated to Human: ${escalated.reason === 'offline' ? 'the brain was offline or could no longer read the conversation' : 'the brain did not answer in time'}`;
}

export function TimelinePanel({ taskId }: { taskId: string }) {
  const [timeline, setTimeline] = useState<TimelineView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setError(null);
    try { setTimeline((await api.taskTimeline(taskId)).timeline); }
    catch (reason) { setError(String(reason)); }
  };
  useEffect(() => { void load(); }, [taskId]);

  const download = async () => {
    try {
      const fixture: TimelineExport = (await api.exportTaskTimeline(taskId)).fixture;
      const blob = new Blob([JSON.stringify(fixture, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = href; a.download = `hivemind-timeline-${taskId}.json`; a.click(); URL.revokeObjectURL(href);
    } catch (reason) { setError(String(reason)); }
  };

  return <details className="task-timeline" onToggle={event => { if (event.currentTarget.open) trackUi('screen.task-timeline'); }}>
    <Disclosure>Coordination timeline{timeline?.truncated ? ' · truncated' : ''}</Disclosure>
    <div className="timeline-tools">
      <button type="button" className="btn btn-ghost" onClick={() => void load()}><RefreshCw size={14} aria-hidden="true" />Refresh</button>
      <button type="button" className="btn btn-ghost" onClick={() => void download()}><Download size={14} aria-hidden="true" />Export redacted fixture</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!timeline && !error && <p>Loading timeline…</p>}
    {timeline && <>
      <small className="timeline-warning">{timeline.warning}</small>
      {timeline.events.length === 0 && <p>No timeline events retained for this task.</p>}
      <ol className="timeline-list">
        {timeline.events.map(event => <li key={event.id} className={`kind-${event.kind}`}>
          <time>{new Date(event.at).toLocaleTimeString()}</time>
          <span>{label(event)}</span>
          {event.kind === 'message' && event.relation && <small>
            Cause: {event.relation.kind === 'explicit' ? 'explicit reference' : 'inferred thread parent'} · {event.relation.messageId}
          </small>}
          {event.kind === 'message' && event.authorization && <small><bdi>{event.authorization.request}</bdi></small>}
          {event.kind === 'message' && event.authorization?.rule !== undefined && <small>Under the custom rule: <bdi>{event.authorization.rule}</bdi></small>}
          {event.kind === 'message' && event.authorization?.other !== undefined && <small>Human's words: <bdi>{event.authorization.other}</bdi></small>}
          {event.kind === 'message' && event.authorization?.reason !== undefined && <small>Reason: <bdi>{event.authorization.reason}</bdi></small>}
          {event.kind === 'message' && event.authorization?.approver?.escalated && <small>{escalation(event.authorization.approver.escalated)}</small>}
          {event.kind === 'delivery' && <small>delivery {event.deliveryId.slice(0, 8)} · attempt {event.attempt}</small>}
        </li>)}
      </ol>
    </>}
  </details>;
}
