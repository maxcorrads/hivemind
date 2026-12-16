import { z } from "zod";
import type { Question, QuestionChoice } from "./questions.ts";

/**
 * Per-project authorization rules (docs/authorization-rules.md): what agents may do without asking Human. Nothing is
 * allowed by default; Human adds rules in the project's settings. Rules are instructions in the standing orders and
 * task assignments, and decisions are recorded on the thread and the task timeline: Hivemind cannot enforce what an
 * agent runs in its own terminal.
 */

/** The fixed catalog: actions outside an agent's worktree that commonly wait for Human. */
export const AUTHORIZATION_ACTIONS = ["merge_pull_request", "push_branch", "open_pull_request", "deploy_non_production"] as const;
export type AuthorizationAction = (typeof AUTHORIZATION_ACTIONS)[number];
/** What a rule names: a catalog action, or Human's own words. */
export type AuthorizationRuleAction = AuthorizationAction | "custom";
/** What an authorization request names: a catalog action, or `other` for anything else. */
export const AUTHORIZATION_REQUEST_ACTIONS = [...AUTHORIZATION_ACTIONS, "other"] as const;
export type AuthorizationRequestAction = (typeof AUTHORIZATION_REQUEST_ACTIONS)[number];
/** `allow`: the agent goes ahead without asking. `ask`: it asks Human every time, as for an action no rule covers. */
export type AuthorizationDecision = "allow" | "ask";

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

export const authorizationRuleSchema = z.object({
  action: z.enum([...AUTHORIZATION_ACTIONS, "custom"]),
  decision: z.enum(["allow", "ask"]),
  text: oneLine(AUTHORIZATION_LIMITS.text).optional(),
  requireCiGreen: z.boolean().optional(),
  requireBrainAccepted: z.boolean().optional(),
}).strict().superRefine((rule, ctx) => {
  if (rule.action === "custom" && rule.text === undefined) ctx.addIssue({ code: "custom", path: ["text"], message: "A custom rule needs its text" });
  if (rule.action !== "custom" && rule.text !== undefined) ctx.addIssue({ code: "custom", path: ["text"], message: "Only a custom rule has text" });
  const conditions = rule.requireCiGreen !== undefined || rule.requireBrainAccepted !== undefined;
  if (conditions && rule.action !== "merge_pull_request")
    ctx.addIssue({ code: "custom", path: ["action"], message: "Only the merge rule has conditions" });
  if (rule.decision === "ask" && (rule.requireCiGreen || rule.requireBrainAccepted))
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
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema>;
/** Human's decision on a request: an option, or `other` when Human answered in words instead. */
export type AuthorizationOutcome = "approved" | "denied" | "other";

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

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** One rule as a sentence of the standing orders and the task assignment. */
export function ruleSentence(rule: AuthorizationRule): string {
  const verdict = rule.decision === "allow" ? "Allowed without asking" : "Ask Human first";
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
 * none, Ask first, or Allowed with the merge conditions, at that revision of the rules. Recorded with the request, so
 * the card says why it came even after the rules changed.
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
  if (rule.decision === "ask") return { revision: rules.revision, decision: "ask" };
  return { revision: rules.revision, decision: "allow",
    ...(rule.requireCiGreen ? { requireCiGreen: true } : {}), ...(rule.requireBrainAccepted ? { requireBrainAccepted: true } : {}) };
}

/** The conditions of an allowed merge, as words after "when" (`CI is green and the brain accepted the result`). */
export function conditionWords(rule: { requireCiGreen?: boolean; requireBrainAccepted?: boolean }): string {
  return [rule.requireCiGreen ? "CI is green" : "", rule.requireBrainAccepted ? "the brain accepted the result" : ""].filter(Boolean).join(" and ");
}

/**
 * Why a request came, on a muted line of its card: no rule for the action, a rule that says Ask first, or a rule that
 * allows it (with its conditions) while the agent asked anyway.
 */
export function ruleStateLine(state: AuthorizationRuleState, action: AuthorizationAction, project: string | null, agent: string): string {
  if (state.decision === "none") return `No rule for ${AUTHORIZATION_ACTION_NOUNS[action].plural}${project ? ` in ${project}` : ""}`;
  if (state.decision === "ask") return "Rule: Ask first";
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
