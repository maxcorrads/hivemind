import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { HiveError, type Agent } from "../../shared/types.ts";
import { requestWorkerSchema, releaseWorkerSchema, relaunchWorkerSchema } from "../../shared/worker-orchestration.ts";
import { effectiveSoftware, softwareFamily } from "../../shared/launch-prompt.ts";
import { accountDriverForSoftware } from "../../shared/accounts.ts";
import { DEFAULT_PROJECT_MAXIMUM, PERMISSION_PROFILE_LABELS, UNMANAGED_PROFILE, permissionProfileApplication, permissionProfileApplied,
  permissionProfileRank, templatePermissionProfile, type LaunchPermissionsView, type PermissionProfile, type TemplatePermissionProfile,
} from "../../shared/permission-profiles.ts";
import type { WorkerTemplate } from "../../shared/worker-templates.ts";
import {
  newestRecord, recordedSettings, resumedLaunchSchema, resumedRecord, resumedRecordJson, templateSettings, type RecordedLaunchesView,
  type RecordedSettings, type RecordedTemplateLaunch,
} from "../../shared/recorded-launch.ts";
import type { CliConversation } from "../../shared/cli-conversations.ts";
import { lastConversations } from "../cli-conversations.ts";
import type { LauncherQueue, RelaunchConversation } from "../launcher-queue.ts";
import type { AccountStore } from "../accounts.ts";
import type { TaskStore } from "../tasks.ts";
import type { WorkerTemplateStore } from "../worker-templates.ts";
import type { Core } from "./ports.ts";
import type { IdentityService } from "./identity.ts";
import type { ChannelService } from "./channels.ts";
import type { MessageService } from "./messages.ts";
import type { JobStore } from "./jobs.ts";
import type { ChannelArchiveStore } from "../channel-archives.ts";

/** An agent's last CLI conversation on this Mac, by agent id (cli-conversations.ts); a test passes its own. */
export type ConversationFinder = (agents: readonly { id: string; name: string; worktree: string | null }[]) => Promise<Record<string, CliConversation>>;
/** The home whose `~/.claude*`, `~/.codex*` and `~/.cursor` hold this Mac's transcripts. */
export const cliHome = () => process.env.HIVEMIND_CLI_HOME || os.homedir();
const transcriptConversations: ConversationFinder = agents => lastConversations(cliHome(), agents);

/** The template label a snapshot recorded, or null. */
function snapshotLabel(raw: string | null): string | null {
  try {
    const label = raw ? (JSON.parse(raw) as { label?: unknown }).label : null;
    return typeof label === "string" && label ? label : null;
  } catch { return null; }
}

type Deps = Core & {
  readonly projects: { getProject(id: string): { worktree: string | null; maxPermissionProfile?: PermissionProfile } };
  readonly identity: IdentityService;
  readonly workerTemplates: WorkerTemplateStore;
  readonly launcherQueue: LauncherQueue;
  readonly accounts: Pick<AccountStore, "resolve">;
  readonly tasks: TaskStore;
  readonly channels: ChannelService;
  readonly messages: MessageService;
  readonly jobs: Pick<JobStore, "resolve" | "attach">;
  readonly archives: Pick<ChannelArchiveStore, "setAutoArchiveTaskChannels" | "archiveFinishedChannel">;
};

/** One transaction owns the reservation, task assignment and encrypted launch intent. */
export class WorkerOrchestration {
  constructor(private readonly deps: Deps) {}
  private get db() { return this.deps.storage.db; }

  templates(brain: Agent) {
    if (brain.role !== "brain" || !brain.projectId) throw new HiveError(403, "Only a project brain lists worker templates");
    return { templates: this.deps.workerTemplates.list(brain.projectId).filter(template => template.spec.enabled).map(template => ({
      id: template.id, slug: template.slug, label: template.spec.label, description: template.spec.description,
      seniority: template.spec.seniority, maxConcurrent: template.spec.maxConcurrent,
      instancesInUse: this.deps.identity.templateWorkerCount(template.id),
      permissionProfile: templatePermissionProfile(template.spec),
      // False when the template's CLI does not get its profile (Cursor at Read-only, an unknown CLI).
      permissionProfileApplied: permissionProfileApplied(softwareFamily(template.spec.software), templatePermissionProfile(template.spec)),
    })),
    // How far relaunch_worker may widen a worker's profile without asking Human.
    maxPermissionProfile: this.maximum(brain.projectId) };
  }

