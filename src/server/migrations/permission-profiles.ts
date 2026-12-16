import type { DatabaseSync } from "node:sqlite";
import { hasColumn } from "./schema.ts";

/**
 * CLI permission profiles for worker templates (docs/worker-templates.md#permissions).
 *
 * `projects.max_permission_profile` is how far a brain may widen a worker's profile without asking Human. Every
 * project starts at `read-only`, the narrowest profile, so nothing is widened until Human raises it.
 *
 * `launch_requests.permission_profile` is the profile a relaunch gave its worker. It is NULL for every other launch,
 * which runs with its template's profile.
 *
 * `launch_requests.launched_profile` is the profile a launch was handed to Hivemind Server.app with, `unmanaged`
 * included: what its session runs with, even after Human edits the template. NULL for launches before profiles, whose
 * sessions count as unmanaged.
 *
 * `launch_requests.block_event_id` is the task event (its message id) of the permission block a relaunch answers: the
 * relaunch starts only while that block is still the task's current one. NULL for every other launch.
 *
 * A worker template saved before profiles becomes `unmanaged`: Hivemind passes its launches no permission options,
 * so each keeps running with its CLI's own configuration and its CLI flags, exactly as before. No profile reproduces
 * that: each one adds settings a running setup did not have, and Codex refuses a sandbox or approval flag given twice.
 * A template is not an edit of Human's, so its revision stays.
 */
export function permissionProfiles(db: DatabaseSync): void {
  if (!hasColumn(db, "projects", "max_permission_profile")) {
    db.exec(`ALTER TABLE projects ADD COLUMN max_permission_profile TEXT NOT NULL DEFAULT 'read-only'
      CHECK(max_permission_profile IN ('read-only','development','full'))`);
  }
  if (!hasColumn(db, "launch_requests", "permission_profile")) {
    db.exec(`ALTER TABLE launch_requests ADD COLUMN permission_profile TEXT
      CHECK(permission_profile IS NULL OR permission_profile IN ('read-only','development','full'))`);
  }
  if (!hasColumn(db, "launch_requests", "launched_profile")) {
    db.exec(`ALTER TABLE launch_requests ADD COLUMN launched_profile TEXT
      CHECK(launched_profile IS NULL OR launched_profile IN ('read-only','development','full','unmanaged'))`);
  }
  if (!hasColumn(db, "launch_requests", "block_event_id")) db.exec("ALTER TABLE launch_requests ADD COLUMN block_event_id TEXT");
  const keep = db.prepare("UPDATE worker_templates SET spec = ? WHERE id = ?");
  for (const { id, spec } of db.prepare("SELECT id, spec FROM worker_templates").all() as { id: string; spec: string }[]) {
    const saved = JSON.parse(spec) as { permissionProfile?: unknown };
    if (saved.permissionProfile === undefined) keep.run(JSON.stringify({ ...saved, permissionProfile: "unmanaged" }), id);
  }
}
