import { ChevronRight, Copy, Pencil, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Project, Seniority } from "../src/shared/types.ts";
import { buildLaunchCommand, buildLaunchPrompt, effectiveSoftware, shSingleQuote, softwareFamily, type LaunchInput }
  from "../src/shared/launch-prompt.ts";
import { launchEnvironmentPrefix, parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { accountDriverForSoftware, accountEnvironmentConflict, autoCommandNote, softwareAliasWarning, toLaunchAccount, type AccountDriver,
  type AgentAccount } from "../src/shared/accounts.ts";
import { workerTemplateSlugSchema, workerTemplateSpecSchema, type WorkerTemplate, type WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { TEMPLATE_STATS_WINDOWS, TEMPLATE_STATS_WINDOW_LABELS, type TemplateStats, type TemplateStatsMetrics, type TemplateStatsView,
  type TemplateStatsWindow } from "../src/shared/template-stats.ts";
import { DEFAULT_TEMPLATE_PROFILE, PERMISSION_PROFILE_DESCRIPTIONS, PERMISSION_PROFILE_LABELS, TEMPLATE_PERMISSION_PROFILES,
  UNMANAGED_PROFILE, claudePermissions, isPermissionProfile, permissionProfileApplied, permissionProfileEffect, permissionProfileSummary,
  templatePermissionProfile, type TemplatePermissionProfile } from "../src/shared/permission-profiles.ts";
import { api, type AccountsView } from "./api.ts";
import { Modal } from "./Modal.tsx";
import { ModelSelect } from "./ModelSelect.tsx";
import { templateSecretValueProblem } from "./native-bridge.ts";
import { TerminalRequestError, terminalHub, useTerminalState } from "./use-terminal.ts";
import { seniorityLabel } from "./labels.ts";
import { blockSummary, FEW_TASKS, formatDuration, formatRate, formatRework, MIXED_REVISIONS_LABEL, revisionLabel, statsFigures,
  statsSummary, templateComparison, type ComparedMetric, type ComparisonRow } from "./template-stats.ts";

export function emptyTemplateSpec(): WorkerTemplateSpec {
  return { label: "", description: "", software: "codex", model: "", effort: "", extraFlags: "", environment: {},
    secretNames: [], seniority: "senior", focus: "", maxConcurrent: 2, enabled: true, permissionProfile: DEFAULT_TEMPLATE_PROFILE };
}

/**
 * The Environment variables field's text for saved variables, one NAME=value per line. The field strips one pair of
 * matching outer quotes, so a value that has them is wrapped in the other kind to come back unchanged.
 */
export function environmentText(environment: Record<string, string>): string {
  return Object.entries(environment).map(([name, value]) => {
    const quoted = value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'");
    return `${name}=${quoted ? (value[0] === '"' ? `'${value}'` : `"${value}"`) : value}`;
  }).join("\n");
}

/** Secret names from the field's text: one per line, blank lines ignored. */
export function secretNamesFrom(text: string): string[] {
  return text.split("\n").map(line => line.trim()).filter(Boolean);
}

/**
 * What the template will run, or why it cannot. `text` is the command without its last argument, the prompt, which
 * `prompt` holds unquoted, so the editor shows the command on its own and the prompt folded (null when the command does
 * not end with it). The prompt is the generic one: Hivemind adds the task when a brain launches the worker. `account`
 * is the template's pinned account: its command, when it names one, runs in place of Software's (docs/accounts.md#command).
 */
export function templateCommandPreview(spec: WorkerTemplateSpec, project: Pick<Project, "slug" | "worktree">,
  account: Pick<AgentAccount, "driver" | "command"> | null = null):
  { ok: true; text: string; prompt: string | null } | { ok: false; error: string } {
  try {
    const input: LaunchInput = { software: spec.software, model: spec.model, effort: spec.effort,
      extraFlags: spec.extraFlags, workspacePath: project.worktree, cdWorktree: Boolean(project.worktree),
      projectSlug: project.slug, passProject: true, role: "worker", seniority: spec.seniority, focus: spec.focus || null,
      adoptUntrusted: true, account, permissionProfile: spec.permissionProfile };
    const { command } = buildLaunchCommand(input);
    const prompt = buildLaunchPrompt(input);
    const quoted = ` ${shSingleQuote(prompt)}`;
    const split = command.endsWith(quoted);
    // `NAME='value' ` each, trailing space included, as the Launch sheet's preview shows them.
    const environment = launchEnvironmentPrefix(spec.environment);
    return { ok: true, text: environment + (split ? command.slice(0, -quoted.length) : command), prompt: split ? prompt : null };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** What the template runs, in one line: software, model and effort, seniority and how many at once. */
const describe = (spec: WorkerTemplateSpec) =>
  [spec.software, spec.model && (spec.effort ? `${spec.model} · ${spec.effort}` : spec.model), seniorityLabel(spec.seniority),
    `up to ${spec.maxConcurrent} at once`].filter(Boolean).join(" · ");

/**
 * A slug made from a template's name: lowercase letters, digits and -, at most 32, numbered past the project's other
 * slugs in `taken`. "" when the name has no letter or digit to make one from.
 */
export function slugFromName(name: string, taken: readonly string[] = []): string {
  const base = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "").slice(0, 32).replace(/-+$/, "");
  if (!base || !taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 32 - String(n).length - 1).replace(/-+$/, "")}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

type Editing = {
  template: WorkerTemplate | null;
  slug: string;
  spec: WorkerTemplateSpec;
  /** The field the editor starts in: Choose a profile opens it at Permissions. */
  focus?: "permissions";
};

/**
 * Project settings → Worker templates: the workers this project's brains may launch. The sheet reads and saves by the
 * project's id, never its slug: once this project is deleted a new one may take its slug, and a draft meant for this
 * one must not reach it.
 */
export function WorkerTemplatesSheet({ project, onClose }: { project: Project; onClose: () => void }) {
  const [templates, setTemplates] = useState<WorkerTemplate[] | null>(null);
  // Why the list could not be read; a reload replaces it.
  const [loadError, setLoadError] = useState("");
  // Why a change from the list (delete, disable) failed: it stays across the reload that follows, until the next change.
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<WorkerTemplate | null>(null);
  const [reload, setReload] = useState(0);
  const [statsWindow, setStatsWindow] = useState<TemplateStatsWindow>("30d");
  const [stats, setStats] = useState<TemplateStatsView | null>(null);
  const [statsError, setStatsError] = useState("");
  const [statsAttempt, setStatsAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoadError("");
    api.workerTemplates(project.id)
      .then(result => { if (active) setTemplates(result.templates); })
      .catch(failure => { if (active) setLoadError(String(failure.message || failure)); });
    return () => { active = false; };
  }, [project.id, reload]);
  // Statistics load apart: the list and the editor work without them.
  useEffect(() => {
    let active = true;
    setStatsError("");
    api.workerTemplateStats(project.id, statsWindow)
      .then(view => { if (active) setStats(view); })
      .catch(failure => { if (active) { setStats(null); setStatsError(String(failure.message || failure)); } });
    return () => { active = false; };
  }, [project.id, statsWindow, reload, statsAttempt]);
  const retryStats = () => setStatsAttempt(value => value + 1);
  const statsOf = (template: WorkerTemplate) => stats?.window === statsWindow
    ? stats.templates.find(entry => entry.templateId === template.id) ?? null : null;
  // Opening the editor leaves the list, and the last change's error with it.
  const startEditing = (next: Editing) => { setError(""); setEditing(next); };
  const edit = (template: WorkerTemplate, focus?: Editing["focus"]) =>
    startEditing({ template, slug: template.slug, spec: structuredClone(template.spec), ...(focus ? { focus } : {}) });
  // The other templates' slugs: a new slug made from the name is numbered past them.
  const taken = (templates ?? []).filter(template => template.id !== editing?.template?.id).map(template => template.slug);

  /**
   * Runs one change to a template from the list, then shows the list as it is now. Its error (a revision conflict, a
   * template with workers, secret values left in the Keychain) stays shown over that reload.
   */
  const change = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(String((failure as Error).message || failure));
    } finally {
      setDeleting(null);
      setReload(value => value + 1);
      setBusy(false);
    }
  };
  /** `keychain`: Hivemind Server keeps secret values for it (or may), so it is asked to remove them all. */
  const remove = (template: WorkerTemplate, keychain: boolean) => change(async () => {
    await api.deleteWorkerTemplate(template.id, template.revision);
    const hub = terminalHub();
    if (hub && keychain) {
      await hub.deleteTemplateSecrets(template.id, null).catch(failure => {
        throw new Error(`The template is deleted, but its secret values are still in the Keychain: ${secretsErrorText(failure)}`);
      });
    }
  });
  // Brains stop using it; its statistics and secrets stay. Its launches still waiting to start are cancelled.
  const disable = (template: WorkerTemplate) => change(() =>
    api.updateWorkerTemplate(template.id, { expectedRevision: template.revision, slug: template.slug, spec: { ...template.spec, enabled: false } }));

  const title = editing ? editing.template ? `Edit ${editing.template.spec.label}` : "New template" : `${project.name} · Worker templates`;
  return (
    <Modal usage="screen.worker-templates" onClose={() => { if (!busy && !editing && !deleting) onClose(); }}>
      <div className="sheet sheet-wide worker-templates" role="dialog" aria-modal="true" aria-label={`Worker templates for ${project.name}`}
        onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <div>
            <h2>{title}</h2>
            <p>{editing
              ? `${project.name} · Worker templates. Brains see the name and When to use it.`
              : "The workers this project's brains may launch, one per task. Nothing launches from here."}</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        {editing ? (
          <TemplateEditor project={project} editing={editing} taken={taken} busy={busy} onBusy={setBusy} sheetError={error}
            statistics={editing.template ? { stats: statsOf(editing.template), view: stats, error: statsError, window: statsWindow,
              onWindow: setStatsWindow, onRetry: retryStats } : null}
            onCancel={() => setEditing(null)}
            onSaved={() => { setEditing(null); setReload(value => value + 1); }} />
        ) : <>
          <div className="sheet-body">
            {loadError && <p className="err" role="alert">{loadError}</p>}
            {templates === null && !loadError && <p role="status">Loading…</p>}
            {templates?.length === 0 && (
              <p className="help-p">No templates yet. Add one for each kind of worker brains should be able to launch.</p>
            )}
            {Boolean(templates?.length) && <StatsWindowSelect value={statsWindow} onChange={setStatsWindow} />}
            {statsError && <StatsError error={statsError} onRetry={retryStats} />}
            {templates && templates.length > 1 && stats?.window === statsWindow && (
              <TemplateComparison rows={templateComparison(templates.map(template => ({ templateId: template.id,
                label: template.spec.label, stats: statsOf(template) })))} />
            )}
            {templates?.map(template => (
              <section key={template.id} className="settings-card template-card" aria-label={template.spec.label}>
                <div className="template-card-title">
                  <strong>{template.spec.label}</strong>
                  <code>{template.slug}</code>
                  {!template.spec.enabled && <span className="tone-chip muted">Disabled</span>}
                  <PermissionChip spec={template.spec} disabled={busy} onChoose={() => edit(template, "permissions")} />
                </div>
                <p className="template-card-meta">{describe(template.spec)}</p>
                <div className="template-card-actions">
                  <button type="button" className="btn" disabled={busy} aria-label={`Edit ${template.spec.label}`}
                    onClick={() => edit(template)}>
                    <Pencil size={13} aria-hidden="true" /> Edit
                  </button>
                  <button type="button" className="btn" disabled={busy} aria-label={`Duplicate ${template.spec.label}`}
                    onClick={() => {
                      const label = `${template.spec.label} (copy)`.slice(0, 80);
                      startEditing({ template: null, slug: slugFromName(label, templates.map(item => item.slug)),
                        spec: { ...structuredClone(template.spec), label } });
                    }}>
                    <Copy size={13} aria-hidden="true" /> Duplicate
                  </button>
                  <button type="button" className="btn btn-danger" disabled={busy} aria-label={`Delete ${template.spec.label}`}
                    onClick={() => setDeleting(template)}>
                    <Trash2 size={13} aria-hidden="true" /> Delete
                  </button>
                </div>
                <p className="help-p">{template.spec.description}</p>
                <TemplateFigures stats={statsOf(template)} window={statsWindow} />
                <LaunchProblem spec={template.spec} project={project} />
                {template.spec.secretNames.length > 0 && (
                  <p className="help-p">Secrets: {template.spec.secretNames.join(", ")}</p>
                )}
              </section>
            ))}
          </div>
          <div className="row sheet-foot">
            {/* A failed delete or disable is said here, in view however far down the list its template was. */}
            {error && templates !== null && <p className="sheet-foot-note err" role="alert">{error}</p>}
            <button type="button" disabled={busy} onClick={onClose}>Close</button>
            <button type="button" className="primary" disabled={busy || templates === null}
              onClick={() => startEditing({ template: null, slug: "", spec: emptyTemplateSpec() })}>
              <Plus size={14} aria-hidden="true" /> New template
            </button>
          </div>
        </>}
      </div>
      {deleting && (
        <DeleteTemplate template={deleting} project={project} busy={busy} onCancel={() => setDeleting(null)}
          onDisable={() => void disable(deleting)} onDelete={keychain => void remove(deleting, keychain)} />
      )}
    </Modal>
  );
}

