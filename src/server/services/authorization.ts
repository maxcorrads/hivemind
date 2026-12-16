import {
  normalizeRules, updateAuthorizationRulesSchema, type AuthorizationRule, type AuthorizationRules, type AuthorizationSnapshot,
} from "../../shared/authorization.ts";
import { HiveError, type Agent } from "../../shared/types.ts";
import type { Core, ProjectDirectory } from "./ports.ts";
import { now } from "./rows.ts";

export type AuthorizationRuleDeps = Core & { readonly projects: Pick<ProjectDirectory, "getProject"> };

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
 * allowed. The row goes with its project.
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
}
