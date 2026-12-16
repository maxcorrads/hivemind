import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  BY_YOU_KINDS, OTHERWISE_KINDS, SUPERVISION_KIND_LABELS, SUPERVISION_WINDOW_LABELS, SUPERVISION_WINDOWS, WAKE_UP_EFFECT_MS,
  type ResolutionStats, type SupervisionKind, type SupervisionMetrics, type SupervisionStats, type SupervisionView,
} from "../src/shared/supervision.ts";
import { BLOCK_REASON_LABELS, BLOCK_REASONS } from "../src/shared/tasks.ts";
import { api } from "./api.ts";
import { RelativeTime } from "./RelativeTime.tsx";
import { formatDuration, formatShare } from "./template-stats.ts";

type Props = {
  /** Opens a project's worker templates, by its id, whose statistics break tasks down per template. */
  onOpenTemplates: (projectId: string) => void;
  onNeedsYou: () => void;
};

/**
 * A cell of a time-to-resolution table, `group` the items it times (resolved by you, or otherwise): their median and 90th
 * percentile, then how many of those that appeared they were, and what became of the rest.
 */
export function resolutionCell(stats: ResolutionStats, group: "byYou" | "otherwise"): { main: string; detail: string } {
  if (stats.appeared === 0) return { main: "–", detail: "none" };
  const { count, medianMs, p90Ms } = stats[group];
  const main = medianMs === null || p90Ms === null ? "–" : `${formatDuration(medianMs)} · p90 ${formatDuration(p90Ms)}`;
  const other = group === "byYou" ? stats.otherwise.count : stats.byYou.count;
  const detail = [`${count} of ${stats.appeared} ${group === "byYou" ? "by you" : "otherwise"}`,
    other ? `${other} ${group === "byYou" ? "otherwise" : "by you"}` : "", stats.untimed ? `${stats.untimed} unresolved` : "",
    stats.waiting ? `${stats.waiting} waiting` : ""].filter(Boolean).join(", ");
  return { main, detail };
}

/** A count with its share of `of`: "12 (40%)"; the count alone when `of` is 0. */
export function countWithShare(count: number, of: number): string {
  return of ? `${count} (${formatShare(count / of)})` : String(count);
}

/**
 * Supervision statistics (docs/supervision.md): whether Human's supervision is getting lighter, over all projects or one,
 * for the last 7, 30 and 90 days side by side. The server computes them on each load from what Hivemind records; this
 * view only shows them.
 */
