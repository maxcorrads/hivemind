import type { DatabaseSync } from "node:sqlite";
import { hasColumn, hasTable } from "./schema.ts";
import { requireReceiptKey } from "./validate.ts";

/**
 * Removes code and configuration that nothing used (#475).
 *
 * - The per-channel read cursors (`reads`): unread is the per-message receipts of `message_reads`. A cursor an older
 *   release kept becomes receipts first, for every message it covered that its reader did not write, so nothing read
 *   becomes unread again. The table's revision triggers go with it. A receipt table keyed otherwise than one row per
 *   reader and message would silently keep only some of them: the migration then stops, and changes nothing.
 * - `task_request_aliases`: the request IDs that room assignments consumed. Nothing has written to it since rooms were
 *   removed; such an ID can be used again.
 * - Closing a job (`jobs.closed_at`). A job that was closed keeps its state, done or cancelled, and can take new tasks.
 * - Human's edits of an agent's focus and seniority: the revision and override flags on `agents`. The focus and
 *   seniority stay as they are, and the lifecycle log keeps its `identity_edited` entries as history.
 * - A worker template's environment variables and secret names: both keys leave every template's spec. A template that
 *   had a variable or a secret takes a new revision, so its statistics show that it changed. The secret values that
 *   Hivemind Server.app kept in the Keychain stay there until Human deletes them in Keychain Access.
 * - An account's `shadowPath`. A shadow account becomes a primary account in its own folder (`homePath` takes the
 *   shadow's path, with a new revision): its login stays where it was, and its CLI reads that folder as before. Its
 *   links to the shared tree stay, but nothing checks or rebuilds them any more.
 */
export function dropUnusedConfiguration(db: DatabaseSync): void {
  if (hasTable(db, "reads")) {
    requireReceiptKey(db);
    db.exec(`INSERT OR IGNORE INTO message_reads (agent_id, message_id)
        SELECT r.agent_id, m.id FROM reads r
        JOIN agents a ON a.id = r.agent_id
        JOIN messages m ON m.channel_id = r.channel_id AND m.seq <= r.last_read_seq AND m.author_id <> r.agent_id;
      DROP TABLE reads;`);
  }
  db.exec("DROP TABLE IF EXISTS task_request_aliases");
  if (hasColumn(db, "jobs", "closed_at")) {
    // The open-job and finished-job indexes (#462, #464) name closed_at in their WHERE, which a DROP COLUMN refuses:
    // they are made again without it.
    db.exec(`DROP INDEX IF EXISTS idx_jobs_open;
      DROP INDEX IF EXISTS idx_jobs_finished;
      ALTER TABLE jobs DROP COLUMN closed_at;`);
    if (hasColumn(db, "jobs", "brain_id")) db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_open ON jobs(brain_id) WHERE state IN ('active','paused')");
    if (hasColumn(db, "jobs", "finished_revision")) db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_finished ON jobs(finished_at)
      WHERE finished_revision IS NOT NULL AND seen_revision IS NOT finished_revision`);
  }
  for (const column of ["identity_revision", "seniority_overridden", "focus_overridden"]) {
    if (hasColumn(db, "agents", column)) db.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
  }

  const used = (value: unknown) => (Array.isArray(value) ? value.length : value && typeof value === "object" ? Object.keys(value).length : 0) > 0;
  const clean = db.prepare("UPDATE worker_templates SET spec = ?, revision = revision + ? WHERE id = ?");
  for (const { id, spec } of db.prepare("SELECT id, spec FROM worker_templates").all() as { id: string; spec: string }[]) {
    const { environment, secretNames, ...kept } = JSON.parse(spec) as Record<string, unknown>;
    if (environment === undefined && secretNames === undefined) continue;
    clean.run(JSON.stringify(kept), used(environment) || used(secretNames) ? 1 : 0, id);
  }

  if (hasColumn(db, "agent_accounts", "shadow_path")) {
    db.exec(`UPDATE agent_accounts SET home_path = shadow_path, revision = revision + 1 WHERE shadow_path <> '';
      DROP INDEX IF EXISTS agent_accounts_shadow;
      ALTER TABLE agent_accounts DROP COLUMN shadow_path;`);
  }
}
