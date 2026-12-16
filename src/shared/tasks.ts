import { z } from "zod";
import { AUTHORIZATION_SNAPSHOT_MAX_BYTES, ruleLines, type AuthorizationSnapshot } from "./authorization.ts";

/** The brain's budget for one task event: its envelope as JSON, without the rules copied from the project settings. */
export const TASK_ENVELOPE_MAX_BYTES = 16_000;
/**
 * The most a stored task envelope takes: the brain's budget plus the largest authorization snapshot. Writers stay
 * within it and wait reads every envelope up to it whole; the wait byte budget (WAIT_MAX_BYTES) is checked apart.
 */
export const STORED_TASK_ENVELOPE_MAX = TASK_ENVELOPE_MAX_BYTES + AUTHORIZATION_SNAPSHOT_MAX_BYTES;

const text = z.string().trim().min(1).max(700)
  .describe('Concise text, 1-700 characters.');
const line = z.string().trim().min(1).max(240);
const lines = z.array(line).max(8)
  .describe('Up to 8 items; [] when none.');
const ids = z.array(z.string().uuid()).max(12).refine(v => new Set(v).size === v.length, "Duplicate IDs")
  .describe('Existing task UUIDs; [] when none.');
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

export const taskContractSchema = z.object({
  objective: text.describe('Max 700 characters; split longer material into scope items.'),
  scope: lines,
  nonGoals: lines,
  acceptanceCriteria: lines.min(1),
  dependencies: ids.describe('Task UUIDs this depends on (not seqs or prose); [] when none.'),
  worktree: relative.optional().describe('Relative worktree; omit when unused, never send an empty string.'),
  branch: z.string().trim().min(1).max(200).refine(v => !/\s/.test(v) && !hasControl(v), 'Use a branch reference without whitespace or control characters').optional()
    .describe('Branch without whitespace; omit when unused, never send an empty string.'),
  evidenceSeqs: seqs.describe('Evidence seqs both assigner and worker can already read; [] if unsure. References never grant access.'),
}).strict();
export const taskResultSchema = z.object({
  summary: text.describe('Result summary, 1-700 characters.'),
  artifacts: z.array(artifact).max(8).describe('0-8 relative paths or HTTP(S) URLs.'),
  checks: z.array(z.object({ name: z.string().trim().min(1).max(240),
    outcome: z.enum(['passed', 'failed', 'not_run']), evidenceSeqs: seqs }).strict()).max(8)
    .describe('0-8 checks you actually ran; Hivemind does not verify them.'),
  gaps: lines.describe('Known gaps; [] when none.'),
  evidenceSeqs: seqs.describe('Visible evidence seqs for the result; [] when none.'),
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
  savedAt: number; state: TaskState; messageId: string; messageSeq: number;
  data: TaskCheckpointInput;
};
/** A block reason inline, as in `Needs (permission): …`: `human authorization`, `permission`, `environment`… */
export const blockReasonLabel = (reason: BlockReason): string => reason === 'authorization' ? 'human authorization' : reason;
export const taskActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('checkpoint'), checkpoint: taskCheckpointInputSchema }).strict(),
  z.object({ type: z.literal('accept') }).strict(),
  z.object({ type: z.literal('reject'), reason: text }).strict(),
  z.object({ type: z.literal('block'), needed: text, reason: z.enum(BLOCK_REASONS).optional()
    .describe('authorization: Human must allow an action; permission: your CLI or sandbox refused one; environment: tools, network, credentials.') }).strict(),
  z.object({ type: z.literal('result'), result: taskResultSchema }).strict(),
  z.object({ type: z.literal('review'), decision: z.enum(['accepted', 'changes_requested']),
    summary: text, evidenceSeqs: seqs }).strict(),
  z.object({ type: z.literal('revise'), reason: text, worker: z.string().min(1).max(100), contract: taskContractSchema }).strict(),
]).describe('Object with a literal type, e.g. {type:"accept"} or {type:"result",result:{summary,artifacts,checks,gaps,evidenceSeqs}}; never omit type or put JSON inside it.');
const requestId = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/);
export const assignTaskSchema = z.object({
  requestId: requestId.describe('Idempotency key: reuse the same key and payload on retry.'),
  worker: z.string().min(1).max(100).describe('Exact worker name in this project.'),
  channel: z.string().min(1).max(200).optional().describe('Existing channel UUID or name; omit for the default task DM.'),
  contract: taskContractSchema.describe('Contract object, never a string.'),
}).strict();
export const taskEventSchema = z.object({
  requestId: requestId.describe('Idempotency key: reuse the same key and payload on retry.'),
  expectedRevision: z.number().int().positive().safe().describe('Current task.revision from get_task or the latest task event.'),
  action: taskActionSchema,
}).strict();
export type TaskContract = z.infer<typeof taskContractSchema>;
export type TaskResult = z.infer<typeof taskResultSchema>;
export type TaskAction = z.infer<typeof taskActionSchema>;
export type TaskState = 'sent' | 'delivered' | 'accepted' | 'rejected' | 'blocked' | 'result_submitted' | 'changes_requested' | 'accepted_complete'
  | 'paused'
  /** Closed by Hivemind because the assigned worker was removed (#215); a revise reassigns it. */
  | 'cancelled';
