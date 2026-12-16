import { z } from 'zod';
import { taskControlSchema } from '../shared/task-control.ts';
import { TaskCoordination } from './task-coordination.ts';
import { validated } from '../shared/api-contract.ts';
import { checkpointFreshness, type HandoffSummary } from '../shared/handoffs.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { TaskStoreDeps } from './services/ports.ts';
import { OPEN_TASK_SQL } from './services/rows.ts';
import { agentLabel, BODY_MAX, HiveError, HUMAN_ID, type Agent, type Channel } from '../shared/types.ts';
import { STORED_TASK_ENVELOPE_MAX, TASK_ENVELOPE_MAX_BYTES, assignTaskSchema, taskEventSchema, taskBody, BLOCK_REASONS, type AgentWork, type ChannelTaskPage, type BlockReason, type TaskContract, type TaskEnvelope, type TaskSnapshot, type TaskState } from '../shared/tasks.ts';

type Row = { id: string; channel_id: string; worker_id: string; dispatch_seq: number; received_at: number | null; snapshot: string };
type StoredEvent = { message_id: string; task_id: string; request_hash: string };

const blockReason = (value: unknown): BlockReason | null =>
  typeof value === 'string' && (BLOCK_REASONS as readonly string[]).includes(value) ? value as BlockReason : null;

