import {
  REREAD_RECIPIENTS, normalizeRules, rereadBody, rereadRequestSchema, updateAuthorizationRulesSchema, type AuthorizationRule,
  type AuthorizationRules, type AuthorizationSnapshot, type RuleHolder,
} from "../../shared/authorization.ts";
import { HiveError, type Agent, type Message } from "../../shared/types.ts";
import type { ChannelService } from "./channels.ts";
import type { MessageService } from "./messages.ts";
import type { AgentDirectory, Core, ProjectDirectory } from "./ports.ts";
import { now } from "./rows.ts";

export type AuthorizationRuleDeps = Core & {
  readonly projects: Pick<ProjectDirectory, "getProject">;
  readonly identity: Pick<AgentDirectory, "listAgents" | "getAgent">;
  readonly channels: Pick<ChannelService, "generalChannelId" | "getChannel" | "canSeeChannel">;
  readonly messages: Pick<MessageService, "postMessage" | "sentForRequest">;
};

type Row = { project_id: string; revision: number; rules: string; updated_at: number };

/** Field paths and reasons, never values. */
function parse(raw: unknown) {
  const result = updateAuthorizationRulesSchema.safeParse(raw);
  if (result.success) return result.data;
  const reasons = result.error.issues.slice(0, 6).map(issue => `${issue.path.join(".") || "body"}: ${issue.message}`);
  throw new HiveError(400, `Invalid authorization rules: ${reasons.join("; ")}`);
}

/**
 * Per-project authorization rules (docs/authorization-rules.md): what a project's agents may do without asking Human.
 * One row per project holds the whole list with a revision; a project without a row has no rules, so nothing is
 * allowed. The row goes with its project. Which revision each agent was last given in its standing orders is recorded
 * too, so Human sees who still holds older rules after a change and can ask them to reread.
 */
export class AuthorizationRuleService {
  constructor(private readonly deps: AuthorizationRuleDeps) {}

  private get db() { return this.deps.storage.db; }

  /** The project's rules as they are now; revision 0 before Human saves any. */
  get(projectId: string): AuthorizationRules {
    this.deps.projects.getProject(projectId);
    const row = this.db.prepare("SELECT * FROM authorization_rules WHERE project_id = ?").get(projectId) as Row | undefined;
    return row
      ? { projectId, revision: Number(row.revision), updatedAt: Number(row.updated_at), rules: JSON.parse(row.rules) as AuthorizationRule[] }
      : { projectId, revision: 0, updatedAt: null, rules: [] };
  }

  /** What an agent of the project is told: its rules and their revision. An agent with no project gets none. */
  snapshot(projectId: string | null | undefined): AuthorizationSnapshot {
    if (!projectId) return { revision: 0, rules: [] };
    const { revision, rules } = this.get(projectId);
    return { revision, rules };
  }

  /** Every project's revision and number of rules, for Needs you; a project without rules is absent. */
  counts(): Map<string, { revision: number; count: number }> {
    const rows = this.db.prepare("SELECT project_id, revision, json_array_length(rules) AS count FROM authorization_rules").all() as
      { project_id: string; revision: number; count: number }[];
    return new Map(rows.map(row => [row.project_id, { revision: Number(row.revision), count: Number(row.count) }]));
  }

  /**
   * Records that `agent` was given the rules at `revision` in its standing orders (a first join, or orders=true). A
   * later read of an older revision (a reply that crossed a save) never moves it back.
   */
  recordRead(agent: Agent, revision: number): void {
    if (agent.role !== "brain" && agent.role !== "worker") return;
    this.db.prepare(`INSERT INTO authorization_rule_reads(agent_id, revision, read_at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET revision = max(revision, excluded.revision), read_at = excluded.read_at`)
      .run(agent.id, revision, now());
  }

