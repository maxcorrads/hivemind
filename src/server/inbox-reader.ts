import type { DatabaseSync } from "node:sqlite";
import {
  BODY_MAX, WAIT_MAIL_CAP, WAIT_MAX_BYTES, WAIT_SCAN_MAX, WAIT_URGENT_RESERVE,
  HiveError, type Agent, type AttachmentMeta, type InboxDelivery,
  type InboxPage, type Message, type QueueEstimate, type WaitResult,
} from "../shared/types.ts";
import { MESSAGE_FILES_MAX } from "../shared/questions.ts";
import { STORED_TASK_ENVELOPE_MAX } from "../shared/tasks.ts";
import { InboxDeliveryStore, INBOX_BATCH_MAX } from "./inbox-delivery.ts";
import { packWait, waitWireBytes } from "./wait-format.ts";
import { retiredNotice } from "./retired-notices.ts";
import { pullRequestViews } from "./services/pull-requests.ts";
import { questionViews } from "./services/questions.ts";
import { agentLabelSql } from "./services/rows.ts";
import type { NotificationRouter } from './notifications.ts';
import { fairOrder, type NotificationHeader } from '../shared/notifications.ts';

type Header = NotificationHeader & { addressed: number; urgent: number; routine: boolean };
type Window = { rows: Header[]; through: number; end: boolean };

/**
 * How far past its first window an agent's queue is counted for its activity (a stall, docs/needs-you.md): 32 windows,
 * scanned only when the first one did not reach the end.
 */
export const ADDRESSED_SCAN_MAX = 32 * WAIT_SCAN_MAX;

/** Only headers cross the scan boundary. Bodies and files are read after admission checks. */
export class InboxReader {
  constructor(private db: DatabaseSync, private receipts: InboxDeliveryStore,
    private notifications: NotificationRouter, private routineBatchMs: number) {}

  private cursor(actor: Agent): number {
    return Number(this.db.prepare("SELECT inbox_cursor FROM agents WHERE id = ?").get(actor.id)!.inbox_cursor);
  }