export class TaskStore {
  private coordination: TaskCoordination;
  constructor(private readonly deps: TaskStoreDeps) {
    this.coordination = new TaskCoordination(deps);
  }
  private get db() { return this.deps.storage.db; }
  private row(id: string): Row {
    const row = this.db.prepare('SELECT * FROM task_records WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new HiveError(404, 'Task not found');
    return row;
  }
  /** Revisions of existing tasks use a fresh private channel, preserving unrelated old DM history. */
  rehomeForReplacement(actor: Agent, taskId: string, channelId: string): void {
    this.transaction(() => {
      const task = this.get(actor, taskId);
      if (task.assignerId !== actor.id || actor.role !== 'brain') throw new HiveError(403, 'Only the assigning brain can move this task');
      const target = this.deps.channels.getChannel(channelId);
      if (target.type !== 'private' || !this.deps.channels.canSeeChannel(actor, target))
        throw new HiveError(403, 'Replacement task channel must be private to this project');
      this.deps.messages.moveTaskThread(taskId, task.channelId, channelId);
      this.db.prepare("UPDATE task_records SET channel_id=?, snapshot=json_set(snapshot,'$.channelId',?) WHERE id=?")
        .run(channelId, channelId, taskId);
      this.db.prepare("UPDATE task_events SET envelope=json_set(envelope,'$.channelId',?) WHERE task_id=?")
        .run(channelId, taskId);
    });
  }
  has(id: string) { return Boolean(this.db.prepare('SELECT 1 FROM task_records WHERE id = ?').get(id)); }
  get(actor: Agent, id: string): TaskSnapshot {
    const row = this.row(id);
    if (!this.deps.channels.canSeeChannel(actor, this.deps.channels.getChannel(row.channel_id)))
      throw new HiveError(403, 'Cannot read this task');
    const task = JSON.parse(row.snapshot) as TaskSnapshot;
    return { ...task, coordination: this.coordination.view(actor, task), receivedAt: row.received_at,
      state: task.state === 'sent' && row.received_at !== null ? 'delivered' : task.state };
  }
  /** The task as read by clients: removed participants are labelled "Name (removed)" (never stored). */
  view(actor: Agent, id: string): TaskSnapshot {
    const task = this.get(actor, id);
    return { ...task, assignerName: this.label(task.assignerId, task.assignerName), workerName: this.label(task.workerId, task.workerName) };
  }
  private label(agentId: string, name: string) {
    const agent = this.deps.identity.findAgent(agentId);
    return agent ? agentLabel({ name: agent.name, removedAt: agent.removedAt, archivedAt: agent.archivedAt }) : name;
  }
  /** The newest 100 tasks of one channel, most recently updated first, and how many of all its tasks are open (a DM header's count). */
  listForChannel(actor: Agent, channelRef: string): ChannelTaskPage {
    const channel = this.deps.channels.getChannel(channelRef);
    if (!this.deps.channels.canSeeChannel(actor, channel)) throw new HiveError(403, 'Cannot read this channel');
    const rows = this.db.prepare(`SELECT received_at, snapshot FROM task_records WHERE channel_id = ?
      ORDER BY CAST(json_extract(snapshot, '$.updatedAt') AS INTEGER) DESC, rowid DESC LIMIT 101`).all(channel.id) as Pick<Row, 'received_at' | 'snapshot'>[];
    const items = rows.slice(0, 100).map(row => {
      const task = JSON.parse(row.snapshot) as TaskSnapshot;
      return { id: task.id, channelId: task.channelId, workerName: this.label(task.workerId, task.workerName), assignerName: this.label(task.assignerId, task.assignerName),
        revision: task.revision, updatedAt: task.updatedAt, objective: task.contract.objective,
        state: task.state === 'sent' && row.received_at !== null ? 'delivered' as const : task.state };
    });
    const { open } = this.db.prepare(`SELECT COUNT(*) AS open FROM task_records WHERE channel_id = ?
      AND json_extract(snapshot,'$.state') NOT IN ('accepted_complete','rejected','cancelled')`).get(channel.id) as { open: number };
    return { items, hasMore: rows.length > 100, open };
  }
  handoff(actor: Agent, id: string) {
    validated(z.string().uuid(), id);
    const task = this.get(actor, id);
    const checkpoint = task.checkpoint ?? null;
    const newerMessages = checkpoint ? this.deps.messageQueries.hasNewerInThread(task.channelId, task.id, checkpoint.messageSeq) : false;
    const handoff = { taskId: task.id, channelId: task.channelId, workerId: task.workerId,
      objective: task.contract.objective, revision: task.revision, contractVersion: task.contractVersion,
      state: task.state, checkpoint, ...checkpointFreshness(task), newerMessages,
      warning: 'A saved report is not verified repository state. Later unsaved work may exist; inspect referenced evidence before acting.',
      expand: { tool: 'history', channel: task.channelId, threadId: task.id } };
    if (Buffer.byteLength(JSON.stringify(handoff)) > 32 * 1024) throw new HiveError(413, 'Legacy handoff exceeds budget; recover explicit messages from thread history');
    return handoff;
  }
  /** Participant-only, indexed, bounded discovery; never a global task roster. */
  handoffs(actor: Agent, before?: string) {
    if (actor.role !== 'brain' && actor.role !== 'worker') throw new HiveError(403, 'Only task participants have a resume inbox');
    if (before !== undefined) validated(z.string().uuid(), before);
    const participant = actor.role === 'worker' ? 'r.worker_id' : "json_extract(r.snapshot, '$.assignerId')";
    // Channels of the actor's project it is a member of; only brains see brains-type channels.
    const channels = JSON.stringify(this.deps.channels.channelIdsIn(actor.projectId, actor, true));
    const rows = this.db.prepare(`SELECT r.id FROM task_records r
      WHERE ${participant} = ? AND r.channel_id IN (SELECT value FROM json_each(?))
        AND json_extract(r.snapshot, '$.state') != 'accepted_complete'
        ${before ? 'AND r.id < ?' : ''}
      ORDER BY r.id DESC LIMIT 6`).all(actor.id, channels, ...(before ? [before] : [])) as { id: string }[];
    const page = rows.slice(0, 5);
    const items: HandoffSummary[] = page.map(row => {
      const task = this.get(actor, row.id);
      return { taskId: task.id, channelId: task.channelId, workerId: task.workerId,
        objective: task.contract.objective, revision: task.revision, contractVersion: task.contractVersion,
        checkpointVersion: task.checkpoint?.version ?? null,
        nextAction: task.checkpoint?.data.nextAction ?? null, state: task.state,
        ...checkpointFreshness(task) };
    });
    return { items, hasMore: rows.length > 5, nextCursor: rows.length > 5 ? page.at(-1)!.id : null,
      next: 'Read get_handoffs with taskId for the current task before acting. An identity resume does not restore model memory or verify saved work.' };
  }
  private worker(actor: Agent, name: string, exceptTaskId?: string) {
    const worker = this.deps.identity.getAgentByName(name);
    if (!worker || worker.role !== 'worker' || worker.projectId !== actor.projectId)
      throw new HiveError(400, 'Choose a worker in your project');
    if (worker.pending?.brainId && worker.pending.brainId !== actor.id)
      throw new HiveError(403, 'Reserved worker belongs to another brain');
    if (worker.templateId && this.taskBoundAssignmentCount(worker.id, exceptTaskId) > 0)
      throw new HiveError(409, 'A task-bound worker can work on only one task');
    // Its launches belong to one task, and so does whatever a relaunch widened them to: a task revised away from it
    // leaves it for release_worker, never for other work (docs/worker-templates.md#permissions).
    const bound = worker.templateId ? this.deps.launcherQueue.boundTaskId(worker.id) : null;
    if (bound !== null && bound !== exceptTaskId) throw new HiveError(409, 'A task-bound worker works only on the task it was launched for');
    return worker;
  }
  private taskBoundAssignmentCount(workerId: string, exceptTaskId?: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM task_records WHERE worker_id=? AND id IS NOT ?")
      .get(workerId, exceptTaskId ?? null) as { n: number }).n);
  }
  private evidence(actor: Agent, sequences: number[]) {
    for (const seq of sequences) this.deps.messageQueries.getVisibleMessage(actor, seq);
  }
  /** Worker evidence must stay readable by the assigning brain; a removed brain reads nothing, so it is not checked. */
  private assignerEvidence(task: TaskSnapshot, sequences: number[]) {
    const assigner = this.deps.identity.findActiveAgent(task.assignerId);
    if (assigner) this.evidence(assigner, sequences);
  }
  private workerEvidence(worker: Agent, sequences: number[]) {
    try { this.evidence(worker, sequences); }
    catch (error) {
      if (error instanceof HiveError)
        throw new HiveError(error.status, 'Cannot read one or more contract evidenceSeqs as the assigned worker; use [] or messages already visible to that worker');
      throw error;
    }
  }
  private contract(actor: Agent, contract: TaskContract, taskId?: string) {
    this.evidence(actor, contract.evidenceSeqs);
    this.coordination.validateDependencies(actor, contract, taskId);
  }
  private writable(actor: Agent, worker: Agent, channel: Channel) {
    if (!this.deps.channels.canSeeChannel(actor, channel) || !this.deps.channels.canPost(actor, channel) ||
      !this.deps.channels.canSeeChannel(worker, channel) || !this.deps.channels.canPost(worker, channel))
      throw new HiveError(403, 'Both participants must already have access to the task channel');
  }
  private hash(input: unknown) { return createHash('sha256').update(JSON.stringify(input)).digest('hex'); }
  /**
   * A request ID is consumed by the event it wrote. `task_request_aliases` holds the IDs consumed without an event:
   * assignments that a room, before rooms were removed, answered with a task that already existed. Nothing adds to
   * it any more, and its IDs stay reserved.
   */
  private retry(actor: Agent, requestId: string, hash: string) {
    const old = (this.db.prepare('SELECT message_id, task_id, request_hash FROM task_events WHERE actor_id = ? AND request_id = ?')
      .get(actor.id, requestId) ?? this.db.prepare('SELECT task_id AS message_id, task_id, request_hash FROM task_request_aliases WHERE actor_id = ? AND request_id = ?')
        .get(actor.id, requestId)) as StoredEvent | undefined;
    if (!old) return;
    const task = this.get(actor, old.task_id);
    if (old.request_hash !== hash) throw new HiveError(409, 'requestId was already used for a different task event');
    return { task, message: this.deps.messageQueries.getMessageById(old.message_id), duplicate: true };
  }
  private transaction<T>(f: () => T): T { return this.deps.storage.transaction(f); }
  private write(actor: Agent, task: TaskSnapshot, envelope: TaskEnvelope, requestId: string, hash: string, initial: boolean) {
    const body = taskBody(envelope);
    // The rules copied from the project settings do not count against the brain's contract budget; the whole
    // envelope stays within what wait reads whole.
    if (body.length > BODY_MAX || Buffer.byteLength(JSON.stringify({ ...envelope, authorization: undefined })) > TASK_ENVELOPE_MAX_BYTES)
      throw new HiveError(400, 'Task envelope is too large; use a compact contract and evidence references');
    if (Buffer.byteLength(JSON.stringify(envelope)) > STORED_TASK_ENVELOPE_MAX)
      throw new HiveError(500, 'Task envelope exceeds its stored size with the project\'s authorization rules');
    const id = initial ? task.id : randomUUID();
    const target = ['assign', 'revise', 'review'].includes(envelope.action.type) ? task.workerId : task.assignerId;
    const now = Date.now();
    const recipients = JSON.stringify([...new Set([target, ...(envelope.previousWorkerId ? [envelope.previousWorkerId] : []),
      ...(['launch', 'pause', 'resume', 'cancel', 'hard_stop_requested', 'hard_stopped']
        .includes(envelope.action.type) ? [task.assignerId, task.workerId] : [])])]);
    const seq = this.deps.messages.insertCoordinationMessage({ id, channelId: task.channelId, threadId: initial ? null : task.id,
      authorId: actor.id, body,
      eventType: ['launch', 'pause', 'resume', 'hard_stop_requested', 'hard_stopped'].includes(envelope.action.type) ? 'progress' :
        envelope.action.type === 'cancel' ? 'decision' :
        envelope.action.type === 'block' || envelope.action.type === 'reject' ? 'blocker' :
        envelope.action.type === 'assign' || envelope.action.type === 'revise' ? 'assignment' :
          envelope.action.type === 'review' ? 'decision' :
            envelope.action.type === 'accept' ? 'acknowledgement' :
              envelope.action.type === 'checkpoint' ? 'progress' : 'action_required',
      mentions: recipients, createdAt: now, recipients });
    task.lastEventSeq = seq; task.updatedAt = now;
    if (envelope.action.type === 'checkpoint' && task.checkpoint) {
      task.checkpoint.messageId = id; task.checkpoint.messageSeq = seq;
    }
    if (initial || envelope.action.type === 'revise') { task.dispatchSeq = seq; task.receivedAt = null; }
    this.db.prepare(`INSERT INTO task_records(id, channel_id, worker_id, dispatch_seq, received_at, snapshot) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET worker_id=excluded.worker_id, dispatch_seq=excluded.dispatch_seq,
        received_at=excluded.received_at, snapshot=excluded.snapshot`)
      .run(task.id, task.channelId, task.workerId, task.dispatchSeq, task.receivedAt, JSON.stringify(this.record(task)));
    this.db.prepare('INSERT INTO task_events(message_id, task_id, actor_id, request_id, request_hash, envelope) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, task.id, actor.id, requestId, hash, JSON.stringify(envelope));
    if (task.jobId) {
      if (!this.deps.jobs) throw new HiveError(500, 'Job store is unavailable');
      this.deps.jobs.syncForTask(task.id);
    }
    return id;
  }
  private record(task: TaskSnapshot) {
    const { coordination: _coordination, ...record } = task;
    return record;
  }
  private published(actor: Agent, taskId: string, messageId: string) {
    const task = this.view(actor, taskId), message = this.deps.messageQueries.getMessageById(messageId);
    this.deps.storage.afterCommit(() => { this.deps.messages.publishTaskMessage(message); this.deps.bus.emit('task', task); });
    return { task, message, duplicate: false };
  }
  assign(actor: Agent, raw: unknown) {
    if (actor.role !== 'brain') throw new HiveError(403, 'Only a brain can assign a structured task');
    const parsed = assignTaskSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, 'Invalid task assignment: ' + parsed.error.message);
    const input = parsed.data, hash = this.hash({ assign: input });
    let taskId = '', duplicate: ReturnType<TaskStore['retry']>;
    this.transaction(() => {
      duplicate = this.retry(actor, input.requestId, hash); if (duplicate) return;
      const worker = this.worker(actor, input.worker);
      this.contract(actor, input.contract); this.workerEvidence(worker, input.contract.evidenceSeqs);
      const channel = input.channel ? this.deps.channels.getChannel(input.channel, actor.projectId) : this.deps.channels.openDm(actor, worker.name);
      this.writable(actor, worker, channel);
      if (this.deps.archives.archived(channel.id)) throw new HiveError(409, 'Channel is archived; new work is forbidden');
      taskId = randomUUID();
      const task: TaskSnapshot = { id: taskId, channelId: channel.id, assignerId: actor.id, assignerName: actor.name,
        workerId: worker.id, workerName: worker.name, revision: 1, contractVersion: 1, state: 'sent', contract: input.contract,
        dispatchSeq: 0, receivedAt: null, lastEventSeq: 0, updatedAt: 0, result: null, review: null };
      this.write(actor, task, { taskId, channelId: channel.id, revision: 1, contractVersion: 1, actorId: actor.id,
        actorRole: 'brain', assignerId: actor.id, workerId: worker.id, action: { type: 'assign', contract: input.contract },
        authorization: this.deps.authorization.snapshot(channel.projectId) }, input.requestId, hash, true);
    });
    if (duplicate!) return duplicate;
    this.deps.bus.emit('channel', this.deps.channels.getChannel(this.row(taskId).channel_id));
    return this.published(actor, taskId, taskId);
  }
  event(actor: Agent, taskId: string, raw: unknown) {
    if (actor.role !== 'brain' && actor.role !== 'worker') throw new HiveError(403, 'Only task participants submit events');
    const parsed = taskEventSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, 'Invalid task event: ' + parsed.error.message);
    const input = parsed.data, action = input.action, hash = this.hash({ taskId, event: input });
    let messageId = '', duplicate: ReturnType<TaskStore['retry']>;
    this.transaction(() => {
      const task = this.get(actor, taskId);
      duplicate = this.retry(actor, input.requestId, hash); if (duplicate) return;
      const brainAction = action.type === 'revise' || action.type === 'review';
      if (brainAction ? actor.role !== 'brain' || actor.id !== task.assignerId : actor.role !== 'worker' || actor.id !== task.workerId)
        throw new HiveError(403, 'This event belongs to the assigning brain or the assigned worker');
      if (!this.deps.channels.canPost(actor, this.deps.channels.getChannel(task.channelId))) throw new HiveError(403, 'Cannot post in this task channel');
      if (input.expectedRevision !== task.revision) throw new HiveError(409, 'Task changed; get_task and use its current revision');
      if (action.type === 'revise' && this.deps.archives.archived(task.channelId)) throw new HiveError(409, 'Cannot revise work in an archived channel');
      const previousWorkerId = task.workerId;
      if (action.type === 'accept' || action.type === 'result' || (action.type === 'review' && action.decision === 'accepted')) this.coordination.assertReady(task);
      if (action.type === 'revise') {
        if (task.state === 'paused') throw new HiveError(409, 'Resume or cancel a paused task before revising it');
        const worker = this.worker(actor, action.worker, task.id);
        this.writable(actor, worker, this.deps.channels.getChannel(task.channelId));
        this.contract(actor, action.contract, task.id); this.workerEvidence(worker, action.contract.evidenceSeqs);
        task.workerId = worker.id; task.workerName = worker.name;
        task.contract = action.contract; task.contractVersion++; task.state = 'sent'; task.result = null; task.review = null;
        delete task.cancellation;
      } else if (action.type === 'review') {
        if (task.state !== 'result_submitted') throw new HiveError(409, 'Review requires a submitted result');
        this.evidence(actor, action.evidenceSeqs);
        if (action.decision === 'changes_requested' && action.evidenceSeqs.length) {
          try { this.evidence(this.deps.identity.getAgent(task.workerId), action.evidenceSeqs); }
          catch (error) {
            if (error instanceof HiveError && error.status === 403) throw new HiveError(403, 'Changes-requested review evidence must be readable by the assigned worker; use a reference in a shared channel');
            throw error;
          }
        }
        task.review = { reviewerId: actor.id, decision: action.decision, summary: action.summary };
        task.state = action.decision === 'accepted' ? 'accepted_complete' : 'changes_requested';
      } else if (action.type === 'accept' || action.type === 'reject') {
        if (!(action.type === 'accept' ? ['sent', 'delivered', 'blocked', 'changes_requested'] : ['sent', 'delivered']).includes(task.state)) throw new HiveError(409, 'Task cannot be accepted/rejected in its current state');
        task.state = action.type === 'accept' ? 'accepted' : 'rejected';
      } else {
        if (!['accepted', 'blocked', 'changes_requested'].includes(task.state) &&
          !(task.state === 'paused' && action.type === 'checkpoint'))
          throw new HiveError(409, 'Accept the current contract before submitting work');
        if (action.type === 'block') task.state = 'blocked';
        else if (action.type === 'checkpoint') {
          const references = [...action.checkpoint.evidenceSeqs, ...action.checkpoint.checks.flatMap(check => check.evidenceSeqs)];
          this.evidence(actor, references); this.assignerEvidence(task, references);
          task.checkpoint = { version: (task.checkpoint?.version ?? 0) + 1,
            taskRevision: task.revision + 1, contractVersion: task.contractVersion, workerId: task.workerId,
            objective: task.contract.objective, worktree: task.contract.worktree, branch: task.contract.branch,
            savedAt: Date.now(), state: task.state, messageId: '', messageSeq: 0, data: action.checkpoint };
        } else {
          if (action.type !== 'result') throw new HiveError(400, 'Unknown task action');
          const references = [...action.result.evidenceSeqs, ...action.result.checks.flatMap(c => c.evidenceSeqs)];
          this.evidence(actor, references); this.assignerEvidence(task, references);
          task.result = action.result; task.review = null; task.state = 'result_submitted';
        }
      }
      task.revision++;
      messageId = this.write(actor, task, { taskId, channelId: task.channelId, revision: task.revision,
        contractVersion: task.contractVersion, actorId: actor.id, actorRole: actor.role as 'brain' | 'worker',
        assignerId: task.assignerId, workerId: task.workerId,
        ...(previousWorkerId !== task.workerId ? { previousWorkerId } : {}),
        ...(action.type === 'checkpoint' ? { checkpointVersion: task.checkpoint!.version } : {}),
        ...(action.type === 'revise' ? { authorization: this.deps.authorization.snapshot(this.deps.channels.getChannel(task.channelId).projectId) } : {}),
        action }, input.requestId, hash, false);
      if (task.state === 'accepted_complete') this.deps.workerOrchestration.archiveFinishedTask(task.id, task.workerId);
    });
    return duplicate! ?? this.published(actor, taskId, messageId);
  }
  /** Human task control is a structured task event, fenced by revision and idempotency key. */
  control(actor: Agent, taskId: string, raw: unknown) {
    if (actor.role !== 'human') throw new HiveError(403, 'Only Human controls tasks');
    const parsed = taskControlSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, 'Invalid task control: ' + parsed.error.message);
    const input = parsed.data, hash = this.hash({ taskId, control: input });
    let messageId = '', duplicate: ReturnType<TaskStore['retry']>;
    this.transaction(() => {
      const task = this.get(actor, taskId);
      duplicate = this.retry(actor, input.requestId, hash); if (duplicate) return;
      if (input.expectedRevision !== task.revision) throw new HiveError(409, 'Task changed; reload its current revision');
      const action = input.action;
      if (action.type === 'pause') {
        if (task.state === 'paused' && action.mode === 'hard' && task.pause?.mode === 'hard' &&
          task.pause.stopRequestedAt) {
          this.deps.workerOrchestration.retryHardStop(task.id, task.workerId);
        } else {
          if (['accepted_complete', 'cancelled', 'rejected'].includes(task.state) || task.state === 'paused')
            throw new HiveError(409, 'Task cannot be paused in its current state');
          const worker = this.deps.identity.getAgent(task.workerId);
          if (action.mode === 'hard' && (!worker.templateId || worker.pending || worker.archivedAt !== undefined))
            throw new HiveError(409, 'Hard pause requires a joined task-bound worker');
          const at = Date.now();
          task.pause = { mode: action.mode, requestId: input.requestId, previousState: task.state,
            requestedAt: at, graceUntil: action.mode === 'hard' ? at + 30_000 : null };
          task.state = 'paused';
        }
      } else if (action.type === 'resume') {
        if (task.state !== 'paused' || !task.pause) throw new HiveError(409, 'Task is not paused');
        if (task.pause.mode === 'soft') {
          task.state = task.pause.previousState;
          delete task.pause;
        } else {
          if (!task.pause.closedAt) throw new HiveError(409, 'Worker session must close before hard resume');
          if (task.pause.resumeRequestId) throw new HiveError(409, 'A resume is already pending');
          const brain = this.deps.identity.getAgent(task.assignerId);
          this.deps.launcherQueue.createResume({ requestId: input.requestId, brain, taskId: task.id,
            agent: this.deps.identity.getAgent(task.workerId) });
          task.pause.resumeRequestId = input.requestId;
        }
      } else {
        if (['accepted_complete', 'cancelled', 'rejected'].includes(task.state))
          throw new HiveError(409, 'Task is already finished');
        task.state = 'cancelled';
        task.cancellation = { reason: action.reason, at: Date.now() };
        delete task.pause;
      }
      task.revision++;
      messageId = this.write(actor, task, { taskId, channelId: task.channelId, revision: task.revision,
        contractVersion: task.contractVersion, actorId: actor.id, actorRole: 'human', assignerId: task.assignerId,
        workerId: task.workerId, action }, input.requestId, hash, false);
      if (action.type === 'cancel') this.deps.workerOrchestration.archiveFinishedTask(task.id, task.workerId);
    });
    return duplicate! ?? this.published(actor, taskId, messageId);
  }

  /**
   * Durable grace sweep: a restart reads the deadline from the task snapshot. A paused task is open, so the open-task
   * term changes no result: it lets the sweep read the few open tasks (index task_open), not every task's JSON. The
   * index gives them newest first; they are stopped in the order they were stored, as before it, so their stop messages
   * and worker closes keep that order.
   */
  sweepHardPauses(at = Date.now()): number {
    const rows = (this.db.prepare(`SELECT rowid AS row_order, id FROM task_records WHERE json_extract(snapshot,'$.state')='paused'
      AND json_extract(snapshot,'$.pause.mode')='hard'
      AND CAST(json_extract(snapshot,'$.pause.graceUntil') AS INTEGER) <= ?
      AND json_extract(snapshot,'$.pause.stopRequestedAt') IS NULL AND ${OPEN_TASK_SQL}`).all(at) as { row_order: number; id: string }[])
      .sort((a, b) => a.row_order - b.row_order);
    for (const row of rows) this.transaction(() => {
      const task = this.get(this.deps.identity.getAgent(HUMAN_ID), row.id);
      if (task.state !== 'paused' || task.pause?.mode !== 'hard' || task.pause.stopRequestedAt ||
        task.pause.graceUntil == null || task.pause.graceUntil > at) return;
      this.deps.workerOrchestration.stopForHardPause(task.id, task.workerId);
      task.pause.stopRequestedAt = at;
      task.revision++;
      const requestId = `${task.pause.requestId}.stop`;
      const messageId = this.write(this.deps.identity.getAgent(HUMAN_ID), task, { taskId: task.id, channelId: task.channelId,
        revision: task.revision, contractVersion: task.contractVersion, actorId: HUMAN_ID, actorRole: 'human',
        assignerId: task.assignerId, workerId: task.workerId, action: { type: 'hard_stop_requested' } },
      requestId, this.hash({ taskId: task.id, requestId }), false);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(this.deps.messageQueries.getMessageById(messageId));
        this.deps.bus.emit('task', this.view(this.deps.identity.getAgent(HUMAN_ID), task.id));
      });
    });
    return rows.length;
  }

  hardStopCompleted(taskId: string, workerId: string): void {
    this.transaction(() => {
      const task = this.get(this.deps.identity.getAgent(HUMAN_ID), taskId);
      if (task.workerId !== workerId || task.state !== 'paused' || task.pause?.mode !== 'hard' || task.pause.closedAt) return;
      task.pause.closedAt = Date.now();
      task.revision++;
      const requestId = `${task.pause.requestId}.closed`;
      const messageId = this.write(this.deps.identity.getAgent(HUMAN_ID), task, { taskId, channelId: task.channelId,
        revision: task.revision, contractVersion: task.contractVersion, actorId: HUMAN_ID, actorRole: 'human',
        assignerId: task.assignerId, workerId, action: { type: 'hard_stopped' } },
      requestId, this.hash({ taskId, requestId }), false);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(this.deps.messageQueries.getMessageById(messageId));
        this.deps.bus.emit('task', this.view(this.deps.identity.getAgent(HUMAN_ID), taskId));
      });
    });
  }

  resumeOutcome(taskId: string, requestId: string, workerId: string, state: 'launched' | 'failed' | 'expired'): void {
    this.transaction(() => {
      const task = this.get(this.deps.identity.getAgent(HUMAN_ID), taskId);
      if (task.workerId !== workerId || task.state !== 'paused' || task.pause?.resumeRequestId !== requestId) return;
      if (state === 'launched') {
        task.state = task.pause.previousState;
        delete task.pause;
      } else delete task.pause.resumeRequestId;
      task.revision++;
      const eventId = `${requestId}.resume.${state}`;
      const messageId = this.write(this.deps.identity.getAgent(HUMAN_ID), task, { taskId, channelId: task.channelId,
        revision: task.revision, contractVersion: task.contractVersion, actorId: HUMAN_ID, actorRole: 'human',
        assignerId: task.assignerId, workerId, action: { type: 'launch', state, requestId } },
      eventId, this.hash({ requestId, state }), false);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(this.deps.messageQueries.getMessageById(messageId));
        this.deps.bus.emit('task', this.view(this.deps.identity.getAgent(HUMAN_ID), taskId));
      });
    });
  }
  canLaunchResume(taskId: string, workerId: string, requestId: string): boolean {
    const row = this.db.prepare("SELECT snapshot FROM task_records WHERE id=?").get(taskId) as { snapshot: string } | undefined;
    if (!row) return false;
    const task = JSON.parse(row.snapshot) as TaskSnapshot;
    return task.workerId === workerId && task.state === 'paused' && task.pause?.mode === 'hard' &&
      task.pause.closedAt !== undefined && task.pause.resumeRequestId === requestId;
  }
  /** Native launcher outcomes enter the task thread as durable, server-authored task events. */
  launchOutcome(taskId: string, requestId: string, workerId: string, state: 'launched' | 'failed' | 'expired'): void {
    this.transaction(() => {
      const row = this.row(taskId), task = JSON.parse(row.snapshot) as TaskSnapshot;
      const eventId = `${requestId}.${state}`;
      if (this.db.prepare('SELECT 1 FROM task_events WHERE actor_id=? AND request_id=?').get(HUMAN_ID, eventId)) return;
      if (state !== 'launched' && task.workerId === workerId && !['accepted_complete', 'cancelled'].includes(task.state)) {
        task.state = 'cancelled';
        task.cancellation = { reason: `Worker launch ${state}`, at: Date.now() };
      }
      task.revision++;
      const id = this.write(this.deps.identity.getAgent(HUMAN_ID), task, { taskId, channelId: task.channelId,
        revision: task.revision, contractVersion: task.contractVersion, actorId: HUMAN_ID, actorRole: 'human',
        assignerId: task.assignerId, workerId: task.workerId, action: { type: 'launch', state, requestId } },
      eventId, this.hash({ requestId, state }), false);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(this.deps.messageQueries.getMessageById(id));
        this.deps.bus.emit('task', this.view(this.deps.identity.getAgent(HUMAN_ID), taskId));
      });
    });
  }
  /**
   * A relaunch with a wider permission profile (docs/worker-templates.md#permissions) enters the task thread like any
   * launch outcome. The task keeps its state: the worker continues it once it has rejoined.
   */
  relaunchOutcome(taskId: string, requestId: string, workerId: string, state: 'launched' | 'failed' | 'expired'): void {
    this.transaction(() => {
      const task = JSON.parse(this.row(taskId).snapshot) as TaskSnapshot;
      const eventId = `${requestId}.relaunch.${state}`;
      if (task.workerId !== workerId || this.db.prepare('SELECT 1 FROM task_events WHERE actor_id=? AND request_id=?').get(HUMAN_ID, eventId)) return;
      task.revision++;
      const id = this.write(this.deps.identity.getAgent(HUMAN_ID), task, { taskId, channelId: task.channelId,
        revision: task.revision, contractVersion: task.contractVersion, actorId: HUMAN_ID, actorRole: 'human',
        assignerId: task.assignerId, workerId, action: { type: 'launch', state, requestId } },
      eventId, this.hash({ requestId, state }), false);
      this.deps.storage.afterCommit(() => {
        this.deps.messages.publishTaskMessage(this.deps.messageQueries.getMessageById(id));
        this.deps.bus.emit('task', this.view(this.deps.identity.getAgent(HUMAN_ID), taskId));
      });
    });
  }
  /**
   * The block the task waits on while it is blocked: the worker's latest block event (its message id) and the reason it
   * gave, if any. A relaunch with a wider profile answers one block (docs/worker-templates.md#permissions): a later
   * block replaces it, and a pause or resume by Human since (the task may be blocked again after a resume) or a
   * revision ends it, so the worker blocks again if it still needs something.
   */
  currentBlock(taskId: string): { messageId: string; reason: BlockReason | null } | null {
    const block = this.db.prepare(`SELECT json_extract(t.snapshot,'$.state') AS state, e.rowid AS at, e.message_id,
        json_extract(e.envelope,'$.action.reason') AS reason
      FROM task_records t JOIN task_events e ON e.task_id=t.id AND json_extract(e.envelope,'$.action.type')='block'
      WHERE t.id=? ORDER BY e.rowid DESC LIMIT 1`).get(taskId) as { state: string; at: number; message_id: string; reason: unknown } | undefined;
    if (block?.state !== 'blocked') return null;
    const ended = this.db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND rowid>?
      AND json_extract(envelope,'$.action.type') IN ('pause','resume','revise','cancel') LIMIT 1`).get(taskId, block.at);
    return ended ? null : { messageId: block.message_id, reason: blockReason(block.reason) };
  }
  /** Why the worker blocked the task, while it is blocked and when it said. */
  pendingBlockReason(taskId: string): BlockReason | null {
    return this.currentBlock(taskId)?.reason ?? null;
  }
  /** True when the task is assigned to the worker and not finished (accepted-complete, rejected or cancelled). */
  isOpenFor(taskId: string, workerId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM task_records t WHERE t.id=? AND t.worker_id=?
      AND ${OPEN_TASK_SQL}`).get(taskId, workerId));
  }
  /**
   * Current work per agent id: unfinished tasks, the
   * newest one a worker holds (with the latest blocker when it is blocked),
   * what each assigner is waiting on, and when the newest of them last changed
   * (restart recovery shows it). Agents without open work are omitted.
   */
  workStatus(): Record<string, AgentWork> {
    const rows = this.db.prepare(`SELECT t.id, t.channel_id, t.worker_id,
        json_extract(t.snapshot,'$.assignerId') AS assigner_id,
        json_extract(t.snapshot,'$.state') AS state,
        json_extract(t.snapshot,'$.contract.objective') AS objective,
        CAST(json_extract(t.snapshot,'$.updatedAt') AS INTEGER) AS updated_at,
        CASE WHEN json_extract(t.snapshot,'$.state')='blocked' THEN (SELECT json_extract(e.envelope,'$.action.needed')
          FROM task_events e WHERE e.task_id=t.id AND json_extract(e.envelope,'$.action.type')='block'
          ORDER BY e.rowid DESC LIMIT 1) END AS needed,
        CASE WHEN json_extract(t.snapshot,'$.state')='blocked' THEN (SELECT json_extract(e.envelope,'$.action.reason')
          FROM task_events e WHERE e.task_id=t.id AND json_extract(e.envelope,'$.action.type')='block'
          ORDER BY e.rowid DESC LIMIT 1) END AS block_reason
      FROM task_records t
      WHERE ${OPEN_TASK_SQL}
      ORDER BY CAST(json_extract(t.snapshot,'$.updatedAt') AS INTEGER) DESC`).all() as Array<Record<string, unknown>>;
    const work: Record<string, AgentWork> = {};
    // Newest first, so an agent's first row is its latest change.
    const of = (id: string, updatedAt: unknown) => work[id] ??= { task: null, assigned: 0, delegated: 0, toReview: 0,
      ...(typeof updatedAt === 'number' ? { updatedAt } : {}) };
    for (const row of rows) {
      const worker = of(String(row.worker_id), row.updated_at), assigner = of(String(row.assigner_id), row.updated_at);
      worker.assigned++;
      worker.task ??= { id: String(row.id), channelId: String(row.channel_id), state: row.state as TaskState,
        objective: String(row.objective ?? ''), needed: row.needed == null ? null : String(row.needed),
        ...(blockReason(row.block_reason) ? { blockReason: blockReason(row.block_reason) } : {}) };
      assigner.delegated++;
      if (row.state === 'result_submitted') assigner.toReview++;
    }
    return work;
  }
  /** The subset of `ids` that are tasks not yet accepted-complete. */
  unfinished(ids: string[]): string[] {
    return (this.db.prepare(`SELECT id FROM task_records WHERE id IN (SELECT value FROM json_each(?))
      AND json_extract(snapshot,'$.state')!='accepted_complete'`).all(JSON.stringify(ids)) as { id: string }[]).map(row => row.id);
  }
  /**
   * #215, inside the removal transaction. Unfinished tasks assigned to the removed agent are cancelled with the reason;
   * their brain can reassign one with a revise. Unfinished tasks the agent assigned stay
   * open, so their workers can still checkpoint and submit; they are only counted.
   */
  closeForRemovedAgent(agent: Agent): { cancelled: number; unreviewed: number } {
    const assigned = this.db.prepare(`SELECT id, snapshot FROM task_records WHERE worker_id=? AND ${OPEN_TASK_SQL}`).all(agent.id) as Array<Pick<Row, 'id' | 'snapshot'>>;
    const at = Date.now(), human = this.deps.identity.getAgent(HUMAN_ID);
    for (const row of assigned) {
      const task = JSON.parse(row.snapshot) as TaskSnapshot;
      task.state = 'cancelled'; task.cancellation = { reason: `${agent.name} was removed from the hive`, at };
      delete task.pause;
      task.revision++; task.updatedAt = at;
      this.db.prepare('UPDATE task_records SET snapshot=? WHERE id=?').run(JSON.stringify(task), row.id);
      if (task.jobId) this.deps.jobs?.syncForTask(task.id);
    }
    const unreviewed = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM task_records
      WHERE json_extract(snapshot,'$.assignerId')=? AND worker_id!=? AND ${OPEN_TASK_SQL}`).get(agent.id, agent.id) as { n: number }).n);
    // The bus defers these until the removal commits.
    for (const row of assigned) this.deps.bus.emit('task', this.view(human, row.id));
    return { cancelled: assigned.length, unreviewed };
  }
  recordReceipt(workerId: string, seqs: number[], at: number): string[] {
    return (this.db.prepare(`UPDATE task_records SET received_at = ? WHERE worker_id = ? AND received_at IS NULL
      AND dispatch_seq IN (SELECT value FROM json_each(?)) RETURNING id`).all(at, workerId, JSON.stringify(seqs)) as { id: string }[]).map(r => r.id);
  }
}
