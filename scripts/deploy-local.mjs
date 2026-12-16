#!/usr/bin/env node
// Updates a local macOS install from this checkout in one step:
//   npm run deploy:local [-- --dry-run] [-- --branch <name>]
// Every outside effect (commands, files, clock, network) goes through `deps`, so
// the tests drive the checks and the plan with fakes and never touch a real
// home, app or tmux. The script never deletes data: it only reads the data
// folder and copies it to a new sibling folder.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const UI_APP = "Hivemind";
export const SERVER_APP = "Hivemind Server";
export const SERVER_BUNDLE_ID = "com.maxcorrads.hivemind.server";
export const DEFAULT_PORT = 7420;
export const TMUX_SOCKET = "hivemind";

export class DeployError extends Error {}

export const USAGE = `Usage: npm run deploy:local -- [--dry-run] [--branch <name>]

Updates a local install from this checkout: npm install, build the macOS apps,
verify signatures, quit the apps, back up the data folder, start the server,
wait for health and open the UI. macOS only.

  --dry-run         print the plan and run only the checks
  --branch <name>   deploy from <name> instead of main
  -h, --help        show this help

Set HIVEMIND_CODESIGN_IDENTITY to sign with a keychain identity (privacy grants
survive rebuilds). HIVEMIND_HOME selects the data folder (default ~/.hivemind).`;

/** Parses argv (without node and script). Throws DeployError on anything unknown. */
export function parseArgs(argv) {
  const options = { dryRun: false, branch: "main", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--branch" || arg.startsWith("--branch=")) {
      const value = arg === "--branch" ? argv[++i] : arg.slice("--branch=".length);
      if (!value || value.startsWith("-")) throw new DeployError("--branch needs a branch name");
      options.branch = value;
    } else throw new DeployError(`Unknown option ${arg}. See --help.`);
  }
  return options;
}

export function dataHome(env, homedir = os.homedir()) {
  return path.resolve(env.HIVEMIND_HOME || path.join(homedir, ".hivemind"));
}

/** `<home>-backup-<version>-<shortsha>-<yyyymmddThhmmss>` in UTC. */
export function backupPath(home, version, sha, now) {
  const stamp = now.toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "");
  return `${home}-backup-${version}-${sha}-${stamp}`;
}

/** The data folder the server app will use: its saved setting (absolute path), else the default. HIVEMIND_HOME never reaches the app. */
export function appDataHome(deps) {
  const r = deps.run("defaults", ["read", SERVER_BUNDLE_ID, "dataHome"]);
  const saved = r.status === 0 ? r.stdout.trim() : "";
  return saved.startsWith("/") ? path.resolve(saved) : dataHome({}, deps.homedir);
}

/** Resolves the data folder and refuses when HIVEMIND_HOME names another folder than the one the app uses. */
export function resolveHome(deps) {
  const appHome = appDataHome(deps);
  const requested = deps.env.HIVEMIND_HOME ? path.resolve(deps.env.HIVEMIND_HOME) : null;
  if (requested && deps.realpath(requested) !== deps.realpath(appHome)) {
    throw new DeployError(`HIVEMIND_HOME (${requested}) is not the data folder the server app uses (${appHome}, from its settings). The app ignores HIVEMIND_HOME; unset it or change the folder in the server app's menu.`);
  }
  return appHome;
}

/** The build deletes folders inside the checkout (dist/node, macos/.cache/stage, macos/dist): keep data and backup out of it. */
export function checkLocations(deps, home, backup) {
  const repo = deps.realpath(deps.repo);
  for (const [what, dir] of [["data folder", home], ["backup folder", backup]]) {
    const rel = path.relative(repo, deps.realpath(dir));
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      throw new DeployError(`The ${what} ${dir} is inside the checkout, where the build deletes files. Use a folder outside ${deps.repo}.`);
    }
  }
}

