import { createHash } from "node:crypto";
import os from "node:os";
import { HiveError, type Agent } from "../../shared/types.ts";
import { requestWorkerSchema, releaseWorkerSchema, relaunchWorkerSchema } from "../../shared/worker-orchestration.ts";
import { effectiveSoftware, softwareFamily } from "../../shared/launch-prompt.ts";
import { accountDriverForSoftware } from "../../shared/accounts.ts";
import { DEFAULT_PROJECT_MAXIMUM, PERMISSION_PROFILE_LABELS, UNMANAGED_PROFILE, effectivePermissionProfile, permissionProfileApplication, permissionProfileRank,
  templatePermissionProfile, type PermissionProfile } from "../../shared/permission-profiles.ts";
import type { WorkerTemplate } from "../../shared/worker-templates.ts";
import type { CliConversation } from "../../shared/cli-conversations.ts";
import { lastConversations } from "../cli-conversations.ts";
import type { LauncherQueue } from "../launcher-queue.ts";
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
const transcriptConversations: ConversationFinder = agents => lastConversations(process.env.HIVEMIND_CLI_HOME || os.homedir(), agents);

type Deps = Core & {
  readonly projects: { getProject(id: string): { worktree: string | null; maxPermissionProfile?: PermissionProfile } };
  readonly identity: IdentityService;
  readonly workerTemplates: WorkerTemplateStore;
  readonly launcherQueue: LauncherQueue;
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
    })),
    // How far relaunch_worker may widen a worker's profile without asking Human.
    maxPermissionProfile: this.maximum(brain.projectId) };
  }

  private maximum(projectId: string): PermissionProfile {
    return this.deps.projects.getProject(projectId).maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM;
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
      this.deps.launcherQueue.kill(row.id);
      return { worker: this.deps.identity.getAgent(worker.id), archived: true as const, request: this.deps.launcherQueue.get(row.id) };
    });
  }

  /**
   * What a brain's relaunch needs, checked before anything is read or written and again inside the transaction: its
   * own joined task-bound worker, on a task blocked with reason `permission`, to a profile wider than the worker has
   * and within the project's maximum. Above the maximum the answer is to ask Human, who raises it or declines.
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
    if (task.state !== "blocked" || this.deps.tasks.pendingBlockReason(task.id) !== "permission")
      throw new HiveError(409, "A relaunch needs the worker's task blocked with reason permission");
    const template = this.deps.workerTemplates.get(worker.templateId);
    // What its session runs with; Human may have edited the template since it started.
    const current = this.deps.launcherQueue.runningProfile(worker.id) ?? this.deps.launcherQueue.workerProfile(worker.id, template);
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
    return { worker, task, template, current, hostId: row.host_id };
  }

  /**
   * The CLI conversation a relaunch continues, or null for a new one (the worker then rereads its handoff): the
   * worker's newest transcript on this Mac, when it is of the template's CLI and of a home its command reaches. A
   * worker on a remote host has its transcripts there, where this server cannot read them.
   */
  private async relaunchConversation(worker: Agent, template: WorkerTemplate, hostId: string | null,
    find: ConversationFinder): Promise<string | null> {
    if (hostId !== null) return null;
    const worktree = this.deps.projects.getProject(template.projectId).worktree;
    const found = (await find([{ id: worker.id, name: worker.name, worktree }]).catch(() => ({} as Record<string, CliConversation>)))[worker.id];
    if (!found || found.cli !== softwareFamily(template.spec.software)) return null;
    // An account's home is named after the account, not the command; any other command reaches only its own home.
    const software = effectiveSoftware(template.spec.software);
    return accountDriverForSoftware(software) || found.software === software ? found.id : null;
  }

  /**
   * `relaunch_worker` (docs/worker-templates.md#permissions): the brain's own worker blocked on a permission starts
   * again with a wider profile, as the same identity and in the same CLI conversation when one is found. Retrying the
   * same request returns it.
   */
  async relaunch(brain: Agent, raw: unknown, find: ConversationFinder = transcriptConversations) {
    if (brain.role !== "brain" || !brain.projectId) throw new HiveError(403, "Only a project brain relaunches workers");
    const parsed = relaunchWorkerSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid relaunch_worker: ${parsed.error.message}`);
    const input = parsed.data;
    const retried = () => {
      const row = this.db.prepare("SELECT brain_id, agent_id, task_id, permission_profile FROM launch_requests WHERE id=?")
        .get(input.requestId) as { brain_id: string; agent_id: string; task_id: string | null; permission_profile: string | null } | undefined;
      if (!row) return null;
      const worker = this.deps.identity.getAgent(row.agent_id);
      if (row.brain_id !== brain.id || !row.task_id || row.permission_profile !== input.permissionProfile ||
        worker.name.toLowerCase() !== input.worker.toLowerCase())
        throw new HiveError(409, "requestId was already used for a different request");
      // The queue returns the request, and asks again for a close that failed.
      const request = this.deps.launcherQueue.createRelaunch({ requestId: input.requestId, brain, taskId: row.task_id, agent: worker,
        permissionProfile: input.permissionProfile });
      return { worker, task: this.deps.tasks.view(brain, row.task_id), request, permissionProfile: input.permissionProfile };
    };
    const before = this.deps.storage.transaction(() => retried() ?? this.relaunchable(brain, input));
    if ("request" in before) return before;
    const conversation = await this.relaunchConversation(before.worker, before.template, before.hostId, find);
    return this.deps.storage.transaction(() => {
      const again = retried();
      if (again) return again;
      const { worker, task, template, current } = this.relaunchable(brain, input);
      const request = this.deps.launcherQueue.createRelaunch({ requestId: input.requestId, brain, taskId: task.id, agent: worker,
        permissionProfile: input.permissionProfile, conversation });
      // A template Human widened since the worker started gives the wider profile.
      const next = effectivePermissionProfile(templatePermissionProfile(template.spec), input.permissionProfile);
      this.deps.messages.postMessage(brain, { channel: task.channelId, threadId: task.id, eventType: "decision",
        body: `${worker.name} relaunches with the ${PERMISSION_PROFILE_LABELS[next]} permission profile (it had ${PERMISSION_PROFILE_LABELS[current]}).` });
      return { worker, task: this.deps.tasks.view(brain, task.id), request, permissionProfile: input.permissionProfile };
    });
  }

  /** A terminal task closes its task-bound worker in the same transaction as the task event. */
  archiveFinishedTask(taskId: string, workerId: string): void {
    const row = this.db.prepare(`SELECT id FROM launch_requests WHERE task_id=? AND agent_id=?
      ORDER BY requested_at DESC,rowid DESC LIMIT 1`).get(taskId, workerId) as { id: string } | undefined;
    if (!row) return; // A fixed worker has no launcher request.
    const agent = this.deps.identity.getAgent(workerId);
    if (agent.archivedAt === undefined && agent.removedAt === undefined) this.deps.identity.archiveTaskWorker(workerId);
    this.deps.launcherQueue.kill(row.id);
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
    this.deps.launcherQueue.kill(row.id);
  }

  /** Human may retry a failed native close; a queued or dispatched close is never duplicated. */
  retryHardStop(taskId: string, workerId: string): void {
    const row = this.db.prepare(`SELECT id FROM launch_requests WHERE task_id=? AND agent_id=?
      ORDER BY requested_at DESC,rowid DESC LIMIT 1`).get(taskId, workerId) as { id: string } | undefined;
    if (!row) throw new HiveError(409, "Hard pause has no worker session to close");
    const latest = this.db.prepare(`SELECT state FROM launcher_commands WHERE request_id=? AND kind='kill'
      ORDER BY rowid DESC LIMIT 1`).get(row.id) as { state: string } | undefined;
    if (latest?.state !== "failed") throw new HiveError(409, "Worker close is not failed; wait for its outcome");
    this.deps.launcherQueue.kill(row.id);
  }
}