  private highwater(): number {
    return Number(this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM messages").get()!.n);
  }

  private headers(actor: Agent, source: string, params: (string | number)[], pending = false): Header[] {
    // MATERIALIZED is important: filtering on visibility before LIMIT would scan an
    // unbounded backlog of other projects/public chatter. No channel-ID IN list.
    const rows = this.db.prepare(`WITH scanned AS MATERIALIZED (${source})
      SELECT ${headerColumns({ id: "?", project: "?", role: "?" })} ORDER BY m.seq`).all(...params, actor.projectId ?? "", actor.role,
        actor.id, actor.id, actor.id, actor.id) as NotificationHeader[];
    return rows.map(row => this.notifications.classify(actor, row, pending));
  }

  isFor(actor: Agent, seq: number): boolean {
    return Boolean(this.headers(actor, `SELECT ${HEADER_COLUMNS} FROM messages WHERE seq = ?`, [seq])[0]?.addressed);
  }

  private scan(actor: Agent, cursor: number, limit = WAIT_SCAN_MAX): Window {
    const rows = this.headers(actor,
      `SELECT ${HEADER_COLUMNS} FROM messages WHERE seq > ? ORDER BY seq LIMIT ?`,
      [cursor, limit]);
    const through = rows.at(-1)?.seq ?? cursor;
    return { rows, through, end: through >= this.highwater() };
  }

  /**
   * The agent's addressed mail after its cursor, its deliveries under way left out. Only the messages of its member
   * channels are read: mail is addressed to an agent only in a channel it can see, which takes membership. One scan
   * window of them by default (the queue estimate the UI shows); with a larger `maxRows`, up to that many: mail behind a
   * window of others' chatter still counts (what a stall is told from, ADDRESSED_SCAN_MAX). `exact` once the scan
   * reached the end. Their seqs are picked from the channel index alone, so only the rows counted are read.
   */
  estimate(actor: Agent, maxRows = WAIT_SCAN_MAX): QueueEstimate {
    const pending = this.receipts.pending(actor.id);
    return this.counted(actor, this.cursor(actor), pending?.seqs ?? null, maxRows, () => this.highwater());
  }

  /** `estimate` from the agent's cursor and the seqs of its delivery under way (as stored), read already. */
  private counted(actor: Agent, cursor: number, reserved: string | null, maxRows: number, highwater: () => number): QueueEstimate {
    const held = new Set<number>(reserved ? JSON.parse(reserved) : []);
    const rows = this.headers(actor, `SELECT ${HEADER_COLUMNS} FROM messages WHERE seq IN (SELECT seq FROM messages
      WHERE seq > ? AND channel_id IN (SELECT channel_id FROM channel_members WHERE agent_id = ?) ORDER BY seq LIMIT ?)
      ORDER BY seq`, [cursor, actor.id, maxRows]);
    return { atLeast: rows.filter(r => r.addressed && !held.has(r.seq)).length,
      exact: rows.length < maxRows || rows.at(-1)!.seq >= highwater() };
  }

  /**
   * The `estimate` of each of `actors`, as `estimate` gives it, in a few statements rather than a few per agent (the
   * activity sweep; docs/needs-you.md, "Which mail"). The first reads every agent's cursor and delivery under way, and
   * picks the messages of its channels after that cursor from the channel index alone, up to one scan window
   * (WAIT_SCAN_MAX): its memberships first, then each channel's messages after the cursor. CROSS JOIN keeps that order
   * whatever the statistics say: walking the seqs after the cursor instead, with the membership correlated to the agent,
   * would read every other channel's chatter, and look the membership up again for each message. In no order (the count
   * needs none). Fewer than a window are all the agent's messages: an agent with none has nothing queued, and the
   * headers of the others' are read together, for as many agents as `maxRows` headers hold. An agent with a window or
   * more is read on its own, as `estimate` reads it: there the rows cost, not the statement, and no statement reads
   * more headers than one agent's estimate may. The newest seq is read once, when such a read stopped at `maxRows`.
   */
  estimates(actors: readonly Agent[], maxRows = WAIT_SCAN_MAX): Map<string, QueueEstimate> {
    const estimates = new Map<string, QueueEstimate>();
    if (!actors.length) return estimates;
    const byId = new Map(actors.map(actor => [actor.id, actor]));
    const window = Math.min(WAIT_SCAN_MAX, maxRows);
    const inboxes = this.db.prepare(`SELECT a.id, a.inbox_cursor AS cursor,
        (SELECT json_group_array(seq) FROM (SELECT mail.seq FROM channel_members cm CROSS JOIN messages mail
          WHERE cm.agent_id = a.id AND mail.channel_id = cm.channel_id AND mail.seq > a.inbox_cursor LIMIT ?)) AS seqs,
        (SELECT d.seqs FROM inbox_deliveries d WHERE d.agent_id = a.id AND d.acknowledged_at IS NULL
          AND d.superseded_by IS NULL) AS reserved
      FROM agents a WHERE a.id IN (SELECT value FROM json_each(?))`).all(window, JSON.stringify([...byId.keys()])) as
      { id: string; cursor: number; seqs: string; reserved: string | null }[];
    let highwater: number | undefined;
    const newest = () => highwater ??= this.highwater();
    type Few = { actor: Agent; seqs: number[]; held: Set<number>; addressed: number };
    const batches: Few[][] = [];
    let room = 0;
    for (const inbox of inboxes) {
      const actor = byId.get(inbox.id)!, seqs = JSON.parse(inbox.seqs) as number[];
      if (seqs.length >= window) {
        estimates.set(actor.id, this.counted(actor, Number(inbox.cursor), inbox.reserved, maxRows, newest));
        continue;
      }
      // Fewer than a window: the read reaches the end.
      estimates.set(actor.id, { atLeast: 0, exact: true });
      if (!seqs.length) continue;
      if (seqs.length > room) { batches.push([]); room = maxRows; }
      batches.at(-1)!.push({ actor, seqs, held: new Set<number>(inbox.reserved ? JSON.parse(inbox.reserved) : []), addressed: 0 });
      room -= seqs.length;
    }
    if (!batches.length) return estimates;
    // `actor` is the agent's place in its batch.
    const headers = this.db.prepare(`WITH actors AS MATERIALIZED (SELECT key AS actor, value ->> '$.id' AS id,
        value ->> '$.project' AS project, value ->> '$.role' AS role, value -> '$.seqs' AS seqs FROM json_each(?)),
      scanned AS MATERIALIZED (SELECT x.actor, ${HEADER_COLUMNS.replace(/\w+/g, "mail.$&")}
        FROM actors x JOIN messages mail ON mail.seq IN (SELECT value FROM json_each(x.seqs)))
      SELECT m.actor, ${headerColumns({ id: "x.id", project: "x.project", role: "x.role" }, "JOIN actors x ON x.actor = m.actor")}`);
    for (const batch of batches) {
      const rows = headers.all(JSON.stringify(batch.map(({ actor, seqs }) =>
        ({ id: actor.id, project: actor.projectId ?? "", role: actor.role, seqs })))) as (NotificationHeader & { actor: number })[];
      for (const row of rows) {
        const few = batch[row.actor]!;
        if (this.notifications.classify(few.actor, row).addressed && !few.held.has(row.seq)) few.addressed++;
      }
      for (const few of batch) estimates.set(few.actor.id, { atLeast: few.addressed, exact: true });
    }
    return estimates;
  }

  private label(id: string): string {
    const ch = this.db.prepare(`SELECT substr(name, 1, 200) AS name,
      substr(name, 201, 1) != '' AS shortened, type FROM channels WHERE id = ?`).get(id)!;
    return `${ch.type === "dm" ? "" : "#"}${ch.name}${ch.shortened ? "…" : ""}`;
  }

  private hydrate(seq: number): Message {
    const row = this.db.prepare(`SELECT m.id, m.seq, m.channel_id, m.thread_id, m.author_id,
      substr(CAST(m.body AS BLOB), 1, ?) AS body, length(CAST(m.body AS BLOB)) AS body_bytes, m.kind, m.control,
      m.mentions, m.recipients, m.created_at, m.event_type, ${agentLabelSql("a")} AS author_name, a.role AS author_role
      FROM messages m LEFT JOIN agents a ON a.id = m.author_id WHERE m.seq = ?`).get(BODY_MAX * 3, seq)!;
    // SQLite's TEXT substr/length stop at NUL. Bound the byte read instead: UTF-8
    // needs at most three bytes per UTF-16 unit (our BODY_MAX convention). A
    // streaming decode drops an incomplete trailing code point from a clipped read.
    // SQLite substr on an empty BLOB can return NULL (attachment-only mail).
    const bodyBytes = (row.body ?? new Uint8Array()) as Uint8Array;
    const bodyClipped = Number(row.body_bytes) > bodyBytes.byteLength;
    const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bodyBytes, { stream: bodyClipped });
    // In the order they were sent; no mail carries more than MESSAGE_FILES_MAX, and a longer list is counted, not cut.
    const attachments = this.db.prepare(`SELECT id, name, mime, bytes FROM attachments
      WHERE message_id = ? ORDER BY position, id LIMIT ?`).all(row.id, MESSAGE_FILES_MAX + 1) as AttachmentMeta[];
    const attachmentCount = attachments.length > MESSAGE_FILES_MAX ? Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM attachments WHERE message_id = ?").get(row.id) as { n: number }).n) : undefined;
    if (attachmentCount !== undefined) attachments.length = MESSAGE_FILES_MAX;
    // Every envelope a writer stores fits whole (STORED_TASK_ENVELOPE_MAX counts bytes, SQLite's length characters).
    const task = this.db.prepare(`SELECT substr(envelope, 1, ?) AS envelope,
      length(envelope) > ? AS oversized FROM task_events WHERE message_id = ?`).get(STORED_TASK_ENVELOPE_MAX, STORED_TASK_ENVELOPE_MAX, row.id);
    // What a watched pull request did (docs/pull-requests.md).
    const pullRequest = pullRequestViews(this.db, [String(row.id)]).get(String(row.id));
    // Reactions are not necessary to deliver mail. History/UI retain them; don't
    // hydrate an unbounded list of reactors on this latency-sensitive path.
    const message: Message = {
      id: String(row.id), seq, channelId: String(row.channel_id), threadId: row.thread_id as string | null,
      authorId: String(row.author_id), authorName: String(row.author_name ?? "unknown"),
      authorRole: (row.author_role ?? "worker") as Message["authorRole"], body,
      kind: row.kind as Message["kind"], control: row.control as Message["control"],
      ...(row.event_type ? { eventType: row.event_type as Message["eventType"] } : {}),
      ...(task && !task.oversized ? { taskEvent: JSON.parse(String(task.envelope)) as Message['taskEvent'] } : {}),
      mentions: JSON.parse(String(row.mentions)), createdAt: Number(row.created_at), attachments,
      ...(attachmentCount !== undefined ? { attachmentCount } : {}),
      ...(row.recipients !== '[]' ? { recipientIds: JSON.parse(String(row.recipients)) as string[] } : {}),
      // Human's answer to a question set, with the chosen labels; the set itself is mail for Human only.
      ...questionViews(this.db, [String(row.id)]).get(String(row.id)),
      ...(pullRequest ? { pullRequest } : {}),
    };
    if (attachmentCount !== undefined) message.recovery = this.recovery(message);
    if (bodyClipped || message.body.length > BODY_MAX || task?.oversized) {
      message.body = task?.oversized
        ? "[Message metadata exceeds the wait budget. Read the original with history using recovery.]"
        : message.body.slice(0, BODY_MAX);
      // Do not split a surrogate pair at the character ceiling either.
      if (/[\uD800-\uDBFF]$/.test(message.body)) message.body = message.body.slice(0, -1);
      message.recovery = this.recovery(message);
    }
    return retiredNotice(message);
  }

