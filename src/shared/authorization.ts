import { z } from "zod";
import type { Question, QuestionChoice } from "./questions.ts";

/**
 * Per-project authorization rules (docs/authorization-rules.md): what agents may do without asking Human, and what a
 * brain may authorize in Human's place: the brain that assigned a worker's task, or for a brain's own request another
 * brain of the project. Nothing is allowed by default; Human adds rules in the
 * project's settings. Rules are instructions in the standing orders and task assignments, and decisions are recorded
 * on the thread and the task timeline: Hivemind cannot enforce what an agent runs in its own terminal.
 */

/** The fixed catalog: actions outside an agent's worktree that commonly wait for Human. */
export const AUTHORIZATION_ACTIONS = ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"] as const;
export type AuthorizationAction = (typeof AUTHORIZATION_ACTIONS)[number];
/** What a rule names: a catalog action, or Human's own words. */
export type AuthorizationRuleAction = AuthorizationAction | "custom";
/** What an authorization request names: a catalog action, or `other` for anything else. */
export const AUTHORIZATION_REQUEST_ACTIONS = [...AUTHORIZATION_ACTIONS, "other"] as const;
export type AuthorizationRequestAction = (typeof AUTHORIZATION_REQUEST_ACTIONS)[number];
/**
 * `allow`: the agent goes ahead without asking. `brain`: a worker asks the brain that assigned its task, which approves
 * or denies in Human's place (Human decides when that brain does not answer in time or is offline); a brain's own
 * request goes the same way to another online brain of the project, or to Human when there is none. `ask`: it asks
 * Human every time, as for an action no rule covers.
 */
export const AUTHORIZATION_DECISIONS = ["allow", "brain", "ask"] as const;
export type AuthorizationDecision = (typeof AUTHORIZATION_DECISIONS)[number];
/** How each decision reads in the settings. */
export const AUTHORIZATION_DECISION_LABELS: Record<AuthorizationDecision, string> = {
  allow: "Allowed",
  brain: "Brain approves",
  ask: "Ask me",
};
/**
 * How long the brain a request is left to (the one that assigned the task, or another brain of the project for a
 * brain's own request) has to decide it. After that, or as soon as it is offline, the request escalates to Human, in
 * Needs you.
 */
export const BRAIN_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Why a request the rules leave to a brain went to Human: the brain did not answer in time, or it could not decide it
 * (`offline`: it was offline, gone from the hive, or could no longer read the conversation the request is in).
 */
export type AuthorizationEscalation = "timeout" | "offline";

export const AUTHORIZATION_LIMITS = { customRules: 8, text: 240, request: 400 } as const;
/**
 * The most a project's rules take in a task envelope (`authorization: {revision, rules}`) as JSON: every catalog rule
 * and every custom rule at its longest, in the widest encoding visible text has (3 bytes per UTF-16 unit). A task
 * envelope is stored with room for it on top of the brain's own budget (src/shared/tasks.ts).
 */
export const AUTHORIZATION_SNAPSHOT_MAX_BYTES = 8_000;

/** How each action reads in the settings, the standing orders and the card Human answers. */
export const AUTHORIZATION_ACTION_LABELS: Record<AuthorizationRequestAction, string> = {
  merge_pull_request: "Merge a pull request",
  push_branch: "Push to a branch other than the default branch",
  open_pull_request: "Open or update a pull request",
  deploy_non_production: "Deploy to a non-production environment",
  other: "Another action",
};

/**
 * One rule. The merge rule may hold conditions, which apply when it allows: CI checks green, and the result accepted by
 * the brain that assigned the task. A custom rule carries Human's text.
 */
export type AuthorizationRule = {
  action: AuthorizationRuleAction;
  decision: AuthorizationDecision;
  /** A custom rule's text, as Human wrote it. */
  text?: string;
  /** An allowed merge: only when the pull request's CI checks are green. */
  requireCiGreen?: boolean;
  /** An allowed merge: only once the assigning brain accepted the task's result. */
  requireBrainAccepted?: boolean;
};

/** A project's rules as stored: `revision` 0 and no rules until Human saves the first. */
export type AuthorizationRules = { projectId: string; revision: number; updatedAt: number | null; rules: AuthorizationRule[] };
/** The rules in force when a task contract was sent, carried by its assign and revise events. */
export type AuthorizationSnapshot = { revision: number; rules: AuthorizationRule[] };

