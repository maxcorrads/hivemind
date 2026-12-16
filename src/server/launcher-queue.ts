import { createHash, randomUUID } from "node:crypto";
import { HiveError, type Agent, type Project } from "../shared/types.ts";
import { buildLaunchCommand, effectiveSoftware, projectLaunchTools, sanitizeConversation, softwareFamily, type LaunchInput } from "../shared/launch-prompt.ts";
import { UNMANAGED_PROFILE, isPermissionProfile, isTemplatePermissionProfile, permissionProfileApplication, permissionProfileRank,
  templatePermissionProfile, type PermissionProfile, type TemplatePermissionProfile } from "../shared/permission-profiles.ts";
import { terminalSessionName } from "../shared/terminal-session.ts";
import type { WorkerTemplate } from "../shared/worker-templates.ts";
import { templateLaunchSnapshot } from "../shared/template-stats.ts";
import { accountDriverForSoftware, accountEnvironmentConflict, toLaunchAccount, type LaunchAccount } from "../shared/accounts.ts";
import type { AccountStore } from "./accounts.ts";
import { launchContext } from "./launch-context.ts";
import type { HostCatalog } from "./host-catalog.ts";
import type { Core } from "./services/ports.ts";
import { LauncherQueueCipher } from "./launcher-queue-crypto.ts";

/** A request starts `approved`: queued for Hivemind Server.app, which launches it without asking Human. */
type RequestState = "approved" | "launching" | "launched" | "failed" | "cancelled" | "expired";
type RequestRow = { id: string; project_id: string; brain_id: string; template_id: string | null; template_snapshot: string; task_id: string | null;
  job_id: string | null; agent_id: string; ticket_hash: string; state: RequestState; reason: string | null;
  requested_at: number; session: string | null; error: string | null;
  launch_kind: "claim" | "resume"; host_id: string | null;
  /** The profile a relaunch gave the worker (docs/worker-templates.md#permissions); NULL for every other launch. */
  permission_profile: string | null;
  /** The profile the launch was handed out with, `unmanaged` included; NULL before it was, and for launches before profiles. */
  launched_profile: string | null;
  /** The task event of the permission block a relaunch answers; NULL for every other launch. */
  block_event_id: string | null;
  /** The tmux creation time (Unix ms) of the session the launch started, as Server.app reported it; NULL when unknown. */
  session_created_at: number | null };
type CommandRow = { id: string; request_id: string | null; kind: "launch" | "kill";
  state: "queued" | "dispatched" | "done" | "failed" | "cancelled"; payload: string;
  created_at: number; updated_at: number; error: string | null };
/** A command as next() reads it, with its request's host, session and that session's creation time (NULL without a request). */
type QueuedCommand = CommandRow & { host_id: string | null; request_session: string | null; session_created_at: number | null };

export type LaunchRequestView = { id: string; projectId: string; brainId: string; templateId: string; templateLabel: string;
  taskId: string | null; jobId: string | null; agentId: string; state: RequestState; reason: string | null;
  launchKind: "claim" | "resume";
  requestedAt: number; session: string | null; error: string | null;
  /** The remote host the worker runs on (docs/remote-hosts.md#launch), null for this Mac; `hostWaiting` while it cannot take the launch. */
  hostId: string | null; hostWaiting: boolean;
  /** The wider permission profile this launch relaunches its worker with (docs/worker-templates.md#permissions), else null. */
  permissionProfile: PermissionProfile | null;
  /** The permission profile the launch was handed to Hivemind Server.app with; null until then, and before profiles. */
  launchedProfile: TemplatePermissionProfile | null };
/**
 * What a relaunch's launch command carries besides `resume`, sealed: the CLI conversation it continues, the command
 * (`software`) and account (`accountId`, null for none) that conversation was found for. The launch drops the
 * conversation when it would run another account, and fails when the template's command changed since.
 */
export type RelaunchConversation = { id: string; software: string; accountId: string | null };
/** How long a relaunched worker may take to rejoin before its brain may answer the same block again. */
export const RELAUNCH_STARTUP_MS = 10 * 60_000;
/**
 * `account`: the template launch's resolved account; `host`: the remote host it runs on. Each is omitted when none, so
 * the native journal's digest of a command without them is unchanged.
 *
 * A kill's `createdAt` is the tmux creation time its launch reported (launch_requests.session_created_at), with the
 * launch's `host` (absent for this Mac): Server.app then closes only the session with that host, name and creation
 * time, and reports `killed` when that session is gone even if another one holds the name now. Without it, as for a
 * launch whose time is unknown, the kill closes whatever session has the name, as before.
 */
export type LauncherCommand = { id: string; kind: "launch"; requestId: string; templateId: string;
  project: string; agent: string; title: string; session: string; command: string; cwd: string | null;
  environment?: Record<string, string>; account?: LaunchAccount; host?: string } |
  { id: string; kind: "kill"; session: string; host?: string; createdAt?: number };
/** What Server.app reports for a dispatched command; `createdAt` only with a launch's `launched` (see LauncherCommand). */
export type LauncherResult = { status: "launched" | "failed" | "killed"; session?: string; createdAt?: number; error?: string };

export type LauncherQueueDeps = Core & { readonly home: string;
  readonly identity: { getAgent(id: string): Agent; archiveTaskWorker(agentId: string): Agent; suspendSession(agentId: string): Agent;
    templateWorkerCount(templateId: string): number; templateWorkersStarted(templateId: string): number };
  readonly projects: { getProject(id: string): Project & { maxPermissionProfile?: PermissionProfile } };
  readonly workerTemplates: { get(id: string): WorkerTemplate };
  readonly accounts: Pick<AccountStore, "resolve">;
  readonly hosts: Pick<HostCatalog, "get">;
  readonly lifecycle: { expireReservation(agentId: string): void };
  readonly tasks: { get(actor: Agent, taskId: string): { workerId: string; jobId?: string | null };
    launchOutcome(taskId: string, requestId: string, workerId: string, state: "launched" | "failed" | "expired"): void;
    resumeOutcome(taskId: string, requestId: string, workerId: string, state: "launched" | "failed" | "expired"): void;
    relaunchOutcome(taskId: string, requestId: string, workerId: string, state: "launched" | "failed" | "expired"): void;
    hardStopCompleted(taskId: string, workerId: string): void;
    canLaunchResume(taskId: string, workerId: string, requestId: string): boolean;
    isOpenFor(taskId: string, workerId: string): boolean;
    currentBlock(taskId: string): { messageId: string } | null } };

/** Matches HivemindKit SessionName(project:agent:) for the generated worker names. */
function sessionComponent(value: string, limit: number, fallback: string): string {
  const result = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, limit).replace(/-+$/, "");
  return result || fallback;
}
function workerSession(project: string, agent: string): string {
  const p = sessionComponent(project, 32, "project");
  let a = sessionComponent(agent, 46, "agent");
  if (/^new-\d+$/.test(a)) a = `a-${a}`.slice(0, 46);
  const session = terminalSessionName(`hm-${p}-${a}`);
  if (!session) throw new HiveError(500, "Invalid reserved worker session");
  return session;
}

