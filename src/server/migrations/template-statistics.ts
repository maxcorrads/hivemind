import type { DatabaseSync } from 'node:sqlite';
import { hasColumn } from './schema.ts';

/**
 * Worker template statistics (docs/worker-templates.md#statistics). A reserved worker records the template revision,
 * Software, model and effort it was reserved from (`agents.template_snapshot`, JSON; NULL for workers reserved
 * before), so a worker Human starts with From a template…, which has no launch request, counts under what it ran.
 * Two partial indexes find a template's workers (`idx_agents_template`) and every task given to one of them
 * (`idx_task_events_assignee`: the worker each assign and revise event names) without scanning; the template count
 * that guards every reservation and launch reads its workers through the first one too.
 */
export function templateStatistics(db: DatabaseSync): void {
  if (!hasColumn(db, 'agents', 'template_snapshot')) db.exec('ALTER TABLE agents ADD COLUMN template_snapshot TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_template ON agents(template_id) WHERE template_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_task_events_assignee ON task_events(json_extract(envelope,'$.workerId'))
      WHERE json_extract(envelope,'$.action.type') IN ('assign','revise');`);
}