/**
 * Agent and Human text that the card, the orders and the timeline repeat takes one line of visible text: no control
 * characters (line breaks, tabs), no invisible format characters (zero-width, bidirectional overrides and isolates),
 * no line or paragraph separators and no lone surrogates (malformed Unicode), so every surface shows the same words.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const oneLine = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !HIDDEN.test(value), "Use one line of visible text: no line breaks, tabs or invisible characters");
const same = (a: string, b: string) => a.replace(/\s+/gu, " ").toLowerCase() === b.replace(/\s+/gu, " ").toLowerCase();
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export const authorizationRuleSchema = z.object({
  action: z.enum([...AUTHORIZATION_ACTIONS, "custom"]),
  decision: z.enum(AUTHORIZATION_DECISIONS),
  text: oneLine(AUTHORIZATION_LIMITS.text).optional(),
  requireCiGreen: z.boolean().optional(),
  requireBrainAccepted: z.boolean().optional(),
}).strict().superRefine((rule, ctx) => {
  if (rule.action === "custom" && rule.text === undefined) ctx.addIssue({ code: "custom", path: ["text"], message: "A custom rule needs its text" });
  if (rule.action !== "custom" && rule.text !== undefined) ctx.addIssue({ code: "custom", path: ["text"], message: "Only a custom rule has text" });
  const conditions = rule.requireCiGreen !== undefined || rule.requireBrainAccepted !== undefined;
  if (conditions && rule.action !== "merge_pull_request")
    ctx.addIssue({ code: "custom", path: ["action"], message: "Only the merge rule has conditions" });
  if (rule.decision !== "allow" && (rule.requireCiGreen || rule.requireBrainAccepted))
    ctx.addIssue({ code: "custom", path: ["decision"], message: "Conditions apply to an allowed merge only" });
});

/** Human's whole list for one project (`PUT /api/ui/projects/:id/authorization-rules`), fenced by its revision. */
export const updateAuthorizationRulesSchema = z.object({
  expectedRevision: z.number().int().min(0).safe(),
  rules: z.array(authorizationRuleSchema).max(AUTHORIZATION_ACTIONS.length + AUTHORIZATION_LIMITS.customRules),
}).strict().superRefine((input, ctx) => {
  for (const action of AUTHORIZATION_ACTIONS) {
    if (input.rules.filter(rule => rule.action === action).length > 1)
      ctx.addIssue({ code: "custom", path: ["rules"], message: `${AUTHORIZATION_ACTION_LABELS[action]} has more than one rule` });
  }
  const custom = input.rules.flatMap(rule => rule.action === "custom" && rule.text ? [rule.text] : []);
  if (custom.length > AUTHORIZATION_LIMITS.customRules)
    ctx.addIssue({ code: "custom", path: ["rules"], message: `At most ${AUTHORIZATION_LIMITS.customRules} custom rules` });
  if (custom.some((text, index) => custom.slice(0, index).some(earlier => same(earlier, text))))
    ctx.addIssue({ code: "custom", path: ["rules"], message: "Two custom rules have the same text" });
});
export type UpdateAuthorizationRulesInput = z.infer<typeof updateAuthorizationRulesSchema>;

/**
 * The rules as stored and shown: catalog actions in catalog order, then custom rules in Human's order. An allowed merge
 * always states both conditions; no other rule carries them.
 */
export function normalizeRules(rules: readonly AuthorizationRule[]): AuthorizationRule[] {
  const order = (rule: AuthorizationRule) => rule.action === "custom" ? AUTHORIZATION_ACTIONS.length : AUTHORIZATION_ACTIONS.indexOf(rule.action);
  return rules.map((rule, index) => ({ rule, index })).sort((a, b) => order(a.rule) - order(b.rule) || a.index - b.index).map(({ rule }) => {
    if (rule.action === "custom") return { action: "custom", decision: rule.decision, text: rule.text!.trim() };
    if (rule.action === "merge_pull_request" && rule.decision === "allow")
      return { action: rule.action, decision: rule.decision, requireCiGreen: Boolean(rule.requireCiGreen),
        requireBrainAccepted: Boolean(rule.requireBrainAccepted) };
    return { action: rule.action, decision: rule.decision };
  });
}

