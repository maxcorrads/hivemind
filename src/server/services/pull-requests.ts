import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validated } from "../../shared/api-contract.ts";
import {
  PULL_REQUEST_LIMITS, PULL_REQUEST_POLL_MS, pullRequestBody, pullRequestChanges, pullRequestEventType, pullRequestReportSchema,
  watchPrSchema, type PullRequestEvent, type PullRequestObservation, type PullRequestWatchView, type WatchPrResult,
} from "../../shared/pull-requests.ts";
import { HiveError, HUMAN_ID, type Agent, type Message } from "../../shared/types.ts";
import type { TaskStore } from "../tasks.ts";
import type { MessageQueries } from "./message-queries.ts";
import type { MessageService } from "./messages.ts";
import type { Core } from "./ports.ts";
import { now } from "./rows.ts";

export type PullRequestServiceDeps = Core & {
  readonly tasks: Pick<TaskStore, "get">;
  readonly messageQueries: Pick<MessageQueries, "getMessageById">;
  /** A report inserts its messages inside its transaction, as task events do. */
  readonly messages: Pick<MessageService, "insertCoordinationMessage" | "ensureThread" | "publishTaskMessage">;
};

type WatchRow = {
  id: string; task_id: string; repo: string; number: number; since: number; observed: string | null;
  checked_at: number | null; error: string | null; failures: number; ended_at: number | null; end_reason: string | null;
};
type TaskRow = { channel_id: string; worker_id: string; assigner_id: string; state: string };

/**
 * A task is over for its watches once it is accepted-complete, rejected or cancelled. The trigger of migration 60
 * ends them in the same transaction, on every path that ends a task.
 */
const ENDED_STATES: readonly string[] = ["accepted_complete", "rejected", "cancelled"];
/** Server.app lists and reads every two minutes: without a list or a read for longer than this, nobody reads. */
const POLLER_GONE_MS = 2 * PULL_REQUEST_POLL_MS + 60_000;

