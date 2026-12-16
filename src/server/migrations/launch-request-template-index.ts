import type { DatabaseSync } from 'node:sqlite';

/**
 * Worker template statistics (docs/worker-templates.md#statistics) read each template's task launches by time:
 * `launch_requests` by `template_id` and `requested_at`. Deleting a template checks its active requests by
 * `template_id` too, which scanned the table before.
 */
export function launchRequestTemplateIndex(db: DatabaseSync): void {
  db.exec('CREATE INDEX IF NOT EXISTS idx_launch_requests_template ON launch_requests(template_id, requested_at)');
}
