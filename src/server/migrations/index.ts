import { DatabaseSync } from "node:sqlite";
import { Storage } from "../storage.ts";
import * as core from "./baseline-core.ts";
import * as features from "./baseline-features.ts";
import * as telegram from "./baseline-telegram.ts";
import { agentTerminalSession } from "./agent-terminal-session.ts";
import { agentTombstones } from "./agent-tombstones.ts";
import { dropDecisionRequests } from "./drop-decision-requests.ts";
import { dropJev } from "./drop-jev.ts";
import { dropTelegram } from "./drop-telegram.ts";
import { dropUnusedCoordination } from "./drop-unused-coordination.ts";
import { dropProjectBots } from "./drop-project-bots.ts";
import { dropLaunchApprovalAndNameAliases } from "./drop-launch-approval-and-name-aliases.ts";
import { botCapabilities } from './bot-capabilities.ts';
import { jevAdvisory } from "./jev-advisory.ts";
import { performanceRetention } from "./performance-retention.ts";
import { workerTemplates } from "./worker-templates.ts";
import { agentReservations } from "./agent-reservations.ts";
import { launcherQueue } from "./launcher-queue.ts";
import { taskViewIndexes } from './task-view-indexes.ts';
import { jobsTaskControl } from './jobs-task-control.ts';
import { brainWorkerOrchestration } from "./brain-worker-orchestration.ts";
import { agentManagement } from './agent-management.ts';
import { channelArchives } from './channel-archives.ts';
import { agentAccounts } from './agent-accounts.ts';
import { agentAccountUsage } from './agent-account-usage.ts';
import { messageThreadAuthorIndex } from './message-thread-author-index.ts';
import { messageUnreadCoverIndex } from './message-unread-cover-index.ts';
import { launchRequestHost } from './launch-request-host.ts';
import { agentAccountCommand } from './agent-account-command.ts';
import { templateStatistics } from './template-statistics.ts';
import { permissionProfiles } from './permission-profiles.ts';
import { questionSets } from './question-sets.ts';
import { needsYouPolicy } from './needs-you-policy.ts';
import { authorizationRules } from './authorization-rules.ts';
import { needsYouStalled } from './needs-you-stalled.ts';
import { attachmentPositions } from './attachment-positions.ts';
import { meaningfulBadges } from './meaningful-badges.ts';
import { authorizationRequestContext } from './authorization-request-context.ts';
import { supervisionStatistics } from './supervision-statistics.ts';
import { dropThreadStatus } from './drop-thread-status.ts';
import { uiUsage } from './ui-usage.ts';
import { jobStatus } from './job-status.ts';
import { jobFinishes } from './job-finishes.ts';
import { pullRequestWatches } from './pull-request-watches.ts';
import { brainApprovals } from './brain-approvals.ts';
import { messageSearchIndex } from './message-search-index.ts';
import { launchSessionCreatedAt } from './launch-session-created-at.ts';
import { flattenNestedReplies } from './flatten-nested-replies.ts';
import { agentResumedLaunch } from './agent-resumed-launch.ts';
import { dropTaskPauseAndDependencies } from './drop-task-pause-and-dependencies.ts';
import { dropUnusedConfiguration } from './drop-unused-configuration.ts';
import { hotQueryIndexes } from './hot-query-indexes.ts';
import { questionSetsEscalated } from './question-sets-escalated.ts';
import { authorizationBrainRuleState } from "./authorization-brain-rule-state.ts";
import { questionSetsTask } from "./question-sets-task.ts";
import { agentJoinedAt } from './agent-joined-at.ts';
import { readFloors } from './read-floors.ts';
import { schemaShape, validateBaselineStorage, validateSchema, type SchemaShape } from "./validate.ts";

/**
 * Versioned SQLite migrations: the single source of the hive schema.
 *
 * `PRAGMA user_version` records the last applied migration. Each pending
 * migration runs in its own IMMEDIATE transaction together with the version bump,
 * so a crash leaves the database at the previous version and the step is retried.
 *
 * Versions 0 and 2 predate this runner (0: unversioned; 2: the project-storage
 * schema of #56, formerly `STORAGE_VERSION`). A legacy database can be in any
 * historical state, so it runs the whole baseline (versions 3–26), whose steps
 * are idempotent and detect what is already there. Migrations after the baseline
 * run exactly once and may assume the baseline schema.
 *
 * To change the schema, append a migration with the next version. Never edit or
 * reorder a shipped migration.
 */
export type Migration = { version: number; name: string; up(db: DatabaseSync): void };