/** The typed event of each of `ids` that reported a pull request change; one statement whatever the number of ids. */
export function pullRequestViews(db: DatabaseSync, ids: readonly string[]): Map<string, PullRequestEvent> {
  const views = new Map<string, PullRequestEvent>();
  if (!ids.length) return views;
  const rows = db.prepare("SELECT message_id, event FROM pull_request_events WHERE message_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(ids)) as { message_id: string; event: string }[];
  for (const row of rows) views.set(row.message_id, JSON.parse(row.event) as PullRequestEvent);
  return views;
}

/**
 * Pull request watches (docs/pull-requests.md): a task's worker or brain asks to watch a pull request; Hivemind
 * Server.app, which alone runs `gh`, lists the watches and reports each read; what changed is posted in the task
 * thread, by Human as a system notice, to the task's worker and brain.
 */
export class PullRequestService {
  /** When Server.app last listed the watches or reported a read (memory only): `watch_pr` warns when nobody reads them. */
  private polledAt: number | null = null;

  constructor(private readonly deps: PullRequestServiceDeps) {}

  private get db() { return this.deps.storage.db; }

  private view(row: WatchRow): PullRequestWatchView {
    return { id: row.id, taskId: row.task_id, repo: row.repo, number: Number(row.number), since: Number(row.since),
      checkedAt: row.checked_at === null ? null : Number(row.checked_at), error: row.error, watching: row.ended_at === null,
      ...(row.ended_at !== null && row.end_reason ? { ended: row.end_reason as PullRequestWatchView["ended"] } : {}) };
  }

  private task(taskId: string): TaskRow | undefined {
    return this.db.prepare(`SELECT channel_id, worker_id, json_extract(snapshot, '$.assignerId') AS assigner_id,
      json_extract(snapshot, '$.state') AS state FROM task_records WHERE id = ?`).get(taskId) as TaskRow | undefined;
  }

  /** The worktree of the project a task's channel belongs to: the only place its watched repositories may come from. */
  private worktree(channelId: string): string | null {
    const row = this.db.prepare("SELECT p.worktree FROM channels c JOIN projects p ON p.id = c.project_id WHERE c.id = ?")
      .get(channelId) as { worktree: string | null } | undefined;
    return row?.worktree?.startsWith("/") ? row.worktree : null;
  }

  /**
   * Watches a pull request for a task. Only its worker or the brain that assigned it may, while the task has not
   * ended, and only in a project with a worktree: Server.app reads only the repositories that are git remotes of it.
   * Asking again for the same pull request returns the watch it already has, a merged one too; one that ended
   * otherwise (closed, refused, its task ended and revised) starts again under a new id, so a read under way for the
   * old one cannot touch it.
   */
  watch(actor: Agent, taskId: string, raw: unknown): WatchPrResult {
    if (actor.role !== "brain" && actor.role !== "worker") throw new HiveError(403, "Only brains and workers watch pull requests");
    const input = validated(watchPrSchema, raw);
    return this.deps.storage.transaction(() => {
      const task = this.deps.tasks.get(actor, taskId);
      if (task.workerId !== actor.id && task.assignerId !== actor.id)
        throw new HiveError(403, "Only the task's worker or the brain that assigned it watches pull requests for it");
      if (ENDED_STATES.includes(task.state))
        throw new HiveError(409, `This task was ${task.state.replace("_", "-")}: there is nothing to watch for it`);
      if (!this.worktree(task.channelId))
        throw new HiveError(409, "This project has no worktree: Hivemind reads only the pull requests of its git remotes. Ask Human to set the project's worktree.");
      const at = now();
      const existing = this.db.prepare("SELECT * FROM pull_request_watches WHERE task_id = ? AND repo = ? AND number = ?")
        .get(taskId, input.repo, input.number) as WatchRow | undefined;
      if (existing && (existing.ended_at === null || existing.end_reason === "merged")) return this.result(existing, true);
      const active = (where: string, ...args: string[]) =>
        Number((this.db.prepare(`SELECT COUNT(*) AS n FROM pull_request_watches WHERE ended_at IS NULL${where}`).get(...args) as { n: number }).n);
      if (active(" AND task_id = ?", taskId) >= PULL_REQUEST_LIMITS.activePerTask)
        throw new HiveError(409, `This task already watches ${PULL_REQUEST_LIMITS.activePerTask} pull requests`);
      if (active("") >= PULL_REQUEST_LIMITS.active)
        throw new HiveError(409, `Hivemind already watches ${PULL_REQUEST_LIMITS.active} pull requests; try again once some are merged or closed`);
      const id = randomUUID();
      if (existing) {
        // A watch that ended (the pull request was reopened, say) starts again from nothing, as a new watch.
        this.db.prepare(`UPDATE pull_request_watches SET id = ?, watcher_id = ?, since = ?, observed = NULL, checked_at = NULL,
          error = NULL, failures = 0, ended_at = NULL, end_reason = NULL WHERE id = ?`).run(id, actor.id, at, existing.id);
      } else {
        this.db.prepare("INSERT INTO pull_request_watches(id, task_id, repo, number, watcher_id, since) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, taskId, input.repo, input.number, actor.id, at);
      }
      return this.result(this.db.prepare("SELECT * FROM pull_request_watches WHERE id = ?").get(id) as WatchRow, false);
    });
  }

  private result(row: WatchRow, duplicate: boolean): WatchPrResult {
    if (row.end_reason === "merged") {
      return { ok: true, watch: this.view(row), duplicate: true, next: "It was merged: there is nothing more to watch." };
    }
    const silent = this.polledAt === null || now() - this.polledAt > POLLER_GONE_MS;
    return { ok: true, watch: this.view(row), ...(duplicate ? { duplicate: true as const } : {}),
      next: "Hivemind Server.app reads it every 2 minutes and reports to this task's thread when its checks finish, on a conflict, a review, a merge or a close. Keep waiting for mail.",
      ...(silent ? { warning: "Hivemind Server.app has not read pull requests lately: until it runs, nothing reports this one." } : {}) };
  }

  /**
   * The watches Hivemind Server.app reads now, the least recently read first, each with the worktree of its task's
   * project (null when it has none): Server.app reads a pull request only when its repository is a git remote of it.
   */
  active(): { watches: Array<{ id: string; repo: string; number: number; folder: string | null }> } {
    this.polledAt = now();
    // Only the running watches are walked (their partial index), each with its own task: never every task.
    const rows = this.db.prepare(`SELECT w.id, w.repo, w.number, p.worktree FROM pull_request_watches w
      JOIN task_records t ON t.id = w.task_id JOIN channels c ON c.id = t.channel_id LEFT JOIN projects p ON p.id = c.project_id
      WHERE w.ended_at IS NULL ORDER BY w.checked_at IS NOT NULL, w.checked_at, w.since LIMIT ?`).all(PULL_REQUEST_LIMITS.active) as
      Array<Pick<WatchRow, "id" | "repo" | "number"> & { worktree: string | null }>;
    return { watches: rows.map(row => ({ id: row.id, repo: row.repo, number: Number(row.number),
      folder: row.worktree?.startsWith("/") ? row.worktree : null })) };
  }

  /**
   * One read of a watched pull request, from Hivemind Server.app. What changed since the last read is posted in the
   * task thread, one message per change, and a merge or a close ends the watch. A failed read is posted once it has
   * failed `failuresBeforeNotice` times in a row, then not again until a read succeeds. A refused read (the repository
   * is not a git remote of the project's worktree) is posted and ends the watch. A report for a watch that ended, or
   * whose task ended, posts nothing.
   */
  report(id: string, raw: unknown): { ok: true; watching: boolean; posted: number } {
    const report = validated(pullRequestReportSchema, raw);
    this.polledAt = now();
    return this.deps.storage.transaction(() => {
      const row = this.db.prepare("SELECT * FROM pull_request_watches WHERE id = ?").get(id) as WatchRow | undefined;
      if (!row) throw new HiveError(404, "Pull request watch not found");
      if (row.ended_at !== null) return { ok: true as const, watching: false, posted: 0 };
      const task = this.task(row.task_id)!, at = now();
      if (ENDED_STATES.includes(task.state)) {
        this.db.prepare("UPDATE pull_request_watches SET ended_at = ?, end_reason = 'task_ended' WHERE id = ?").run(at, id);
        return { ok: true as const, watching: false, posted: 0 };
      }
      const base = { watchId: row.id, repo: row.repo, number: Number(row.number) };
      const previous = row.observed === null ? null : JSON.parse(row.observed) as PullRequestObservation;
      if ("refused" in report) {
        this.db.prepare("UPDATE pull_request_watches SET checked_at = ?, ended_at = ?, end_reason = 'refused' WHERE id = ?").run(at, at, id);
        this.post(task, row.task_id, [{ ...base, url: previous?.url ?? null, kind: "refused", watching: false }]);
        return { ok: true as const, watching: false, posted: 1 };
      }
      if ("error" in report) {
        const failures = Number(row.failures) + 1;
        this.db.prepare("UPDATE pull_request_watches SET checked_at = ?, error = ?, failures = ? WHERE id = ?").run(at, report.error, failures, id);
        if (failures !== PULL_REQUEST_LIMITS.failuresBeforeNotice) return { ok: true as const, watching: true, posted: 0 };
        this.post(task, row.task_id, [{ ...base, url: previous?.url ?? null, kind: "unreadable", error: report.error, watching: true }]);
        return { ok: true as const, watching: true, posted: 1 };
      }
      const { snapshot } = report;
      const changes = pullRequestChanges(previous, snapshot, Number(row.since));
      const events = changes.events.map(change => ({ ...base, url: changes.observed.url, ...change, watching: changes.ends === null }));
      this.db.prepare(`UPDATE pull_request_watches SET observed = ?, checked_at = ?, error = NULL, failures = 0,
        ended_at = ?, end_reason = ? WHERE id = ?`).run(JSON.stringify(changes.observed), at,
        changes.ends ? at : null, changes.ends, id);
      this.post(task, row.task_id, events);
      return { ok: true as const, watching: changes.ends === null, posted: events.length };
    });
  }

  /** Posts each event as a system notice in the task thread, addressed to its worker and brain. */
  private post(task: TaskRow, taskId: string, events: PullRequestEvent[]): void {
    const recipients = JSON.stringify([...new Set([task.worker_id, task.assigner_id])]);
    const messages: Message[] = [];
    for (const event of events) {
      const id = randomUUID();
      this.deps.messages.insertCoordinationMessage({ id, channelId: task.channel_id, threadId: taskId, authorId: HUMAN_ID,
        body: pullRequestBody(event), eventType: pullRequestEventType(event), mentions: "[]", recipients, createdAt: now(), kind: "system" });
      this.db.prepare("INSERT INTO pull_request_events(message_id, event) VALUES (?, ?)").run(id, JSON.stringify(event));
      messages.push(this.deps.messageQueries.getMessageById(id));
    }
    if (!messages.length) return;
    this.deps.messages.ensureThread(taskId, task.channel_id);
    this.deps.storage.afterCommit(() => { for (const message of messages) this.deps.messages.publishTaskMessage(message); });
  }
}
