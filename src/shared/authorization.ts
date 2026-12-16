import { z } from "zod";
import type { Question, QuestionChoice } from "./questions.ts";

/**
 * Per-project authorization rules (docs/authorization-rules.md): what agents may do without asking Human, and what the
 * brain that assigned a task may authorize in Human's place. Nothing is allowed by default; Human adds rules in the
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
 * or denies in Human's place (Human decides when that brain does not answer in time or is offline). `ask`: it asks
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
 * How long the brain that assigned a task has to decide a request the rules leave to it. After that, or as soon as
 * it is offline, the request escalates to Human, in Needs you.
 */
export const BRAIN_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
/** Why a request the rules leave to a brain went to Human: the brain did not answer in time, or it was offline. */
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
 * A request as stored and shown: the marker, and for a worker's request sent to the brain under a custom rule set to
 * Brain approves (approver "brain" with `rule`), that rule's text as Human wrote it, so whoever decides reads it.
 */
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema> & { rule?: string };
/** The decision on a request: an option, or `other` when Human answered in words instead (a brain never does). */
export type AuthorizationOutcome = "approved" | "denied" | "other";

/** Who decides a request: Human, or the brain that assigned the asking worker's task. */
export type AuthorizationApproverRole = "brain" | "human";
/**
 * The custom rule a worker's request relies on to go to the brain (approver "brain"): its text, as the orders or the
 * task's `taskEvent.authorization` give it, and the revision of the rules it was read in.
 */
export const authorizationRuleReferenceSchema = z.object({
  text: oneLine(AUTHORIZATION_LIMITS.text),
  revision: z.number().int().positive().safe(),
}).strict();
export type AuthorizationRuleReference = z.infer<typeof authorizationRuleReferenceSchema>;

/**
 * What an agent passes to `ask_human` as `authorization`: the request, and optionally who it is for. Without
 * `approver` the action's own rule decides (authorizationRoute); a worker names `brain`, with the custom rule set to
 * Brain approves that covers the action (`rule`), when the action's own rule does not leave it to the brain, and
 * `human` when an "Ask me" custom rule also covers it.
 */
export const authorizationAskSchema = authorizationRequestSchema.extend({
  approver: z.enum(["brain", "human"]).optional(),
  rule: authorizationRuleReferenceSchema.optional(),
}).strict().refine(input => input.rule === undefined || input.approver === "brain",
  { message: 'rule names the custom rule a request for the brain relies on: pass it with approver "brain"', path: ["rule"] });

/** Who decides a worker's request, or why it cannot go where the worker asked (`status` is the HTTP refusal). */
export type AuthorizationRoute = { approver: "human" } | { approver: "brain"; rule?: string } | { refused: string; status: 400 | 409 };

/**
 * Who decides a worker's request under `current`, the project's rules as they are now. Without `wanted`, the action's
 * own rule: "Brain approves" sends it to the brain, anything else (no rule included) to Human. `human` always goes to
 * Human. `brain` is refused when the action's own rule is "Ask me" (it wins). Otherwise it needs the action's own rule
 * set to Brain approves, or `reference`: a custom rule set to Brain approves, named by its text, in the current
 * revision. A reference to rules since changed is refused (409), so a worker with stale orders rereads them; one to a
 * rule that is gone, or not Brain approves, is refused (400). Whether the custom rule covers the action is the deciding
 * brain's call: it reads the rule with the request. Only for a worker asking in the thread of a task a brain assigned
 * it: everything else goes to Human (QuestionService).
 */
export function authorizationRoute(current: AuthorizationSnapshot, action: AuthorizationRequestAction,
  wanted?: AuthorizationApproverRole, reference?: AuthorizationRuleReference): AuthorizationRoute {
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
    ? `Only a custom rule leaves "${label}" to the assigning brain: name the one set to Brain approves that covers it as rule {text, revision}, as your orders give it`
    : `No rule leaves "${label}" to the assigning brain: ask without approver, or with approver "human"` };
}

/** The brain's decision on a request the rules leave to it (MCP `decide_authorization`): approve or deny, with a reason. */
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
