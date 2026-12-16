import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { accountPathProblem } from "../shared/accounts.ts";
import { CONVERSATION_HOMES_MAX, type CliConversation, type ConversationHome } from "../shared/cli-conversations.ts";

/**
 * The last conversation each agent had in its CLI, read from the CLIs' own local transcripts, so Resume same employees
 * can continue it (docs/terminal-broker.md#resuming-conversations) and the agent panel can show its size
 * (docs/terminal-broker.md#conversation-size). Only the session ID, its folder, its CLI home, the agent name Hivemind
 * wrote in it and the file's size are read; nothing else of a transcript leaves this module.
 */
type Found = CliConversation & { name: string };

/** Transcripts older than this are not considered. */
const MAX_AGE_MS = 7 * 24 * 3_600_000;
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

/**
 * Each CLI home of `driver` whose transcripts sit in its `folder` (`projects`, `sessions`): `~/.claude*` or `~/.codex*`
 * in name order, each with the command named after it, then the account homes given for the driver (docs/accounts.md),
 * with the driver's own command. A folder reached from two homes (a shadow shares its tree's) counts once, under the
 * first.
 */
async function homes(home: string, driver: ConversationHome["driver"], folder: string,
  accounts: readonly ConversationHome[]): Promise<{ dir: string; software: string }[]> {
  const named = (await entries(home)).filter((name) => name.startsWith(`.${driver}`) && /^\.[\w-]+$/.test(name)).sort()
    .map((name) => ({ dir: path.join(home, name), software: name.slice(1) }));
  const given = accounts.filter((account) => account.driver === driver)
    .map((account) => ({ dir: account.path.startsWith("~/") ? path.join(home, account.path.slice(2)) : account.path, software: driver }));
  const seen = new Set<string>();
  const out: { dir: string; software: string }[] = [];
  for (const item of [...named, ...given]) {
    const real = await realpath(path.join(item.dir, folder)).catch(() => null);
    if (real === null || seen.has(real)) continue;
    seen.add(real);
    out.push(item);
  }
  return out;
}

async function claude(home: string, since: number, accounts: readonly ConversationHome[]): Promise<Found[]> {
  const found: Found[] = [];
  // Each transcript counts once, under the first home that has it.
  const seen = new Set<string>();
  for (const { dir, software } of await homes(home, "claude", "projects", accounts)) {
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
        found.push({ cli: "claude", software, id: file.slice(0, -".jsonl".length), cwd, ...written, name });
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

async function codex(home: string, since: number, accounts: readonly ConversationHome[]): Promise<Found[]> {
  const found: Found[] = [];
  // Account homes may share one sessions folder: each transcript counts once, under the first home that has it.
  const seen = new Set<string>();
  for (const { dir, software } of await homes(home, "codex", "sessions", accounts)) {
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
      if (id) found.push({ cli: "codex", software, id, cwd, ...written, name });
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
      if (name) found.push({ cli: "cursor", software: "agent", id: chat, cwd: null, at: written.at, name });
    }
  }
  return found;
}

/**
 * For each agent (by name, case-insensitive, and when its transcript says, in its project's folder), its newest
 * conversation across Claude (`~/.claude*`), Codex (`~/.codex*`), the account homes in `accounts` (a path elsewhere,
 * `~/` for `home`) and Cursor (`~/.cursor/chats`).
 */
export async function lastConversations(
  home: string,
  agents: readonly { id: string; name: string; worktree: string | null }[],
  now = Date.now(),
  accounts: readonly ConversationHome[] = [],
): Promise<Record<string, CliConversation>> {
  const since = now - MAX_AGE_MS;
  const all = (await Promise.all([claude(home, since, accounts), codex(home, since, accounts), cursor(home, since)])).flat();
  const out: Record<string, CliConversation> = {};
  for (const agent of agents) {
    const inProject = (cwd: string | null) => !cwd || !agent.worktree || cwd === agent.worktree || cwd.startsWith(`${agent.worktree}/`);
    const best = all.filter((found) => found.name.toLowerCase() === agent.name.toLowerCase() && inProject(found.cwd))
      .sort((a, b) => b.at - a.at)[0];
    if (best) {
      out[agent.id] = { cli: best.cli, software: best.software, id: best.id, cwd: best.cwd, at: Math.round(best.at),
        ...(best.size === undefined ? {} : { size: best.size }) };
    }
  }
  return out;
}

/**
 * What `hivemind conversations` reads on stdin: the agents to look for, as the server's route passes them, and the
 * account homes to read besides `~/.claude*` and `~/.codex*` (the agent panel passes the catalog's).
 */
const conversationsInputSchema = z.object({
  agents: z.array(z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    worktree: z.string().max(4096).nullable(),
  }).strict()).max(1000),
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
  if (!request.success) throw new Error("conversations: stdin must be {agents: [{id, name, worktree}], homes?: [{driver, path}]}");
  return { conversations: await lastConversations(home, request.data.agents, now, request.data.homes ?? []) };
}