/** The marker an agent passes to `ask_human` instead of questions: one action it wants Human to authorize. */
export const authorizationRequestSchema = z.object({
  action: z.enum(AUTHORIZATION_REQUEST_ACTIONS),
  request: oneLine(AUTHORIZATION_LIMITS.request),
}).strict();
/**
 * A request as stored and shown: the marker, and for a request asked under a custom rule set to Brain approves
 * (approver "brain" with `rule`), that rule's text as Human wrote it, so whoever decides reads it.
 */
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema> & { rule?: string };
/** The decision on a request: an option, or `other` when Human answered in words instead (a brain never does). */
export type AuthorizationOutcome = "approved" | "denied" | "other";

/**
 * Who decides a request: Human, or a brain: the one that assigned the asking worker's task, or for a brain's own
 * request another brain of the project.
 */
export type AuthorizationApproverRole = "brain" | "human";
/**
 * The custom rule a request relies on to go to a brain (approver "brain"): its text, as the orders or the task's
 * `taskEvent.authorization` give it, and the revision of the rules it was read in.
 */
export const authorizationRuleReferenceSchema = z.object({
  text: oneLine(AUTHORIZATION_LIMITS.text),
  revision: z.number().int().positive().safe(),
}).strict();
export type AuthorizationRuleReference = z.infer<typeof authorizationRuleReferenceSchema>;

/**
 * What an agent passes to `ask_human` as `authorization`: the request, and optionally who it is for. Without
 * `approver` the action's own rule decides (authorizationRoute); an agent names `brain`, with the custom rule set to
 * Brain approves that covers the action (`rule`), when the action's own rule does not leave it to a brain, and
 * `human` when an "Ask me" custom rule also covers it.
 */
export const authorizationAskSchema = authorizationRequestSchema.extend({
  approver: z.enum(["brain", "human"]).optional(),
  rule: authorizationRuleReferenceSchema.optional(),
}).strict().refine(input => input.rule === undefined || input.approver === "brain",
  { message: 'rule names the custom rule a request for the brain relies on: pass it with approver "brain"', path: ["rule"] });

/** Who decides a request, or why it cannot go where the agent asked (`status` is the HTTP refusal). */
export type AuthorizationRoute = { approver: "human" } | { approver: "brain"; rule?: string } | { refused: string; status: 400 | 409 };

/**
 * Who decides a request under `current`, the project's rules as they are now. Without `wanted`, the action's own rule:
 * "Brain approves" sends it to a brain, anything else (no rule included) to Human. `human` always goes to Human.
 * `brain` is refused when the action's own rule is "Ask me" (it wins). Otherwise it needs the action's own rule set to
 * Brain approves, or `reference`: a custom rule set to Brain approves, named by its text, in the current revision. A
 * reference to rules since changed is refused (409), so an agent with stale orders rereads them; one to a rule that is
 * gone, or not Brain approves, is refused (400). Whether the custom rule covers the action is the deciding brain's
 * call: it reads the rule with the request. `decider` names that brain in a refusal: the assigning brain for a
 * worker's request, another brain for a brain's own. Which brain decides, if any can, is QuestionService's.
 */
export function authorizationRoute(current: AuthorizationSnapshot, action: AuthorizationRequestAction,
  wanted?: AuthorizationApproverRole, reference?: AuthorizationRuleReference, decider = "the assigning brain"): AuthorizationRoute {
  if (wanted === "human") return { approver: "human" };
  const own = action === "other" ? undefined : current.rules.find(rule => rule.action === action);
  if (wanted === undefined) return { approver: own?.decision === "brain" ? "brain" : "human" };
  const label = lower(AUTHORIZATION_ACTION_LABELS[action]);
  if (own?.decision === "ask")
    return { status: 400, refused: `The rules leave "${label}" to Human (Ask me): ask without approver, or with approver "human"` };
  if (reference) {
    if (reference.revision !== current.revision) return { status: 409, refused: `The authorization rules changed since revision `
      + `${reference.revision} (now ${current.revision}): reread them (whoami with orders=true), then ask again` };
    const named = current.rules.find(rule => rule.action === "custom" && same(rule.text!, reference.text));
    if (named?.decision !== "brain") return { status: 400, refused: `No custom rule "${reference.text}" set to Brain approves in `
      + `revision ${current.revision}: ask without approver, or with approver "human"` };
    return { approver: "brain", rule: named.text! };
  }
  if (own?.decision === "brain") return { approver: "brain" };
  return { status: 400, refused: current.rules.some(rule => rule.action === "custom" && rule.decision === "brain")
    ? `Only a custom rule leaves "${label}" to ${decider}: name the one set to Brain approves that covers it as rule {text, revision}, as your orders give it`
    : `No rule leaves "${label}" to ${decider}: ask without approver, or with approver "human"` };
}