/**
 * A template's permission profile as a chip. Unmanaged warns: Hivemind passes its CLI nothing, and a brain cannot widen
 * it when a worker blocks on a permission (docs/worker-templates.md#permissions), so Choose a profile opens the editor
 * at Permissions. A profile its CLI does not get warns too: its workers run as Unmanaged.
 */
function PermissionChip({ spec, disabled, onChoose }: { spec: WorkerTemplateSpec; disabled: boolean; onChoose: () => void }) {
  const profile = templatePermissionProfile(spec);
  if (profile === UNMANAGED_PROFILE) {
    return <>
      <span className="tone-chip warn">Unmanaged · brains cannot widen</span>
      <button type="button" className="text-btn template-choose-profile" disabled={disabled}
        aria-label={`Choose a profile for ${spec.label}`} onClick={onChoose}>Choose a profile</button>
    </>;
  }
  const software = effectiveSoftware(spec.software);
  return permissionProfileApplied(softwareFamily(spec.software), profile)
    ? <span className="tone-chip">{permissionProfileSummary(software, softwareFamily(spec.software), profile)}</span>
    : <span className="tone-chip warn">{PERMISSION_PROFILE_LABELS[profile]} · not applied to {software}</span>;
}

/**
 * Templates side by side over the window: the worst value of each column tinted, thin rows muted. The table scrolls
 * sideways in a narrow sheet, so its region takes the keyboard focus (arrow keys scroll it) and is named after it.
 */
