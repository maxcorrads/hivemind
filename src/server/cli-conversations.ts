import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ACCOUNT_DRIVERS, accountPathProblem, type AccountDriver } from "../shared/accounts.ts";
import { CONVERSATION_HOMES_MAX, MAX_CONVERSATION_ACCOUNTS, type CliConversation, type ConversationAccount,
  type ConversationHome } from "../shared/cli-conversations.ts";

/**
 * The last conversation each agent had in its CLI, read from the CLIs' own local transcripts, so Resume same employees
 * can continue it (docs/terminal-broker.md#resuming-conversations) and the agent panel can show its size
 * (docs/terminal-broker.md#conversation-size). Only the session ID, its folder, its CLI home, the agent name Hivemind
 * wrote in it and the file's size are read; nothing else of a transcript leaves this module. With the account
 * catalog, each conversation also names the accounts whose config folder holds it (docs/accounts.md#resuming-a-conversation).
 */
type Found = CliConversation & { name: string; real: string };

/** A CLI home to scan: its folder, the command named after it, and its folder as shown (`~/…`). */
type Home = { dir: string; software: string; folder: string };

/** Transcripts older than this are not considered, unless a scan asks to look further back (`since`)... */
const MAX_AGE_MS = 7 * 24 * 3_600_000;
/** ...which goes back at most this far. */
export const MAX_LOOKBACK_MS = 90 * 24 * 3_600_000;

/** The oldest transcript write a scan at `now` considers: a week back, or `since` when it is earlier (at most 90 days). */
export function scanSince(now: number, since?: number | null): number {
  const week = now - MAX_AGE_MS;
  if (since === undefined || since === null || !Number.isFinite(since)) return week;
  return Math.max(now - MAX_LOOKBACK_MS, Math.min(week, since));
}
/** The launch prompt comes first: the name is read from the head of a JSONL transcript. */
const HEAD_BYTES = 1024 * 1024;
/** Cursor keeps a chat in SQLite, where the prompt can sit anywhere: it is read in chunks up to this much. */
const CURSOR_MAX_BYTES = 128 * 1024 * 1024;
const CHUNK = 1024 * 1024;

const NAME = "([A-Za-z][A-Za-z0-9_-]{0,63})";
/** A JSON quote as a transcript holds it: escaped once more for each record a tool's answer is nested in. */
const Q = String.raw`\\*"`;
/**
 * The agent's own name, wherever it first appears, from what only Hivemind writes there and only for that agent: its
 * launch prompt (src/shared/launch-prompt.ts), `join with role=…, resume=<name>` for Resume same employees or "You are
 * the Hivemind worker <name>, reserved" for a reserved worker; else join's answer (`{"name":<name>,"describe":…}`, the
 * first answer of a new agent, src/mcp/index.ts), or whoami's or wait's (`"you":{"name":…}`). A name merely mentioned
 * (`resume=Atlas` in a message about the docs) is none of these. Later names are other agents this one talked about.
 */
const IDENTITY = new RegExp([
  `Call the hivemind MCP tool join with role=(?:brain|worker)(?:, [a-z]+=[^,=\\n]*?)*, resume=${NAME}`,
  `You are the Hivemind worker ${NAME}, reserved for one task`,
  `\\{${Q}name${Q}\\s*:\\s*${Q}${NAME}${Q}\\s*,\\s*${Q}describe${Q}`,
  `${Q}you${Q}\\s*:\\s*\\{\\s*${Q}name${Q}\\s*:\\s*${Q}${NAME}`,
].join("|"));

function identity(text: string): string | null {
  const match = IDENTITY.exec(text);
  return match ? (match[1] ?? match[2] ?? match[3] ?? match[4] ?? null) : null;
}

