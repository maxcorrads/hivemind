import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Credential stores under the home directory that a file sent with MCP `send` or `hivemind send --file` never comes
 * from (#218). A prompt-injected agent could otherwise post them to a channel, and from there they may leave the
 * machine. Everything outside this denylist stays attachable.
 */
const SENSITIVE_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".config/gcloud", ".hivemind", ".kube", ".docker", ".azure",
  ".config/gh", ".password-store"];
const SENSITIVE_HOME_FILES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass"];
/**
 * File names that hold secrets wherever they live: dotenv files (every `.env*`, `.envrc` and `.env-local` included, as
 * send's file parameter says) and private keys (SSH `id_*` without `.pub`, PEM/PKCS).
 */
const SENSITIVE_NAMES = [/^\.env/i, /^id_[a-z0-9_-]+$/i, /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i];

/**
 * `hiveHome`: this process's HIVEMIND_HOME. `serverHome`: the data folder of the server that launched this agent
 * (HIVEMIND_SERVER_HOME, src/server/launch-context.ts), which a launched MCP's HIVEMIND_HOME (`<data folder>/clients`)
 * is not. `dataFolder`: the data folder the server this process sends to reports (GET /api/agent/me), which an MCP
 * configured by hand (Codex's config.toml, Cursor's mcp.json) or a CLI run from the agent's shell knows no other way.
 */
export type AttachRoots = { home: string; hiveHome: string; serverHome?: string; dataFolder?: string };

/** The roots of this process: its environment's HIVEMIND_HOME and HIVEMIND_SERVER_HOME. */
export function attachRoots(env: NodeJS.ProcessEnv = process.env): AttachRoots {
  const serverHome = env.HIVEMIND_SERVER_HOME;
  return { home: homedir(), hiveHome: env.HIVEMIND_HOME ?? path.join(homedir(), ".hivemind"),
    ...(serverHome && path.isAbsolute(serverHome) ? { serverHome } : {}) };
}

function canonical(target: string): string {
  try { return realpathSync.native(target); } catch { return path.resolve(target); }
}
// Case-insensitive: macOS and Windows file systems resolve ~/.SSH to ~/.ssh.
const within = (target: string, root: string) => {
  const relative = path.relative(root.toLowerCase(), target.toLowerCase());
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

function sensitiveReason(target: string, roots: AttachRoots): string | undefined {
  const name = path.basename(target);
  if (SENSITIVE_NAMES.some(pattern => pattern.test(name))) return `${name} looks like a secret (dotenv file or private key)`;
  const homes = [...new Set([roots.home, canonical(roots.home)])];
  for (const home of homes) {
    for (const dir of SENSITIVE_HOME_DIRS) if (within(target, path.join(home, dir))) return `it is inside ~/${dir}`;
    for (const file of SENSITIVE_HOME_FILES) if (within(target, path.join(home, file))) return `it is ~/${file}`;
  }
  const data = [roots.hiveHome, ...[roots.serverHome, roots.dataFolder].filter((folder): folder is string => folder !== undefined),
    ...homes.map(h => path.join(h, ".hivemind"))];
  for (const hive of new Set(data.flatMap(folder => [path.resolve(folder), canonical(folder)]))) {
    if (within(target, hive)) return "it is inside the Hivemind data directory";
    // `npm run deploy:local` copies the data directory to a sibling `<name>-backup-*` folder, and the daily backups go
    // to `<name>-backups` (docs/storage-and-backup.md#automatic-backups); both hold the same private data.
    const parent = path.dirname(hive), name = path.basename(hive).toLowerCase();
    const rel = path.relative(parent.toLowerCase(), target.toLowerCase()).split(path.sep)[0] ?? "";
    if (rel.startsWith(`${name}-backup-`) || rel === `${name}-backups`) return "it is inside a Hivemind data backup directory";
    // The backups folder may itself be a link to another disk.
    if (within(target, canonical(`${hive}-backups`))) return "it is inside a Hivemind data backup directory";
  }
  return undefined;
}

/**
 * Resolves `filePath` for upload and refuses sensitive locations. Both the path as given and its real path
 * (every symlink resolved) are checked, so a link cannot smuggle a key out and a key cannot hide behind a
 * harmless name. Returns the real path, which is what gets uploaded.
 */
export function attachablePath(filePath: string, roots: AttachRoots = attachRoots()): string {
  const given = path.resolve(filePath);
  if (!existsSync(given)) throw new Error(`File not found: ${filePath}`);
  const real = realpathSync.native(given);
  const reason = sensitiveReason(given, roots) ?? sensitiveReason(real, roots);
  if (reason) throw new Error(`upload refused ${filePath}: ${reason}. Credential stores, dotenv files and private keys are never uploaded; ask Human if this file must be shared.`);
  if (!statSync(real).isFile()) throw new Error(`Not a regular file: ${filePath}`);
  return real;
}

/**
 * `attachablePath` for a file about to be sent: checked first against this process's roots, so a refused or missing
 * file fails before the hive is contacted, then also against `dataFolder()`, the data folder the server reports. A
 * value that is not an absolute path is ignored.
 */
export async function attachableForServer(filePath: string, dataFolder: () => Promise<unknown>,
  roots: AttachRoots = attachRoots()): Promise<string> {
  attachablePath(filePath, roots);
  const reported = await dataFolder();
  return attachablePath(filePath, typeof reported === "string" && path.isAbsolute(reported) ? { ...roots, dataFolder: reported } : roots);
}