/** A brain's decision on a request the rules leave to it (MCP `decide_authorization`): approve or deny, with a reason. */
export const decideAuthorizationSchema = z.object({
  decision: z.enum(["approve", "deny"]),
  reason: oneLine(AUTHORIZATION_LIMITS.request).optional(),
}).strict();
export type DecideAuthorizationInput = z.infer<typeof decideAuthorizationSchema>;

export const APPROVE_LABEL = "Approve";
export const DENY_LABEL = "Deny";
export const AUTHORIZATION_HEADER = "Authorize";

/** The one question an authorization request asks: the server builds it, so every request reads the same. */
export function authorizationQuestion(request: AuthorizationRequest): Question {
  return { header: AUTHORIZATION_HEADER, multiSelect: false,
    question: `${AUTHORIZATION_ACTION_LABELS[request.action]}: ${request.request}`,
    options: [
      { label: APPROVE_LABEL, description: "Allow this once, exactly as requested" },
      { label: DENY_LABEL, description: "Do not do it" },
    ] };
}

/** The decision a stored answer stands for. */
export function authorizationOutcome(choice: QuestionChoice): AuthorizationOutcome {
  if (choice.other !== undefined) return "other";
  return choice.selected[0] === APPROVE_LABEL ? "approved" : "denied";
}

const VERDICTS: Record<AuthorizationDecision, string> = {
  allow: "Allowed without asking", brain: "Ask the assigning brain first", ask: "Ask Human first",
};

/** One rule as a sentence of the standing orders and the task assignment. */
export function ruleSentence(rule: AuthorizationRule): string {
  const verdict = VERDICTS[rule.decision];
  if (rule.action === "custom") return `${verdict} (Human's words): ${rule.text}`;
  const conditions = [rule.requireCiGreen ? "its CI checks are green" : "", rule.requireBrainAccepted ? "the assigning brain accepted the task's result" : ""]
    .filter(Boolean);
  return `${verdict}: ${lower(AUTHORIZATION_ACTION_LABELS[rule.action])}${conditions.length ? `, only when ${conditions.join(" and ")}` : ""}.`;
}

/** The rules as lines of text, or the line that says there are none. */
export function ruleLines(rules: readonly AuthorizationRule[]): string[] {
  return rules.length ? rules.map(ruleSentence) : ["No rules: ask Human before every such action."];
}

/** Each catalog action in a short phrase: one and many (`3 merge requests`, `No rule for merges in Alpha`). */
export const AUTHORIZATION_ACTION_NOUNS: Record<AuthorizationAction, { request: [string, string]; plural: string }> = {
  merge_pull_request: { request: ["merge request", "merge requests"], plural: "merges" },
  push_branch: { request: ["push request", "push requests"], plural: "pushes" },
  open_pull_request: { request: ["PR request", "PR requests"], plural: "pull requests" },
  deploy_non_production: { request: ["deploy request", "deploy requests"], plural: "deploys" },
};

export function isCatalogAction(action: AuthorizationRequestAction): action is AuthorizationAction {
  return (AUTHORIZATION_ACTIONS as readonly string[]).includes(action);
}

/**
 * The project's rule for a catalog action when a request for it arrived (docs/authorization-rules.md#why-a-request-came):
 * none, Ask first, Brain approves, or Allowed with the merge conditions, at that revision of the rules. Recorded with
 * the request, so the card says why it came even after the rules changed.
 */
export type AuthorizationRuleState = {
  revision: number;
  decision: AuthorizationDecision | "none";
  requireCiGreen?: boolean;
  requireBrainAccepted?: boolean;
};

/** The rule state of `action` under `rules` (a snapshot or the stored list). */
export function ruleStateFor(rules: AuthorizationSnapshot, action: AuthorizationAction): AuthorizationRuleState {
  const rule = rules.rules.find(entry => entry.action === action);
  if (!rule) return { revision: rules.revision, decision: "none" };
  if (rule.decision !== "allow") return { revision: rules.revision, decision: rule.decision };
  return { revision: rules.revision, decision: "allow",
    ...(rule.requireCiGreen ? { requireCiGreen: true } : {}), ...(rule.requireBrainAccepted ? { requireBrainAccepted: true } : {}) };
}

