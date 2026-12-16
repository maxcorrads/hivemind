import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const privateFolders = new Map<string, string>();

/**
 * Where fetch_file saves an attachment: `.hivemind-inbox` in the workspace, or, for a worker whose permission profile is
 * Read-only (docs/worker-templates.md#permissions), a private folder of this process outside it (0700, made once), so
 * Hivemind writes nothing into a workspace its worker may not change. The worker can still read the file there.
 */
export function inboxFolder(permissionProfile: string | null | undefined, cwd: string, tmp = os.tmpdir()): string {
  if (permissionProfile !== "read-only") {
    const folder = path.join(cwd, ".hivemind-inbox");
    mkdirSync(folder, { recursive: true });
    return folder;
  }
  let folder = privateFolders.get(tmp);
  if (!folder) privateFolders.set(tmp, folder = mkdtempSync(path.join(tmp, "hivemind-inbox-")));
  return folder;
}