function TemplateComparison({ rows }: { rows: ComparisonRow[] }) {
  const cell = (row: ComparisonRow, metric: ComparedMetric, value: string) => {
    const worst = row.worst.includes(metric);
    return <td className={worst ? "worst" : undefined}>{value}{worst && <span className="sr-only"> (the highest)</span>}</td>;
  };
  return (
    <div className="template-comparison-block">
      <div className="template-stats-scroll" role="region" aria-label="Templates compared" tabIndex={0}>
        <table className="template-stats-table template-comparison">
          <thead>
            <tr><th scope="col">Template</th><th scope="col">Tasks</th><th scope="col">Rework</th><th scope="col">Median to accept</th>
              <th scope="col">Blocks/task</th></tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.templateId} className={row.few ? "few" : undefined}>
                <th scope="row">{row.label}</th>
                <td>{row.tasks}</td>
                {cell(row, "rework", row.rework)}
                {cell(row, "median", row.median)}
                {cell(row, "blocks", row.blocks)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.some(row => row.few) && (
        <p className="help-p">Dimmed: fewer than {FEW_TASKS} tasks, too few to compare, so never marked as the highest. Up to 3
          tasks, rework is a count.</p>
      )}
    </div>
  );
}

/** What Hivemind Server keeps for a template in its Keychain: the names that have a value, or why they cannot be read. */
type StoredSecrets = { names: string[] } | { unavailable: string };

/**
 * The cost of deleting a template, said before it happens: the statistics of its tasks (all time) and the secret values
 * Hivemind Server keeps for it (asked of it, declared or not), or a warning that they stay in the Keychain when it
 * cannot be asked. Delete waits until both are counted, or could not be. Disable instead keeps both and stops brains
 * from using it; its launches still waiting to start are cancelled.
 */
