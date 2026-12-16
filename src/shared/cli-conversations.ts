import { ACCOUNT_DRIVERS, ACCOUNT_LIMITS, type AccountDriver } from "./accounts.ts";

/** An agent's last CLI conversation, as Resume same employees can continue it (docs/terminal-broker.md). */
export type CliConversation = {
  cli: "claude" | "codex" | "cursor";
  /** The command that reaches this conversation's home: `claude2` for `~/.claude2`, `agent` for Cursor. */
  software: string;
  id: string;
  cwd: string | null;
  /** The transcript's last write, in ms. */
  at: number;
  /**
   * The transcript file's size in bytes, as the agent panel shows it (docs/terminal-broker.md#conversation-size).
   * Absent for a Cursor chat, which is a database and not a transcript file.
   */
  size?: number;
  /** The remote host whose transcripts hold it (docs/remote-hosts.md#conversations); absent for this Mac's. */
  host?: string;
  /**
   * The CLI home it was found in, `~/…` under the home of the Mac it is on (docs/accounts.md#resuming-a-conversation).
   * Absent from an older scan.
   */
  folder?: string;
  /**
   * The accounts (docs/accounts.md) whose config folder holds the conversation, by id: a shadow sees its shared tree's
   * transcripts, so several can. Empty when no account's folder holds it; absent from an older scan.
   */
  accounts?: string[];
};

/**
 * An account home a transcript scan reads besides `~/.claude*` and `~/.codex*` (docs/accounts.md): an account's
 * `homePath` or `shadowPath` as the catalog stores it, absolute or `~/…` for the home of the Mac that scans.
 */
export type ConversationHome = { driver: "claude" | "codex"; path: string };

/** The most account homes one scan takes: two paths for each of a driver's eight accounts (ACCOUNT_LIMITS.perDriver). */
export const CONVERSATION_HOMES_MAX = 32;

/** What a scan needs of an account: where its CLI keeps the transcripts (docs/accounts.md#an-account). */
export type ConversationAccount = { id: string; driver: AccountDriver; homePath: string; shadowPath: string };

/** The most accounts a scan takes: the whole catalog (HivemindKit ConversationAccount.maxCount). */
export const MAX_CONVERSATION_ACCOUNTS = ACCOUNT_LIMITS.perDriver * ACCOUNT_DRIVERS.length;