/** What a launch or close sealed with a launcher-queue.key this data folder no longer has fails with (settleLost). */
const LOST_WITH_KEY = "Lost in a restore without this data folder's launcher queue key";

/** Durable intent; only the signed launcher channel can read command payloads and the single-use claim ticket. */
export class LauncherQueue {
  private readonly cipher: LauncherQueueCipher;
  /**
   * `settleLost` (`hivemind restore`, docs/storage-and-backup.md#restoring-an-automatic-backup): commands no key here
   * can open are left for settleLost instead of refusing the start, and a missing key is made anew.
   */
  constructor(private readonly deps: LauncherQueueDeps, options: { settleLost?: boolean } = {}) {
    const pending = deps.storage.db.prepare("SELECT payload FROM launcher_commands WHERE state IN ('queued','dispatched')")
      .all() as { payload: string }[];
    this.cipher = new LauncherQueueCipher(deps.home, pending.length > 0 && !options.settleLost);
    if (!options.settleLost) for (const row of pending) this.cipher.open(row.payload); // fail closed before accepting requests
  }

  /**
   * After a restore into a data folder whose launcher-queue.key did not seal them (`hivemind restore`): settles every
   * queued or dispatched command that no key here can open, in one transaction, as Hivemind Server.app's failure
   * report would. A launch fails with its request, its task's launch, resume or relaunch (a hard-paused task can be
   * resumed again) and its reserved worker, and a session it may have started gets a close; a close is queued again
   * under this folder's key, from the session its request names. Returns how many commands it settled.
   */
  settleLost(): number {
    return this.deps.storage.transaction(() => {
      const commands = this.db.prepare("SELECT * FROM launcher_commands WHERE state IN ('queued','dispatched') ORDER BY created_at, id")
        .all() as CommandRow[];
      let settled = 0;
      for (const command of commands) {
        try {
          this.cipher.open(command.payload);
          continue;
        } catch { /* sealed with a key this folder does not have */ }
        settled += 1;
        const at = Date.now();
        const row = command.request_id
          ? this.db.prepare("SELECT * FROM launch_requests WHERE id = ?").get(command.request_id) as RequestRow | undefined : undefined;
        if (command.kind === "kill") {
          if (row?.session) this.db.prepare("UPDATE launcher_commands SET state = 'queued', payload = ?, updated_at = ?, error = NULL WHERE id = ?")
            .run(this.cipher.seal({ session: row.session }), at, command.id);
          else this.db.prepare("UPDATE launcher_commands SET state = 'failed', payload = '', updated_at = ?, error = ? WHERE id = ?")
            .run(at, LOST_WITH_KEY, command.id);
          if (row) this.changed(row.id);
          continue;
        }
        this.db.prepare("UPDATE launcher_commands SET state = ?, payload = '', updated_at = ?, error = ? WHERE id = ?")
          .run(command.state === "dispatched" ? "failed" : "cancelled", at, LOST_WITH_KEY, command.id);
        if (!row || (row.state !== "approved" && row.state !== "launching")) continue;
        this.db.prepare("UPDATE launch_requests SET state = 'failed', error = ? WHERE id = ?").run(LOST_WITH_KEY, row.id);
        this.changed(row.id);
        const agent = this.deps.identity.getAgent(row.agent_id);
        if (row.task_id) {
          if (row.launch_kind === "resume" && row.permission_profile !== null) this.deps.tasks.relaunchOutcome(row.task_id, row.id, row.agent_id, "failed");
          else if (row.launch_kind === "resume") this.deps.tasks.resumeOutcome(row.task_id, row.id, row.agent_id, "failed");
          else {
            this.deps.tasks.launchOutcome(row.task_id, row.id, row.agent_id, "failed");
            if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(row.agent_id);
          }
        } else if (agent.pending && agent.removedAt === undefined) this.deps.lifecycle.expireReservation(row.agent_id);
        // A dispatched launch may have started its session before it was lost, as a failed launch may (result).
        if (row.session) this.db.prepare("INSERT INTO launcher_commands (id, request_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'kill', 'queued', ?, ?, ?)")
          .run(randomUUID(), row.id, this.cipher.seal({ session: row.session }), at, at);
      }
      return settled;
    });
  }
  private get db() { return this.deps.storage.db; }

  private row(id: string): RequestRow {
    const row = this.db.prepare("SELECT * FROM launch_requests WHERE id = ?").get(id) as RequestRow | undefined;
    if (!row) throw new HiveError(404, "Launch request not found");
    return row;
  }

  private capacity(templateId: string): { used: number; max: number } {
    const template = this.deps.workerTemplates.get(templateId);
    return { used: this.deps.identity.templateWorkerCount(templateId), max: template.spec.maxConcurrent };
  }

  private view(row: RequestRow): LaunchRequestView {
    const snapshot = JSON.parse(row.template_snapshot) as { id: string; label: string };
    return { id: row.id, projectId: row.project_id, brainId: row.brain_id, templateId: row.template_id ?? snapshot.id,
      templateLabel: snapshot.label,
      taskId: row.task_id, jobId: row.job_id, agentId: row.agent_id, state: row.state, reason: row.reason,
      launchKind: row.launch_kind,
      requestedAt: row.requested_at, session: row.session, error: row.error, hostId: row.host_id,
      hostWaiting: row.state === "approved" && !this.hostReady(row.host_id),
      permissionProfile: isPermissionProfile(row.permission_profile) ? row.permission_profile : null,
      launchedProfile: isTemplatePermissionProfile(row.launched_profile) ? row.launched_profile : null };
  }

  /**
   * The widest profile a relaunch of the worker for `taskId` started a session with, or null when none did: a relaunch
   * that failed or was called off before it started leaves the worker as it was, and another task never inherits it.
   */
  private widenedProfile(agentId: string, taskId: string): PermissionProfile | null {
    const rows = this.db.prepare(`SELECT permission_profile FROM launch_requests WHERE agent_id=? AND task_id=? AND permission_profile IS NOT NULL
      AND session IS NOT NULL AND state IN ('launching','launched','cancelled')`).all(agentId, taskId) as { permission_profile: string }[];
    return rows.map(row => row.permission_profile).filter(isPermissionProfile)
      .reduce<PermissionProfile | null>((widest, profile) =>
        widest === null || permissionProfileRank(profile) > permissionProfileRank(widest) ? profile : widest, null);
  }

  /** A launch of the worker that Hivemind Server.app has not finished: a relaunch waits for it. */
  launchInProgress(agentId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM launch_requests WHERE agent_id=? AND state IN ('approved','launching') LIMIT 1").get(agentId));
  }