function DeleteTemplate({ template, project, busy, onCancel, onDisable, onDelete }: {
  template: WorkerTemplate; project: Project; busy: boolean; onCancel: () => void; onDisable: () => void;
  /** `keychain`: whether Hivemind Server is asked to remove the template's secret values with it. */
  onDelete: (keychain: boolean) => void;
}) {
  const terminals = useTerminalState();
  const connected = terminals.native && terminals.broker === "connected";
  // null while counting; undefined when the statistics could not be read.
  const [tasks, setTasks] = useState<number | null | undefined>(null);
  // null while Hivemind Server is asked.
  const [stored, setStored] = useState<StoredSecrets | null>(null);
  useEffect(() => {
    let active = true;
    api.workerTemplateStats(project.id, "all")
      .then(view => { if (active) setTasks(view.templates.find(entry => entry.templateId === template.id)?.tasks ?? 0); })
      .catch(() => { if (active) setTasks(undefined); });
    return () => { active = false; };
  }, [project.id, template.id]);
  useEffect(() => {
    const hub = terminalHub();
    if (!terminals.native || !hub) { setStored({ unavailable: "browser" }); return; }
    if (!connected) { setStored({ unavailable: "Hivemind Server is not connected" }); return; }
    let active = true;
    setStored(null);
    hub.templateSecrets(template.id)
      .then(names => { if (active) setStored({ names }); })
      .catch(failure => { if (active) setStored({ unavailable: secretsErrorText(failure) }); });
    return () => { active = false; };
  }, [terminals.native, connected, template.id]);

  const declared = template.spec.secretNames;
  const values = stored && "names" in stored ? stored.names.length : null;
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  // What is known so far goes first; the rest is still being counted.
  const parts = [tasks === undefined ? "Its statistics" : tasks ? plural(tasks, "task of statistics", "tasks of statistics") : null,
    values ? plural(values, "secret value", "secret values") : null].filter((part): part is string => Boolean(part));
  const counting = tasks === null || stored === null;
  const single = parts.length === 1 && parts[0]!.startsWith("1 ");
  const goes = [parts.length ? `${parts.join(" and ")} ${single ? "goes" : "go"} with it.`
    : counting ? "" : values === null ? "It has no statistics yet." : "It has no statistics or secret values yet.",
  counting ? "Counting what goes with it…" : ""].filter(Boolean).join(" ");
  // Values Hivemind Server could not be asked about stay in its Keychain unless it removes them.
  const left = stored && "unavailable" in stored && declared.length > 0
    ? stored.unavailable === "browser"
      ? `Any values saved for its secrets (${declared.join(", ")}) stay in Hivemind Server's Keychain: delete it in Hivemind.app to remove them too.`
      : `Any values saved for its secrets (${declared.join(", ")}) may stay in Hivemind Server's Keychain: ${stored.unavailable}.`
    : null;
  // Known: only when it keeps some. Not known: tried for the declared names (a browser has no Hivemind Server to ask).
  const keychain = values !== null ? values > 0 : declared.length > 0;
  return (
    <Modal usage="screen.worker-templates.delete" onClose={() => { if (!busy) onCancel(); }}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-label={`Delete ${template.spec.label}`}
        aria-describedby="template-delete-what" onClick={event => event.stopPropagation()}>
        <h2>Delete {template.spec.label}?</h2>
        <div id="template-delete-what" className="template-delete-what">
          <p className="help-p">Brains can no longer launch this worker. <span role="status">{goes}</span></p>
          {left && <p className="warn-note"><TriangleAlert size={14} aria-hidden="true" /><span>{left}</span></p>}
          {template.spec.enabled && (
            <p className="help-p">Disable instead keeps it, with its statistics and secret values: brains stop using it until you turn it
              on again. Its launches still waiting to start are cancelled, and a task waiting for a new worker of it is cancelled too.</p>
          )}
        </div>
        <div className="row sheet-foot">
          <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
          {template.spec.enabled && <button type="button" disabled={busy} onClick={onDisable}>Disable instead</button>}
          <button type="button" className="danger" disabled={busy || counting} onClick={() => onDelete(keychain)}>
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** The statistics' period. Under the editor's own Statistics heading the label is only announced, not repeated. */
function StatsWindowSelect({ value, onChange, label = "Statistics" }: { value: TemplateStatsWindow; onChange: (window: TemplateStatsWindow) => void;
  label?: string }) {
  return (
    <label className="template-stats-window">
      {label === "Statistics" ? label : <span className="sr-only">{label}</span>}
      <select value={value} onChange={event => onChange(event.target.value as TemplateStatsWindow)}>
        {TEMPLATE_STATS_WINDOWS.map(window => <option key={window} value={window}>{TEMPLATE_STATS_WINDOW_LABELS[window]}</option>)}
      </select>
    </label>
  );
}

/** The template list's compact figures: tasks, acceptance, rework, time to acceptance and blocks in the window. */
function TemplateFigures({ stats, window }: { stats: TemplateStats | null; window: TemplateStatsWindow }) {
  if (!stats) return null;
  if (stats.tasks === 0) return <p className="help-p template-stats-line">{statsSummary(stats, window)}</p>;
  return (
    <dl className="template-figures template-stats-line">
      {statsFigures(stats).map(figure => <div key={figure.label}><dt>{figure.label}</dt><dd>{figure.value}</dd></div>)}
    </dl>
  );
}

type Statistics = { stats: TemplateStats | null; view: TemplateStatsView | null; error: string; window: TemplateStatsWindow;
  onWindow: (window: TemplateStatsWindow) => void; onRetry: () => void };

/** Statistics that did not load: the list and the editor work without them, and Retry asks again. */
function StatsError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return <p className="err" role="alert">Could not load the statistics: {error.replace(/\.+$/, "")}.{" "}
    <button type="button" className="text-btn" onClick={onRetry}>Retry</button></p>;
}

/** The editor's statistics (docs/worker-templates.md#statistics): every metric, for all launches and per template revision. */
function TemplateStatsDetails({ statistics, currentRevision }: { statistics: Statistics; currentRevision: number }) {
  const { stats, view, error, window } = statistics;
  const cell = (value: number | null, format: (value: number) => string) => value === null ? "–" : format(value);
  const row = (label: string, metrics: TemplateStatsMetrics) => (
    <tr key={label}>
      <th scope="row">{label}</th>
      <td>{metrics.tasks}</td>
      <td>{metrics.accepted}</td>
      <td>{formatRework(metrics)}</td>
      <td>{cell(metrics.reviewRounds, formatRate)}</td>
      <td>{cell(metrics.medianAcceptMs, formatDuration)}</td>
      <td>{cell(metrics.blocks.perTask, formatRate)}</td>
    </tr>
  );
  return (
    <section className="template-stats" aria-label="Statistics">
      <header>
        <span>Statistics</span>
        <StatsWindowSelect value={window} onChange={statistics.onWindow} label="Statistics period" />
      </header>
      {error && <StatsError error={error} onRetry={statistics.onRetry} />}
      {!stats && !error && <p className="help-p" role="status">Loading…</p>}
      {stats && stats.tasks === 0 && <p className="help-p">{statsSummary(stats, window)}</p>}
      {stats && stats.tasks > 0 && <>
        <div className="template-stats-scroll" role="region" aria-label="Statistics by revision" tabIndex={0}>
          <table className="template-stats-table">
            <thead>
              <tr><th scope="col">Launched with</th><th scope="col">Tasks</th><th scope="col">Accepted</th><th scope="col">Rework</th>
                <th scope="col">Review rounds</th><th scope="col">Median to acceptance</th><th scope="col">Blocks per task</th></tr>
            </thead>
            <tbody>
              {row("All revisions", stats)}
              {stats.revisions.map(group => row(revisionLabel(group, currentRevision), group))}
              {stats.mixed && row(MIXED_REVISIONS_LABEL, stats.mixed)}
            </tbody>
          </table>
        </div>
        <p className="help-p">{stats.open} open, {stats.closed} ended without acceptance. {blockSummary(stats)}</p>
        {stats.revisions.some(group => !group.recorded) && (
          <p className="help-p">Earlier launches did not record the template revision they ran; they are shown with the current
            settings.</p>
        )}
        {stats.mixed && (
          <p className="help-p">{MIXED_REVISIONS_LABEL}: tasks whose workers ran more than one revision (a hard resume after an edit,
            or a replacement started from another revision). They count once in All revisions and in no revision row.</p>
        )}
      </>}
      {view && <p className="help-p">Account usage is not shown per template. {view.accountUsage.reason}</p>}
      <p className="help-p">A task counts once, however many of the template's workers had it. Rework is the share of tasks with at
        least one change request, a count up to 3 tasks; time to acceptance runs from when a worker of the template was first
        given the task.</p>
    </section>
  );
}

/** Why a saved template can no longer launch: a rule changed after it was saved (its Software is no longer supported). */
function LaunchProblem({ spec, project }: { spec: WorkerTemplateSpec; project: Project }) {
  const launch = templateCommandPreview(spec, project);
  return launch.ok ? null : <p className="err">{launch.error}. Brains cannot use this template until it is edited.</p>;
}

/** What the page says when the app cannot keep template secrets, from the hub's error. */
export function secretsErrorText(error: unknown): string {
  if (error instanceof TerminalRequestError && error.code === "unknown-type") return "Update Hivemind Server to keep template secrets.";
  return String((error as Error)?.message || error);
}

/**
 * The saved template's secret values, kept by Hivemind Server.app in the macOS Keychain: whether each declared name has
 * one, and a write-only field to set or replace it. Values never come back to the page.
 */
function SecretValues({ template }: { template: WorkerTemplate }) {
  const terminals = useTerminalState();
  const hub = terminalHub();
  const declared = template.spec.secretNames;
  const [stored, setStored] = useState<string[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const connected = terminals.native && terminals.broker === "connected";
  useEffect(() => {
    if (!hub || !connected) return;
    let active = true;
    hub.templateSecrets(template.id)
      .then(names => { if (active) setStored(names); })
      .catch(failure => { if (active) setError(secretsErrorText(failure)); });
    return () => { active = false; };
  }, [hub, connected, template.id]);

  if (declared.length === 0) return null;
  if (!terminals.native) {
    return <p className="help-p">Secret values are entered in Hivemind.app on the Mac, and kept in Hivemind
      Server's Keychain. Hivemind never stores them.</p>;
  }
  const run = async (work: () => Promise<string[]>) => {
    setBusy(true);
    setError("");
    try { setStored(await work()); } catch (failure) { setError(secretsErrorText(failure)); } finally { setBusy(false); }
  };
  const unused = (stored ?? []).filter(name => !declared.includes(name));
  return (
    <fieldset className="template-secrets">
      <legend>Secret values</legend>
      <p className="help-p">Kept by Hivemind Server in the macOS Keychain and handed only to the workers it launches. They are never
        shown again.</p>
      {!connected && <p className="help-p" role="status">Connecting to Hivemind Server…</p>}
      {error && <p className="err" role="alert">{error}</p>}
      {declared.map(name => {
        const saved = stored?.includes(name) ?? false;
        const draft = drafts[name] ?? "";
        const problem = draft ? templateSecretValueProblem(draft) : null;
        return (
          <div key={name} className="template-secret">
            <label>
              {name} <small>{stored === null ? "" : saved ? "saved" : "not set"}</small>
              <input className="mono" type="password" value={draft} autoComplete="off" autoCapitalize="off" autoCorrect="off"
                spellCheck={false} data-1p-ignore="true" data-lpignore="true" aria-label={`Value of ${name}`}
                aria-invalid={problem ? true : undefined}
                placeholder={saved ? "enter a new value to replace it" : "value"}
                onChange={event => setDrafts(old => ({ ...old, [name]: event.target.value }))} />
            </label>
            {problem && <p className="err">{problem}</p>}
            <button type="button" className="btn" disabled={busy || !connected || !draft || Boolean(problem)} aria-label={`Save ${name}`}
              onClick={() => void run(async () => {
                const names = await hub!.setTemplateSecret(template.id, name, draft);
                setDrafts(old => ({ ...old, [name]: "" }));
                return names;
              })}>Save</button>
            {saved && (
              <button type="button" className="btn btn-danger" disabled={busy || !connected} aria-label={`Remove ${name}`}
                onClick={() => void run(() => hub!.deleteTemplateSecrets(template.id, name))}>Remove</button>
            )}
          </div>
        );
      })}
      {unused.length > 0 && (
        <p className="help-p">
          Also kept for names this template no longer declares: {unused.join(", ")}.{" "}
          <button type="button" className="text-btn" disabled={busy || !connected}
            onClick={() => void run(async () => {
              let names = stored ?? [];
              for (const name of unused) names = await hub!.deleteTemplateSecrets(template.id, name);
              return names;
            })}>Remove them</button>
        </p>
      )}
    </fieldset>
  );
}

/** Whether a template holds anything but the defaults in the editor's Advanced section (its slug counts once it is its own). */
function advancedCustomized(spec: WorkerTemplateSpec, slug: string | null): boolean {
  const defaults = emptyTemplateSpec();
  return spec.seniority !== defaults.seniority || spec.focus.trim() !== "" || spec.maxConcurrent !== defaults.maxConcurrent ||
    spec.extraFlags.trim() !== "" || Object.keys(spec.environment).length > 0 || spec.secretNames.length > 0 ||
    (slug !== null && slug !== slugFromName(spec.label));
}

/** The Advanced section's summary while closed: what it holds that is not the default. */
function advancedSummary(spec: WorkerTemplateSpec, slug: string): string {
  const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
  const variables = Object.keys(spec.environment).length;
  return [slug, seniorityLabel(spec.seniority), spec.focus.trim(), `up to ${spec.maxConcurrent} at once`, spec.extraFlags.trim() ? "CLI flags" : "",
    variables ? plural(variables, "variable") : "", spec.secretNames.length ? plural(spec.secretNames.length, "secret") : ""]
    .filter(Boolean).join(" · ");
}

/**
 * Why the secret names and variables in Advanced cannot be saved, checked by the shared schema the server checks with
 * (a name twice, a name a launch may not set, a secret that is also a variable, too many) and against the pinned
 * account. A variable line the field refused is said by the field itself.
 */
export function advancedProblems(draft: WorkerTemplateSpec, environmentParsed: boolean, account: AgentAccount | null): string[] {
  const checked = workerTemplateSpecSchema.safeParse(draft);
  const problems = checked.success ? [] : checked.error.issues
    .filter(issue => issue.path[0] === "secretNames" || (environmentParsed && issue.path[0] === "environment"))
    // A name's own problem already starts with the name.
    .map(issue => issue.message.replace(/^(\w+): \1: /, "$1: "))
    .map(message => `${message[0]!.toUpperCase()}${message.slice(1)}${/[.!?]$/.test(message) ? "" : "."}`);
  const conflict = account ? accountEnvironmentConflict(draft.environment, draft.secretNames, toLaunchAccount(account)) : null;
  return [...new Set([...problems, ...(conflict ? [conflict] : [])])];
}

/** The Advanced control a server refusal names (its field, or the slug), to open Advanced at; null for another field. */
export function advancedFieldOf(message: string): string | null {
  if (/A worker template named \S+ already exists/.test(message)) return "template-slug";
  const field = /^Invalid worker template: (?:spec\.)?(\w+)/.exec(message)?.[1];
  return field ? ADVANCED_CONTROLS[field] ?? null : null;
}

/** The id of each Advanced field's control, by the spec's field name. */
const ADVANCED_CONTROLS: Record<string, string> = { slug: "template-slug", maxConcurrent: "template-max", focus: "template-focus",
  extraFlags: "template-flags", environment: "template-env", secretNames: "template-secrets" };

/**
 * Edit or create a template (docs/worker-templates.md#the-editor): the essentials first, in a two-column grid under
 * headings as in Launch agent; the rest in Advanced, open when it holds more than the defaults or an error. A new
 * template's slug follows its name until Human edits it.
 */
function TemplateEditor({ project, editing, taken, busy, onBusy, sheetError, statistics, onCancel, onSaved }: {
  project: Project;
  editing: Editing;
  /** The other templates' slugs in the project. */
  taken: readonly string[];
  busy: boolean;
  onBusy: (busy: boolean) => void;
  /** The sheet's own error (a failed delete), shown above the form. */
  sheetError: string;
  /** The saved template's statistics; null for a new one. */
  statistics: Statistics | null;
  onCancel: () => void;
  onSaved: () => void;
}) {
  // A saved template keeps its slug: brains and launch records name it. A new one's follows the name until edited.
  const [slugText, setSlugText] = useState<string | null>(editing.template ? editing.slug : null);
  const [spec, setSpec] = useState(editing.spec);
  const [envText, setEnvText] = useState(() => environmentText(editing.spec.environment));
  const [secretsText, setSecretsText] = useState(() => editing.spec.secretNames.join("\n"));
  const [error, setError] = useState("");
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(() => advancedCustomized(editing.spec, editing.template ? editing.slug : null));
  const parsedEnv = useMemo(() => parseLaunchEnvironment(envText), [envText]);
  const draft: WorkerTemplateSpec = { ...spec, environment: parsedEnv.environment, secretNames: secretNamesFrom(secretsText) };
  const set = (patch: Partial<WorkerTemplateSpec>) => setSpec(old => ({ ...old, ...patch }));
  const slug = slugText === null ? slugFromName(spec.label, taken) : slugText.trim();
  const slugProblem = !slug
    ? slugText === null && !spec.label.trim() ? null : "Enter a slug: the name has no letter or digit to make one from."
    : !workerTemplateSlugSchema.safeParse(slug).success ? "A slug is 1–32 lowercase letters, digits and -, starting with a letter or digit."
    : taken.includes(slug) ? `Another template of this project is already ${slug}.` : null;
  const driver = accountDriverForSoftware(spec.software);
  // A driver without accounts shows no select: its launches run as they did before accounts.
  const driverAccounts = driver ? accounts?.accounts.filter(account => account.driver === driver) ?? [] : [];
  // The pinned account decides the command the preview shows; without a pin the policy picks when a worker starts.
  const pinnedAccount = driverAccounts.find(account => account.id === spec.accountId) ?? null;
  const preview = templateCommandPreview(draft, project, pinnedAccount);
  const commandNote = driver && !pinnedAccount ? autoCommandNote(driverAccounts, driver) : null;
  // A hint only: an alias such as codex2 still saves and launches, without an account (docs/accounts.md).
  const aliasWarning = softwareAliasWarning(spec.software, new Set<AccountDriver>(accounts?.accounts.map(account => account.driver) ?? []));
  const secretProblems = advancedProblems(draft, parsedEnv.errors.length === 0, pinnedAccount);
  const advancedProblem = parsedEnv.errors.length > 0 || Boolean(slugProblem) || !preview.ok || secretProblems.length > 0;
  // An error in what Advanced holds opens it, so the reason Save is off is in view.
  useEffect(() => { if (advancedProblem) setAdvancedOpen(true); }, [advancedProblem]);
  // The Advanced control a refused save named: Advanced opens and it takes the focus.
  const [focusControl, setFocusControl] = useState<string | null>(null);
  useEffect(() => {
    if (!focusControl || !advancedOpen) return;
    document.getElementById(focusControl)?.focus();
    setFocusControl(null);
  }, [focusControl, advancedOpen]);
  useEffect(() => {
    let active = true;
    api.accounts()
      .then(view => { if (active) setAccounts(view); })
      .catch(failure => { if (active) setError(String((failure as Error).message || failure)); });
    // Without the list, no Host field: the template's workers run on this Mac, as before hosts.
    api.hosts().then(view => { if (active) setHosts(view.hosts); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  // This Mac leaves the field out of a template that never had one, so it saves as it did before hosts.
  const setHost = (hostId: string) => setSpec(old => {
    const { hostId: _previous, ...rest } = old;
    return hostId ? { ...rest, hostId } : editing.spec.hostId === undefined ? rest : { ...rest, hostId: null };
  });
  // A pin follows Software only while the driver stays the pinned account's; otherwise the server would refuse the save.
  const setSoftware = (software: string) => setSpec(old => {
    const pinned = accounts?.accounts.find(account => account.id === old.accountId);
    const moved = pinned !== undefined && accountDriverForSoftware(software) !== pinned.driver;
    return { ...old, software, ...(moved ? { accountId: null } : {}) };
  });
  const canSave = !busy && slug && !slugProblem && spec.label.trim() && spec.description.trim() && parsedEnv.errors.length === 0 && preview.ok &&
    secretProblems.length === 0;
  // A template saved before profiles reads as Unmanaged, which stays on offer; a new one starts with Development.
  const profile = templatePermissionProfile(spec);
  const family = softwareFamily(spec.software);
  // Permission blocks of the template's tasks in the statistics' window (docs/worker-templates.md#statistics).
  const permissionBlocks = statistics?.stats?.blocks.byReason.permission ?? 0;

  const save = async () => {
    onBusy(true);
    setError("");
    try {
      if (editing.template) await api.updateWorkerTemplate(editing.template.id, { expectedRevision: editing.template.revision, slug: slug.trim(), spec: draft });
      else await api.createWorkerTemplate(project.id, { slug: slug.trim(), spec: draft });
      onSaved();
    } catch (failure) {
      const message = String((failure as Error).message || failure);
      setError(message);
      // A field in Advanced the server refused: open it there, so the field is in view.
      const control = advancedFieldOf(message);
      if (control) {
        setAdvancedOpen(true);
        setFocusControl(control);
      }
    } finally {
      onBusy(false);
    }
  };

  // The form scrolls in the sheet's body; Cancel and Save stay in its footer, Save naming the form.
  return <>
    <div className="sheet-body">
    {sheetError && <p className="err" role="alert">{sheetError}</p>}
    <form id="template-editor-form" className="template-editor" aria-label={editing.template ? `Edit ${editing.template.spec.label}` : "New worker template"}
      onSubmit={event => { event.preventDefault(); if (canSave) void save(); }}>
      <h3 className="template-editor-heading">Template</h3>
      <label className="wide">
        Name
        <input value={spec.label} maxLength={80} onChange={event => set({ label: event.target.value })} placeholder="Codex senior"
          autoFocus={editing.focus !== "permissions"} />
      </label>
      <label className="wide">
        When to use it
        <textarea rows={2} value={spec.description} maxLength={500} onChange={event => set({ description: event.target.value })}
          placeholder="Shown to brains: which tasks this worker suits" />
      </label>

      <h3 className="template-editor-heading">Agent</h3>
      <label>
        Software
        <input className="mono" value={spec.software} onChange={event => setSoftware(event.target.value)}
          placeholder="codex, codex2, claude…" autoComplete="off" spellCheck={false} />
      </label>
      <ModelSelect software={spec.software} model={spec.model} effort={spec.effort}
        onChange={next => set({ model: next.model, effort: next.effort as WorkerTemplateSpec["effort"] })} />
      {driver && accounts && driverAccounts.length > 0 && (
        <label>
          Account
          <select value={spec.accountId ?? ""} onChange={event => set({ accountId: event.target.value || null })}>
            <option value="">Follow the {accounts.policies[driver] === "balanced" ? "Balanced" : "Sequential"} policy</option>
            {driverAccounts.map(account => (
              <option key={account.id} value={account.id}>
                {account.command === driver ? account.label : `${account.label} (${account.command})`}
              </option>
            ))}
          </select>
        </label>
      )}
      {(hosts.length > 0 || spec.hostId) && (
        <label>
          Host
          <select value={spec.hostId ?? ""} onChange={event => setHost(event.target.value)}>
            <option value="">This Mac</option>
            {hosts.map(host => <option key={host.id} value={host.id}>{host.label}</option>)}
            {spec.hostId && !hosts.some(host => host.id === spec.hostId) && <option value={spec.hostId}>Removed host</option>}
          </select>
        </label>
      )}
      {aliasWarning && (
        <p className="warn-note" role="status"><TriangleAlert size={14} aria-hidden="true" /><span>{aliasWarning}</span></p>
      )}

      <h3 className="template-editor-heading">Access</h3>
      <label>
        Permissions
        <select value={profile} aria-describedby="template-permission-help" autoFocus={editing.focus === "permissions"}
          onChange={event => set({ permissionProfile: event.target.value as TemplatePermissionProfile })}>
          {TEMPLATE_PERMISSION_PROFILES.map(value => <option key={value} value={value}>{PERMISSION_PROFILE_LABELS[value]}</option>)}
        </select>
      </label>
      <p className="template-permission-blocks">
        {permissionBlocks > 0 && statistics && (
          <span className="tone-chip warn">
            {permissionBlocks} permission {permissionBlocks === 1 ? "block" : "blocks"} · {TEMPLATE_STATS_WINDOW_LABELS[statistics.window].toLowerCase()}
          </span>
        )}
      </p>
      <p className="help-p" id="template-permission-help">
        {/* Unmanaged's description already says nothing is passed; a profile its CLI does not get promises nothing, so only
            the effect, which says so, is shown. */}
        {profile === UNMANAGED_PROFILE ? PERMISSION_PROFILE_DESCRIPTIONS[profile]
          : `${permissionProfileApplied(family, profile) ? `${PERMISSION_PROFILE_DESCRIPTIONS[profile]} ` : ""}${permissionProfileEffect(family, profile)}`}
      </p>
      {isPermissionProfile(profile) && family === "claude" && (
        <details className="settings-disclosure sheet-disclosure">
          <summary><ChevronRight size={14} aria-hidden="true" /><span>Claude's permission rules</span></summary>
          <section className="launch-preview" aria-label="Claude's permission rules">
            <pre className="launch-pre" tabIndex={0}>{JSON.stringify({ permissions: claudePermissions(profile) }, null, 2)}</pre>
          </section>
        </details>
      )}
      <label className="check">
        <input type="checkbox" checked={spec.enabled} onChange={event => set({ enabled: event.target.checked })} />
        Brains may use this template
      </label>
      {editing.template?.spec.enabled && !spec.enabled && (
        <p className="help-p">Saving cancels its launches still waiting to start, and a task waiting for a new worker of it is cancelled
          too.</p>
      )}

      <details className="settings-disclosure sheet-disclosure template-advanced" open={advancedOpen}
        onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          <span>Advanced</span>
          {advancedProblem && <span className="tone-chip warn">Needs a fix</span>}
          <small>{advancedSummary(draft, slug)}</small>
        </summary>
        <div className="template-editor-grid">
          <label>
            Slug
            <input id="template-slug" className="mono" value={slug} maxLength={32} aria-invalid={slugProblem ? true : undefined}
              aria-describedby="template-slug-help" onChange={event => setSlugText(event.target.value.toLowerCase())}
              placeholder="codex-senior" autoComplete="off" spellCheck={false} />
          </label>
          <label>
            At most at once
            <input id="template-max" type="number" min={1} max={8} step={1} value={spec.maxConcurrent}
              onChange={event => set({ maxConcurrent: Math.max(1, Math.min(8, Math.trunc(Number(event.target.value) || 1))) })} />
          </label>
          {slugProblem
            ? <p className="err" id="template-slug-help" role="alert">{slugProblem}</p>
            : <p className="help-p" id="template-slug-help">{editing.template
              ? "How brains name this template. Changing it does not change the statistics."
              : slugText === null ? "Made from the name. How brains name this template." : "How brains name this template."}</p>}
          <fieldset className="launch-seg">
            <legend>Seniority</legend>
            <div className="seg">
              {(["senior", "mid", "junior"] as const).map(value => (
                <label key={value} className={spec.seniority === value ? "on" : ""}>
                  <input type="radio" className="sr-only" name="template-seniority" value={value} checked={spec.seniority === value}
                    onChange={() => set({ seniority: value as Seniority })} />
                  {seniorityLabel(value)}
                </label>
              ))}
            </div>
          </fieldset>
          <label>
            Focus
            <input id="template-focus" value={spec.focus} maxLength={80} onChange={event => set({ focus: event.target.value })} placeholder="optional, e.g. frontend" />
          </label>
          <label className="wide">
            CLI flags
            <input id="template-flags" className="mono" value={spec.extraFlags} onChange={event => set({ extraFlags: event.target.value })}
              placeholder="optional, e.g. --auto" autoComplete="off" spellCheck={false} />
          </label>
          <label className="launch-env">
            Environment variables
            <textarea id="template-env" className="mono" rows={3} value={envText} onChange={event => setEnvText(event.target.value)}
              placeholder={"optional — one NAME=value per line"} autoComplete="off" spellCheck={false}
              aria-invalid={parsedEnv.errors.length ? true : undefined} />
          </label>
          <label>
            Secret names
            <textarea id="template-secrets" className="mono" rows={3} value={secretsText} onChange={event => setSecretsText(event.target.value)}
              placeholder={"optional — one per line, e.g. GITHUB_TOKEN"} autoComplete="off" spellCheck={false}
              aria-invalid={secretProblems.length ? true : undefined} aria-describedby={secretProblems.length ? "template-secrets-problems" : undefined} />
          </label>
          {parsedEnv.errors.length > 0 && (
            <p className="err" role="alert">{parsedEnv.errors.map((line, i) => <span key={i}>{i > 0 && <br />}{line}</span>)}</p>
          )}
          {secretProblems.length > 0 && (
            <p className="err" id="template-secrets-problems" role="alert">
              {secretProblems.map((line, i) => <span key={i}>{i > 0 && <br />}{line}</span>)}
            </p>
          )}
          {editing.template
            ? <SecretValues template={editing.template} />
            : <p className="help-p">Only the names are saved with the template. Save it, then enter their values here.</p>}
          <section className="launch-preview template-preview" aria-label="Command preview">
            <header><span>Command preview</span></header>
            {/* Focusable, so a long command scrolls from the keyboard too. */}
            {preview.ok ? <pre className="launch-pre" tabIndex={0} role="region" aria-label="Command">
              {preview.text}{preview.prompt !== null && <span className="template-prompt-arg"> &apos;&lt;prompt&gt;&apos;</span>}
            </pre> : <p className="err">{preview.error}</p>}
            {preview.ok && preview.prompt !== null && (
              <details className="template-prompt sheet-disclosure">
                <summary><ChevronRight size={14} aria-hidden="true" /><span>Prompt</span></summary>
                <pre className="launch-pre" tabIndex={0} role="region" aria-label="Prompt">{preview.prompt}</pre>
              </details>
            )}
            {commandNote && <p className="help-p">{commandNote}</p>}
            <p className="help-p">Hivemind adds the prompt that joins the worker to its task when a brain launches it.</p>
          </section>
        </div>
      </details>
      {statistics && editing.template && <TemplateStatsDetails statistics={statistics} currentRevision={editing.template.revision} />}
    </form>
    </div>
    <div className="row sheet-foot">
      {/* Beside Save, in view wherever the form is scrolled: a refused save, or accounts that did not load. */}
      {error && <p className="sheet-foot-note err" role="alert">{error}</p>}
      <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="submit" form="template-editor-form" className="primary" disabled={!canSave}>{busy ? "Saving…" : "Save template"}</button>
    </div>
  </>;
}