export const LEGACY_VERSIONS: readonly number[] = [0, 2];
/** The version marker older releases wrote for the project-storage schema. */
export const LEGACY_PROJECT_STORAGE_VERSION = 2;

export const MIGRATIONS: readonly Migration[] = [
  { version: 3, name: "core_tables", up: core.coreTables },
  { version: 4, name: "message_event_type", up: core.messageEventType },
  { version: 5, name: "bot_credentials", up: core.botCredentials },
  { version: 6, name: "message_recipients", up: core.messageRecipients },
  { version: 7, name: "project_storage", up: core.projectStorage },
  { version: 8, name: "project_query_indexes", up: core.projectQueryIndexes },
  { version: 9, name: "telegram_outbox_destinations", up: telegram.telegramOutboxDestinations },
  { version: 10, name: "telegram_update_failures", up: telegram.telegramUpdateFailures },
  { version: 11, name: "read_receipts", up: features.readReceipts },
  { version: 12, name: "send_requests", up: features.sendRequests },
  { version: 13, name: "upload_budget", up: features.uploadBudget },
  { version: 14, name: "drop_agent_credentials", up: features.dropAgentCredentials },
  { version: 15, name: "task_records", up: features.taskRecords },
  { version: 16, name: "rooms", up: features.rooms },
  { version: 17, name: "notification_subscriptions", up: features.notificationSubscriptions },
  { version: 18, name: "worker_routing", up: features.workerRouting },
  { version: 19, name: "timeline", up: features.timeline },
  { version: 20, name: "decision_requests", up: features.decisionRequests },
  { version: 21, name: "adaptive_execution_keys", up: features.adaptiveExecutionKeys },
  { version: 22, name: "adaptive_topology", up: features.adaptiveTopology },
  { version: 23, name: "inbox_delivery", up: features.inboxDelivery },
  { version: 24, name: "inbox_superseded_by", up: features.inboxSupersededBy },
  { version: 25, name: "inbox_receipt_totals", up: features.inboxReceiptTotals },
  { version: 26, name: "adaptive_observations", up: features.adaptiveObservations },
  // After the baseline: each runs exactly once (a legacy database runs it after the whole baseline).
  { version: 27, name: "jev_advisory", up: jevAdvisory },
  { version: 28, name: "performance_retention", up: performanceRetention },
  { version: 29, name: "agent_tombstones", up: agentTombstones },
  { version: 30, name: "drop_decision_requests", up: dropDecisionRequests },
  { version: 31, name: "agent_terminal_session", up: agentTerminalSession },
  { version: 32, name: "worker_templates", up: workerTemplates },
  { version: 33, name: "agent_reservations", up: agentReservations },
  { version: 34, name: "launcher_queue", up: launcherQueue },
  { version: 35, name: "brain_worker_orchestration", up: brainWorkerOrchestration },
  { version: 36, name: "jobs_task_control", up: jobsTaskControl },
  { version: 37, name: "task_view_indexes", up: taskViewIndexes },
  { version: 38, name: "agent_management", up: agentManagement },
  { version: 39, name: "bot_capabilities", up(db) {
    // Converge the shipped fork schemas (Bot preview 31 and Bot+terminal 32)
    // with upstream 31–38 without resetting their version or existing grants.
    // Fork 32 skipped upstream's worker_templates step; both helpers are
    // idempotent and preserve existing labels/templates on upstream databases.
    agentTerminalSession(db);
    workerTemplates(db);
    botCapabilities(db);
  } },
  { version: 40, name: "channel_archives", up: channelArchives },
  { version: 41, name: "agent_accounts", up: agentAccounts },
  { version: 42, name: "agent_account_usage", up: agentAccountUsage },
  { version: 43, name: "message_thread_author_index", up: messageThreadAuthorIndex },
  { version: 44, name: "message_unread_cover_index", up: messageUnreadCoverIndex },
  { version: 45, name: "launch_request_host", up: launchRequestHost },
  { version: 46, name: "drop_jev", up: dropJev },
  { version: 47, name: "drop_telegram", up: dropTelegram },
  { version: 48, name: "drop_unused_coordination", up: dropUnusedCoordination },
  { version: 49, name: "drop_project_bots", up: dropProjectBots },
  { version: 50, name: "drop_launch_approval_and_name_aliases", up: dropLaunchApprovalAndNameAliases },
  { version: 51, name: "agent_account_command", up: agentAccountCommand },
  { version: 52, name: "template_statistics", up: templateStatistics },
  { version: 53, name: "permission_profiles", up: permissionProfiles },
  { version: 54, name: "question_sets", up: questionSets },
  { version: 55, name: "needs_you_policy", up: needsYouPolicy },
  { version: 56, name: "authorization_rules", up: authorizationRules },
  { version: 57, name: "needs_you_stalled", up: needsYouStalled },
  { version: 58, name: "attachment_positions", up: attachmentPositions },
  { version: 59, name: "meaningful_badges", up: meaningfulBadges },
  { version: 60, name: "authorization_request_context", up: authorizationRequestContext },
  { version: 61, name: "supervision_statistics", up: supervisionStatistics },
  { version: 62, name: "drop_thread_status", up: dropThreadStatus },
  { version: 63, name: "ui_usage", up: uiUsage },
  { version: 64, name: "job_status", up: jobStatus },
  { version: 65, name: "job_finishes", up: jobFinishes },
  { version: 66, name: "pull_request_watches", up: pullRequestWatches },
  { version: 67, name: "brain_approvals", up: brainApprovals },
  { version: 68, name: "message_search_index", up: messageSearchIndex },
  { version: 69, name: "launch_session_created_at", up: launchSessionCreatedAt },
  { version: 70, name: "flatten_nested_replies", up: flattenNestedReplies },
  { version: 71, name: "agent_resumed_launch", up: agentResumedLaunch },
  { version: 72, name: "drop_task_pause_and_dependencies", up: dropTaskPauseAndDependencies },
  { version: 73, name: "drop_unused_configuration", up: dropUnusedConfiguration },
  { version: 74, name: "hot_query_indexes", up: hotQueryIndexes },
  { version: 75, name: "question_sets_escalated", up: questionSetsEscalated },
  { version: 76, name: "authorization_brain_rule_state", up: authorizationBrainRuleState },
  { version: 77, name: "question_sets_task", up: questionSetsTask },
  { version: 78, name: "agent_joined_at", up: agentJoinedAt },
  { version: 79, name: "read_floors", up: readFloors },
];