export function parsePort(text) {
  const n = Number(String(text ?? "").trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

/** The step list, as printed by --dry-run and followed by a real run. */
export function buildPlan({ branch, home, backup, port, identity, repo }) {
  return [
    `check: macOS, clean checkout on ${branch}`,
    "npm install (never npm ci: running agents use node_modules)",
    `./macos/build.sh (${identity ? "signing with HIVEMIND_CODESIGN_IDENTITY" : "ad-hoc signature"})`,
    `codesign --verify --deep --strict on ${path.join(repo, "macos/dist")}/{${UI_APP},${SERVER_APP}}.app`,
    `quit ${UI_APP} and ${SERVER_APP}, wait for the server in ${path.join(home, "server.lock")} to exit`,
    `back up ${home} (the server app's data folder) to ${backup} (ditto; nothing is deleted)`,
    `open ${SERVER_APP}.app, wait for http://127.0.0.1:${port}/api/health`,
    `open ${UI_APP}.app`,
    "report the schema version and the number of tmux -L hivemind sessions",
  ];
}

export function realDeps() {
  return {
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    realpath: file => { try { return realpathSync.native(file); } catch { return path.resolve(file); } },
    /** Exclusive create: throws when the folder (or a link of that name) already exists. */
    mkdirExclusive: dir => mkdirSync(dir, { mode: 0o700 }),
    repo: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    log: line => console.log(line),
    warn: line => console.warn(line),
    now: () => new Date(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    exists: file => existsSync(file),
    readText: file => readFileSync(file, "utf8"),
    isAlive: pid => {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
    },
    /** True only for HTTP 200 with the Hivemind health body; redirects and other services do not count. */
    health: port => new Promise(resolve => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/health", timeout: 2000 }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { if (body.length < 4096) body += chunk; });
        res.on("end", () => {
          try { const j = JSON.parse(body); resolve(res.statusCode === 200 && j.ok === true && j.name === "hivemind"); } catch { resolve(false); }
        });
        res.on("error", () => resolve(false));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
    }),
    schemaVersion: async file => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(file, { readOnly: true });
      try { return db.prepare("PRAGMA user_version").get().user_version; } finally { db.close(); }
    },
    /** run(cmd, args, { stream }) -> { status, stdout, stderr }; stream shows the child's output. */
    run: (cmd, args, { stream = false, cwd } = {}) => {
      const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: stream ? ["ignore", "inherit", "inherit"] : "pipe" });
      return { status: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error.message) : "") };
    },
  };
}

function must(deps, what, cmd, args, opts) {
  const r = deps.run(cmd, args, { cwd: deps.repo, ...opts });
  if (r.status !== 0) throw new DeployError(`${what} failed (exit ${r.status}): ${cmd} ${args.join(" ")}${r.stderr ? `\n${r.stderr.trim()}` : ""}`);
  return r.stdout.trim();
}

