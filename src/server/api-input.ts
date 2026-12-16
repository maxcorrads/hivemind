import { closeJobSchema, jobFinishSeenSchema } from '../shared/jobs.ts';
import { taskControlSchema } from '../shared/task-control.ts';
import { agentIdentityEditSchema, agentRemoveSchema, agentRuntimeEventSchema } from '../shared/agent-management.ts';
import { z } from "zod";
import { readLimitedJson } from "./ingress.ts";
import { API_JSON_BYTES, integerArgument,
  joinInputSchema, memberNamesSchema, nameSchema, reactionInputSchema, referenceSchema, sendInputSchema,
  sequenceSchema, validated, waitDurationSchema } from "../shared/api-contract.ts";
import { taskEventSchema } from "../shared/tasks.ts";
import { requestWorkerSchema, releaseWorkerSchema, relaunchWorkerSchema } from "../shared/worker-orchestration.ts";
import { resumedLaunchSchema } from "../shared/recorded-launch.ts";
import { answerQuestionsSchema, askHumanSchema } from "../shared/questions.ts";
import { decideAuthorizationSchema } from "../shared/authorization.ts";
import { needsYouSettingsSchema, promptReportSchema } from "../shared/needs-you.ts";
import { rereadRequestSchema } from "../shared/authorization.ts";
import { wakeUpRecordSchema } from "../shared/supervision.ts";
import { uiUsageBatchSchema } from "../shared/ui-usage.ts";
import { jobSeenSchema } from "../shared/job-status.ts";
import { watchPrSchema } from "../shared/pull-requests.ts";
import { ACCOUNT_DRIVERS, ACCOUNT_LIMITS, ACCOUNT_POLICIES } from "../shared/accounts.ts";
import { PERMISSION_PROFILES } from "../shared/permission-profiles.ts";
import { HiveError } from "../shared/types.ts";

const empty = z.object({}).strict();
const destination = z.object({ name: nameSchema.optional(), to: nameSchema.optional() }).strict()
  .refine(v => [v.name, v.to].filter(Boolean).length === 1);
const invite = z.object({ names: memberNamesSchema.optional(), name: nameSchema.optional(), member: nameSchema.optional() })
  .strict().refine(v => [v.names, v.name, v.member].filter(v => v !== undefined).length === 1);
const project = z.object({ name: z.string().trim().min(1).max(160), slug: z.string().min(1).max(32).optional(),
  worktree: z.string().min(1).max(4096).nullish() }).strict();
const read = z.object({ channelId: referenceSchema, threadId: z.string().uuid().nullish(),
  messageSeqs: z.array(sequenceSchema).max(200).optional(), seq: sequenceSchema.optional() }).strict()
  .refine(v => (v.messageSeqs !== undefined) !== (v.seq !== undefined));
const unread = z.object({ channelId: referenceSchema, fromSeq: sequenceSchema }).strict();
const wait = z.object({ sessionId: z.string().uuid().optional(), compact: z.boolean().optional(), timeoutMs: waitDurationSchema.optional() }).strict();
const join = joinInputSchema.extend({ resume: nameSchema.nullish() });

const workerTemplateEnvelope = z.object({ slug: z.unknown().optional(), expectedRevision: z.unknown().optional(),
  spec: z.record(z.string(), z.unknown()) }).strict();
// Only the envelopes here: AccountStore validates each field and reports its reason. On an edit `driver` is accepted
// only so that changing it is refused.
// Only the envelope: AuthorizationRuleService validates each rule and reports its reason.
const authorizationRulesEnvelope = z.object({ expectedRevision: z.unknown(), rules: z.unknown() }).strict();
const accountEnvelope = z.object({ driver: z.unknown().optional(), label: z.unknown().optional(),
  homePath: z.unknown().optional(), shadowPath: z.unknown().optional(), command: z.unknown().optional() }).strict();
const accountEditEnvelope = accountEnvelope.extend({ expectedRevision: z.unknown().optional() });
const accountOrder = z.object({ driver: z.enum(ACCOUNT_DRIVERS), ids: z.array(z.string().min(1).max(64)).max(ACCOUNT_LIMITS.perDriver) }).strict();
const accountPolicy = z.object({ driver: z.enum(ACCOUNT_DRIVERS), policy: z.enum(ACCOUNT_POLICIES) }).strict();
const accountResolve = z.object({ driver: z.enum(ACCOUNT_DRIVERS), accountId: z.string().min(1).max(64).nullish(),
  record: z.boolean().optional() }).strict();
