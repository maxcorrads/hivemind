import { validated } from "../shared/api-contract.ts";
import { backupReportSchema, type BackupProblem } from "../shared/backups.ts";

/**
 * Whether Hivemind Server.app's daily backups fail (docs/needs-you.md#backup), as it last reported over the launcher
 * channel (`PUT /api/launcher/backup`). Server.app runs the backups and sends its state when it changes and to every new
 * server, so the server holds it in memory only. Unknown until Server.app reports: a server it does not run (`hivemind
 * serve` by hand) makes no automatic backup and never learns of one.
 */
export class BackupStatus {
  private current: { problem: BackupProblem | null; lastBackupAt: number | null } = { problem: null, lastBackupAt: null };
  private reported = false;

  /** Replaces the state with `raw`, a `PUT /api/launcher/backup` body; refused whole when it does not validate. */
  replace(raw: unknown): void {
    const report = validated(backupReportSchema, raw);
    this.current = { problem: report.problem && { ...report.problem }, lastBackupAt: report.lastBackupAt };
    this.reported = true;
  }

  /** True once Server.app reported to this server: until then a backup that fails cannot be known. */
  get known(): boolean {
    return this.reported;
  }

  /** Why the backups fail, while they do. */
  get problem(): BackupProblem | null {
    return this.current.problem && { ...this.current.problem };
  }

  /** When the newest backup was taken (Unix ms); null when there is none or nothing was reported. */
  get lastBackupAt(): number | null {
    return this.current.lastBackupAt;
  }
}
