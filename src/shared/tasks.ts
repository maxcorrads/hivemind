import { z } from "zod";
import { AUTHORIZATION_SNAPSHOT_MAX_BYTES, ruleLines, type AuthorizationSnapshot } from "./authorization.ts";

/** The brain's budget for one task event: its envelope as JSON, without the rules copied from the project settings. */
export const TASK_ENVELOPE_MAX_BYTES = 16_000;
/**
 * The most a stored task envelope takes: the brain's budget plus the largest authorization snapshot. Writers stay
 * within it and wait reads every envelope up to it whole; the wait byte budget (WAIT_MAX_BYTES) is checked apart.
 */
export const STORED_TASK_ENVELOPE_MAX = TASK_ENVELOPE_MAX_BYTES + AUTHORIZATION_SNAPSHOT_MAX_BYTES;

const text = z.string().trim().min(1).max(700);
const line = z.string().trim().min(1).max(240);
const lines = z.array(line).max(8)
  .describe('[] when none.');
const seqs = z.array(z.number().int().positive().safe()).max(12).refine(v => new Set(v).size === v.length, "Duplicate sequences")
  .describe('Visible message seqs; [] when none.');
const hasControl = (value: string) => [...value].some(char => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
});
const relative = z.string().min(1).max(200).refine(v => !/^(?:[\\/~]|[A-Za-z]:)/.test(v) &&
  !v.includes('\\') && !hasControl(v) && !v.split('/').includes('..'), "Use a relative reference without parent traversal");
const artifact = z.string().min(1).max(500).refine(v => {
  if (!v.includes('://')) return relative.safeParse(v).success;
  try { const u = new URL(v); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password; }
  catch { return false; }
}, "Use a relative artifact reference or HTTP(S) URL without credentials");

/**
 * A contract's `dependencies` (task IDs it waited for) were removed (#474). Clients from before still send the field,
 * mostly `[]`: it is taken and dropped before the contract is checked, so it is never stored or listed in a schema. A
 * stored contract or task event from before may still carry it; nothing reads it.
 */
const withoutRemovedDependencies = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'dependencies')) return value;
  const { dependencies: _removed, ...contract } = value as Record<string, unknown>;
  return contract;
};
export const taskContractSchema = z.preprocess(withoutRemovedDependencies, z.object({
  objective: text.describe('Put longer material in scope items.'),
  scope: lines,
  nonGoals: lines,
  // At least one, so not the "[] when none" of the other lists.
  acceptanceCriteria: z.array(line).min(1).max(8),
  worktree: relative.optional().describe('Relative worktree; omit when unused, never send an empty string.'),
  branch: z.string().trim().min(1).max(200).refine(v => !/\s/.test(v) && !hasControl(v), 'Use a branch reference without whitespace or control characters').optional()
    .describe('Branch without whitespace; omit when unused, never send an empty string.'),
  evidenceSeqs: seqs.describe('Evidence seqs both assigner and worker can already read; [] if unsure. References never grant access.'),
}).strict());
export const taskResultSchema = z.object({
  summary: text,
  artifacts: z.array(artifact).max(8).describe('Relative paths or HTTP(S) URLs.'),
  checks: z.array(z.object({ name: z.string().trim().min(1).max(240),
    outcome: z.enum(['passed', 'failed', 'not_run']), evidenceSeqs: seqs }).strict()).max(8)
    .describe('Checks you actually ran; Hivemind does not verify them.'),
  gaps: lines.describe('Known gaps; [] when none.'),
  evidenceSeqs: seqs,
}).strict();
/** A checkpoint is a report about work, not a new contract or a completion. */
export const taskCheckpointInputSchema = z.object({
  completedSteps: lines,
  unresolvedQuestions: lines,
  nextAction: z.string().trim().min(1).max(400),
  artifacts: taskResultSchema.shape.artifacts,
  checks: taskResultSchema.shape.checks,
  evidenceSeqs: seqs,
}).strict();
export type TaskCheckpointInput = z.infer<typeof taskCheckpointInputSchema>;
/**
 * Why a worker is blocked (docs/worker-templates.md#statistics): Human must allow an action (`authorization`), the
 * worker's CLI or sandbox refused one (`permission`: the brain may then relaunch it with a wider profile,
 * docs/worker-templates.md#permissions), tools, network or credentials fail (`environment`), a choice is
 * needed (`decision`), or anything else. Optional: older blocks have none.
 */