export type TaskPause = { mode: 'soft' | 'hard'; requestId: string; previousState: TaskState;
  requestedAt: number; graceUntil: number | null; stopRequestedAt?: number; closedAt?: number; resumeRequestId?: string };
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
    { type: 'launch'; state: 'launched' | 'failed' | 'rejected' | 'expired'; requestId: string } |
    { type: 'pause'; mode: 'soft' | 'hard'; reason?: string } |
    { type: 'resume'; reason?: string } |
    { type: 'cancel'; reason: string } |
    { type: 'hard_stop_requested' } | { type: 'hard_stopped' };
};
/**
 * Task events of the removed advisory claims stay in a thread's history. Nothing writes them any more; a reader
 * shows them by their type.
 */
export const LEGACY_CLAIM_ACTIONS = ['claim', 'renew_claim', 'release_claim', 'reconcile_claim'] as const;
export type LegacyClaimAction = { type: (typeof LEGACY_CLAIM_ACTIONS)[number] };
/** A task event as stored and read back: a current envelope, or one of an action that was since removed. */
export type StoredTaskEnvelope = TaskEnvelope | (Omit<TaskEnvelope, 'action'> & { action: LegacyClaimAction });
/** A task validates at most this many prerequisites, direct and transitive. */
export const DEPENDENCY_GRAPH_LIMIT = 256;
/** Each immediate prerequisite of a task, as its reader may see it. */
export type TaskCoordinationView = {
  dependencies: Array<{ taskId: string; status: 'accepted_complete' | 'not_complete' | 'unavailable' }>;
};
export type TaskSnapshot = {
  checkpoint?: TaskCheckpoint;
  coordination?: TaskCoordinationView;
  /** Why the task was cancelled; cleared when it is revised. */
  cancellation?: { reason: string; at: number };
  pause?: TaskPause;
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
/** One row of a channel's task list (the Human UI Tasks tab); the thread holds the full snapshot. */
export type TaskSummary = Pick<TaskSnapshot, 'id' | 'channelId' | 'state' | 'workerName' | 'assignerName' | 'revision' | 'updatedAt'> & {
  objective: string;
};
export type ChannelTaskPage = { items: TaskSummary[]; hasMore: boolean };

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
  if (a.type === 'pause') return `${header}\nHuman paused this task (${a.mode}). Save a checkpoint and stop work.${a.reason ? ` Reason: ${a.reason}` : ''}`;
  if (a.type === 'resume') return `${header}\nHuman resumed this task. Re-read the current contract and saved handoff before continuing.${a.reason ? ` Reason: ${a.reason}` : ''}`;
  if (a.type === 'cancel') return `${header}\nHuman cancelled this task. Stop work immediately. Reason: ${a.reason}`;
  if (a.type === 'hard_stopped') return `${header}\nThe worker session was closed after the hard-pause grace period.`;
  if (a.type === 'hard_stop_requested') return `${header}\nThe hard-pause grace period ended; the worker session is being closed.`;
  if (a.type === 'assign' || a.type === 'revise') {
    const c = a.contract;
    return [header, a.type === 'revise' ? `Reason: ${quoted(a.reason)}` : '', `Objective: ${quoted(c.objective)}`,
      `Scope: ${quotedList(c.scope) || 'none specified'}`, `Non-goals: ${quotedList(c.nonGoals) || 'none specified'}`,
      `Acceptance: ${quotedList(c.acceptanceCriteria)}`, `Dependencies: ${c.dependencies.join(', ') || 'none'}`,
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
  if (a.type === 'reject') return `${header}\nReason: ${a.reason}`;
  if (a.type === 'block') return `${header}\nDecision/input needed: ${a.needed}${a.reason ? `\nBlock reason: ${BLOCK_REASON_LABELS[a.reason]}` : ''}`;
  if (a.type === 'review') return `${header}\nReview: ${a.decision}\n${a.summary}\nEvidence seqs: ${a.evidenceSeqs.join(', ') || 'none'}`;
  if (a.type !== 'result') throw new Error('Unknown task action');
  const r = a.result;
  return [header, r.summary, `Artifacts: ${r.artifacts.join('; ') || 'none'}`,
    `Reported checks: ${r.checks.map(c => `${c.name}: ${c.outcome} [seqs ${c.evidenceSeqs.join(', ')}]`).join('; ') || 'none run/reported'}`,
    `Known gaps: ${r.gaps.join('; ') || 'none reported'}`, `Evidence seqs: ${r.evidenceSeqs.join(', ') || 'none'}`].join('\n');
}
