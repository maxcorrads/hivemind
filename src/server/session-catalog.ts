import { validated } from "../shared/api-contract.ts";
import { terminalSessionReportSchema, type ReportedSession } from "../shared/needs-you.ts";

/**
 * The tmux sessions Hivemind Server.app's terminal broker lists (docs/needs-you.md#what-serverapp-reports): name,
 * host and launch labels, sent whole over the signed launcher channel when the list changes and to every new server.
 * The server holds it in memory only, as it does the host catalog: it is Server.app's state, unknown (null) until
 * Server.app reports it. It is evidence for Needs you and grants nothing: the server never opens or kills a session.
 */
export class TerminalSessionCatalog {
  private sessions: readonly ReportedSession[] | null = null;

  /** Replaces the list with `raw`, a `PUT /api/launcher/sessions` body; refused whole when it does not validate. */
  replace(raw: unknown): void {
    this.sessions = validated(terminalSessionReportSchema, raw).sessions.map(session => ({ ...session }));
  }

  /** True once Server.app reported a list, empty or not. */
  get known(): boolean {
    return this.sessions !== null;
  }

  list(): ReportedSession[] {
    return (this.sessions ?? []).map(session => ({ ...session }));
  }
}