/** The conditions of an allowed merge, as words after "when" (`CI is green and the brain accepted the result`). */
export function conditionWords(rule: { requireCiGreen?: boolean; requireBrainAccepted?: boolean }): string {
  return [rule.requireCiGreen ? "CI is green" : "", rule.requireBrainAccepted ? "the brain accepted the result" : ""].filter(Boolean).join(" and ");
}

/**
 * Why a request came, on a muted line of its card: no rule for the action, a rule that says Ask first, a rule that
 * leaves it to a brain (Brain approves), or a rule that allows it (with its conditions) while the agent asked anyway.
 */
export function ruleStateLine(state: AuthorizationRuleState, action: AuthorizationAction, project: string | null, agent: string): string {
  if (state.decision === "none") return `No rule for ${AUTHORIZATION_ACTION_NOUNS[action].plural}${project ? ` in ${project}` : ""}`;
  if (state.decision === "ask") return "Rule: Ask first";
  if (state.decision === "brain") return "Rule: Brain approves";
  const when = conditionWords(state);
  return `A rule allows this${when ? ` when ${when}` : ""}; ${agent} asked anyway`;
}

/**
 * The rule "Approve and always allow" adds for a catalog action: Allowed, and for a merge only when its CI checks are
 * green and the assigning brain accepted the result, the safe conditions Human can widen in the rules sheet.
 */
export function alwaysAllowRule(action: AuthorizationAction): AuthorizationRule {
  return action === "merge_pull_request"
    ? { action, decision: "allow", requireCiGreen: true, requireBrainAccepted: true }
    : { action, decision: "allow" };
}

/** `rules` with `rule` in place of the one its catalog action had, or added; custom rules are kept as they are. */
export function withRule(rules: readonly AuthorizationRule[], rule: AuthorizationRule): AuthorizationRule[] {
  return normalizeRules([...rules.filter(entry => entry.action === "custom" || entry.action !== rule.action), rule]);
}

/** Whether two rules say the same, field for field, as stored. */
export function sameRule(a: AuthorizationRule | undefined, b: AuthorizationRule | undefined): boolean {
  if (!a || !b) return a === b;
  const [left] = normalizeRules([a]), [right] = normalizeRules([b]);
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A running agent of the project and the revision of the rules it last read in its orders (null: none recorded). */
export type RuleHolder = { id: string; name: string; revision: number | null };

/**
 * The line shown after a save while running agents hold older rules: `2 running agents hold revision 3`, or, when they
 * hold different revisions or none was recorded, `3 running agents hold older revisions`.
 */
export function holdersLine(holders: readonly RuleHolder[]): string {
  const revisions = new Set(holders.map(holder => holder.revision));
  const [only] = revisions, one = holders.length === 1;
  const subject = `${holders.length} running agent${one ? " holds" : "s hold"}`;
  if (only === 0 && revisions.size === 1) return `${subject} the orders from before any rule`;
  if (revisions.size === 1 && only !== null && only !== undefined) return `${subject} revision ${only}`;
  return `${subject} ${one ? "an older revision" : "older revisions"}`;
}

/** The most agents one reread message addresses, as for any message; more agents take more messages. */
export const REREAD_RECIPIENTS = 32;

/**
 * Human's "Ask them to reread" (`POST /api/ui/projects/:id/authorization-rules/reread`): the revision Human was shown
 * and the agents named to Human (by id), so the message goes to no one else and never for another revision, and a
 * `requestId` kept across retries, so an answer that was lost never sends it twice.
 */
export const rereadRequestSchema = z.object({
  revision: z.number().int().min(1).safe(),
  agents: z.array(z.string().min(1).max(100)).min(1).max(1_000),
  requestId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
}).strict();
export type RereadRequest = z.infer<typeof rereadRequestSchema>;
/** What a reread request did: the messages, the agents asked, and those named that no longer held older rules. */
export type RereadResult = { messages: Array<{ id: string }>; agents: RuleHolder[]; skipped: Array<{ id: string; name: string }> };

/** The one message that asks running agents to reread their orders after Human changed the rules. */
export function rereadBody(project: string, revision: number): string {
  return `Human changed the authorization rules of ${project}: they are now at revision ${revision}. Reread your standing orders `
    + `now (whoami with orders=true, or GET /api/agent/me?orders=1) and follow revision ${revision} from here on.`;
}
