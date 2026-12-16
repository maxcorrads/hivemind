import type { DatabaseSync } from 'node:sqlite';
import { hasColumn } from './schema.ts';

/**
 * The command an account runs (docs/accounts.md#command): a CLI wrapper or alias, such as `claude-work`, that a launch
 * under the account starts in place of its driver's own `codex` or `claude`. '' is the driver's own, as every account
 * before the column.
 */
export function agentAccountCommand(db: DatabaseSync): void {
  if (!hasColumn(db, 'agent_accounts', 'command')) db.exec("ALTER TABLE agent_accounts ADD COLUMN command TEXT NOT NULL DEFAULT ''");
}