export function Supervision({ onOpenTemplates, onNeedsYou }: Props) {
  const [view, setView] = useState<SupervisionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** A project's id, or "" for all projects. */
  const [scope, setScope] = useState("");
  const generation = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++generation.current;
    setLoading(true);
    try {
      const next = await api.supervision();
      if (ticket === generation.current) { setView(next); setError(null); }
    } catch (failure) {
      if (ticket === generation.current) setError(String((failure as Error).message || failure));
    } finally { if (ticket === generation.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  const project = view?.projects.find(entry => entry.project.id === scope) ?? null;
  const stats = project?.stats ?? view?.overall ?? null;
  return <>
    <header className="desk-h supervision-head">
      <div>
        <h1>Supervision</h1>
        <p>Is supervision getting lighter? What reached you and how long it took, over the last 7, 30 and 90 days.</p>
      </div>
      <div className="supervision-tools">
        <label>Projects{" "}
          <select value={project ? scope : ""} onChange={event => setScope(event.target.value)} disabled={!view}>
            <option value="">All projects</option>
            {view?.projects.map(entry => <option key={entry.project.id} value={entry.project.id}>{entry.project.name}</option>)}
          </select>
        </label>
        <button type="button" className="btn" onClick={onNeedsYou}>Needs you</button>
        <button type="button" className="btn" disabled={loading} onClick={() => void load()}>Refresh</button>
      </div>
    </header>
    {/* A scroller with no control in it (all projects): focusable, so the keyboard can scroll it. */}
    <div className="stream supervision-stream" tabIndex={0} role="region" aria-label="Supervision statistics">
      {error && <p className="err" role="alert">{error} <button type="button" onClick={() => void load()}>Retry</button></p>}
      {!view && loading && <p role="status" className="empty">Loading…</p>}
      {view && stats && <Statistics view={view} stats={stats} project={project?.project ?? null} onOpenTemplates={onOpenTemplates} />}
    </div>
  </>;
}

function Statistics({ view, stats, project, onOpenTemplates }: { view: SupervisionView; stats: SupervisionStats;
  project: SupervisionView["projects"][number]["project"] | null } & Pick<Props, "onOpenTemplates">) {
  // Host problems belong to no project.
  const otherwise = OTHERWISE_KINDS.filter(kind => kind !== "host" || !project);
  const reasons = BLOCK_REASONS.filter(reason => SUPERVISION_WINDOWS.some(window => stats[window].tasks.blocks.byReason[reason] > 0));
  const estimated = stats["90d"].tasks.blocks.estimated;
  return <>
    <Section title="Resolved by you" note={<>Median and 90th percentile (p90) of the time from when an item appeared in Needs you to
      when an action of yours resolved it: your answer to a question or authorization request, your cancellation of a blocked
      task, a Wake up whose line was sent at most {Math.round(WAKE_UP_EFFECT_MS / 60_000)} minutes before the agent listened
      again. An authorization request the rules leave to a brain reaches you when it escalates, and is timed from then; one
      you decided before it escalated, from when it was asked; one the brain decided is not here. Each item counts in the
      window it appeared in (an escalated request, when it escalated); one still waiting is counted, not timed.</>}>
      {BY_YOU_KINDS.map(kind => <ResolutionRow key={kind} kind={kind} group="byYou" stats={stats} />)}
    </Section>
    <Section title="Left Needs you otherwise" note={<>How long items stayed in Needs you when they left with their problem over but
      without an action of yours that Hivemind records: a blocked task the worker took up again or the brain revised, an agent
      listening again, a session that reconnected or ended, a host that is fine again. This is how long they were listed, not
      who helped. Items that left unresolved (an agent gone offline or removed, a threshold you raised, a host removed, a
      restart that could not see the end, a question closed unanswered) are counted, not timed.</>}>
      {otherwise.map(kind => <ResolutionRow key={kind} kind={kind} group="otherwise" stats={stats} />)}
    </Section>
    <Section title="Authorization requests" note={<>Each decision counts for whoever made it. A request answered in words counts as
      answered. A request the rules leave to the brain that assigned the task (Brain approves) is that brain's to decide; it
      escalates to you when the brain does not decide in time or is offline, and counts as yours from then on, as does one you
      decide before the brain does. {view.unavailable.allowedByRule}</>}>
      <Row label="Asked" stats={stats} value={m => String(m.authorizations.asked)} />
      <Row label="Answered by you" stats={stats} value={m => {
        const { approved, denied, inWords } = m.authorizations;
        return `${approved + denied + inWords} (${approved} approved, ${denied} denied${inWords ? `, ${inWords} in words` : ""})`;
      }} />
      <Row label="Decided by a brain" stats={stats} value={m => {
        const { approved, denied } = m.authorizations.brain;
        return `${approved + denied} (${approved} approved, ${denied} denied)`;
      }} />
      <Row label="Still waiting for you" stats={stats} value={m => String(m.authorizations.waiting)} />
      <Row label="Waiting for a brain" stats={stats} value={m => String(m.authorizations.brain.waiting)} />
      <Row label="Closed unanswered" stats={stats} value={m => String(m.authorizations.closed)} />
      <Row label="Left to a brain" stats={stats} value={m => String(m.authorizations.brain.asked)} />
      <Row label="Escalated to you" sub stats={stats} value={m => countWithShare(m.authorizations.brain.escalated, m.authorizations.brain.asked)} />
      <tr><th scope="row">Allowed by a rule</th><td colSpan={SUPERVISION_WINDOWS.length} className="supervision-unavailable"
        title={view.unavailable.allowedByRule}>Not recorded</td></tr>
    </Section>
    <Section title="Questions" note="Multiple-choice question sets from agents, authorization requests apart. A set closes unanswered when its agent can no longer receive the answer.">
      <Row label="Asked" stats={stats} value={m => String(m.questions.asked)} />
      <Row label="Answered by you" stats={stats} value={m => String(m.questions.answered)} />
      <Row label="Still waiting" stats={stats} value={m => String(m.questions.waiting)} />
      <Row label="Closed unanswered" stats={stats} value={m => String(m.questions.closed)} />
    </Section>
    <Section title="Status checks" note={<>Your chat messages to agents (not join notices, answers, task controls or launches): those that
      mention an agent, or that a DM, a private channel or #brains takes to its agents; untargeted chat in a public channel
      reaches no one. And how many were short status checks: at most 120 characters, asking where the work stands (&quot;status?&quot;, &quot;any update?&quot;,
      &quot;how is it going?&quot;, &quot;a che punto sei?&quot;). A heuristic on the words alone; Needs you is meant to make them
      unnecessary.</>}>
      <Row label="Your messages to agents" stats={stats} value={m => String(m.statusChecks.messages)} />
      <Row label="Status checks" stats={stats} value={m => countWithShare(m.statusChecks.statusChecks, m.statusChecks.messages)} />
    </Section>
    <Section title="Tasks" note={<>Rework: tasks assigned in the window with at least one review that requested changes, as a share of
      all of them. Blocks: those workers raised in the window, by reason{estimated ? `; ${estimated} in the last 90 days gave none, and their reason was estimated from their text` : ""}.{" "}
      {project ? <button type="button" className="needs-you-link" onClick={() => onOpenTemplates(project.id)}>Statistics per worker
        template in {project.name}</button> : "Choose a project to open its statistics per worker template."}</>}>
      <Row label="Tasks assigned" stats={stats} value={m => String(m.tasks.tasks)} />
      <Row label="Reviewed" stats={stats} value={m => String(m.tasks.reviewed)} />
      <Row label="Reworked" stats={stats} value={m => countWithShare(m.tasks.reworked, m.tasks.tasks)} />
      <Row label="Blocks" stats={stats} value={m => String(m.tasks.blocks.total)} />
      {reasons.map(reason => <Row key={reason} label={BLOCK_REASON_LABELS[reason]} sub stats={stats}
        value={m => String(m.tasks.blocks.byReason[reason])} />)}
    </Section>
    <Section title="Not listening" note={<>Agents Needs you listed as online but not waiting for mail, counted in the window they were
      listed in. An episode ended after a wake-up when its agent listened again within {Math.round(WAKE_UP_EFFECT_MS / 60_000)} minutes
      of a line that was sent (not when it went offline, or when you raised the threshold). Your clicks of Wake up count in the
      window you made them in.</>}>
      <Row label="Episodes" stats={stats} value={m => String(m.notListening.episodes)} />
      <Row label="Woken (a line was sent)" stats={stats} value={m => countWithShare(m.notListening.wokenEpisodes, m.notListening.episodes)} />
      <Row label="Ended after a wake-up" stats={stats} value={m => countWithShare(m.notListening.endedAfterWakeUp, m.notListening.episodes)} />
      <Row label="Wake-ups" stats={stats} value={m => String(m.notListening.wakeUps.total)} />
      <Row label="Sent" sub stats={stats} value={m => String(m.notListening.wakeUps.sent)} />
      <Row label="Typed, not sent" sub stats={stats} value={m => String(m.notListening.wakeUps["not-sent"])} />
      <Row label="Unknown" sub stats={stats} value={m => String(m.notListening.wakeUps.unknown)} />
      <Row label="Refused, nothing typed" sub stats={stats} value={m => String(m.notListening.wakeUps.refused)} />
    </Section>
    <p className="supervision-foot">
      {view.episodesSince === null
        ? "No not-listening, disconnected or host episode recorded yet: Hivemind records them as Needs you lists them, from this version on."
        : <>Not-listening, disconnected and host episodes are recorded since {new Date(view.episodesSince).toLocaleDateString()}.</>}{" "}
      Computed <RelativeTime at={view.computedAt} /> from what Hivemind records; no model is called.
    </p>
  </>;
}

function Section({ title, note, children }: { title: string; note: ReactNode; children: ReactNode }) {
  return <section className="supervision-section" aria-label={title}>
    <h2>{title}</h2>
    <div className="template-stats-scroll">
      <table className="template-stats-table supervision-table">
        <thead><tr><th scope="col"><span className="sr-only">{title}</span></th>{SUPERVISION_WINDOWS.map(window =>
          <th key={window} scope="col">{SUPERVISION_WINDOW_LABELS[window]}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
    <p className="help-p">{note}</p>
  </section>;
}

function ResolutionRow({ kind, group, stats }: { kind: SupervisionKind; group: "byYou" | "otherwise"; stats: SupervisionStats }) {
  return <tr>
    <th scope="row">{SUPERVISION_KIND_LABELS[kind]}</th>
    {SUPERVISION_WINDOWS.map(window => {
      const cell = resolutionCell(stats[window].resolution[kind], group);
      return <td key={window}><span className="supervision-main">{cell.main}</span><span className="supervision-detail">{cell.detail}</span></td>;
    })}
  </tr>;
}

function Row({ label, stats, value, sub }: { label: string; stats: SupervisionStats; value: (metrics: SupervisionMetrics) => string;
  sub?: boolean }) {
  return <tr className={sub ? "supervision-sub" : undefined}>
    <th scope="row">{label}</th>
    {SUPERVISION_WINDOWS.map(window => <td key={window}>{value(stats[window])}</td>)}
  </tr>;
}