async function head(file: string, bytes: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function entries(dir: string): Promise<string[]> {
  try { return await readdir(dir); } catch { return []; }
}

/** When `file` was last written and how large it is, or null when it is no file or older than `since`. */
async function recent(file: string, since: number): Promise<{ at: number; size: number } | null> {
  try {
    const info = await stat(file);
    return info.isFile() && info.mtimeMs >= since ? { at: info.mtimeMs, size: info.size } : null;
  } catch { return null; }
}

/** `path` with a leading `~/` expanded with `home`, as the broker expands an account's paths. */
function expand(home: string, value: string): string {
  return value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

/** `dir` as shown: `~/…` under `home`. */
function shown(home: string, dir: string): string {
  const relative = path.relative(home, dir);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `~/${relative}` : dir;
}

/** The folder a driver's CLI reads with `account` (CLAUDE_CONFIG_DIR, CODEX_HOME): its shadow, else its home, else the default. */
function configDir(home: string, account: ConversationAccount): string {
  return expand(home, account.shadowPath || account.homePath || (account.driver === "codex" ? "~/.codex" : "~/.claude"));
}

/** Where a driver keeps its transcripts under a config folder. */
const TRANSCRIPTS: Record<AccountDriver, string> = { claude: "projects", codex: "sessions" };

/**
 * Each CLI home of `driver` to scan: the default (`~/.claude`, `~/.codex`) first, the other `~/.claude*` / `~/.codex*`
 * in name order, each with the command named after it, then each account's config folder found nowhere else, reached
 * only with that account and so with the driver's own command, then the account homes given for the driver
 * (`extra`, an account's `homePath` or `shadowPath` as the catalog stores it) found nowhere else, with the driver's own
 * command too. A transcript reached from two homes (a shadow shares its tree's) counts once, under the first.
 */
async function homes(home: string, driver: AccountDriver, accounts: readonly ConversationAccount[],
  extra: readonly ConversationHome[] = []): Promise<Home[]> {
  const prefix = `.${driver}`;
  const names = (await entries(home)).filter((name) => name.startsWith(prefix) && /^\.[\w-]+$/.test(name))
    .sort((a, b) => a === prefix ? -1 : b === prefix ? 1 : a < b ? -1 : a > b ? 1 : 0);
  const out: Home[] = names.map((name) => ({ dir: path.join(home, name), software: name.slice(1), folder: `~/${name}` }));
  for (const account of accounts) {
    if (account.driver !== driver) continue;
    const dir = configDir(home, account);
    if (!out.some((item) => item.dir === dir)) out.push({ dir, software: driver, folder: shown(home, dir) });
  }
  for (const given of extra) {
    if (given.driver !== driver) continue;
    const dir = expand(home, given.path);
    if (!out.some((item) => item.dir === dir)) out.push({ dir, software: driver, folder: shown(home, dir) });
  }
  return out;
}

/** The real folder of each account's transcripts, by account id (a shadow's links lead to its shared tree's). */
async function transcriptRoots(home: string, accounts: readonly ConversationAccount[]): Promise<Map<string, { driver: AccountDriver; root: string }>> {
  const roots = new Map<string, { driver: AccountDriver; root: string }>();
  for (const account of accounts) {
    const root = await realpath(path.join(configDir(home, account), TRANSCRIPTS[account.driver])).catch(() => null);
    if (root) roots.set(account.id, { driver: account.driver, root });
  }
  return roots;
}

async function claude(homes: readonly Home[], since: number): Promise<Found[]> {
  const found: Found[] = [];
  // A shadow's `projects` links to its shared tree's: each transcript counts once, under the first home that has it.
  const seen = new Set<string>();
  for (const { dir, software, folder } of homes) {
    const projects = path.join(dir, "projects");
    for (const project of await entries(projects)) {
      for (const file of (await entries(path.join(projects, project))).filter((name) => name.endsWith(".jsonl"))) {
        const full = path.join(projects, project, file);
        const real = await realpath(full).catch(() => full);
        if (seen.has(real)) continue;
        seen.add(real);
        const written = await recent(full, since);
        if (written === null) continue;
        const text = await head(full, HEAD_BYTES).catch(() => "");
        const name = identity(text);
        if (!name) continue;
        const cwd = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? null;
        found.push({ cli: "claude", software, id: file.slice(0, -".jsonl".length), cwd, ...written, name, folder, real });
      }
    }
  }
  return found;
}

async function rollouts(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  const out: string[] = [];
  for (const name of await entries(dir)) {
    const full = path.join(dir, name);
    if (name.startsWith("rollout-") && name.endsWith(".jsonl")) out.push(full);
    else if (!name.includes(".")) out.push(...await rollouts(full, depth + 1));
  }
  return out;
}

async function codex(homes: readonly Home[], since: number): Promise<Found[]> {
  const found: Found[] = [];
  // Account homes may share one sessions folder: each transcript counts once, under the first home that has it.
  const seen = new Set<string>();
  for (const { dir, software, folder } of homes) {
    for (const file of await rollouts(path.join(dir, "sessions"))) {
      const real = await realpath(file).catch(() => file);
      if (seen.has(real)) continue;
      seen.add(real);
      const written = await recent(file, since);
      if (written === null) continue;
      const text = await head(file, HEAD_BYTES).catch(() => "");
      const name = identity(text);
      if (!name) continue;
      let id: string | null = null, cwd: string | null = null;
      try {
        const meta = JSON.parse(text.slice(0, text.indexOf("\n") > 0 ? text.indexOf("\n") : undefined)) as
          { payload?: { id?: unknown; cwd?: unknown; parent_thread_id?: unknown; source?: unknown } };
        // A subagent thread (a guardian review, a spawned helper) repeats its parent's prompt, agent name included:
        // it is not the agent's conversation, and resuming it starts the agent without its history.
        if (meta.payload?.parent_thread_id || (meta.payload?.source !== undefined && typeof meta.payload.source !== "string")) continue;
        id = typeof meta.payload?.id === "string" ? meta.payload.id : null;
        cwd = typeof meta.payload?.cwd === "string" ? meta.payload.cwd : null;
      } catch { /* not a session_meta line */ }
      id ??= /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file)?.[1] ?? null;
      if (id) found.push({ cli: "codex", software, id, cwd, ...written, name, folder, real });
    }
  }
  return found;
}

/** The first agent name in a Cursor chat's store, read a chunk at a time. */
async function cursorName(file: string): Promise<string | null> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(CHUNK);
    let tail = "";
    for (let position = 0; position < CURSOR_MAX_BYTES; position += CHUNK) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (!bytesRead) return null;
      const text = tail + buffer.subarray(0, bytesRead).toString("latin1");
      const name = identity(text);
      if (name) return name;
      tail = text.slice(-200);
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function cursor(home: string, since: number): Promise<Found[]> {
  const found: Found[] = [];
  const chats = path.join(home, ".cursor", "chats");
  for (const workspace of await entries(chats)) {
    for (const chat of await entries(path.join(chats, workspace))) {
      const store = path.join(chats, workspace, chat, "store.db");
      const written = await recent(store, since);
      if (written === null || !/^[A-Za-z0-9-]{8,80}$/.test(chat)) continue;
      const name = await cursorName(store).catch(() => null);
      // No size: the store is a database, whose file says little about the chat in it.
      if (name) found.push({ cli: "cursor", software: "agent", id: chat, cwd: null, at: written.at, name, folder: "~/.cursor", real: store });
    }
  }
  return found;
}

/**
 * For each agent (by name, case-insensitive, and when its transcript says, in its project's folder), its newest
 * conversation across Claude (`~/.claude*`), Codex (`~/.codex*`), Cursor (`~/.cursor/chats`), the config folder of
 * each of `accounts` and the account homes in `extraHomes` (a path elsewhere, `~/` for `home`). Each conversation names
 * the folder it was found in, the accounts whose folder holds it, and its transcript's size. Only transcripts written
 * in the last week count, or since `lookBack` when that is earlier (restart recovery, for sessions that ran long; at
 * most 90 days back).
 */
export async function lastConversations(
  home: string,
  agents: readonly { id: string; name: string; worktree: string | null }[],
  now = Date.now(),
  accounts: readonly ConversationAccount[] = [],
  lookBack?: number | null,
  extraHomes: readonly ConversationHome[] = [],
): Promise<Record<string, CliConversation>> {
  const since = scanSince(now, lookBack);
  const [claudeHomes, codexHomes, roots] = await Promise.all([homes(home, "claude", accounts, extraHomes),
    homes(home, "codex", accounts, extraHomes), transcriptRoots(home, accounts)]);
  const all = (await Promise.all([claude(claudeHomes, since), codex(codexHomes, since), cursor(home, since)])).flat();
  const out: Record<string, CliConversation> = {};
  for (const agent of agents) {
    const inProject = (cwd: string | null) => !cwd || !agent.worktree || cwd === agent.worktree || cwd.startsWith(`${agent.worktree}/`);
    const best = all.filter((found) => found.name.toLowerCase() === agent.name.toLowerCase() && inProject(found.cwd))
      .sort((a, b) => b.at - a.at)[0];
    if (!best) continue;
    const holders = [...roots].filter(([, { driver, root }]) => driver === best.cli && best.real.startsWith(`${root}/`)).map(([id]) => id);
    out[agent.id] = { cli: best.cli, software: best.software, id: best.id, cwd: best.cwd, at: Math.round(best.at),
      ...(best.size === undefined ? {} : { size: best.size }), folder: best.folder, accounts: holders };
  }
  return out;
}

/** The accounts a scan is given: paths as the catalog stores them, which the scan expands with its own home. */
export const conversationAccountSchema = z.object({
  id: z.string().min(1).max(64),
  driver: z.enum(ACCOUNT_DRIVERS),
  homePath: z.string().refine((value) => accountPathProblem(value) === null),
  shadowPath: z.string().refine((value) => accountPathProblem(value) === null),
}).strict();

/**
 * What `hivemind conversations` reads on stdin: the agents to look for, as the server's route passes them, the account
 * catalog (so each conversation names the accounts holding it), how far back to look, and the account homes to read
 * besides `~/.claude*` and `~/.codex*` (the agent panel passes the catalog's).
 */
const conversationsInputSchema = z.object({
  agents: z.array(z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    worktree: z.string().max(4096).nullable(),
  }).strict()).max(1000),
  accounts: z.array(conversationAccountSchema).max(MAX_CONVERSATION_ACCOUNTS).optional(),
  since: z.number().int().nonnegative().optional(),
  homes: z.array(z.object({
    driver: z.enum(["claude", "codex"]),
    path: z.string().min(1).refine((value) => accountPathProblem(value) === null),
  }).strict()).max(CONVERSATION_HOMES_MAX).optional(),
}).strict();

/**
 * `hivemind conversations` (docs/remote-hosts.md#conversations): the scan of `lastConversations` on the host this runs on,
 * for the agents in `input` (JSON). Hivemind Server.app runs it there with the host's runtime and adds the host itself.
 */
export async function conversationsAnswer(input: string, home: string, now = Date.now()): Promise<{ conversations: Record<string, CliConversation> }> {
  let parsed: unknown;
  try { parsed = JSON.parse(input || "{}"); } catch { throw new Error("conversations: stdin is not JSON"); }
  const request = conversationsInputSchema.safeParse(parsed);
  if (!request.success) {
    throw new Error("conversations: stdin must be {agents: [{id, name, worktree}], accounts?: [{id, driver, homePath, shadowPath}], since?: ms, homes?: [{driver, path}]}");
  }
  return { conversations: await lastConversations(home, request.data.agents, now, request.data.accounts ?? [], request.data.since,
    request.data.homes ?? []) };
}