  private recovery(message: Message): NonNullable<Message["recovery"]> {
    // History without a thread returns the latest N items. A root's own ID (or
    // the reply's parent ID) selects the forward-ordered branch, so limit=1
    // recovers exactly this sequence even when newer messages have arrived.
    return { channel: message.channelId, threadId: message.threadId ?? message.id,
      since: message.seq - 1, limit: 1, meta: false };
  }

  take(actor: Agent, sessionId: string, compact: boolean, scanLimit = WAIT_SCAN_MAX): WaitResult {
    this.receipts.requireSession(actor.id, sessionId);
    const acknowledged = this.cursor(actor);
    const pending = this.receipts.pending(actor.id);
    let window: Window;
    if (pending) {
      const seqs: number[] = JSON.parse(pending.seqs);
      // Another request may have offered a batch while this long poll slept.
      // If the residual budget cannot inspect it, leave the receipt untouched
      // and let the next wait replay it with a fresh full budget.
      if (seqs.length > scanLimit) return {
        ...packWait(actor, [], 0, compact, () => ""),
        page: { scannedRows: 0, hydratedMessages: 0, scanThroughSeq: acknowledged,
          acknowledgedThroughSeq: acknowledged, afterAckThroughSeq: acknowledged,
          continuation: true, remaining: { atLeast: 0, exact: false } },
      };
      // The receipt ledger already caps this list at 100. JSON keeps bind count
      // constant, including a pending batch written by the previous release.
      const rows = this.headers(actor, `SELECT ${HEADER_COLUMNS} FROM messages
        WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT ?`, [pending.seqs, INBOX_BATCH_MAX], true);
      if (rows.length !== seqs.length || rows.some(r => !r.addressed))
        throw new HiveError(409, "Pending inbox message is no longer accessible");
      window = { rows, through: pending.through_seq, end: pending.through_seq >= this.highwater() };
    } else window = this.scan(actor, acknowledged, scanLimit);

    const addressed = window.rows.filter(r => r.addressed);
    if (!pending && addressed.length && addressed.every(r => r.routine)) {
      const retryAfterMs = Math.min(this.routineBatchMs,
        Math.max(0, Math.min(...addressed.map(r => r.created_at)) + this.routineBatchMs - Date.now()));
      if (retryAfterMs > 0) {
        const through = addressed[0]!.seq - 1;
        if (through > acknowledged) this.receipts.skipUnaddressed(actor.id, sessionId, through);
        return { ...packWait(actor, [], addressed.length, compact, () => ''), retryAfterMs,
          page: { scannedRows: window.rows.length, hydratedMessages: 0, scanThroughSeq: window.through,
            acknowledgedThroughSeq: acknowledged, afterAckThroughSeq: through, continuation: false,
            remaining: { atLeast: addressed.length, exact: window.end } } };
      }
    }
    const messages: Message[] = [];
    const admitted = new Set<number>();
    const channels = new Set<string>();
    const labels = new Map<string, string>();
    const label = (id: string) => {
      if (!labels.has(id)) labels.set(id, this.label(id));
      return labels.get(id)!;
    };
    let hydrated = 0;
    const maxMessages = actor.role === "brain" ? INBOX_BATCH_MAX : WAIT_MAIL_CAP;
    const ceiling = Number.MAX_SAFE_INTEGER;
    const budgetPage: InboxPage = { scannedRows: ceiling, hydratedMessages: ceiling, scanThroughSeq: ceiling,
      acknowledgedThroughSeq: ceiling, afterAckThroughSeq: ceiling, continuation: false,
      remaining: { atLeast: ceiling, exact: false } };
    const fits = (items: Message[]) => {
      const receipt: InboxDelivery = { id: "0".repeat(36), sessionId: "0".repeat(36),
        messageSeqs: items.map(m => m.seq), attempt: ceiling, offeredAt: ceiling, leaseExpiresAt: ceiling, redelivered: false };
      // Fit both wire formats so retrying via another client cannot enlarge a
      // previously offered receipt beyond the cap.
      return [false, true].every(format => waitWireBytes({
        ...packWait(actor, items, ceiling, format, label), delivery: receipt, page: budgetPage,
      }) <= WAIT_MAX_BYTES);
    };
    const add = (header: Header): boolean => {
      if (admitted.has(header.seq)) return true;
      if (messages.length >= maxMessages || (!channels.has(header.channel_id) && channels.size >= WAIT_MAIL_CAP)) return false;
      let message = this.hydrate(header.seq); hydrated++;
      if (!fits([...messages, message])) {
        if (messages.length) return false;
        // Files left out of `attachments` are still counted, and recovery reads them from history.
        const files = message.attachmentCount ?? message.attachments?.length ?? 0;
        const counted = files ? { attachmentCount: files } : {};
        // An answer to a question set repeats its choices in its readable body. Its first line goes with the
        // structured answer, as in a compact wait; then its files' metadata goes, before the answer itself is given
        // up. Recovery reads the rest.
        const shortened: Message | undefined = message.questionAnswer && {
          ...message, body: message.body.split("\n", 1)[0]!, recovery: this.recovery(message) };
        const bare: Message | undefined = shortened && files ? { ...shortened, attachments: [], ...counted } : undefined;
        if (shortened && fits([shortened])) message = shortened;
        else if (bare && fits([bare])) message = bare;
        else {
          // A single oversized legacy/control item must not permanently block the
          // inbox. Explicitly expose how to recover its original via history.
          message = { ...message, body: "[Message exceeds the wait budget. Read the original with history using recovery.]",
            attachments: [], ...counted, taskEvent: undefined, questionSet: undefined, questionAnswer: undefined, pullRequest: undefined,
            mentions: header.urgent ? [actor.id] : [],
            recovery: this.recovery(message) };
          if (!fits([message])) throw new HiveError(413, "Inbox item metadata exceeds the wait budget");
        }
      }
      messages.push(message); admitted.add(header.seq); channels.add(header.channel_id);
      return true;
    };
    // Oldest first guarantees ordinary-mail progress. Reserve the next slots for
    // critical events *inside this bounded window*, not a global search.
    if (addressed[0]) add(addressed[0]);
    const priority = addressed.filter(r => r.urgent && !admitted.has(r.seq)).slice(0, WAIT_URGENT_RESERVE);
    for (const header of priority) add(header);
    const attemptedPriority = new Set(priority.map(r => r.seq));
    for (const header of fairOrder(addressed)) {
      if (admitted.has(header.seq) || attemptedPriority.has(header.seq)) continue;
      if (!add(header)) break;
    }
    messages.sort((a, b) => a.seq - b.seq);
    const firstOmitted = addressed.find(r => !admitted.has(r.seq));
    const through = Math.min(window.through, firstOmitted ? firstOmitted.seq - 1 : window.through);
    const remaining = { atLeast: addressed.length - messages.length, exact: window.end };
    const page: InboxPage = { scannedRows: window.rows.length, hydratedMessages: hydrated,
      scanThroughSeq: Math.max(window.through, window.rows.at(-1)?.seq ?? acknowledged),
      acknowledgedThroughSeq: acknowledged, afterAckThroughSeq: through,
      continuation: !remaining.exact || remaining.atLeast > 0, remaining };
    const packed = packWait(actor, messages, remaining.atLeast, compact, label);
    if (messages.length) {
      packed.delivery = this.receipts.offer(actor.id, sessionId, messages.map(m => m.seq), through, pending?.id);
    } else if (through > acknowledged) this.receipts.skipUnaddressed(actor.id, sessionId, through);
    packed.page = page;
    return packed;
  }
}