  private maximum(projectId: string): PermissionProfile {
    return this.deps.projects.getProject(projectId).maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM;
  }

  /**
   * The permission profile a task-bound worker's session runs with, or null for any other agent: the one its latest
   * launch recorded (latestLaunch: a launch from the queue, a resume from the apps, else its reservation), else its
   * template's as it is now.
   */
  sessionProfile(agent: Agent): TemplatePermissionProfile | null {
    if (agent.role !== "worker" || !agent.templateId) return null;
    let template: WorkerTemplate | null = null;
    try { template = this.deps.workerTemplates.get(agent.templateId); } catch { /* deleted */ }
    const row = this.db.prepare("SELECT template_snapshot, created_at FROM agents WHERE id = ?").get(agent.id) as
      { template_snapshot: string | null; created_at: number } | undefined;
    const recorded = row ? this.latestLaunch(agent.id, template, row.template_snapshot, row.created_at) : null;
    return recorded?.permissionProfile ?? (template ? templatePermissionProfile(template.spec) : null);
  }

  /**
   * What a template worker's latest launch recorded (docs/worker-templates.md#resuming-a-template-worker), field by
   * field: the newest of its latest launch from the queue that started (with the profile its session was handed out
   * with), its latest resume from the apps, and its reservation (`snapshot`, made at `reservedAt`).
   */
  private latestLaunch(agentId: string, template: WorkerTemplate | null, snapshot: string | null, reservedAt: number): RecordedSettings | null {
    const started = this.deps.launcherQueue.startedLaunch(agentId);
    return newestRecord([
      started ? recordedSettings({ raw: started.snapshot, session: started.profile, template, at: started.at, source: "launch" }) : null,
      this.resumedLaunch(agentId),
      recordedSettings({ raw: snapshot, template, at: reservedAt, source: "reservation" }),
    ]);
  }

  /** What Human's latest resume from the apps started the worker with (`agents.resumed_launch`), or null. */
  private resumedLaunch(agentId: string): RecordedSettings | null {
    const row = this.db.prepare("SELECT resumed_launch FROM agents WHERE id = ?").get(agentId) as { resumed_launch: string | null } | undefined;
    return resumedRecord(row?.resumed_launch ?? null);
  }

  /**
   * The profile of the session a worker runs (or blocked in, `exceptBlock` leaving out the relaunches answering it): the
   * newest of its latest launch from the queue that started and its latest resume from the apps; null when neither.
   */
  private currentProfile(agentId: string, exceptBlock: string | null = null): TemplatePermissionProfile | null {
    const launch = this.deps.launcherQueue.startedLaunch(agentId, exceptBlock);
    const resumed = this.resumedLaunch(agentId);
    if (resumed?.permissionProfile && (!launch || resumed.at > launch.at)) return resumed.permissionProfile;
    return launch?.profile ?? null;
  }