export const BLOCK_REASONS = ['authorization', 'permission', 'environment', 'decision', 'other'] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];
export const BLOCK_REASON_LABELS: Record<BlockReason, string> = {
  authorization: 'Human authorization', permission: 'Permissions', environment: 'Environment', decision: 'Decision', other: 'Other',
};
export type TaskCheckpoint = {
  version: number; taskRevision: number; contractVersion: number;
  workerId: string; objective: string; worktree?: string; branch?: string;
  /** The task's state when it was saved; `paused` only in one saved while Human held the task, before #474. */
  savedAt: number; state: TaskState | 'paused'; messageId: string; messageSeq: number;
  data: TaskCheckpointInput;
};
/** A block reason inline, as in `Needs (permission): …`: `human authorization`, `permission`, `environment`… */
export const blockReasonLabel = (reason: BlockReason): string => reason === 'authorization' ? 'human authorization' : reason;
export const taskActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('checkpoint'), checkpoint: taskCheckpointInputSchema }).strict(),
  z.object({ type: z.literal('accept') }).strict(),
  z.object({ type: z.literal('block'), needed: text, reason: z.enum(BLOCK_REASONS).optional()
    .describe('authorization: Human must allow an action; permission: your CLI or sandbox refused one; environment: tools, network, credentials.') }).strict(),
  z.object({ type: z.literal('result'), result: taskResultSchema }).strict(),
  z.object({ type: z.literal('review'), decision: z.enum(['accepted', 'changes_requested']),
    summary: text, evidenceSeqs: seqs }).strict(),
  z.object({ type: z.literal('revise'), reason: text, worker: z.string().min(1).max(100), contract: taskContractSchema }).strict(),
  // The assigning brain's cancel, with the reason its thread shows (#541); Human cancels with the same action.
  z.object({ type: z.literal('cancel'), reason: text }).strict(),
]).describe('Object with a literal type, e.g. {type:"accept"}.');
const requestId = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/);
/** The assignment request_worker makes for its worker (TaskStore.assign); no agent sends it directly. */
export const assignTaskSchema = z.object({
  requestId,
  worker: z.string().min(1).max(100),
  channel: z.string().min(1).max(200).optional(),
  contract: taskContractSchema,
}).strict();
export const taskEventSchema = z.object({
  requestId: requestId.describe('Idempotency key: reuse the same key and payload on retry.'),
  expectedRevision: z.number().int().positive().safe().describe('Current task.revision from get_task or the latest task event.'),
  action: taskActionSchema,
}).strict();
export type TaskContract = z.infer<typeof taskContractSchema>;
export type TaskResult = z.infer<typeof taskResultSchema>;
export type TaskAction = z.infer<typeof taskActionSchema>;
/**
 * A contract as request hashes took it before #474 removed `dependencies`: with the list in its place, `[]` for every
 * request since. A request made before the upgrade was hashed with the list it sent, which its stored assign or revise
 * event still holds: a retry is checked against that hash too, so it still matches the request it repeats.
 */
export function hashedContract({ objective, scope, nonGoals, acceptanceCriteria, ...rest }: TaskContract,
  dependencies: readonly unknown[] = []) {
  return { objective, scope, nonGoals, acceptanceCriteria, dependencies, ...rest };
}
export type TaskState = 'sent' | 'delivered' | 'accepted' | 'blocked' | 'result_submitted' | 'changes_requested' | 'accepted_complete'
  /** Only read: a task its worker rejected before the reject action was removed (#474). Finished; a revise reopens it. */
  | 'rejected'
  /**
   * Cancelled by Human or the assigning brain (#541), by a launch of its worker that failed, or because the assigned
   * worker was removed (#215); a revise reassigns it.
   */
  | 'cancelled';
