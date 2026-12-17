import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROUTINE_BATCH_MS } from "../shared/notifications.ts";
import { AccountStore } from "./accounts.ts";
import { AccountUsageStore } from "./account-usage.ts";
import { BackupStatus } from "./backup-status.ts";
import { HostCatalog } from "./host-catalog.ts";
import { TerminalSessionCatalog } from "./session-catalog.ts";
import { WorkerTemplateStore } from "./worker-templates.ts";
import { LauncherQueue } from "./launcher-queue.ts";
import { AgentActivityService } from './services/agent-activity.ts';
import { AuthorizationRuleService } from './services/authorization.ts';
import { AgentLifecycleLog } from './services/agent-lifecycle-log.ts';
import { AgentManagement } from './services/agent-management.ts';
import { TaskViews } from './services/task-views.ts';
import { TemplateStatistics } from './services/template-stats.ts';
import { JobStore } from './services/jobs.ts';
import { WorkerOrchestration } from "./services/worker-orchestration.ts";
import { AgentTraffic } from "./agent-traffic.ts";
import { ChannelArchiveStore } from "./channel-archives.ts";
import { HiveBus } from "./hive-events.ts";
import { InboxDeliveryStore } from "./inbox-delivery.ts";
import { InboxReader } from "./inbox-reader.ts";
import { removeLegacyIdentityDirs } from "./legacy-identities.ts";
import { InstanceLockError, acquireInstanceLock, type InstanceLock } from "./instance-lock.ts";
import { applyMigrations, assertSupportedVersion, hasPendingMigrations, LATEST_VERSION } from "./migrations/index.ts";
import { requireFts5 } from "./migrations/message-search-index.ts";
import { NotificationRouter } from "./notifications.ts";
import { hiveHome } from "./paths.ts";
import { preparePrivateDatabase } from "./private-database.ts";
import { ReadState } from "./read-state.ts";
import { SendRequests } from "./send-requests.ts";
import { applyConnectionSettings } from "./sqlite-settings.ts";
import { Storage } from "./storage.ts";
import { TaskStore } from "./tasks.ts";
import { TimelineStore } from "./timeline.ts";
import { UiUsageStore } from "./ui-usage.ts";
import { UploadBudget, type UploadLimits } from "./upload-budget.ts";
import { walCheckpoints, type WalCheckpoints } from "./wal-checkpointer.ts";
import { AgentLifecycle } from "./services/agent-lifecycle.ts";
import { ChannelService } from "./services/channels.ts";
import { DeliveryService } from "./services/delivery.ts";
import { FileService } from "./services/files.ts";
import { IdentityService } from "./services/identity.ts";
import { MessageQueries } from "./services/message-queries.ts";
import { MessageService } from "./services/messages.ts";
import type { Core } from "./services/ports.ts";
import { ProjectService } from "./services/projects.ts";
import { QuestionService } from "./services/questions.ts";
import { PullRequestService } from "./services/pull-requests.ts";
import { NeedsYouService } from "./services/needs-you.ts";
import { SupervisionStatistics } from "./services/supervision.ts";
import { JobStatusService } from "./services/job-status.ts";
import { ReadService } from "./services/reads.ts";
import { Waiters } from "./services/waiters.ts";

export { hiveHome } from "./paths.ts";
export { hashToken, newToken, describeAgent } from "./services/identity.ts";
export { channelLabel } from "./services/channels.ts";
// Kept for callers that historically imported the helper from the Hive module.
export { parseMentions } from "../shared/mentions.ts";

/**
 * Every service's dependencies. Hive fills it in construction order and hands the
 * same object to each service, which sees it only through its own narrow `…Deps`
 * type and reads peers at call time (so construction order never matters).
 */
type ServiceRegistry = Core & {
  home: string;
  traffic: AgentTraffic;
  waiters: Waiters;
  uploads: UploadBudget;
  workerTemplates: WorkerTemplateStore;
  accounts: AccountStore;
  accountUsage: AccountUsageStore;
  launcherQueue: LauncherQueue;
  hosts: HostCatalog;
  terminalSessions: TerminalSessionCatalog;
  backupStatus: BackupStatus;
  needsYou: NeedsYouService;
  supervision: SupervisionStatistics;
  jobStatus: JobStatusService;
  authorization: AuthorizationRuleService;
  workerOrchestration: WorkerOrchestration;
  jobs: JobStore;
  taskViews: TaskViews;
  templateStats: TemplateStatistics;
  activity: AgentActivityService;
  lifecycleLog: AgentLifecycleLog;
  management: AgentManagement;
  files: FileService;
  projects: ProjectService;
  identity: IdentityService;
  lifecycle: AgentLifecycle;
  channels: ChannelService;
  messageQueries: MessageQueries;
  delivery: DeliveryService;
  messages: MessageService;
  questions: QuestionService;
  pullRequests: PullRequestService;
  readState: ReadState;
  sendRequests: SendRequests;
  inbox: InboxDeliveryStore;
  inboxReader: InboxReader;
  tasks: TaskStore;
  archives: ChannelArchiveStore;
  timeline: TimelineStore;
  uiUsage: UiUsageStore;
};