  /** The task a task-bound worker's launches belong to, or null when none was queued for it. */
  boundTaskId(agentId: string): string | null {
    const row = this.db.prepare(`SELECT task_id FROM launch_requests WHERE agent_id=? AND task_id IS NOT NULL
      ORDER BY requested_at DESC, rowid DESC LIMIT 1`).get(agentId) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }

  /**
   * The permission profile a resume after a hard pause runs with: its template's, widened to what a relaunch gave the
   * worker for the same task, but never beyond the project's maximum as it is now. An unmanaged template stays so.
   */
  resumeProfile(agentId: string, taskId: string, template: WorkerTemplate, maximum: PermissionProfile): TemplatePermissionProfile {
    const base = templatePermissionProfile(template.spec);
    const widened = base === UNMANAGED_PROFILE ? null : this.widenedProfile(agentId, taskId);
    if (base === UNMANAGED_PROFILE || widened === null) return base;
    const capped = permissionProfileRank(widened) > permissionProfileRank(maximum) ? maximum : widened;
    return permissionProfileRank(capped) > permissionProfileRank(base) ? capped : base;
  }

  /**
   * The worker's latest launch from this queue that Hivemind Server.app confirmed it started (its launch command
   * acknowledged as launched, whatever closed its session since), the relaunches answering `exceptBlock` left out: the
   * template snapshot it recorded at dispatch, the profile it was handed out with (a session from before profiles, with
   * no launched_profile, counts as unmanaged, whatever its template says now), and when it started. A launch dispatched
   * but never acknowledged, failed, or called off before it was, never ran. Null when none started. A resume from the
   * apps may be newer: WorkerOrchestration weighs both.
   */
  startedLaunch(agentId: string, exceptBlock: string | null = null): { snapshot: string; profile: TemplatePermissionProfile; at: number } | null {
    const row = this.db.prepare(`SELECT r.template_snapshot, r.launched_profile, c.updated_at AS at FROM launch_requests r
      JOIN launcher_commands c ON c.request_id = r.id AND c.kind = 'launch' AND c.state = 'done'
      WHERE r.agent_id = ? AND (r.block_event_id IS NULL OR r.block_event_id IS NOT ?)
      ORDER BY c.updated_at DESC, r.rowid DESC LIMIT 1`).get(agentId, exceptBlock) as
      { template_snapshot: string; launched_profile: string | null; at: number } | undefined;
    if (!row) return null;
    return { snapshot: row.template_snapshot, at: row.at,
      profile: isTemplatePermissionProfile(row.launched_profile) ? row.launched_profile : UNMANAGED_PROFILE };
  }

  /**
   * When the worker's current session was started (its launch request's time), or null: a transcript older than that
   * is not of this session.
   */
  sessionStartedAt(agentId: string): number | null {
    const row = this.db.prepare(`SELECT requested_at FROM launch_requests WHERE agent_id=? AND session IS NOT NULL
      AND state IN ('launching','launched','cancelled') ORDER BY requested_at DESC, rowid DESC LIMIT 1`).get(agentId) as
      { requested_at: number } | undefined;
    return row?.requested_at ?? null;
  }

  /**
   * Whether a relaunch already answers the permission block `blockEventId`: one still queued or starting, or one whose
   * session started less than RELAUNCH_STARTUP_MS ago or whose worker has been seen since. One that failed, was called
   * off, or whose worker never came back leaves the block open, so the brain may relaunch again.
   */
  blockAnswered(agentId: string, blockEventId: string, lastSeenAt: number, at = Date.now()): boolean {
    const rows = this.db.prepare(`SELECT r.state, (SELECT c.updated_at FROM launcher_commands c WHERE c.request_id=r.id
      AND c.kind='launch' ORDER BY c.rowid DESC LIMIT 1) AS started FROM launch_requests r WHERE r.agent_id=? AND r.block_event_id=?`)
      .all(agentId, blockEventId) as { state: RequestState; started: number | null }[];
    return rows.some(row => row.state === "approved" || row.state === "launching" ||
      (row.state === "launched" && (row.started === null || at - row.started < RELAUNCH_STARTUP_MS || lastSeenAt > row.started)));
  }

  /** Every launch of the worker whose session Hivemind Server.app has not confirmed closed. */
  private openSessions(agentId: string): string[] {
    return (this.db.prepare(`SELECT r.id FROM launch_requests r WHERE r.agent_id=? AND r.session IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM launcher_commands k WHERE k.request_id=r.id AND k.kind='kill' AND k.state='done')
      ORDER BY r.requested_at, r.rowid`).all(agentId) as { id: string }[]).map(row => row.id);
  }

  /**
   * Stops the worker for good or for a hard pause: its newest launch is called off, and every session of it that is not
   * confirmed closed gets a close, a predecessor's that failed included (a relaunch's old session closes before its
   * launch starts, so the newest request alone may have none).
   */
  closeWorker(agentId: string): void {
    this.deps.storage.transaction(() => {
      const latest = this.db.prepare("SELECT id FROM launch_requests WHERE agent_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1")
        .get(agentId) as { id: string } | undefined;
      if (latest) this.kill(latest.id);
      for (const id of this.openSessions(agentId)) this.kill(id);
    });
  }

  /** The worker's launches whose last session close failed: Human may ask for them again. */
  failedCloses(agentId: string): string[] {
    return this.openSessions(agentId).filter(id => (this.db.prepare(`SELECT state FROM launcher_commands WHERE request_id=? AND kind='kill'
      ORDER BY rowid DESC LIMIT 1`).get(id) as { state: string } | undefined)?.state === "failed");
  }

  /** A session of the worker that Hivemind Server.app has not confirmed closed: a second one must not start beside it. */
  private sessionOpen(agentId: string): boolean {
    return this.openSessions(agentId).length > 0;
  }

  /** This Mac always can; a remote host only while Server.app reports it online (docs/remote-hosts.md#launch). */
  private hostReady(host: string | null): boolean {
    return host === null || this.deps.hosts.get(host)?.online === true;
  }

  private changed(id: string): void {
    this.deps.storage.afterCommit(() => {
      this.deps.bus.emit("launch-requests", { request: this.get(id) });
      this.deps.bus.emit("launcher-queue");
    });
  }

  get(id: string): LaunchRequestView { return this.view(this.row(id)); }

  /** Public lifecycle timing for presence; never exposes command payloads or claim tickets. */
  launchPresence(agentId: string): { state: string; since: number } | null {
    const row = this.db.prepare(`SELECT r.state, COALESCE((SELECT c.updated_at FROM launcher_commands c
      WHERE c.request_id=r.id AND c.kind='launch' ORDER BY c.created_at DESC,c.id DESC LIMIT 1),r.requested_at) AS since
      FROM launch_requests r WHERE r.agent_id=? ORDER BY r.requested_at DESC,r.rowid DESC LIMIT 1`)
      .get(agentId) as { state: string; since: number } | undefined;
    return row ?? null;
  }