  /**
   * The project's running agents (online brains and workers, not reserved, removed or archived) whose last orders held
   * an older revision than the current one, or none recorded: they follow the old rules until they reread them.
   */
  holders(projectId: string): RuleHolder[] {
    const current = this.get(projectId).revision;
    // Before the first save there are no rules to hold an older revision of.
    if (current === 0) return [];
    const reads = new Map((this.db.prepare(`SELECT r.agent_id, r.revision FROM authorization_rule_reads r JOIN agents a ON a.id = r.agent_id
      WHERE a.project_id = ?`).all(projectId) as { agent_id: string; revision: number }[]).map(row => [row.agent_id, Number(row.revision)]));
    return this.deps.identity.listAgents().filter(agent => agent.projectId === projectId && agent.online && !agent.pending &&
      (agent.role === "brain" || agent.role === "worker") && agent.removedAt === undefined && agent.archivedAt === undefined)
      .map(agent => ({ id: agent.id, name: agent.name, revision: reads.get(agent.id) ?? null }))
      .filter(holder => holder.revision === null || holder.revision < current)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Replaces the project's whole list, fenced by the revision Human last read (0 before the first save). Running agents
   * read the new rules the next time they read their standing orders; tasks assigned from now on carry them.
   */
  update(actor: Agent, projectId: string, raw: unknown): AuthorizationRules {
    if (actor.role !== "human") throw new HiveError(403, "Only Human sets authorization rules");
    const input = parse(raw);
    return this.deps.storage.transaction(() => {
      const current = this.get(projectId);
      if (input.expectedRevision !== current.revision)
        throw new HiveError(409, "The authorization rules changed since you opened them; reload them and try again");
      const rules = JSON.stringify(normalizeRules(input.rules));
      this.db.prepare(`INSERT INTO authorization_rules(project_id, revision, rules, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, rules = excluded.rules, updated_at = excluded.updated_at`)
        .run(projectId, current.revision + 1, rules, now());
      return this.get(projectId);
    });
  }

  /**
   * Asks running agents that hold older rules (holders) to reread their standing orders, in the project's #general: the
   * agents Human was shown (`agents`) that still hold older rules and can read it, one message per 32 of them. Bound to
   * the revision Human was shown: after another change nobody is asked, since Human sees a newer list. A retry with the
   * same `requestId` returns what was sent, without sending it again. Refused when none of them holds older rules.
   */
  askToReread(actor: Agent, projectId: string, raw: unknown): { messages: Message[]; agents: RuleHolder[]; skipped: Array<{ id: string; name: string }> } {
    if (actor.role !== "human") throw new HiveError(403, "Only Human asks agents to reread the rules");
    const parsed = rereadRequestSchema.safeParse(raw);
    if (!parsed.success) throw new HiveError(400, `Invalid reread request: ${parsed.error.issues.slice(0, 3)
      .map(issue => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")}`);
    const input = parsed.data;
    const project = this.deps.projects.getProject(projectId);
    const general = this.deps.channels.generalChannelId(projectId);
    if (!general) throw new HiveError(409, `${project.name} has no #general channel to ask its agents in`);
    const channel = this.deps.channels.getChannel(general);
    const key = (index: number) => index === 0 ? input.requestId : `${input.requestId}.${index}`;
    return this.deps.storage.transaction(() => {
      // A retry of a request already sent: what it sent, as it was.
      const sent: Message[] = [];
      for (;;) {
        const found = this.deps.messages.sentForRequest(actor, channel.id, key(sent.length));
        if (!found) break;
        sent.push(found);
      }
      if (sent.length) {
        const byId = new Map(this.deps.identity.listAgents().map(agent => [agent.id, agent]));
        const agents = sent.flatMap(message => message.recipientIds ?? [])
          .map(id => ({ id, name: byId.get(id)?.name ?? id, revision: null }));
        return { messages: sent, agents, skipped: [] };
      }
      const current = this.get(projectId).revision;
      if (input.revision !== current) throw new HiveError(409,
        `The rules of ${project.name} changed again (now revision ${current}), so nobody was asked: ask from the newest change`);
      const eligible = new Map(this.holders(projectId)
        .filter(holder => this.deps.channels.canSeeChannel(this.deps.identity.getAgent(holder.id), channel)).map(holder => [holder.id, holder]));
      const requested = [...new Set(input.agents)];
      // In the holders' order (by name), whatever order they were named in.
      const agents = [...eligible.values()].filter(holder => requested.includes(holder.id));
      const names = new Map(this.deps.identity.listAgents().map(agent => [agent.id, agent.name]));
      const skipped = requested.filter(id => !eligible.has(id)).map(id => ({ id, name: names.get(id) ?? id }));
      if (!agents.length) throw new HiveError(409, "None of them holds older rules any more: there is nobody to ask");
      const body = rereadBody(project.name, current);
      const messages: Message[] = [];
      for (let start = 0; start < agents.length; start += REREAD_RECIPIENTS) {
        messages.push(this.deps.messages.postMessage(actor, { channel: channel.id, body, eventType: "action_required",
          recipients: agents.slice(start, start + REREAD_RECIPIENTS).map(agent => agent.name), requestId: key(messages.length) }));
      }
      return { messages, agents, skipped };
    });
  }
}