/** Checks that need no side effects: macOS, clean tree, expected branch. Returns facts the plan needs. */
export function checkRepo(deps, branch) {
  if (deps.platform !== "darwin") throw new DeployError("deploy:local only runs on macOS.");
  const current = must(deps, "Reading the current branch", "git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) throw new DeployError(`The checkout is on "${current}", not "${branch}". Switch branches or pass --branch ${current}.`);
  const dirty = must(deps, "Reading the working tree state", "git", ["status", "--porcelain"]);
  if (dirty) throw new DeployError(`The checkout has uncommitted changes; commit or stash them first:\n${dirty}`);
  const sha = must(deps, "Reading the commit", "git", ["rev-parse", "--short", "HEAD"]);
  const version = JSON.parse(deps.readText(path.join(deps.repo, "package.json"))).version;
  return { sha, version };
}

/** The pid in the data folder's server.lock; null only when there is no lock. An unreadable or malformed lock is an error. */
export function lockPid(deps, home) {
  const file = path.join(home, "server.lock");
  if (!deps.exists(file)) return null;
  let pid;
  try { pid = JSON.parse(deps.readText(file)).pid; } catch (error) {
    throw new DeployError(`Cannot read ${file} (${error.message}); fix or move it, then rerun.`);
  }
  if (!Number.isInteger(pid) || pid <= 0) throw new DeployError(`${file} has no valid server pid; fix or move it, then rerun.`);
  return pid;
}

export async function waitFor(deps, what, check, { timeoutMs, intervalMs = 500 }) {
  const deadline = deps.now().getTime() + timeoutMs;
  while (!(await check())) {
    if (deps.now().getTime() >= deadline) throw new DeployError(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}.`);
    await deps.sleep(intervalMs);
  }
}

export function countTmuxSessions(deps) {
  const r = deps.run("tmux", ["-L", TMUX_SOCKET, "list-sessions", "-F", "#{session_name}"]);
  if (r.status === 0) return r.stdout.split("\n").filter(Boolean).length;
  if (/no server running|error connecting to|no sessions/i.test(r.stderr)) return 0; // tmux is up, nothing runs
  throw new DeployError(`Could not list tmux sessions (exit ${r.status}): ${r.stderr.trim() || "tmux not found?"}`);
}

export async function deploy(argv, deps = realDeps()) {
  const options = parseArgs(argv);
  if (options.help) { deps.log(USAGE); return 0; }
  const { env, log, warn, repo } = deps;
  const { sha, version } = checkRepo(deps, options.branch);
  const home = resolveHome(deps);
  const identity = env.HIVEMIND_CODESIGN_IDENTITY || "";
  const portText = deps.run("defaults", ["read", SERVER_BUNDLE_ID, "port"]);
  const port = parsePort(portText.status === 0 ? portText.stdout : "");
  const backup = backupPath(home, version, sha, deps.now());
  const dist = path.join(repo, "macos/dist");
  const plan = buildPlan({ branch: options.branch, home, backup, port, identity, repo });
  if (!identity) warn("HIVEMIND_CODESIGN_IDENTITY is not set: the apps get an ad-hoc signature and macOS drops their privacy grants (Documents folder, Full Disk Access) on every rebuild.");
  log(`${options.dryRun ? "Plan (dry run)" : "Plan"} for ${version} (${sha}):`);
  plan.forEach((line, i) => log(`  ${i + 1}. ${line}`));
  checkLocations(deps, home, backup);
  if (deps.exists(backup)) throw new DeployError(`The backup folder ${backup} already exists; wait a second and retry.`);
  if (options.dryRun) { log("Dry run: checks passed, nothing was changed."); return 0; }

  log("\n[2/9] npm install");
  must(deps, "npm install", "npm", ["install"], { stream: true });
  log("\n[3/9] Building the macOS apps");
  must(deps, "Building the macOS apps", "./macos/build.sh", [], { stream: true });
  log("\n[4/9] Verifying signatures");
  for (const app of [UI_APP, SERVER_APP]) {
    const bundle = path.join(dist, `${app}.app`);
    if (!deps.exists(bundle)) throw new DeployError(`${bundle} was not built.`);
    must(deps, `Signature check of ${app}.app`, "codesign", ["--verify", "--deep", "--strict", bundle]);
  }

  log("\n[5/9] Quitting the apps (agents in tmux keep running)");
  const pid = lockPid(deps, home);
  for (const app of [UI_APP, SERVER_APP]) {
    must(deps, `Quitting ${app}`, "osascript", ["-e", `if application "${app}" is running then tell application "${app}" to quit`]);
  }
  if (pid) {
    await waitFor(deps, `the server (pid ${pid}) to exit; quit it from its menu or stop it, then rerun`, () => !deps.isAlive(pid), { timeoutMs: 60000 });
  }
  const late = lockPid(deps, home);
  if (late && deps.isAlive(late)) throw new DeployError(`Another server (pid ${late}) holds ${path.join(home, "server.lock")} now; stop it and rerun.`);

  log(`\n[6/9] Backing up ${home}`);
  if (deps.exists(home)) {
    try { deps.mkdirExclusive(backup); } catch (error) {
      throw new DeployError(`Cannot reserve the backup folder ${backup} (${error.message}); nothing was copied.`);
    }
    must(deps, `Backup (${backup} is incomplete; the data folder is untouched)`, "ditto", [home, backup]);
    log(`Backup: ${backup}`);
  } else warn(`${home} does not exist yet: nothing to back up.`);

  log("\n[7/9] Starting the server");
  must(deps, `Opening ${SERVER_APP}.app`, "open", [path.join(dist, `${SERVER_APP}.app`)]);
  const url = `http://127.0.0.1:${port}/api/health`;
  await waitFor(deps, `${url} to answer as Hivemind (another program may hold port ${port})`, () => deps.health(port), { timeoutMs: 90000 });
  log("[8/9] Opening the UI");
  must(deps, `Opening ${UI_APP}.app`, "open", [path.join(dist, `${UI_APP}.app`)]);

  log("\n[9/9] Report");
  const db = path.join(home, "hive.db");
  if (!deps.exists(db)) throw new DeployError(`The server answered but ${db} does not exist; is it using another data folder?`);
  let schema;
  try { schema = String(await deps.schemaVersion(db)); } catch (error) { throw new DeployError(`Could not read the schema version of ${db}: ${error.message}`); }
  const sessions = countTmuxSessions(deps);
  log(`Schema version: ${schema}`);
  log(`tmux sessions (-L ${TMUX_SOCKET}): ${sessions}`);
  log("Agents in tmux survive quitting the apps; they were not stopped.");
  log(`Done: ${version} (${sha}) is running on port ${port}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  deploy(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(error instanceof DeployError ? `deploy:local stopped: ${error.message}` : error);
    process.exit(error instanceof DeployError ? 1 : 70);
  });
}