  list(): LaunchRequestView[] {
    return (this.db.prepare("SELECT * FROM launch_requests ORDER BY requested_at DESC, id DESC LIMIT 200").all() as RequestRow[])
      .map(row => this.view(row));
  }

  /** Align queued requests with the identity reservation sweep; cancelled dispatches get a compensating kill. */
  sweepExpired(at = Date.now()): void {
    const rows = this.db.prepare("SELECT * FROM launch_requests WHERE state IN ('approved','launching')")
      .all() as RequestRow[];
    for (const row of rows) {
      const agent = this.deps.identity.getAgent(row.agent_id);
      if (agent.removedAt === undefined && (!agent.pending || agent.pending.until >= at)) continue;
      if (row.state === "launching") { this.kill(row.id); continue; }
      this.deps.storage.transaction(() => {
        this.db.prepare("UPDATE launch_requests SET state = 'expired' WHERE id = ?").run(row.id);
        this.db.prepare("UPDATE launcher_commands SET state = 'cancelled', payload = '', updated_at = ? WHERE request_id = ? AND kind = 'launch'")
          .run(at, row.id);
        if (row.task_id) {
          this.deps.tasks.launchOutcome(row.task_id, row.id, row.agent_id, "expired");
          if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(row.agent_id);
        } else if (agent.pending && agent.removedAt === undefined) this.deps.lifecycle.expireReservation(row.agent_id);
        this.changed(row.id);
      });
    }
  }