/** The home's instance lock, for a standalone upgrade; refused while a (necessarily older) server serves the home. */
function ownHomeForUpgrade(home: string, version: number): InstanceLock {
  try {
    return acquireInstanceLock(home);
  } catch (error) {
    if (!(error instanceof InstanceLockError)) throw error;
    throw new InstanceLockError(`This Hivemind must upgrade the database in ${home} from schema ${version} to ${LATEST_VERSION}, ` +
      `and a running older server would fail on the new schema; the database was not modified. ${error.message}`);
  }
}

/**
 * The hive: opens and migrates the database, wires the domain services
 * (src/server/services/) and the coordination stores, and closes the database.
 * Callers use the services and stores it exposes (hive.channels, hive.tasks, …).
 */
export class Hive {
  /** The raw handle, for migrations, tests and diagnostics; runtime code goes through a service or store. */
  readonly db: DatabaseSync;
  /** The shared unit of work: every service and store transacts through it. */
  readonly storage: Storage;
  /** Post-commit change notifications; see HiveEvents for every event and payload. */
  readonly bus = new HiveBus();
  /** Bytes the agent API returned per brain/worker since start (Human snapshot). */
  readonly traffic = new AgentTraffic();
  /** The remote hosts Server.app last reported (docs/remote-hosts.md#hosts); in memory, empty with no host. */
  readonly hosts = new HostCatalog();
  /** The tmux sessions Server.app's broker last reported (docs/needs-you.md); in memory, unknown until it reports. */
  readonly terminalSessions = new TerminalSessionCatalog();
  /** Whether Server.app's daily backups fail, as it last reported (docs/needs-you.md#backup); in memory, unknown until then. */
  readonly backupStatus = new BackupStatus();
  readonly home: string;
  /** WAL checkpoints on a worker thread instead of inside commits (wal-checkpointer.ts): `serve` starts them. */
  readonly walCheckpoints: WalCheckpoints;

  readonly files!: FileService;
  readonly projects!: ProjectService;
  readonly identity!: IdentityService;
  readonly lifecycle!: AgentLifecycle;
  readonly channels!: ChannelService;
  readonly messageQueries!: MessageQueries;
  readonly messages!: MessageService;
  readonly delivery!: DeliveryService;
  readonly reads!: ReadService;
  /** Multiple-choice questions from agents to Human (docs/questions.md). */
  readonly questions!: QuestionService;
  /** Pull requests of tasks that Hivemind Server.app reads with gh (docs/pull-requests.md). */
  readonly pullRequests!: PullRequestService;
  /** What waits for Human, per project (docs/needs-you.md). */
  readonly needsYou!: NeedsYouService;
  /** Whether Human's supervision is getting lighter (docs/supervision.md). */
  readonly supervision!: SupervisionStatistics;
  /** Each open job's status and Human's seen marker per job (docs/needs-you.md#jobs). */
  readonly jobStatus!: JobStatusService;
  /** What each project's agents may do without asking Human (docs/authorization-rules.md). */
  readonly authorization!: AuthorizationRuleService;

  readonly uploads!: UploadBudget;
  readonly inbox!: InboxDeliveryStore;
  readonly tasks!: TaskStore;
  readonly workerTemplates!: WorkerTemplateStore;
  readonly accounts!: AccountStore;
  readonly accountUsage!: AccountUsageStore;
  readonly launcherQueue!: LauncherQueue;
  readonly workerOrchestration!: WorkerOrchestration;
  readonly jobs!: JobStore;
  readonly taskViews!: TaskViews;
  readonly templateStats!: TemplateStatistics;
  readonly activity!: AgentActivityService;
  readonly lifecycleLog!: AgentLifecycleLog;
  readonly management!: AgentManagement;
  readonly archives!: ChannelArchiveStore;
  /** Which mail wakes an agent: the default delivery routing. */
  readonly notifications = new NotificationRouter();
  readonly timeline!: TimelineStore;
  /** How many launcher commands `settleLostLaunches` settled. */
  readonly settledLaunches: number = 0;
  /** The local UI usage counter (docs/ui-usage.md). */
  readonly uiUsage!: UiUsageStore;

