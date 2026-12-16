import { ChevronRight, Copy, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Project, Seniority } from "../src/shared/types.ts";
import { buildLaunchCommand, buildLaunchPrompt, effectiveSoftware, shSingleQuote, softwareFamily, type LaunchInput }
  from "../src/shared/launch-prompt.ts";
import { launchEnvironmentPrefix, parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { accountDriverForSoftware, autoCommandNote, softwareAliasWarning, type AccountDriver, type AgentAccount } from "../src/shared/accounts.ts";
import type { WorkerTemplate, WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { TEMPLATE_STATS_WINDOWS, TEMPLATE_STATS_WINDOW_LABELS, type TemplateStats, type TemplateStatsMetrics, type TemplateStatsView,
  type TemplateStatsWindow } from "../src/shared/template-stats.ts";
import { DEFAULT_TEMPLATE_PROFILE, PERMISSION_PROFILE_DESCRIPTIONS, PERMISSION_PROFILE_LABELS, TEMPLATE_PERMISSION_PROFILES,
  claudePermissions, isPermissionProfile, permissionProfileApplied, permissionProfileEffect, permissionProfileSummary, templatePermissionProfile,
  type TemplatePermissionProfile } from "../src/shared/permission-profiles.ts";
import { api, type AccountsView } from "./api.ts";
import { Modal } from "./Modal.tsx";
import { ModelSelect } from "./ModelSelect.tsx";
import { templateSecretValueProblem } from "./native-bridge.ts";
import { TerminalRequestError, terminalHub, useTerminalState } from "./use-terminal.ts";
import { blockSummary, formatDuration, formatRate, formatShare, MIXED_REVISIONS_LABEL, revisionLabel, statsSummary }
  from "./template-stats.ts";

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

const describe = (spec: WorkerTemplateSpec) =>
  [spec.software, spec.model && (spec.effort ? `${spec.model} · ${spec.effort}` : spec.model), spec.seniority,
    `up to ${spec.maxConcurrent} at once`,
    permissionProfileSummary(effectiveSoftware(spec.software), softwareFamily(spec.software), templatePermissionProfile(spec))].filter(Boolean).join(" · ");

type Editing = { template: WorkerTemplate | null; slug: string; spec: WorkerTemplateSpec };

/** Project settings → Worker templates: the workers this project's brains may launch. */
export function WorkerTemplatesSheet({ project, onClose }: { project: Project; onClose: () => void }) {
  const [templates, setTemplates] = useState<WorkerTemplate[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<WorkerTemplate | null>(null);
  const [reload, setReload] = useState(0);
  const [statsWindow, setStatsWindow] = useState<TemplateStatsWindow>("30d");
  const [stats, setStats] = useState<TemplateStatsView | null>(null);
  const [statsError, setStatsError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    api.workerTemplates(project.slug)
      .then(result => { if (active) setTemplates(result.templates); })
      .catch(failure => { if (active) setError(String(failure.message || failure)); });
    return () => { active = false; };
  }, [project.slug, reload]);
  // Statistics load apart: the list and the editor work without them.
  useEffect(() => {
    let active = true;
    setStatsError("");
    api.workerTemplateStats(project.slug, statsWindow)
      .then(view => { if (active) setStats(view); })
      .catch(failure => { if (active) { setStats(null); setStatsError(String(failure.message || failure)); } });
    return () => { active = false; };
  }, [project.slug, statsWindow, reload]);
  const statsOf = (template: WorkerTemplate) => stats?.window === statsWindow
    ? stats.templates.find(entry => entry.templateId === template.id) ?? null : null;

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteWorkerTemplate(deleting.id, deleting.revision);
      setDeleting(null);
      setReload(value => value + 1);
      const hub = terminalHub();
      if (hub && deleting.spec.secretNames.length > 0) {
        await hub.deleteTemplateSecrets(deleting.id, null).catch(failure =>
          setError(`The template is deleted, but its secret values are still in the Keychain: ${secretsErrorText(failure)}`));
      }
    } catch (failure) {
      setError(String((failure as Error).message || failure));
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={() => { if (!busy && !editing && !deleting) onClose(); }}>
      <div className="sheet sheet-wide worker-templates" role="dialog" aria-modal="true" aria-label={`Worker templates for ${project.name}`}
        onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <div>
            <h2>{project.name} · Worker templates</h2>
            <p>The workers this project's brains may launch, one per task. Nothing launches from here.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          {error && <p className="err" role="alert">{error}</p>}
          {editing ? (
            <TemplateEditor project={project} editing={editing} busy={busy} onBusy={setBusy}
              statistics={editing.template ? { stats: statsOf(editing.template), view: stats, error: statsError, window: statsWindow,
                onWindow: setStatsWindow } : null}
              onCancel={() => setEditing(null)}
              onSaved={() => { setEditing(null); setReload(value => value + 1); }} />
          ) : <>
            {templates === null && !error && <p role="status">Loading…</p>}
            {templates?.length === 0 && (
              <p className="help-p">No templates yet. Add one for each kind of worker brains should be able to launch.</p>
            )}
            {Boolean(templates?.length) && <StatsWindowSelect value={statsWindow} onChange={setStatsWindow} />}
            {statsError && <p className="err" role="alert">Statistics: {statsError}</p>}
            {templates?.map(template => (
              <section key={template.id} className="settings-card template-card" aria-label={template.spec.label}>
                <div className="template-card-title">
                  <strong>{template.spec.label}</strong>
                  <code>{template.slug}</code>
                  {!template.spec.enabled && <span className="tone-chip muted">Disabled</span>}
                </div>
                <p className="template-card-meta">{describe(template.spec)}</p>
                <div className="template-card-actions">
                  <button type="button" className="btn" disabled={busy} aria-label={`Edit ${template.spec.label}`}
                    onClick={() => setEditing({ template, slug: template.slug, spec: structuredClone(template.spec) })}>
                    <Pencil size={13} aria-hidden="true" /> Edit
                  </button>
                  <button type="button" className="btn" disabled={busy} aria-label={`Duplicate ${template.spec.label}`}
                    onClick={() => setEditing({ template: null, slug: `${template.slug}-copy`.slice(0, 32),
                      spec: { ...structuredClone(template.spec), label: `${template.spec.label} (copy)`.slice(0, 80) } })}>
                    <Copy size={13} aria-hidden="true" /> Duplicate
                  </button>
                  <button type="button" className="btn btn-danger" disabled={busy} aria-label={`Delete ${template.spec.label}`}
                    onClick={() => setDeleting(template)}>
                    <Trash2 size={13} aria-hidden="true" /> Delete
                  </button>
                </div>
                <p className="help-p">{template.spec.description}</p>
                <TemplateStatsLine stats={statsOf(template)} window={statsWindow} />
                <LaunchProblem spec={template.spec} project={project} />
                {template.spec.secretNames.length > 0 && (
                  <p className="help-p">Secrets: {template.spec.secretNames.join(", ")}</p>
                )}
              </section>
            ))}
          </>}
        </div>
        {!editing && (
          <div className="row">
            <button type="button" className="primary" disabled={busy || templates === null}
              onClick={() => setEditing({ template: null, slug: "", spec: emptyTemplateSpec() })}>
              <Plus size={14} aria-hidden="true" /> New template
            </button>
            <button type="button" disabled={busy} onClick={onClose}>Close</button>
          </div>
        )}
      </div>
      {deleting && (
        <Modal onClose={() => { if (!busy) setDeleting(null); }}>
          <div className="sheet" role="alertdialog" aria-modal="true" aria-label={`Delete ${deleting.spec.label}`}
            onClick={event => event.stopPropagation()}>
            <h2>Delete {deleting.spec.label}?</h2>
            <p className="help-p">Brains can no longer launch this worker. Workers already running are not affected.</p>
            <div className="row">
              <button type="button" disabled={busy} onClick={() => setDeleting(null)}>Cancel</button>
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                {busy ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  );
}

function StatsWindowSelect({ value, onChange }: { value: TemplateStatsWindow; onChange: (window: TemplateStatsWindow) => void }) {
  return (
    <label className="template-stats-window">
      Statistics
      <select value={value} onChange={event => onChange(event.target.value as TemplateStatsWindow)}>
        {TEMPLATE_STATS_WINDOWS.map(window => <option key={window} value={window}>{TEMPLATE_STATS_WINDOW_LABELS[window]}</option>)}
      </select>
    </label>
  );
}

/** The template list's compact statistics: tasks, acceptance, rework, time to acceptance and blocks in the window. */
function TemplateStatsLine({ stats, window }: { stats: TemplateStats | null; window: TemplateStatsWindow }) {
  if (!stats) return null;
  return <p className="help-p template-stats-line">{statsSummary(stats, window)}</p>;
}

type Statistics = { stats: TemplateStats | null; view: TemplateStatsView | null; error: string; window: TemplateStatsWindow;
  onWindow: (window: TemplateStatsWindow) => void };

/** The editor's statistics (docs/worker-templates.md#statistics): every metric, for all launches and per template revision. */
function TemplateStatsDetails({ statistics, currentRevision }: { statistics: Statistics; currentRevision: number }) {
  const { stats, view, error, window } = statistics;
  const cell = (value: number | null, format: (value: number) => string) => value === null ? "–" : format(value);
  const row = (label: string, metrics: TemplateStatsMetrics) => (
    <tr key={label}>
      <th scope="row">{label}</th>
      <td>{metrics.tasks}</td>
      <td>{metrics.accepted}</td>
      <td>{cell(metrics.reworkShare, formatShare)}</td>
      <td>{cell(metrics.reviewRounds, formatRate)}</td>
      <td>{cell(metrics.medianAcceptMs, formatDuration)}</td>
      <td>{cell(metrics.blocks.perTask, formatRate)}</td>
    </tr>
  );
  return (
    <section className="template-stats" aria-label="Statistics">
      <header>
        <span>Statistics</span>
        <StatsWindowSelect value={window} onChange={statistics.onWindow} />
      </header>
      {error && <p className="err" role="alert">{error}</p>}
      {!stats && !error && <p className="help-p" role="status">Loading…</p>}
      {stats && stats.tasks === 0 && <p className="help-p">{statsSummary(stats, window)}</p>}
      {stats && stats.tasks > 0 && <>
        <div className="template-stats-scroll">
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
        <p className="help-p">{stats.open} open, {stats.closed} ended without acceptance. Blocks: {blockSummary(stats)}</p>
        {stats.revisions.some(group => !group.recorded) && (
          <p className="help-p">Earlier launches did not record the template revision they ran; they are shown with the current
            settings.</p>
        )}
        {stats.mixed && (
          <p className="help-p">{MIXED_REVISIONS_LABEL}: tasks whose workers ran more than one revision (a hard resume after an edit,
            or a replacement started from another revision). They count once in All revisions and in no revision row.</p>
        )}
      </>}
      {view && <p className="help-p">Account usage: {view.accountUsage.reason}</p>}
      <p className="help-p">A task counts once, however many of the template's workers had it. Rework is the share of tasks with at
        least one change request; time to acceptance runs from when a worker of the template was first given the task.</p>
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

function TemplateEditor({ project, editing, busy, onBusy, statistics, onCancel, onSaved }: {
  project: Project;
  editing: Editing;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  /** The saved template's statistics; null for a new one. */
  statistics: Statistics | null;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [slug, setSlug] = useState(editing.slug);
  const [spec, setSpec] = useState(editing.spec);
  const [envText, setEnvText] = useState(() => environmentText(editing.spec.environment));
  const [secretsText, setSecretsText] = useState(() => editing.spec.secretNames.join("\n"));
  const [error, setError] = useState("");
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const parsedEnv = useMemo(() => parseLaunchEnvironment(envText), [envText]);
  const draft: WorkerTemplateSpec = { ...spec, environment: parsedEnv.environment, secretNames: secretNamesFrom(secretsText) };
  const set = (patch: Partial<WorkerTemplateSpec>) => setSpec(old => ({ ...old, ...patch }));
  const driver = accountDriverForSoftware(spec.software);
  // A driver without accounts shows no select: its launches run as they did before accounts.
  const driverAccounts = driver ? accounts?.accounts.filter(account => account.driver === driver) ?? [] : [];
  // The pinned account decides the command the preview shows; without a pin the policy picks when a worker starts.
  const pinnedAccount = driverAccounts.find(account => account.id === spec.accountId) ?? null;
  const preview = templateCommandPreview(draft, project, pinnedAccount);
  const commandNote = driver && !pinnedAccount ? autoCommandNote(driverAccounts, driver) : null;
  // A hint only: an alias such as codex2 still saves and launches, without an account (docs/accounts.md).
  const aliasWarning = softwareAliasWarning(spec.software, new Set<AccountDriver>(accounts?.accounts.map(account => account.driver) ?? []));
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
  const canSave = !busy && slug.trim() && spec.label.trim() && spec.description.trim() && parsedEnv.errors.length === 0 && preview.ok;
  // A template saved before profiles reads as Unmanaged, which stays on offer; a new one starts with Development.
  const profile = templatePermissionProfile(spec);

  const save = async () => {
    onBusy(true);
    setError("");
    try {
      if (editing.template) await api.updateWorkerTemplate(editing.template.id, { expectedRevision: editing.template.revision, slug: slug.trim(), spec: draft });
      else await api.createWorkerTemplate(project.slug, { slug: slug.trim(), spec: draft });
      onSaved();
    } catch (failure) {
      setError(String((failure as Error).message || failure));
    } finally {
      onBusy(false);
    }
  };

  return (
    <form className="template-editor" aria-label={editing.template ? `Edit ${editing.template.spec.label}` : "New worker template"}
      onSubmit={event => { event.preventDefault(); if (canSave) void save(); }}>
      <label>
        Name
        <input value={spec.label} maxLength={80} onChange={event => set({ label: event.target.value })} placeholder="Codex senior" autoFocus />
      </label>
      <label>
        Slug
        <input className="mono" value={slug} maxLength={32} onChange={event => setSlug(event.target.value.toLowerCase())}
          placeholder="codex-senior" autoComplete="off" spellCheck={false} />
      </label>
      <label>
        When to use it
        <textarea rows={2} value={spec.description} maxLength={500} onChange={event => set({ description: event.target.value })}
          placeholder="Shown to brains: which tasks this worker suits" />
      </label>
      <label>
        Software
        <input className="mono" value={spec.software} onChange={event => setSoftware(event.target.value)}
          placeholder="codex, codex2, claude…" autoComplete="off" spellCheck={false} />
      </label>
      {aliasWarning && <p className="help-p" role="status">{aliasWarning}</p>}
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
      <ModelSelect software={spec.software} model={spec.model} effort={spec.effort}
        onChange={next => set({ model: next.model, effort: next.effort as WorkerTemplateSpec["effort"] })} />
      <label>
        CLI flags
        <input className="mono" value={spec.extraFlags} onChange={event => set({ extraFlags: event.target.value })}
          placeholder="optional, e.g. --auto" autoComplete="off" spellCheck={false} />
      </label>
      <label>
        Permissions
        <select value={profile} aria-describedby="template-permission-help"
          onChange={event => set({ permissionProfile: event.target.value as TemplatePermissionProfile })}>
          {TEMPLATE_PERMISSION_PROFILES.map(value => <option key={value} value={value}>{PERMISSION_PROFILE_LABELS[value]}</option>)}
        </select>
      </label>
      <p className="help-p" id="template-permission-help">
        {/* A profile its CLI does not get promises nothing: only the effect, which says so, is shown. */}
        {permissionProfileApplied(softwareFamily(spec.software), profile) ? `${PERMISSION_PROFILE_DESCRIPTIONS[profile]} ` : ""}
        {permissionProfileEffect(softwareFamily(spec.software), profile)}
      </p>
      {isPermissionProfile(profile) && softwareFamily(spec.software) === "claude" && (
        <details className="settings-disclosure sheet-disclosure">
          <summary><ChevronRight size={14} aria-hidden="true" /><span>Claude's permission rules</span></summary>
          <section className="launch-preview" aria-label="Claude's permission rules">
            <pre className="launch-pre" tabIndex={0}>{JSON.stringify({ permissions: claudePermissions(profile) }, null, 2)}</pre>
          </section>
        </details>
      )}
      <fieldset className="launch-seg">
        <legend>Seniority</legend>
        <div className="seg">
          {(["senior", "mid", "junior"] as const).map(value => (
            <label key={value} className={spec.seniority === value ? "on" : ""}>
              <input type="radio" className="sr-only" name="template-seniority" value={value} checked={spec.seniority === value}
                onChange={() => set({ seniority: value as Seniority })} />
              {value}
            </label>
          ))}
        </div>
      </fieldset>
      <label>
        Focus
        <input value={spec.focus} maxLength={80} onChange={event => set({ focus: event.target.value })} placeholder="optional, e.g. frontend" />
      </label>
      <label>
        At most at once
        <input type="number" min={1} max={8} step={1} value={spec.maxConcurrent}
          onChange={event => set({ maxConcurrent: Math.max(1, Math.min(8, Math.trunc(Number(event.target.value) || 1))) })} />
      </label>
      <label className="launch-env">
        Environment variables
        <textarea className="mono" rows={3} value={envText} onChange={event => setEnvText(event.target.value)}
          placeholder={"optional — one NAME=value per line"} autoComplete="off" spellCheck={false}
          aria-invalid={parsedEnv.errors.length ? true : undefined} />
      </label>
      {parsedEnv.errors.length > 0 && (
        <p className="err" role="alert">{parsedEnv.errors.map((line, i) => <span key={i}>{i > 0 && <br />}{line}</span>)}</p>
      )}
      <label>
        Secret names
        <textarea className="mono" rows={2} value={secretsText} onChange={event => setSecretsText(event.target.value)}
          placeholder={"optional — one per line, e.g. GITHUB_TOKEN"} autoComplete="off" spellCheck={false} />
      </label>
      {editing.template
        ? <SecretValues template={editing.template} />
        : <p className="help-p">Only the names are saved with the template. Save it, then enter their values here.</p>}
      <label className="check">
        <input type="checkbox" checked={spec.enabled} onChange={event => set({ enabled: event.target.checked })} />
        Brains may use this template
      </label>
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
      {statistics && editing.template && <TemplateStatsDetails statistics={statistics} currentRevision={editing.template.revision} />}
      {error && <p className="err" role="alert">{error}</p>}
      <div className="row">
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary" disabled={!canSave}>{busy ? "Saving…" : "Save template"}</button>
      </div>
    </form>
  );
}