  /** Called within A3's reserve + task transaction. Request ID makes a retry return the original intent. */
  create(input: { requestId: string; brain: Agent; template: WorkerTemplate; agent: Agent; ticket: string;
    taskId?: string | null; jobId?: string | null; reason?: string | null }): LaunchRequestView {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId))
      throw new HiveError(400, "requestId must be a UUID");
    if (input.brain.role !== "brain" && input.brain.role !== "human") throw new HiveError(403, "Only a brain or Human requests a launch");
    if (input.brain.role === "brain" && input.brain.projectId !== input.template.projectId) throw new HiveError(403, "Brain and template must share a project");
    const existing = this.db.prepare("SELECT * FROM launch_requests WHERE id = ?").get(input.requestId) as RequestRow | undefined;
    if (existing) {
      if (existing.brain_id !== input.brain.id || existing.agent_id !== input.agent.id)
        throw new HiveError(409, "requestId belongs to another launch");
      return this.view(existing);
    }
    if (input.agent.projectId !== input.template.projectId || input.agent.templateId !== input.template.id ||
      !input.agent.pending || input.agent.pending.until < Date.now())
      throw new HiveError(409, "Launch needs a pending worker reserved from the template");
    if (!this.deps.projects.getProject(input.template.projectId).worktree)
      throw new HiveError(409, "Project needs a worktree before a worker can launch");
    if (!/^hmc_[0-9a-f]{48}$/.test(input.ticket)) throw new HiveError(400, "Invalid launch ticket format");
    if ((input.reason?.length ?? 0) > 500) throw new HiveError(400, "reason is too long");
    return this.deps.storage.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM launch_requests WHERE id = ?").get(input.requestId) as RequestRow | undefined;
      if (existing) {
        if (existing.brain_id !== input.brain.id || existing.agent_id !== input.agent.id)
          throw new HiveError(409, "requestId belongs to another launch");
        return this.view(existing);
      }
      const cap = this.capacity(input.template.id);
      // The caller has already reserved this worker, so the requested slot is included in used.
      if (cap.used > cap.max) throw new HiveError(409, "Worker template is at its concurrent instance cap");
      const at = Date.now(), hash = createHash("sha256").update(input.ticket).digest("hex");
      this.db.prepare(`INSERT INTO launch_requests (id, project_id, brain_id, template_id, template_snapshot, task_id, job_id, agent_id,
        ticket_hash, state, reason, requested_at, host_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`).run(
        input.requestId, input.template.projectId, input.brain.id, input.template.id,
        templateLaunchSnapshot(input.template), input.taskId ?? null,
        input.jobId ?? null, input.agent.id, hash, input.reason ?? null, at, input.template.spec.hostId ?? null);
      // The ticket is escrowed with a private per-home key, then scrubbed when the command settles.
      this.db.prepare("INSERT INTO launcher_commands (id, request_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'launch', 'queued', ?, ?, ?)")
        .run(randomUUID(), input.requestId, this.cipher.seal({ ticket: input.ticket }), at, at);
      this.changed(input.requestId);
      return this.get(input.requestId);
    });
  }

  /** Relaunches one hard-paused identity only after its prior native session is confirmed closed. */
  createResume(input: { requestId: string; brain: Agent; taskId: string; agent: Agent }): LaunchRequestView {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId))
      throw new HiveError(400, "requestId must be a UUID");
    if (input.brain.role !== "brain" || input.brain.projectId !== input.agent.projectId ||
      input.agent.role !== "worker" || !input.agent.templateId || input.agent.pending ||
      input.agent.archivedAt !== undefined || input.agent.removedAt !== undefined)
      throw new HiveError(409, "Resume requires the active task-bound identity in its brain's project");
    const template = this.deps.workerTemplates.get(input.agent.templateId);
    if (!template.spec.enabled) throw new HiveError(409, "Worker template is disabled");
    if (!this.deps.projects.getProject(template.projectId).worktree) throw new HiveError(409, "Project needs a worktree before resume");
    return this.deps.storage.transaction(() => {
      const previous = this.db.prepare("SELECT * FROM launch_requests WHERE id=?").get(input.requestId) as RequestRow | undefined;
      if (previous) {
        if (previous.launch_kind !== "resume" || previous.agent_id !== input.agent.id || previous.task_id !== input.taskId ||
          previous.brain_id !== input.brain.id) throw new HiveError(409, "requestId belongs to another launch");
        return this.view(previous);
      }
      if (this.sessionOpen(input.agent.id)) throw new HiveError(409, "Previous worker session is not confirmed closed");
      if (this.capacity(template.id).used >= template.spec.maxConcurrent)
        throw new HiveError(409, "Worker template is at its concurrent instance cap");
      const task = this.deps.tasks.get(input.brain, input.taskId);
      if (task.workerId !== input.agent.id) throw new HiveError(409, "Resume requires the same assigned task");
      const at = Date.now();
      // The conversation lives where the worker last ran (docs/remote-hosts.md#launch), whatever the template says now.
      const last = this.db.prepare("SELECT host_id FROM launch_requests WHERE agent_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1")
        .get(input.agent.id) as { host_id: string | null } | undefined;
      const host = last ? last.host_id : template.spec.hostId ?? null;
      this.db.prepare(`INSERT INTO launch_requests (id,project_id,brain_id,template_id,template_snapshot,task_id,job_id,
        agent_id,ticket_hash,state,reason,requested_at,launch_kind,host_id) VALUES (?,?,?,?,?,?,?,?,'','approved',?,?,'resume',?)`).run(
        input.requestId, template.projectId, input.brain.id, template.id,
        templateLaunchSnapshot(template), input.taskId, task.jobId ?? null, input.agent.id,
        "Resume hard-paused task", at, host);
      this.db.prepare("INSERT INTO launcher_commands (id,request_id,kind,state,payload,created_at,updated_at) VALUES (?,?,'launch','queued',?,?,?)")
        .run(randomUUID(), input.requestId, this.cipher.seal({ resume: true }), at, at);
      this.changed(input.requestId);
      return this.get(input.requestId);
    });
  }

  /**
   * Relaunches a joined task-bound worker with a wider permission profile (docs/worker-templates.md#permissions): its
   * session is closed, and a launch that resumes the same identity, and its CLI conversation when `conversation` names
   * one, waits in the queue until Hivemind Server.app confirms the close. The launch answers the permission block
   * `blockEventId` and starts only while that block is still the task's current one and the profile still within the
   * project's maximum (relaunchProblem). The caller has checked who may widen and how far. Repeating the request
   * returns it, and asks again for a close that failed while the relaunch still applies.
   */
  createRelaunch(input: { requestId: string; brain: Agent; taskId: string; agent: Agent; permissionProfile: PermissionProfile;
    blockEventId: string; conversation?: RelaunchConversation | null }): LaunchRequestView {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId))
      throw new HiveError(400, "requestId must be a UUID");
    if (input.agent.role !== "worker" || !input.agent.templateId || input.agent.pending ||
      input.agent.archivedAt !== undefined || input.agent.removedAt !== undefined)
      throw new HiveError(409, "Only a joined task-bound worker can be relaunched");
    const template = this.deps.workerTemplates.get(input.agent.templateId);
    if (!template.spec.enabled) throw new HiveError(409, "Worker template is disabled");
    if (!this.deps.projects.getProject(template.projectId).worktree) throw new HiveError(409, "Project needs a worktree before a relaunch");
    // A conversation the launch could not name is left out: the worker then starts a new one and rereads its handoff.
    let conversation: RelaunchConversation | null = null;
    try {
      if (input.conversation) conversation = { ...input.conversation, id: sanitizeConversation(input.conversation.id) };
    } catch { /* not a session ID */ }
    return this.deps.storage.transaction(() => {
      const previous = this.db.prepare("SELECT * FROM launch_requests WHERE id=?").get(input.requestId) as RequestRow | undefined;
      if (previous) {
        if (previous.launch_kind !== "resume" || previous.agent_id !== input.agent.id || previous.task_id !== input.taskId ||
          previous.brain_id !== input.brain.id || previous.permission_profile !== input.permissionProfile)
          throw new HiveError(409, "requestId belongs to another launch");
        if (previous.state === "approved") {
          const problem = this.relaunchProblem(previous, input.agent, template);
          // kill() queues a new close only for one that failed.
          if (problem) this.settleRelaunch(previous, problem);
          else for (const id of this.openSessions(input.agent.id)) this.kill(id);
        }
        return this.get(input.requestId);
      }
      const latest = this.db.prepare("SELECT * FROM launch_requests WHERE agent_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1")
        .get(input.agent.id) as RequestRow | undefined;
      if (!latest) throw new HiveError(409, "This worker was not launched from the queue");
      if (latest.state === "approved" || latest.state === "launching")
        throw new HiveError(409, "A launch of this worker is still in progress");
      // The conversation, the account and the secrets belong where the worker last ran (docs/remote-hosts.md#launch).
      if ((template.spec.hostId ?? null) !== latest.host_id)
        throw new HiveError(409, "The worker's template now runs on another host: a relaunch would move it there. Ask Human.");
      for (const id of this.openSessions(input.agent.id)) this.kill(id);
      const at = Date.now();
      this.db.prepare(`INSERT INTO launch_requests (id,project_id,brain_id,template_id,template_snapshot,task_id,job_id,
        agent_id,ticket_hash,state,reason,requested_at,launch_kind,host_id,permission_profile,block_event_id)
        VALUES (?,?,?,?,?,?,?,?,'','approved',?,?,'resume',?,?,?)`).run(
        input.requestId, template.projectId, input.brain.id, template.id,
        templateLaunchSnapshot(template), input.taskId, latest.job_id, input.agent.id,
        "Relaunch with a wider permission profile", at, latest.host_id, input.permissionProfile, input.blockEventId);
      this.db.prepare("INSERT INTO launcher_commands (id,request_id,kind,state,payload,created_at,updated_at) VALUES (?,?,'launch','queued',?,?,?)")
        .run(randomUUID(), input.requestId, this.cipher.seal({ resume: true, ...(conversation ? { conversation } : {}) }), at, at);
      this.changed(input.requestId);
      return this.get(input.requestId);
    });
  }

  /**
   * Why a queued relaunch may no longer start, or null: it is checked again when it is retried and right before it is
   * handed out, since Human, the worker or the brain may have changed what allowed it. A relaunch starts only while its
   * block is the task's current one (no pause, revision or later block since), its template is still managed with a
   * profile its CLI gets, on the same host, and the profile is still within the project's maximum.
   */
  private relaunchProblem(row: RequestRow, agent: Agent, template: WorkerTemplate, sealedSoftware?: string): string | null {
    const profile = isPermissionProfile(row.permission_profile) ? row.permission_profile : null;
    if (!profile || !row.task_id || !row.block_event_id) return "Relaunch is incomplete";
    if (!this.deps.tasks.isOpenFor(row.task_id, agent.id) || this.deps.tasks.currentBlock(row.task_id)?.messageId !== row.block_event_id)
      return "Relaunch no longer applies: the permission block it answered was paused, revised or replaced";
    if (templatePermissionProfile(template.spec) === UNMANAGED_PROFILE) return "Relaunch no longer applies: the template is Unmanaged now";
    if (permissionProfileApplication(softwareFamily(template.spec.software), profile) === "none")
      return "Relaunch no longer applies: its profile is not applied to the template's CLI";
    const maximum = this.deps.projects.getProject(row.project_id).maxPermissionProfile ?? "read-only";
    if (permissionProfileRank(profile) > permissionProfileRank(maximum))
      return "Relaunch no longer applies: its profile is above the project's maximum now; ask Human";
    if ((template.spec.hostId ?? null) !== row.host_id) return "Relaunch no longer applies: the template now runs on another host; ask Human";
    if (sealedSoftware !== undefined && sealedSoftware !== effectiveSoftware(template.spec.software))
      return "Relaunch no longer applies: the template's CLI changed since it was asked";
    return null;
  }

  /** A relaunch that can no longer start fails where the brain sees it: its request's error and the task thread. */
  private settleRelaunch(row: RequestRow, problem: string): void {
    this.db.prepare("UPDATE launch_requests SET state = 'failed', error = ? WHERE id = ?").run(problem, row.id);
    this.db.prepare("UPDATE launcher_commands SET state = 'cancelled', payload = '', updated_at = ? WHERE request_id = ? AND kind = 'launch' AND state IN ('queued','dispatched')")
      .run(Date.now(), row.id);
    this.changed(row.id);
    if (row.task_id) this.deps.tasks.relaunchOutcome(row.task_id, row.id, row.agent_id, "failed");
  }

  /** A4 stop/cancel seam: prevent any later launch replay and durably enqueue an exact-session kill. */
  kill(requestId: string): void {
    this.deps.storage.transaction(() => {
      const row = this.row(requestId);
      if (row.state === "cancelled" || row.state === "failed") {
        if (!row.session) return;
        const previous = this.db.prepare("SELECT state FROM launcher_commands WHERE request_id = ? AND kind = 'kill' ORDER BY rowid DESC LIMIT 1")
          .get(requestId) as { state: CommandRow["state"] } | undefined;
        // A failed kill has an uncertain outcome. Only an explicit control action may enqueue a new command ID.
        if (previous?.state !== "failed" && !(row.state === "failed" && !previous)) return;
        const at = Date.now();
        this.db.prepare("INSERT INTO launcher_commands (id, request_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'kill', 'queued', ?, ?, ?)")
          .run(randomUUID(), requestId, this.cipher.seal({ session: row.session }), at, at);
        this.changed(requestId);
        return;
      }
      if (row.state === "expired") return;
      this.db.prepare("UPDATE launch_requests SET state = 'cancelled' WHERE id = ?").run(requestId);
      this.db.prepare("UPDATE launcher_commands SET state = 'cancelled', payload = '', updated_at = ? WHERE request_id = ? AND kind = 'launch' AND state IN ('queued','dispatched')")
        .run(Date.now(), requestId);
      if (row.state === "approved" &&
        this.deps.identity.getAgent(row.agent_id).archivedAt === undefined) this.deps.lifecycle.expireReservation(row.agent_id);
      if (row.session) this.db.prepare("INSERT INTO launcher_commands (id, request_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'kill', 'queued', ?, ?, ?)")
        .run(randomUUID(), requestId, this.cipher.seal({ session: row.session }), Date.now(), Date.now());
      this.changed(requestId);
    });
  }

  /** A reservation timed out before claim: preserve expiry, scrub launch escrow, and close any uncertain dispatch. */
  expireReservationRequest(requestId: string): void {
    this.deps.storage.transaction(() => {
      const row = this.row(requestId);
      if (row.state === 'approved' && !row.session) {
        this.db.prepare("UPDATE launch_requests SET state='expired' WHERE id=?").run(requestId);
        this.db.prepare(`UPDATE launcher_commands SET state='cancelled',payload='',updated_at=?
          WHERE request_id=? AND kind='launch'`).run(Date.now(), requestId);
        this.changed(requestId);
      } else if (row.session || row.state === 'launching' || row.state === 'launched') {
        this.kill(requestId);
      }
    });
  }

  /** Template deletion may proceed only after no live worker or pending command uses it. */
  hasActiveTemplateRequests(templateId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM launch_requests WHERE template_id = ? AND state IN ('approved','launching') LIMIT 1")
      .get(templateId));
  }

  /** Called before project agents and templates are deleted, inside their transaction. */
  purgeProject(projectId: string): void {
    const active = this.db.prepare(`SELECT 1 FROM launch_requests r LEFT JOIN launcher_commands c ON c.request_id = r.id
      WHERE r.project_id = ? AND (r.state IN ('approved','launching','launched')
        OR c.state = 'dispatched' OR (c.kind = 'kill' AND c.state IN ('queued','failed')
          AND c.rowid = (SELECT MAX(k.rowid) FROM launcher_commands k WHERE k.request_id = r.id AND k.kind = 'kill'))) LIMIT 1`)
      .get(projectId);
    if (active) throw new HiveError(409, "Settle launch and session commands before deleting the project");
    this.db.prepare("DELETE FROM launch_requests WHERE project_id = ?").run(projectId);
  }

  /**
   * The account a template launch runs under, or undefined when Software has no driver or the driver has no accounts.
   * Exhausted or a missing pin, or a variable the account manages, fails like a missing worktree: the command stays
   * queued, so the next poll tries again.
   */
  private launchAccount(template: WorkerTemplate, preferred?: string | null): LaunchAccount | undefined {
    const driver = accountDriverForSoftware(template.spec.software);
    if (!driver) return undefined;
    const name = driver === "codex" ? "Codex" : "Claude";
    const human = this.deps.identity.getAgent("human");
    // A relaunch keeps the account whose CLI home holds its conversation while that account can still run it.
    if (preferred) {
      const kept = this.deps.accounts.resolve(human, { driver, accountId: preferred, record: true }, Date.now());
      if (kept.kind === "account" && !accountEnvironmentConflict(template.spec.environment, template.spec.secretNames, toLaunchAccount(kept.account)))
        return toLaunchAccount(kept.account);
    }
    const selection = this.deps.accounts.resolve(human,
      { driver, accountId: template.spec.accountId ?? null, record: true }, Date.now());
    if (selection.kind === "none") return undefined;
    if (selection.kind === "exhausted") throw new HiveError(409, selection.earliestReset === null
      ? `Every ${name} account is used up` : `Every ${name} account is used up until ${new Date(selection.earliestReset).toLocaleString()}`);
    if (selection.kind === "unknown-pin") throw new HiveError(409, "The pinned account no longer exists");
    const account = toLaunchAccount(selection.account);
    const conflict = accountEnvironmentConflict(template.spec.environment, template.spec.secretNames, account);
    if (conflict) throw new HiveError(409, conflict);
    return account;
  }

  /**
   * Stable command ID and payload across polls/restarts. Native deduplicates by this ID and session.
   *
   * A queued command that cannot go now waits without holding up the ones behind it:
   * - a launch or a kill for a remote host that cannot take it (offline, or not reported yet): Server.app cannot list
   *   that host, so it could not tell a running session from a gone one;
   * - a launch whose template has no free slot. A request over its template's limit is refused when it is made, so
   *   only a launch queued before the limit applied to it waits here: Human lowered the limit since, or the request
   *   waited for approval in a release that checked the limit when Human approved. It starts when a worker of the
   *   template leaves, or expires with its reservation.
   * A dispatched one is always handed out again.
   */
  next(serverUrl: string): LauncherCommand | null {
    return this.deps.storage.transaction(() => {
      const commands = this.db.prepare(`SELECT c.*, r.host_id AS host_id, r.session AS request_session, r.session_created_at AS session_created_at
        FROM launcher_commands c LEFT JOIN launch_requests r ON r.id = c.request_id
        WHERE c.state = 'dispatched' OR (c.state = 'queued' AND (c.kind = 'kill' OR r.state = 'approved'))
        ORDER BY c.created_at, c.id`).all() as QueuedCommand[];
      for (const command of commands) {
        if (command.state === "dispatched") return this.cipher.open<LauncherCommand>(command.payload);
        if (!this.hostReady(command.host_id)) continue;
        const payload = command.kind === "kill" ? this.killPayload(command) : this.launchPayload(command, serverUrl);
        if (payload === "waits") continue;
        if (!payload) return null;
        this.db.prepare("UPDATE launcher_commands SET state = 'dispatched', payload = ?, updated_at = ? WHERE id = ?")
          .run(this.cipher.seal(payload), Date.now(), command.id);
        return payload;
      }
      return null;
    });
  }

  /**
   * The session's identity is read from its request as the kill is handed out, not when it was queued: a close queued
   * while its launch was still running gets the creation time that launch reported since (Server.app runs one command
   * at a time). It goes only with the session it was reported for; without it the kill names the session alone.
   */
  private killPayload(command: QueuedCommand): LauncherCommand {
    const privatePayload = this.cipher.open<{ session: string }>(command.payload);
    if (!terminalSessionName(privatePayload.session)) throw new HiveError(500, "Invalid queued session");
    const createdAt = command.request_session === privatePayload.session ? command.session_created_at : null;
    return { id: command.id, kind: "kill", session: privatePayload.session,
      ...(createdAt === null ? {} : { ...(command.host_id ? { host: command.host_id } : {}), createdAt }) };
  }

  /**
   * Settles the queued launch `commandId` of `row`, which can no longer start: the request fails (a resume or relaunch)
   * or expires (a new worker), the command is cancelled, and its task's launch, resume or relaunch and its reserved
   * worker with it.
   */
  private settleUnstartable(row: RequestRow, commandId: string): void {
    const agent = this.deps.identity.getAgent(row.agent_id);
    const resuming = row.launch_kind === "resume", relaunching = resuming && row.permission_profile !== null;
    this.db.prepare("UPDATE launch_requests SET state = ? WHERE id = ?").run(resuming ? "failed" : "expired", row.id);
    this.db.prepare("UPDATE launcher_commands SET state = 'cancelled', payload = '', updated_at = ? WHERE id = ?").run(Date.now(), commandId);
    this.changed(row.id);
    if (row.task_id) {
      if (relaunching) this.deps.tasks.relaunchOutcome(row.task_id, row.id, row.agent_id, "failed");
      else if (resuming) this.deps.tasks.resumeOutcome(row.task_id, row.id, row.agent_id, "failed");
      else {
        this.deps.tasks.launchOutcome(row.task_id, row.id, row.agent_id, "expired");
        if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(row.agent_id);
      }
    } else if (agent.pending && agent.removedAt === undefined) this.deps.lifecycle.expireReservation(row.agent_id);
  }

  /**
   * The template `templateId` was disabled (docs/worker-templates.md): its launches still waiting to start are settled
   * now, inside the caller's transaction, as the queue would settle them on their turn, so that turning it on again
   * before their host is back cannot start them. A dispatched one is Server.app's already. Returns how many it settled.
   */
  cancelTemplateLaunches(templateId: string): number {
    const waiting = this.db.prepare(`SELECT r.*, c.id AS command_id FROM launcher_commands c JOIN launch_requests r ON r.id = c.request_id
      WHERE r.template_id = ? AND r.state = 'approved' AND c.kind = 'launch' AND c.state = 'queued' ORDER BY c.created_at, c.id`)
      .all(templateId) as (RequestRow & { command_id: string })[];
    for (const { command_id: commandId, ...row } of waiting) this.settleUnstartable(row, commandId);
    return waiting.length;
  }

  /** The launch to hand out; `waits` while its template has no free slot; null once a launch that can no longer start is settled. */
  private launchPayload(command: CommandRow, serverUrl: string): LauncherCommand | "waits" | null {
    const row = this.row(command.request_id!);
    const agent = this.deps.identity.getAgent(row.agent_id), project = this.deps.projects.getProject(row.project_id);
    if (!row.template_id) throw new HiveError(409, "Worker template no longer exists");
    const template = this.deps.workerTemplates.get(row.template_id);
    const resuming = row.launch_kind === "resume";
    // A relaunch with a wider profile resumes a worker whose task is still its own; a resume, one that Human hard-paused.
    const relaunching = resuming && row.permission_profile !== null;
    const invalid = resuming
      ? Boolean(agent.pending || !row.task_id || agent.removedAt !== undefined || agent.archivedAt !== undefined || !template.spec.enabled ||
        !(relaunching ? this.deps.tasks.isOpenFor(row.task_id, agent.id) : this.deps.tasks.canLaunchResume(row.task_id, agent.id, row.id)))
      : Boolean(!agent.pending || agent.pending.until < Date.now() || agent.removedAt !== undefined ||
        agent.archivedAt !== undefined || !template.spec.enabled);
    if (invalid) {
      this.settleUnstartable(row, command.id);
      return null;
    }
    // The session a relaunch replaces closes first: two sessions of one worker would write one conversation.
    if (relaunching && this.sessionOpen(agent.id)) return "waits";
    const sealed = this.cipher.open<{ ticket?: string; conversation?: RelaunchConversation }>(command.payload);
    // What allowed a relaunch is checked again as it would start: Human, the worker or the brain may have changed it.
    const problem = relaunching ? this.relaunchProblem(row, agent, template, sealed.conversation?.software) : null;
    if (problem) {
      this.settleRelaunch(row, problem);
      return null;
    }
    if (this.deps.identity.templateWorkersStarted(template.id) >= template.spec.maxConcurrent) return "waits";
    const ticket = resuming ? undefined : sealed.ticket;
    if (!resuming && createHash("sha256").update(ticket!).digest("hex") !== row.ticket_hash)
      throw new HiveError(500, "Launch ticket integrity failed");
    const context = launchContext(this.deps.home, serverUrl, project, row.host_id);
    // A relaunch runs with exactly the profile its brain asked for; a resume with what its task's relaunches gave it.
    const profile: TemplatePermissionProfile = relaunching ? row.permission_profile as PermissionProfile : resuming && row.task_id
      ? this.resumeProfile(agent.id, row.task_id, template, project.maxPermissionProfile ?? "read-only")
      : templatePermissionProfile(template.spec);
    const input: LaunchInput = { software: template.spec.software, model: template.spec.model,
      effort: template.spec.effort, extraFlags: template.spec.extraFlags,
      ...projectLaunchTools(context, project), workspacePath: project.worktree,
      cdWorktree: Boolean(project.worktree), projectSlug: project.slug, hiveName: project.name,
      passProject: true, role: "worker", seniority: template.spec.seniority, focus: template.spec.focus || null,
      adoptUntrusted: true, claim: ticket, claimName: agent.name,
      resume: resuming, resumeName: resuming ? agent.name : undefined,
      permissionProfile: profile };
    // Checked before an account is chosen, so a launch that cannot start counts as no pick of the policy.
    if (!buildLaunchCommand(input).cwd) throw new HiveError(409, "Project needs a worktree before a worker can launch");
    const account = this.launchAccount(template, sealed.conversation?.accountId);
    // A conversation lives in one account's CLI home: under another account the worker starts a new one.
    const conversation = relaunching && sealed.conversation && sealed.conversation.accountId === (account?.id ?? null)
      ? sealed.conversation.id : undefined;
    // The account decides the command the worker runs (docs/accounts.md#command); Software stays the template's.
    const built = buildLaunchCommand({ ...input, account, conversation });
    const session = workerSession(project.slug, agent.name);
    // A creation time from an earlier launch never names this one's session: its result reports its own.
    this.db.prepare(`UPDATE launch_requests SET state = 'launching', session = ?, template_snapshot = ?, launched_profile = ?,
      session_created_at = NULL WHERE id = ?`).run(session, templateLaunchSnapshot(template), profile, row.id);
    this.changed(row.id);
    return { id: command.id, kind: "launch", requestId: row.id, templateId: template.id,
      project: project.slug, agent: agent.name, title: template.spec.label,
      session, command: built.command, cwd: built.cwd,
      ...(Object.keys(template.spec.environment).length ? { environment: template.spec.environment } : {}),
      ...(account ? { account } : {}), ...(row.host_id ? { host: row.host_id } : {}) };
  }

  result(id: string, input: LauncherResult): void {
    if (input.createdAt !== undefined && (input.status !== "launched" || !Number.isSafeInteger(input.createdAt) || input.createdAt < 0))
      throw new HiveError(400, "createdAt belongs only to a launched result, as a Unix time in milliseconds");
    this.deps.storage.transaction(() => {
      const command = this.db.prepare("SELECT * FROM launcher_commands WHERE id = ?").get(id) as CommandRow | undefined;
      if (!command) throw new HiveError(404, "Launcher command not found");
      if (input.createdAt !== undefined && command.kind !== "launch") throw new HiveError(400, "createdAt belongs only to a launch's result");
      if (command.state === "cancelled" && command.kind === "launch" && input.status === "launched" && input.createdAt !== undefined &&
        command.request_id) {
        // A launch called off while Server.app ran it may still have started its session: the close queued for it
        // then stops exactly that session. Only the first report of the session the request named is kept.
        this.db.prepare(`UPDATE launch_requests SET session_created_at = ? WHERE id = ? AND state = 'cancelled' AND session = ?
          AND session_created_at IS NULL`).run(input.createdAt, command.request_id, input.session ?? null);
      }
      if (command.state === "done" || command.state === "failed" || command.state === "cancelled") return;
      if (command.state !== "dispatched") throw new HiveError(409, "Launcher command was not dispatched");
      const payload = this.cipher.open<LauncherCommand>(command.payload);
      if (command.kind === "launch") {
        if (input.status === "killed") throw new HiveError(400, "Launch command needs launched or failed status");
        if (input.status === "launched" && (input.session !== payload.session || !terminalSessionName(input.session)))
          throw new HiveError(400, "session must match the dispatched launch");
        const state = input.status === "launched" ? "launched" : "failed";
        // Native failure text may contain shell output or secrets. Keep only a fixed public error.
        const error = state === "failed" ? "Launch failed in Hivemind Server.app" : null;
        // The session's creation time, when Server.app could read it, lets its close name exactly that session.
        this.db.prepare("UPDATE launch_requests SET state = ?, error = ?, session_created_at = ? WHERE id = ? AND state = 'launching'")
          .run(state, error, state === "launched" ? input.createdAt ?? null : null, command.request_id);
        this.db.prepare("UPDATE launcher_commands SET state = ?, payload = '', updated_at = ?, error = ? WHERE id = ?")
          .run(state === "launched" ? "done" : "failed", Date.now(), error, id);
        if (command.request_id) {
          const row = this.row(command.request_id);
          if (row.task_id) {
            if (row.launch_kind === "resume" && row.permission_profile !== null) this.deps.tasks.relaunchOutcome(row.task_id, row.id, row.agent_id, state);
            else if (row.launch_kind === "resume") this.deps.tasks.resumeOutcome(row.task_id, row.id, row.agent_id, state);
            else this.deps.tasks.launchOutcome(row.task_id, row.id, row.agent_id, state);
          }
          // Even a failed adapter may have started the deterministic session before reporting failure.
          if (state === "failed" && row.session) this.db.prepare("INSERT INTO launcher_commands (id, request_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, 'kill', 'queued', ?, ?, ?)")
            .run(randomUUID(), row.id, this.cipher.seal({ session: row.session }), Date.now(), Date.now());
        }
      } else {
        if (input.status !== "killed" && input.status !== "failed") throw new HiveError(400, "Kill command needs killed or failed status");
        this.db.prepare("UPDATE launcher_commands SET state = ?, payload = '', updated_at = ?, error = ? WHERE id = ?")
          .run(input.status === "killed" ? "done" : "failed", Date.now(), input.status === "failed" ? "Kill failed in Hivemind Server.app" : null, id);
        if (command.request_id) this.db.prepare("UPDATE launch_requests SET error = ? WHERE id = ?")
          .run(input.status === "failed" ? "Session close failed in Hivemind Server.app" : null, command.request_id);
        if (input.status === "killed" && command.request_id) {
          const row = this.row(command.request_id), agent = this.deps.identity.getAgent(row.agent_id);
          if (row.task_id && agent.archivedAt === undefined && agent.removedAt === undefined) {
            // A hard pause is closed once every session of the worker is, a predecessor's included.
            if (!this.sessionOpen(row.agent_id)) this.deps.tasks.hardStopCompleted(row.task_id, row.agent_id);
            this.deps.identity.suspendSession(row.agent_id);
          } else if (agent.pending && agent.removedAt === undefined && agent.archivedAt === undefined)
            this.deps.lifecycle.expireReservation(row.agent_id);
        }
      }
      if (command.request_id) this.changed(command.request_id);
      if (command.kind === "launch" && input.status === "failed" && command.request_id) {
        const row = this.row(command.request_id);
        const agent = this.deps.identity.getAgent(row.agent_id);
        if (row.task_id && row.launch_kind === "claim") {
          if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(row.agent_id);
        } else if (agent.pending && agent.removedAt === undefined) this.deps.lifecycle.expireReservation(row.agent_id);
      }
    });
  }
}