// `createdAt`: the tmux creation time (Unix ms) of the session a launch started, when Server.app could read it.
const launcherResult = z.object({ status: z.enum(["launched", "failed", "killed"]),
  session: z.string().max(82).optional(), createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  error: z.string().max(500).optional() }).strict();

function schemaFor(path: string, method: string): z.ZodType | undefined {
  if (/^\/api\/ui\/agents\/[^/]+\/identity$/.test(path) && method === 'PATCH') return agentIdentityEditSchema;
  if (/^\/api\/ui\/agents\/[^/]+\/remove$/.test(path) && method === 'POST') return agentRemoveSchema;
  if (/^\/api\/ui\/agents\/[^/]+\/runtime-event$/.test(path) && method === 'POST') return agentRuntimeEventSchema;
  if (/^\/api\/ui\/agents\/[^/]+\/resumed-launch$/.test(path) && method === 'POST') return resumedLaunchSchema;
  if (/^\/api\/ui\/jobs\/[^/]+\/close$/.test(path) && method === "POST") return closeJobSchema;
  if (path === "/api/ui/jobs/seen" && method === "POST") return jobSeenSchema;
  if (/^\/api\/ui\/jobs\/[^/]+\/seen$/.test(path) && method === "POST") return jobFinishSeenSchema;
  if (/^\/api\/ui\/tasks\/[^/]+\/control$/.test(path) && method === "POST") return taskControlSchema;
  if (path === "/api/agent/workers/request" && method === "POST") return requestWorkerSchema;
  if (path === "/api/agent/workers/release" && method === "POST") return releaseWorkerSchema;
  if (path === "/api/agent/workers/relaunch" && method === "POST") return relaunchWorkerSchema;
  if (/^\/api\/launcher\/[^/]+\/result$/.test(path) && method === "POST") return launcherResult;
  if (path === "/api/agent/questions" && method === "POST") return askHumanSchema;
  if (/^\/api\/agent\/questions\/[^/]+\/decision$/.test(path) && method === "POST") return decideAuthorizationSchema;
  if (/^\/api\/ui\/questions\/[^/]+\/answer$/.test(path) && method === "POST") return answerQuestionsSchema;
  if (path === "/api/ui/needs-you/settings" && method === "PUT") return needsYouSettingsSchema;
  if (path === "/api/ui/needs-you/wake-ups" && method === "POST") return wakeUpRecordSchema;
  if (path === "/api/ui/usage" && method === "POST") return uiUsageBatchSchema;
  if (path === "/api/agent/prompt" && method === "POST") return promptReportSchema;
  if (/^\/api\/agent\/tasks\/[^/]+\/pull-requests$/.test(path) && method === "POST") return watchPrSchema;
  if (/^\/api\/ui\/projects\/[^/]+\/authorization-rules$/.test(path) && method === "PUT") return authorizationRulesEnvelope;
  if (/^\/api\/ui\/projects\/[^/]+\/authorization-rules\/reread$/.test(path) && method === "POST") return rereadRequestSchema;
  if (path.endsWith('/api/agent/join')) return join;
  if (/\/channels\/[^/]+\/messages$/.test(path)) return sendInputSchema;
  if (/\/messages\/[^/]+\/reactions$/.test(path)) return reactionInputSchema;
  if (path.endsWith('/dms')) return destination;
  if (/\/channels\/[^/]+\/invite$/.test(path)) return invite;
  if (path.endsWith('/api/ui/projects')) return project;
  if (/\/api\/ui\/projects\/[^/]+$/.test(path) && method === 'PATCH')
    return project.pick({ name: true, worktree: true }).partial().extend({ maxPermissionProfile: z.enum(PERMISSION_PROFILES).optional(),
      expectedMaxPermissionProfile: z.enum(PERMISSION_PROFILES).optional() });
  if (path === '/api/ui/read') return read;
  if (path === '/api/ui/unread') return unread;
  if (path === '/api/ui/settled-threads') return z.object({ rootIds: z.array(z.string().min(1).max(200)).max(500) }).strict();
  if (path === '/api/ui/mentions/seen') return z.object({ project: z.string().min(1).max(32).optional() }).strict();
  if (path === '/api/agent/wait') return wait;
  if (path === '/api/agent/inbox/session') return z.object({ sessionId: z.string().uuid() }).strict();
  if (path === '/api/agent/inbox/ack') return z.object({ sessionId: z.string().uuid(), deliveryId: z.string().uuid() }).strict();
  if (/\/tasks\/[^/]+\/events$/.test(path)) return taskEventSchema;
  // `revision`: the template revision the launch was built from (docs/worker-templates.md#statistics).
  if (/^\/api\/ui\/worker-templates\/[^/]+\/reserve$/.test(path)) return z.object({ label: z.string().max(200).nullish(),
    revision: z.number().int().positive().safe().optional() }).strict();
  // Only the envelope here: WorkerTemplateStore validates the spec itself, reporting each field's reason.
  if (/^\/api\/ui\/projects\/[^/]+\/worker-templates$/.test(path) || /^\/api\/ui\/worker-templates\/[^/]+$/.test(path)) return workerTemplateEnvelope;
  if (path === '/api/ui/accounts' && method === 'POST') return accountEnvelope;
  if (path === '/api/ui/accounts/order' && method === 'PUT') return accountOrder;
  if (path === '/api/ui/accounts/policy' && method === 'PUT') return accountPolicy;
  if (path === '/api/ui/accounts/resolve' && method === 'POST') return accountResolve;
  if (/^\/api\/ui\/accounts\/[^/]+$/.test(path) && method === 'PUT') return accountEditEnvelope;
  if (/\/(?:ping|leave|turn-ended)$/.test(path) || /\/(?:retry|discard)$/.test(path)) return empty;
  // Configuration and recovery routes have their own narrower ingress readers.
  return undefined;
}
/** Agent coordination routes where older clients may still send the removed `executionId` (#211, #218). */
const LEGACY_EXECUTION_ID = /^\/api\/agent\/(?:channels\/[^/]+\/messages|tasks\/[^/]+\/events)$/;
/** Older agent clients may still send executionId: it is dropped unvalidated, never stored or forwarded. */
function withoutLegacyFields(pathname: string, value: unknown): unknown {
  if (!LEGACY_EXECUTION_ID.test(pathname) || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { executionId: _ignored, ...rest } = value as Record<string, unknown>;
  return rest;
}
let readingBodies = 0;
const cache = new WeakMap<Request, Record<string, unknown>>();
// Fields are validated using the route-specific shared schema before handlers
// normalize legacy aliases. This helper is the only dynamic route dispatcher.
export async function requestJson(request: Request): Promise<Record<string, any>> {
  const existing = cache.get(request); if (existing) return existing;
  const schema = schemaFor(new URL(request.url).pathname, request.method);
  if (!schema) throw new HiveError(400, "No JSON contract for this endpoint");
  if (readingBodies >= 32) throw new HiveError(429, 'Too many JSON bodies in progress');
  let value: unknown;
  readingBodies++;
  try {
    const emptyAllowed = schema === empty || new URL(request.url).pathname === '/api/ui/mentions/seen';
    value = emptyAllowed && !request.body ? {} : await readLimitedJson(request, API_JSON_BYTES, 10_000, emptyAllowed);
  } finally { readingBodies--; }
  const parsed = validated(schema, withoutLegacyFields(new URL(request.url).pathname, value)) as Record<string, unknown>;
  cache.set(request, parsed); return parsed;
}
export async function validateRequest(request: Request): Promise<void> {
  const { pathname, searchParams } = new URL(request.url);
  for (const key of ['limit', 'before', 'beforeSeq', 'afterSeq']) {
    const values = searchParams.getAll(key);
    if (values.length > 1) throw new HiveError(400, `Repeated ${key}`);
    if (values.length) integerArgument(values[0]!, key === 'limit' ? 1 : 0);
  }
  for (const key of ['meta', 'unread', 'orders', 'includeClosed']) {
    const values = searchParams.getAll(key);
    if (values.length > 1 || values.some(value => !['0','1'].includes(value))) throw new HiveError(400, `Invalid ${key}`);
  }
  // The sequence of GET /messages/:seq and POST /messages/:seq/reactions; any other path there is no route (404).
  const seq = (request.method === 'GET' ? /\/messages\/([^/]+)$/ : /\/messages\/([^/]+)\/reactions$/).exec(pathname)?.[1];
  if (seq) integerArgument(seq, 1);
  if (searchParams.has('beforeTask')) validated(z.string().uuid(), searchParams.get('beforeTask'));
  if (searchParams.has('threadId')) validated(z.string().uuid(), searchParams.get('threadId'));
  if (searchParams.has('q')) validated(z.string().max(4000), searchParams.get('q'));
  if (['POST','PUT','PATCH'].includes(request.method) && schemaFor(pathname, request.method)) await requestJson(request);
}