  /**
   * `standalone` is for a command that opens the hive outside the server (`hivemind gc`). It applies
   * pending migrations only while it owns the home: an older server still running on it would query tables a
   * migration dropped or changed. While such a server holds the home it throws InstanceLockError instead, with the
   * database unmodified. With nothing pending it never takes the lock, so it still runs beside a current server.
   */
  constructor(dbPath = path.join(hiveHome(), "hive.db"), options: { routineBatchMs?: number; uploadLimits?: Partial<UploadLimits>; standalone?: boolean;
    /** `hivemind restore`: settle the launcher commands sealed with a key this data folder lacks (LauncherQueue.settleLost). */
    settleLostLaunches?: boolean } = {}) {
    this.home = path.dirname(dbPath);
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    preparePrivateDatabase(dbPath);
    this.db = new DatabaseSync(dbPath);
    this.walCheckpoints = walCheckpoints(this.db, dbPath);
    this.storage = Storage.for(this.db);
    this.bus.bindStorage(this.storage);
    const partial: Partial<ServiceRegistry> = { storage: this.storage, bus: this.bus, home: this.home, traffic: this.traffic, waiters: new Waiters(), hosts: this.hosts,
      terminalSessions: this.terminalSessions, backupStatus: this.backupStatus };
    const services = partial as ServiceRegistry;
    try {
      // Refuse a newer or unknown schema before anything (even the journal mode) writes to the file.
      const version = assertSupportedVersion(this.db);
      // Message search needs FTS5 (Node 24's SQLite): refuse an older Node before the first message would fail.
      requireFts5(this.db);
      const upgrade = options.standalone && hasPendingMigrations(version) ? ownHomeForUpgrade(this.home, version) : null;
      try {
        this.db.exec("PRAGMA journal_mode = WAL");
        this.db.exec("PRAGMA foreign_keys = ON");
        this.db.exec("PRAGMA busy_timeout = 5000");
        applyConnectionSettings(this.db);
        // Every table, index and trigger comes from the versioned migrations; stores only prepare statements.
        applyMigrations(this.db);
      } finally {
        // Once migrated, an older server refuses this schema at startup, so the lock is no longer needed.
        upgrade?.release();
      }
      // Constructing a domain service has no side effects.
      this.uploads = services.uploads = new UploadBudget({ db: this.db, transaction: work => this.storage.transaction(work) }, options.uploadLimits);
      this.files = services.files = new FileService(services);
      this.workerTemplates = services.workerTemplates = new WorkerTemplateStore(services);
      this.accountUsage = services.accountUsage = new AccountUsageStore(services);
      // The policy reads the same stored usage snapshots as the Accounts sheet (docs/accounts.md, "Usage").
      this.accounts = services.accounts = new AccountStore(services, () => this.accountUsage.map());
      this.lifecycleLog = services.lifecycleLog = new AgentLifecycleLog(services);
      this.launcherQueue = services.launcherQueue = new LauncherQueue(services, { settleLost: options.settleLostLaunches });
      this.projects = services.projects = new ProjectService(services);
      this.authorization = services.authorization = new AuthorizationRuleService(services);
      this.identity = services.identity = new IdentityService(services);
      this.lifecycle = services.lifecycle = new AgentLifecycle(services);
      this.channels = services.channels = new ChannelService(services);
      this.messageQueries = services.messageQueries = new MessageQueries(services);
      this.activity = services.activity = new AgentActivityService(services);
      this.delivery = services.delivery = new DeliveryService(services);
      this.messages = services.messages = new MessageService(services);
      this.questions = services.questions = new QuestionService(services);
      this.reads = new ReadService(services);
      this.storage.transaction(() => this.bootstrap());
      services.readState = new ReadState(this.db);
      services.sendRequests = new SendRequests(this.db);
      // The coordination stores take the same registry, each typed down to its slice (services/ports.ts).
      this.tasks = services.tasks = new TaskStore(services);
      this.workerOrchestration = services.workerOrchestration = new WorkerOrchestration(services);
      this.jobs = services.jobs = new JobStore(services);
      this.taskViews = services.taskViews = new TaskViews(services);
      this.templateStats = services.templateStats = new TemplateStatistics(services);
      this.archives = services.archives = new ChannelArchiveStore(services);
      this.timeline = services.timeline = new TimelineStore(services);
      this.pullRequests = services.pullRequests = new PullRequestService(services);
      this.inbox = services.inbox = new InboxDeliveryStore(this.db);
      services.inboxReader = new InboxReader(this.db, this.inbox, this.notifications, options.routineBatchMs ?? ROUTINE_BATCH_MS);
      this.management = services.management = new AgentManagement(services);
      this.jobStatus = services.jobStatus = new JobStatusService(services);
      this.needsYou = services.needsYou = new NeedsYouService(services);
      this.supervision = services.supervision = new SupervisionStatistics(services);
      if (options.settleLostLaunches) this.settledLaunches = this.launcherQueue.settleLost();
      this.uiUsage = services.uiUsage = new UiUsageStore(services);
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the initialization failure */ }
      throw error;
    }
    removeLegacyIdentityDirs(this.home);
  }

  private bootstrap() {
    this.identity.ensureHuman();
    // The test runner sets this so fixtures that join "acme" keep a project.
    // A normal hive starts empty; Human creates the first project.
    const fixture = process.env.HIVEMIND_FIXTURE_PROJECT;
    if (fixture && this.projects.listProjects().length === 0) {
      this.projects.createProject(this.identity.getAgent("human"), { name: fixture, slug: fixture });
    }
    const home = this.projects.listProjects()[0];
    if (home) this.channels.ensureBuiltinChannels(home);
    this.channels.addHumanToAllChannels();
  }

  /** Closes the database. Stop the runtimes that use it (HTTP, walCheckpoints) first. */
  close() {
    this.db.close();
  }
}