  /**
   * Records what Human's resume from the apps started a template worker with (`POST /api/ui/agents/:id/resumed-launch`,
   * once Hivemind Server.app created its session): its next resume, `whoami` and its standing orders read it.
   */
  recordResume(actor: Agent, agentId: string, raw: unknown): { recorded: RecordedSettings | null } {
    if (actor.role !== "human") throw new HiveError(403, "Only Human records a resume");
    const parsed = resumedLaunchSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid resumed launch: ${parsed.error.message}`);
    const agent = this.deps.identity.getAgent(agentId);
    if (agent.role !== "worker" || !agent.templateId || agent.removedAt !== undefined || agent.archivedAt !== undefined)
      throw new HiveError(404, "Worker started from a template not found");
    this.db.prepare("UPDATE agents SET resumed_launch = ? WHERE id = ?").run(resumedRecordJson(parsed.data, Date.now()), agent.id);
    return { recorded: this.resumedLaunch(agent.id) };
  }

  /**
   * Launch agent's permissions as they are now (docs/worker-templates.md#launch-agent): the profile each task-bound
   * worker's session runs with (sessionProfile), which its resume keeps, read right before each launch: a worker
   * template's profile is not Launch agent's to choose. The project's maximum is not here: it limits brains only.
   */
  launchPermissions(): LaunchPermissionsView {
    const workers: Record<string, TemplatePermissionProfile> = {};
    for (const agent of this.deps.identity.listAgents()) {
      if (agent.removedAt !== undefined || agent.archivedAt !== undefined) continue;
      const profile = this.sessionProfile(agent);
      if (profile) workers[agent.id] = profile;
    }
    return { workers };
  }

  roster(brain: Agent): Agent[] {
    const work = this.deps.tasks.workStatus();
    return this.deps.identity.listAgents(brain).map(agent => {
      if (agent.role !== "worker") return agent;
      const assigned = work[agent.id]?.assigned ?? 0;
      return { ...agent, origin: agent.templateId ? { type: "template", templateId: agent.templateId } : { type: "fixed" },
        openTasks: assigned };
    });
  }

  request(brain: Agent, raw: unknown) {
    if (brain.role !== "brain" || !brain.projectId) throw new HiveError(403, "Only a project brain requests workers");
    const parsed = requestWorkerSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid request_worker: ${parsed.error.message}`);
    const input = parsed.data;
    const projectId = brain.projectId;
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    return this.deps.storage.transaction(() => {
      const previous = this.db.prepare("SELECT brain_id, task_id, agent_id, request_hash FROM launch_requests WHERE id=?")
        .get(input.requestId) as { brain_id: string; task_id: string | null; agent_id: string; request_hash: string | null } | undefined;
      if (previous) {
        if (previous.brain_id !== brain.id || previous.request_hash !== hash || !previous.task_id)
          throw new HiveError(409, "requestId was already used for a different worker request");
        return { task: this.deps.tasks.view(brain, previous.task_id), request: this.deps.launcherQueue.get(input.requestId),
          worker: this.deps.identity.getAgent(previous.agent_id) };
      }
      const job = input.job ? this.deps.jobs.resolve(brain, input.job, input.requestId) : null;
      const template = this.deps.workerTemplates.list(projectId).find(t => t.id === input.template || t.slug === input.template);
      if (!template) throw new HiveError(404, "Worker template not found in this project");
      if (!template.spec.enabled) throw new HiveError(409, "Worker template is disabled");
      if (input.taskId) {
        const old = this.deps.tasks.get(brain, input.taskId);
        if (old.assignerId !== brain.id) throw new HiveError(403, "Only the assigning brain can replace this task's worker");
        if (old.revision !== input.expectedRevision) throw new HiveError(409, "Task changed; get_task and use its current revision");
        const current = this.deps.identity.getAgent(old.workerId);
        if (!['cancelled', 'rejected'].includes(old.state) && current.removedAt === undefined && current.archivedAt === undefined)
          throw new HiveError(409, "Task still has an active assigned worker");
      }
      const { agent, ticket } = this.deps.identity.reserve(brain, template, input.slug ?? input.contract.objective);
      const oldWorker = input.taskId ? this.deps.identity.getAgent(this.deps.tasks.get(brain, input.taskId).workerId) : null;
      const channelId = this.deps.channels.createChannel(brain, { name: `task-${input.requestId}`, type: "private",
        topic: input.contract.objective.slice(0, 200), memberNames: [agent.name,
          ...(oldWorker && oldWorker.archivedAt === undefined && oldWorker.removedAt === undefined ? [oldWorker.name] : [])] }).id;
      if (input.taskId) this.deps.tasks.rehomeForReplacement(brain, input.taskId, channelId);
      const assignment = input.taskId
        ? this.deps.tasks.event(brain, input.taskId, { requestId: `${input.requestId}.task`, expectedRevision: input.expectedRevision,
          action: { type: "revise", reason: "Assign a new task-bound worker", worker: agent.name, contract: input.contract } })
        : this.deps.tasks.assign(brain, { requestId: input.requestId, worker: agent.name, channel: channelId, contract: input.contract });
      const task = job ? this.deps.jobs.attach(brain, assignment.task.id, job.id) : assignment.task;
      const request = this.deps.launcherQueue.create({ requestId: input.requestId, brain, template, agent, ticket,
        taskId: task.id, jobId: task.jobId });
      this.db.prepare("UPDATE launch_requests SET request_hash=? WHERE id=?").run(hash, input.requestId);
      return { task, request, worker: agent };
    });
  }

  release(brain: Agent, raw: unknown) {
    if (brain.role !== "brain" || !brain.projectId) throw new HiveError(403, "Only a project brain releases workers");
    const parsed = releaseWorkerSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid release_worker: ${parsed.error.message}`);
    const input = parsed.data;
    return this.deps.storage.transaction(() => {
      const worker = this.deps.identity.findAgentByName(input.worker);
      if (!worker || worker.projectId !== brain.projectId || !worker.templateId || worker.role !== "worker")
        throw new HiveError(404, "Task-bound worker not found in this project");
      const row = this.db.prepare("SELECT id, brain_id, task_id FROM launch_requests WHERE agent_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1")
        .get(worker.id) as { id: string; brain_id: string; task_id: string | null } | undefined;
      if (!row || row.brain_id !== brain.id || !row.task_id) throw new HiveError(403, "This task-bound worker belongs to another brain");
      const task = this.deps.tasks.get(brain, row.task_id);
      if (task.assignerId !== brain.id) throw new HiveError(403, "This task belongs to another brain");
      if (task.workerId === worker.id && !['accepted_complete', 'cancelled', 'rejected'].includes(task.state))
        throw new HiveError(409, "Finish, cancel or revise the task before releasing its worker");
      if (worker.archivedAt === undefined) {
        this.deps.messages.postMessage(brain, { channel: task.channelId, threadId: task.id,
          body: `${worker.name} archived: ${input.reason}`, eventType: "decision" });
        this.deps.identity.archiveTaskWorker(worker.id);
      }
      this.deps.launcherQueue.closeWorker(worker.id);
      return { worker: this.deps.identity.getAgent(worker.id), archived: true as const, request: this.deps.launcherQueue.get(row.id) };
    });
  }

  /**
   * What each worker started from a template last ran (docs/worker-templates.md#resuming-a-template-worker), for the
   * apps' resumes: what its latest launch recorded (latestLaunch), and its template now. Read-only.
   */
  recordedLaunches(): RecordedLaunchesView {
    const rows = this.db.prepare(`SELECT id, template_id, project_id, template_snapshot, created_at FROM agents WHERE role='worker'
      AND template_id IS NOT NULL AND removed_at IS NULL AND archived_at IS NULL`).all() as
      { id: string; template_id: string; project_id: string | null; template_snapshot: string | null; created_at: number }[];
    const templates = new Map<string, WorkerTemplate | null>();
    const templateOf = (id: string) => {
      if (!templates.has(id)) {
        try { templates.set(id, this.deps.workerTemplates.get(id)); } catch { templates.set(id, null); }
      }
      return templates.get(id)!;
    };
    const workers: Record<string, RecordedTemplateLaunch> = {};
    for (const row of rows) {
      if (!row.project_id) continue;
      const template = templateOf(row.template_id);
      const recorded = this.latestLaunch(row.id, template, row.template_snapshot, row.created_at);
      const label = template?.spec.label ?? snapshotLabel(this.deps.launcherQueue.startedLaunch(row.id)?.snapshot ?? null) ??
        snapshotLabel(row.template_snapshot) ?? "A deleted template";
      workers[row.id] = { templateId: row.template_id, label, recorded, current: template ? templateSettings(template) : null };
    }
    return { workers };
  }

  /**
   * What a brain's relaunch needs, checked before anything is read or written and again inside the transaction: its
   * own joined task-bound worker, on a task whose current block has reason `permission` and no relaunch answering it
   * yet, to a profile wider than the session the worker blocked in has and within the project's maximum. Above the
   * maximum the answer is to ask Human, who raises it or declines.
   */
  private relaunchable(brain: Agent, input: { worker: string; permissionProfile: PermissionProfile }) {
    const worker = this.deps.identity.findAgentByName(input.worker);
    if (!worker || worker.projectId !== brain.projectId || !worker.templateId || worker.role !== "worker")
      throw new HiveError(404, "Task-bound worker not found in this project");
    if (worker.archivedAt !== undefined || worker.removedAt !== undefined || worker.pending)
      throw new HiveError(409, "Only a joined task-bound worker can be relaunched");
    const row = this.db.prepare("SELECT brain_id, task_id, host_id FROM launch_requests WHERE agent_id=? ORDER BY requested_at DESC, rowid DESC LIMIT 1")
      .get(worker.id) as { brain_id: string; task_id: string | null; host_id: string | null } | undefined;
    if (!row || row.brain_id !== brain.id || !row.task_id) throw new HiveError(403, "This task-bound worker belongs to another brain");
    const task = this.deps.tasks.get(brain, row.task_id);
    if (task.assignerId !== brain.id || task.workerId !== worker.id) throw new HiveError(403, "This task belongs to another brain or worker");
    if (this.deps.launcherQueue.launchInProgress(worker.id)) throw new HiveError(409, "A launch of this worker is still in progress");
    const block = this.deps.tasks.currentBlock(task.id);
    if (!block || block.reason !== "permission") throw new HiveError(409, "A relaunch needs the worker's task blocked with reason permission");
    if (this.deps.launcherQueue.blockAnswered(worker.id, block.messageId, worker.lastSeenAt))
      throw new HiveError(409, "A relaunch already answers this block: the worker blocks again if it still lacks something");
    const template = this.deps.workerTemplates.get(worker.templateId);
    // The conversation, the account and the secrets belong where the worker last ran (docs/remote-hosts.md#launch).
    if ((template.spec.hostId ?? null) !== row.host_id)
      throw new HiveError(409, `${worker.name}'s template now runs on another host: a relaunch would move it there. Ask Human.`);
    // What the session it blocked in runs with; Human may have edited the template since it started.
    const current = this.currentProfile(worker.id, block.messageId) ?? UNMANAGED_PROFILE;
    const wanted = PERMISSION_PROFILE_LABELS[input.permissionProfile];
    if (current === UNMANAGED_PROFILE || templatePermissionProfile(template.spec) === UNMANAGED_PROFILE)
      throw new HiveError(409, `${worker.name} has the ${PERMISSION_PROFILE_LABELS.unmanaged} permission profile: Hivemind passes it no permissions to widen. Ask Human.`);
    if (permissionProfileApplication(softwareFamily(template.spec.software), input.permissionProfile) === "none")
      throw new HiveError(409, `The ${wanted} profile is not applied to ${effectiveSoftware(template.spec.software)}: a relaunch would change nothing. Ask Human.`);
    if (permissionProfileRank(input.permissionProfile) <= permissionProfileRank(current))
      throw new HiveError(409, `${worker.name} already runs with the ${PERMISSION_PROFILE_LABELS[current]} profile`);
    const maximum = this.maximum(brain.projectId!);
    if (permissionProfileRank(input.permissionProfile) > permissionProfileRank(maximum))
      throw new HiveError(403, `The ${wanted} profile is above this project's maximum (${PERMISSION_PROFILE_LABELS[maximum]}): ask Human.`);
    return { worker, task, template, current, hostId: row.host_id, block };
  }

  /**
   * The CLI conversation a relaunch continues, or null for a new one (the worker then rereads its handoff): the
   * worker's newest transcript on this Mac, written since its current session started, of the template's CLI, in the
   * project's worktree (Cursor's chats name no folder), and in the CLI home the relaunch's launch reaches: the account
   * it resolves to now, which the launch keeps, or else the command's own home. A worker on a remote host has its
   * transcripts there, which only the apps can read: it starts a new conversation.
   */
  private async relaunchConversation(worker: Agent, template: WorkerTemplate, hostId: string | null,
    find: ConversationFinder): Promise<RelaunchConversation | null> {
    if (hostId !== null) return null;
    const worktree = this.deps.projects.getProject(template.projectId).worktree;
    const since = this.deps.launcherQueue.sessionStartedAt(worker.id);
    if (!worktree || since === null) return null;
    const found = (await find([{ id: worker.id, name: worker.name, worktree }]).catch(() => ({} as Record<string, CliConversation>)))[worker.id];
    if (!found || found.cli !== softwareFamily(template.spec.software) || found.at < since) return null;
    const software = effectiveSoftware(template.spec.software);
    // `agent` and `cursor-agent` both reach ~/.cursor; Cursor has no accounts.
    if (found.cli === "cursor") return { id: found.id, software, accountId: null };
    if (!found.cwd || !(found.cwd === worktree || found.cwd.startsWith(`${worktree}/`))) return null;
    const home = cliHome(), at = path.join(home, `.${found.software}`);
    const driver = accountDriverForSoftware(software);
    const selection = driver ? this.deps.accounts.resolve(this.deps.identity.getAgent("human"),
      { driver, accountId: template.spec.accountId ?? null, record: false }, Date.now()) : null;
    if (selection?.kind === "account") {
      const directory = selection.account.shadowPath || selection.account.homePath || `~/.${driver}`;
      const expanded = directory.startsWith("~/") ? path.join(home, directory.slice(2)) : directory;
      return expanded === at ? { id: found.id, software, accountId: selection.account.id } : null;
    }
    if (selection && selection.kind !== "none") return null;
    // Without an account a command reaches only its own home: `claude` ~/.claude, `claude-work` ~/.claude-work.
    return found.software === software ? { id: found.id, software, accountId: null } : null;
  }

  /**
   * `relaunch_worker` (docs/worker-templates.md#permissions): the brain's own worker blocked on a permission starts
   * again with a wider profile, as the same identity and in the same CLI conversation when one is found. Retrying the
   * same request returns it. `authorize` re-reads the caller's session key: the transcript lookup waits outside any
   * transaction, and a brain whose key was replaced meanwhile must not close its worker's session.
   */
  async relaunch(brain: Agent, raw: unknown, find: ConversationFinder = transcriptConversations, authorize?: () => Agent) {
    if (brain.role !== "brain" || !brain.projectId) throw new HiveError(403, "Only a project brain relaunches workers");
    const parsed = relaunchWorkerSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid relaunch_worker: ${parsed.error.message}`);
    const input = parsed.data;
    const authorized = () => {
      if (authorize && authorize().id !== brain.id) throw new HiveError(401, "This session key is no longer valid");
    };
    const retried = () => {
      const row = this.db.prepare("SELECT brain_id, agent_id, task_id, permission_profile, block_event_id FROM launch_requests WHERE id=?")
        .get(input.requestId) as { brain_id: string; agent_id: string; task_id: string | null; permission_profile: string | null;
          block_event_id: string | null } | undefined;
      if (!row) return null;
      const worker = this.deps.identity.getAgent(row.agent_id);
      if (row.brain_id !== brain.id || !row.task_id || row.permission_profile !== input.permissionProfile || !row.block_event_id ||
        worker.name.toLowerCase() !== input.worker.toLowerCase())
        throw new HiveError(409, "requestId was already used for a different request");
      // The queue returns the request, and asks again for a close that failed while the relaunch still applies.
      const request = this.deps.launcherQueue.createRelaunch({ requestId: input.requestId, brain, taskId: row.task_id, agent: worker,
        permissionProfile: input.permissionProfile, blockEventId: row.block_event_id });
      return { worker, task: this.deps.tasks.view(brain, row.task_id), request, permissionProfile: input.permissionProfile };
    };
    const before = this.deps.storage.transaction(() => {
      authorized();
      return retried() ?? this.relaunchable(brain, input);
    });
    if ("request" in before) return before;
    const conversation = await this.relaunchConversation(before.worker, before.template, before.hostId, find);
    return this.deps.storage.transaction(() => {
      authorized();
      const again = retried();
      if (again) return again;
      const { worker, task, current, block } = this.relaunchable(brain, input);
      const request = this.deps.launcherQueue.createRelaunch({ requestId: input.requestId, brain, taskId: task.id, agent: worker,
        permissionProfile: input.permissionProfile, blockEventId: block.messageId, conversation });
      this.deps.messages.postMessage(brain, { channel: task.channelId, threadId: task.id, eventType: "decision",
        body: `${worker.name} relaunches with the ${PERMISSION_PROFILE_LABELS[input.permissionProfile]} permission profile (it had ${PERMISSION_PROFILE_LABELS[current]}).` });
      return { worker, task: this.deps.tasks.view(brain, task.id), request, permissionProfile: input.permissionProfile };
    });
  }

  /** A terminal task closes its task-bound worker in the same transaction as the task event. */
  archiveFinishedTask(taskId: string, workerId: string): void {
    // request_worker named the task channel after its own launch, which a resume or relaunch is not.
    const row = this.db.prepare(`SELECT id FROM launch_requests WHERE task_id=? AND agent_id=?
      ORDER BY launch_kind='claim' DESC, requested_at DESC, rowid DESC LIMIT 1`).get(taskId, workerId) as { id: string } | undefined;
    if (!row) return; // A fixed worker has no launcher request.
    const agent = this.deps.identity.getAgent(workerId);
    if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(workerId);
    this.deps.launcherQueue.closeWorker(workerId);
    this.archiveTaskChannel(taskId, row.id);
  }

  /** The channel request_worker opened for this launch, auto-archived when the policy allows it. */
  private archiveTaskChannel(taskId: string, requestId: string): boolean {
    const task = this.deps.tasks.get(this.deps.identity.getAgent("human"), taskId);
    const channel = this.deps.channels.getChannel(task.channelId);
    return channel.name === `task-${requestId}` && this.deps.archives.archiveFinishedChannel(channel.id);
  }

  /** Turning auto-archive on also closes the task channels whose work already finished. */
  setAutoArchiveTaskChannels(actor: Agent, enabled: boolean): { enabled: boolean; archived: number } {
    return this.deps.storage.transaction(() => {
      this.deps.archives.setAutoArchiveTaskChannels(actor, enabled);
      if (!enabled) return { enabled, archived: 0 };
      const launches = this.db.prepare("SELECT id, task_id FROM launch_requests WHERE task_id IS NOT NULL ORDER BY requested_at, rowid")
        .all() as Array<{ id: string; task_id: string }>;
      return { enabled, archived: launches.filter(row => this.archiveTaskChannel(row.task_id, row.id)).length };
    });
  }

  /** Grace expiry closes the native session but keeps the identity and task for explicit resume. */
  stopForHardPause(taskId: string, workerId: string): void {
    const row = this.db.prepare(`SELECT id FROM launch_requests WHERE task_id=? AND agent_id=?
      ORDER BY requested_at DESC,rowid DESC LIMIT 1`).get(taskId, workerId) as { id: string } | undefined;
    if (!row) throw new HiveError(409, "Hard pause requires a launched task-bound worker");
    this.deps.launcherQueue.closeWorker(workerId);
  }

  /** Human may retry a failed native close; a queued or dispatched close is never duplicated. */
  retryHardStop(taskId: string, workerId: string): void {
    const row = this.db.prepare(`SELECT id FROM launch_requests WHERE task_id=? AND agent_id=?
      ORDER BY requested_at DESC,rowid DESC LIMIT 1`).get(taskId, workerId) as { id: string } | undefined;
    if (!row) throw new HiveError(409, "Hard pause has no worker session to close");
    // Any session of the worker whose close failed: a relaunch's predecessor too.
    const failed = this.deps.launcherQueue.failedCloses(workerId);
    if (!failed.length) throw new HiveError(409, "Worker close is not failed; wait for its outcome");
    for (const id of failed) this.deps.launcherQueue.kill(id);
  }
}