export type TaskEnvelope = {
  taskId: string; channelId: string; revision: number; contractVersion: number;
  actorId: string; actorRole: 'brain' | 'worker' | 'human'; assignerId: string; workerId: string;
  previousWorkerId?: string;
  checkpointVersion?: number;
  /**
   * The project's authorization rules when the contract was sent (docs/authorization-rules.md): on assign and revise
   * events written since the rules exist. The worker's standing orders carry the current ones.
   */
  authorization?: AuthorizationSnapshot;
  action: TaskAction | { type: 'assign'; contract: TaskContract } |
    // `rejected` is only read: task history written while a launch could wait for Human's approval.
    { type: 'launch'; state: 'launched' | 'failed' | 'rejected' | 'expired'; requestId: string };
};
/**
 * Task events of the removed advisory claims stay in a thread's history. Nothing writes them any more; a reader
 * shows them by their type.
 */
export const LEGACY_CLAIM_ACTIONS = ['claim', 'renew_claim', 'release_claim', 'reconcile_claim'] as const;
export type LegacyClaimAction = { type: (typeof LEGACY_CLAIM_ACTIONS)[number] };
/**
 * Task events of actions removed in #474 stay in a thread's history: a worker's reject, and Human's pause, resume and
 * the hard stop that followed a hard pause. Nothing writes them any more.
 */
export type LegacyTaskAction = { type: 'reject'; reason: string } | { type: 'pause'; mode: 'soft' | 'hard'; reason?: string } |
  { type: 'resume'; reason?: string } | { type: 'hard_stop_requested' } | { type: 'hard_stopped' };
/** A task event as stored and read back: a current envelope, or one of an action that was since removed. */
export type StoredTaskEnvelope = TaskEnvelope | (Omit<TaskEnvelope, 'action'> & { action: LegacyClaimAction | LegacyTaskAction });
export type TaskSnapshot = {
  checkpoint?: TaskCheckpoint;
  /** Why the task was cancelled; cleared when it is revised. */
  cancellation?: { reason: string; at: number };
  jobId?: string | null;
  id: string; channelId: string; assignerId: string; assignerName: string; workerId: string; workerName: string;
  revision: number; contractVersion: number; state: TaskState; contract: TaskContract;
  dispatchSeq: number; receivedAt: number | null; lastEventSeq: number; updatedAt: number;
  result: TaskResult | null; review: { reviewerId: string; decision: 'accepted' | 'changes_requested'; summary: string } | null;
};

/** What an agent is doing right now, for the Human roster status line. */
export type AgentWork = {
  /** The most recently updated unfinished task this agent works on, if any. */
  task: { id: string; channelId: string; state: TaskState; objective: string; needed: string | null;
    /** Why it is blocked, when the worker said (BLOCK_REASONS). */
    blockReason?: BlockReason | null } | null;
  /** Unfinished tasks assigned to this agent. */
  assigned: number;
  /** Unfinished tasks this agent assigned to others. */
  delegated: number;
  /** Submitted results waiting for this agent's review. */
  toReview: number;
  /** When the newest of those open tasks, held or assigned, last changed (ms); absent from an older server. */
  updatedAt?: number;
};
/** One row of a channel's task list; the thread holds the full snapshot. */
export type TaskSummary = Pick<TaskSnapshot, 'id' | 'channelId' | 'state' | 'workerName' | 'assignerName' | 'revision' | 'updatedAt'> & {
  objective: string;
};
/** A channel's newest tasks, and `open`: its unfinished tasks, counted over all of them (a DM header shows it). */
export type ChannelTaskPage = { items: TaskSummary[]; hasMore: boolean; open: number };