/** The last idempotent baseline migration; later migrations may assume its schema. */
export const BASELINE_VERSION = 26;

export const LATEST_VERSION = MIGRATIONS.at(-1)!.version;

export function schemaVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function isPending(current: number, migration: Migration): boolean {
  return LEGACY_VERSIONS.includes(current) || migration.version > current;
}

/** Whether a database at `version` still has migrations to apply. */
export function hasPendingMigrations(version: number): boolean {
  return MIGRATIONS.some(migration => isPending(version, migration));
}

/** Rejects a database this code cannot migrate, before anything writes to it. */
export function assertSupportedVersion(db: DatabaseSync): number {
  const version = schemaVersion(db);
  if (version > LATEST_VERSION) {
    throw new Error(`Unsupported storage schema version ${version}: it was written by a newer Hivemind ` +
      `(this build supports up to ${LATEST_VERSION}). Upgrade Hivemind; the database was not modified.`);
  }
  if (!LEGACY_VERSIONS.includes(version) && version < MIGRATIONS[0]!.version) {
    throw new Error(`Unsupported storage schema version ${version}`);
  }
  return version;
}

let reference: SchemaShape | undefined;

/** The schema every migration produces on an empty database (computed once per process). */
export function referenceSchema(): SchemaShape {
  if (!reference) {
    const db = new DatabaseSync(":memory:");
    try {
      applyMigrations(db, { validate: false });
      reference = schemaShape(db);
    } finally { db.close(); }
  }
  return reference;
}

export type MigrationOptions = {
  /** Stop after this version (tests use it to reproduce intermediate states). */
  target?: number;
  /** Validate the result against the reference schema (default true). */
  validate?: boolean;
};

/**
 * Brings `db` to the current schema. Run it at startup, before any store is constructed.
 * Returns the applied migrations, in order.
 */
export function applyMigrations(db: DatabaseSync, options: MigrationOptions = {}): Migration[] {
  const storage = Storage.for(db);
  const target = options.target ?? LATEST_VERSION;
  const initial = assertSupportedVersion(db);
  // A versioned but partial legacy schema must not be silently bootstrapped.
  if (initial === LEGACY_PROJECT_STORAGE_VERSION) storage.transaction(() => validateBaselineStorage(db), { immediate: false });
  const applied: Migration[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version > target) break;
    if (!isPending(schemaVersion(db), migration)) continue;
    storage.transaction(() => {
      // Re-read inside the write lock: another process may have applied it meanwhile.
      if (!isPending(assertSupportedVersion(db), migration)) return;
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      applied.push(migration);
    });
  }
  if (options.validate !== false && target === LATEST_VERSION) {
    storage.transaction(() => validateSchema(db, referenceSchema()), { immediate: false });
  }
  return applied;
}
