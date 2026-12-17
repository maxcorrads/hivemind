import { z } from "zod";

/**
 * Hivemind Server.app's daily backups (docs/storage-and-backup.md#automatic-backups) as the server learns of them.
 * Server.app runs `hivemind backup` and tells the server, over the signed launcher channel, whether its backups fail
 * and when the last one was made, so that Needs you can show a failing backup with what to do
 * (docs/needs-you.md#backup). HivemindKit's BackupReport sends the same keys.
 */

/**
 * Why backups fail (`hivemind backup --json`'s `problem`): the backups folder holds other files and is not a backups
 * folder yet (`folder-in-use`), it cannot be one (`folder`: a link, a file, another user's, overlapping the data
 * folder), or the run failed for another reason (`failed`).
 */
export const BACKUP_PROBLEM_KINDS = ["folder-in-use", "folder", "failed"] as const;
export type BackupProblemKind = (typeof BACKUP_PROBLEM_KINDS)[number];

/** The longest `message` and `folder`, in characters as Server.app counts them (UTF-16 code units). */
export const BACKUP_LIMITS = { message: 300, folder: 512 } as const;

/** Control characters (C0, DEL, C1) and lone surrogates. */
const CONTROL = /\p{Cc}|\p{Cs}/u;
const line = (max: number) => z.string().min(1).max(max).refine(text => text.trim().length > 0 && !CONTROL.test(text));
const unixMs = z.number().int().nonnegative().safe();

/** `PUT /api/launcher/backup`: the whole backup state, which replaces the one the server held. */
export const backupReportSchema = z.object({
  /**
   * The backups that fail, while they do: why, the command's own error line (`message`), the backups folder as the
   * menu shows it (`~/.hivemind-backups`) and since when they fail (Unix ms; the first failure since the last
   * success). Null while backups work, or before the first one ran.
   */
  problem: z.object({
    kind: z.enum(BACKUP_PROBLEM_KINDS),
    message: line(BACKUP_LIMITS.message),
    folder: line(BACKUP_LIMITS.folder),
    since: unixMs,
  }).strict().nullable(),
  /** When the newest complete backup in the folder was taken (Unix ms); null when there is none. */
  lastBackupAt: unixMs.nullable(),
}).strict();
export type BackupReport = z.infer<typeof backupReportSchema>;
export type BackupProblem = NonNullable<BackupReport["problem"]>;

/** What went wrong, in a few words: the Needs you card's heading and the notification's title. */
export function backupHeadline(problem: Pick<BackupProblem, "kind" | "folder">): string {
  if (problem.kind === "folder-in-use") return `No backup: ${problem.folder} holds other files`;
  if (problem.kind === "folder") return `No backup: ${problem.folder} cannot hold backups`;
  return "The daily backup failed";
}

/** What Human can do about it, in fixed words: the card says it under the reason, the notification after it. */
export function backupRemedy(problem: Pick<BackupProblem, "kind" | "folder">): string {
  if (problem.kind === "folder-in-use") {
    return `Hivemind keeps its backups only in a folder of its own. Empty ${problem.folder} (move its files elsewhere), ` +
      "then choose Try Backup Again in the Hivemind Server menu.";
  }
  if (problem.kind === "folder") {
    return `Replace ${problem.folder} with an empty folder of your own, or remove it and Hivemind creates it, ` +
      "then choose Try Backup Again in the Hivemind Server menu.";
  }
  return "Hivemind Server tries again within an hour, or at once with Try Backup Again in its menu; Show Logs there has the details.";
}