/**
 * A brain's text in a readable contract: every line after the first is indented and marked as quoted, so nothing in it
 * reads as a line Hivemind wrote, such as a forged authorization section.
 */
const quoted = (text: string) => text.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, '\n  > ');
const quotedList = (items: readonly string[]) => items.map(quoted).join('; ');

/** Human-readable chat stays the primary record; metadata is authenticated by the server. */
export function taskBody(envelope: TaskEnvelope): string {
  const a = envelope.action;
  const header = `Task ${a.type} · ${envelope.taskId} · revision ${envelope.revision} / contract ${envelope.contractVersion}`;
  if (a.type === 'launch') return `${header}\nWorker launch ${a.state}. Request ${a.requestId}.`;
  if (a.type === 'cancel') return envelope.actorRole === 'human'
    ? `${header}\nHuman cancelled this task. Stop work immediately. Reason: ${a.reason}`
    : `${header}\nThe assigning brain cancelled this task. Stop work immediately. Reason: ${quoted(a.reason)}`;
  if (a.type === 'assign' || a.type === 'revise') {
    const c = a.contract;
    return [header, a.type === 'revise' ? `Reason: ${quoted(a.reason)}` : '', `Objective: ${quoted(c.objective)}`,
      `Scope: ${quotedList(c.scope) || 'none specified'}`, `Non-goals: ${quotedList(c.nonGoals) || 'none specified'}`,
      `Acceptance: ${quotedList(c.acceptanceCriteria)}`,
      `Worktree: ${c.worktree ?? 'not specified'}; branch: ${c.branch ?? 'not specified'}`,
      `Evidence seqs: ${c.evidenceSeqs.join(', ') || 'none'}`,
      // Written by Hivemind from the project settings, never from the brain's text; taskEvent.authorization holds the same.
      ...(envelope.authorization ? [`Authorization rules (revision ${envelope.authorization.revision}, from the project settings, as in taskEvent.authorization):`,
        ...ruleLines(envelope.authorization.rules).map(line => `- ${line}`)] : [])].filter(Boolean).join('\n');
  }
  if (a.type === 'checkpoint') {
    const c = a.checkpoint;
    return [header, `Checkpoint version ${envelope.checkpointVersion} (a report, not completion)`,
      `Completed: ${c.completedSteps.join('; ') || 'none reported'}`,
      `Open questions: ${c.unresolvedQuestions.join('; ') || 'none reported'}`,
      `Next action: ${c.nextAction}`, `Artifacts: ${c.artifacts.join('; ') || 'none'}`,
      `Reported checks: ${c.checks.map(check => `${check.name}: ${check.outcome} [${check.evidenceSeqs.join(', ')}]`).join('; ') || 'none run/reported'}`,
      `Evidence seqs: ${c.evidenceSeqs.join(', ') || 'none'}`].join('\n');
  }
  if (a.type === 'accept') return `${header}\nWorker explicitly accepted the current contract.`;
  if (a.type === 'block') return `${header}\nDecision/input needed: ${a.needed}${a.reason ? `\nBlock reason: ${BLOCK_REASON_LABELS[a.reason]}` : ''}`;
  if (a.type === 'review') return `${header}\nReview: ${a.decision}\n${a.summary}\nEvidence seqs: ${a.evidenceSeqs.join(', ') || 'none'}`;
  if (a.type !== 'result') throw new Error('Unknown task action');
  const r = a.result;
  return [header, r.summary, `Artifacts: ${r.artifacts.join('; ') || 'none'}`,
    `Reported checks: ${r.checks.map(c => `${c.name}: ${c.outcome} [seqs ${c.evidenceSeqs.join(', ')}]`).join('; ') || 'none run/reported'}`,
    `Known gaps: ${r.gaps.join('; ') || 'none reported'}`, `Evidence seqs: ${r.evidenceSeqs.join(', ') || 'none'}`].join('\n');
}