const HEADER_COLUMNS = 'id, seq, channel_id, thread_id, author_id, kind, mentions, recipients, event_type, created_at';

/**
 * The notification header of each `scanned` message as one agent sees it, with its FROM clause. `actor` gives the SQL
 * of that agent's id, project and role: bound parameters for one agent, columns `join` brings for several.
 */
function headerColumns(actor: { id: string; project: string; role: string }, join = ""): string {
  return `m.seq, m.channel_id, COALESCE(m.thread_id, m.id) AS root_id,
        m.author_id, m.kind, m.event_type, m.created_at, c.type, a.role AS author_role,
        c.project_id = ${actor.project} AND (c.type != 'brains' OR ${actor.role} = 'brain') AND
          EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.agent_id = ${actor.id}) AS visible,
        EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value = ${actor.id}) AS mentioned,
        EXISTS (SELECT 1 FROM inbox_early_receipts r WHERE r.agent_id = ${actor.id} AND r.seq = m.seq) AS received,
        EXISTS (SELECT 1 FROM json_each(m.recipients) WHERE value = ${actor.id}) AS targeted,
        m.recipients != '[]' AS has_targets,
        EXISTS (SELECT 1 FROM task_events t WHERE t.message_id = m.id) AS task,
        EXISTS (SELECT 1 FROM attachments f WHERE f.message_id = m.id) AS evidence
      FROM scanned m${join && ` ${join}`} LEFT JOIN channels c ON c.id = m.channel_id
        LEFT JOIN agents a ON a.id = m.author_id`;
}
