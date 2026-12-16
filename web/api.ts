import type { CliConversation } from "../src/shared/cli-conversations.ts";
import type { RecordedLaunchesView, RecordedSettings, TemplateLaunchSettings } from "../src/shared/recorded-launch.ts";
import type { WorkerTemplate, WorkerTemplateSpec } from "../src/shared/worker-templates.ts";
import type { TemplateStatsView, TemplateStatsWindow } from "../src/shared/template-stats.ts";
import type { AuthorizationRule, AuthorizationRules, RereadRequest, RereadResult, RuleHolder } from "../src/shared/authorization.ts";
import type { AccountDriver, AccountPolicies, AccountPolicy, AccountSpec, AccountUsage, AgentAccount } from "../src/shared/accounts.ts";
import type { AccountSelection } from "../src/shared/account-selection.ts";
import type { Agent, AgentTrafficView, AttachmentMeta, Channel, Message, Project, SearchHit, InboxStatus } from "../src/shared/types.ts";
import type { ActivityPage, ActivityReason, MentionPage, ReadSnapshot } from "../src/shared/read-state.ts";
import type { OpenQuestionsPage, QuestionChoice } from "../src/shared/questions.ts";
import type { NeedsYouSettings, NeedsYouSettingsInput, NeedsYouSummary, NeedsYouView } from "../src/shared/needs-you.ts";
import type { SupervisionView, WakeUpOutcome } from "../src/shared/supervision.ts";
import type { JobSeenInput, JobStatus } from "../src/shared/job-status.ts";
import { resolveUploadMime } from "../src/shared/mime.ts";
import type { LaunchContext } from "../src/shared/launch-prompt.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import type { LaunchPermissionsView, PermissionProfile } from "../src/shared/permission-profiles.ts";
import { humanSession, connectHumanWs } from "./human-session.ts";
import type { AgentWork, ChannelTaskPage, TaskSnapshot } from '../src/shared/tasks.ts';
import type { TaskControlInput } from '../src/shared/task-control.ts';
import type { TaskOverview, TaskViewsPage } from '../src/shared/task-views.ts';
import type { JobView } from '../src/shared/jobs.ts';
import type { TimelineExport, TimelineView } from '../src/shared/timeline.ts';
import type { AgentOverview, AgentRemoveImpact, AgentLifecycleEvent } from '../src/shared/agent-management.ts';
import type { UiUsagePolicy } from '../src/shared/ui-usage.ts';
import { countCalls } from "./ui-usage.ts";

export class ApiError extends Error {
  /** `body` is the parsed error response, for errors that carry more than a message (e.g. a thread's real channel). */
  constructor(readonly status: number, message: string, readonly body?: Record<string, unknown>) { super(message); }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await humanSession.request(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`, data);
  return data as T;
}

export type Snapshot = ReadSnapshot & {
  you: Agent;
  projects: Project[];
  agents: Agent[];
  channels: Channel[];
  /** Archived channels leave the sidebar; all channels remain addressable, including archived ones. */
  archivedChannelIds?: string[];
  /** Human policy: archive a task-bound worker's channel once its task finishes. */
  autoArchiveTaskChannels?: boolean;
  queued: Record<string, number>;
  inbox?: Record<string, InboxStatus>;
  /** Complete current work per agent. Optional while old fixtures and servers are upgraded. */
  agentWork?: Record<string, AgentWork>;
  /** Bytes the agent API returned per brain/worker since the server started. */
  agentTraffic?: Record<string, AgentTrafficView>;
  /** How much waits for Human in Needs you; `needs-you` events keep it current. */
  needsYou?: NeedsYouSummary;
  /** Human's setting for the local UI usage counter (docs/ui-usage.md); `ui-usage` events keep it current. */
  uiUsage?: UiUsagePolicy;
};

/** Roster status lines. */
export type NavStatus = {
  /** Open work per agent id; agents without any are omitted. */
  agentWork: Record<string, AgentWork>;
};

export type UnreadTarget = { channelId: string; threadId: string | null; seq: number };

export type ChannelPayload = {
  /** Client-only identity of the jump that installed this page. Never an HTTP receipt. */
  unreadTarget?: UnreadTarget;
  /** Server sequence fence, including replies omitted from this page. */
  snapshotSeq?: number;
  /** Client-only per-root live reply deduplication, pruned with visible roots. */
  replySeqs?: Record<string, number>;
  /** Client-only reading window. Live arrivals must not evict selected/older text. */
  historyThrough?: number;
  deferredLive?: boolean;
  /** Oldest unread root when the channel was opened (or marked unread): where "New messages" starts. */
  firstUnreadSeq?: number | null;
  /** Roots on this page whose task thread is settled (task and job ended): drawn muted. */
  settledThreadIds?: string[];
  task?: TaskSnapshot;
  channel: Channel;
  threadId: string | null;
  messages: Message[];
  hasOlder?: boolean;
  hasNewer?: boolean;
  cursors?: { before?: number; after?: number };
  replyCounts: Record<string, number>;
};

/** The account catalog: every account in list order, and each driver's policy. */
export type AccountsView = { accounts: AgentAccount[]; policies: AccountPolicies };
/** What GET /api/ui/accounts answers: the catalog and each account's latest usage (no entry before the account's first read). */
export type AccountsWithUsage = AccountsView & { usage: AccountUsage[] };

export const api = {
  taskTimeline: (id: string, signal?: AbortSignal) =>
    req<{ timeline: TimelineView }>(`/api/ui/tasks/${encodeURIComponent(id)}/timeline`, { signal }),
  exportTaskTimeline: (id: string, signal?: AbortSignal) =>
    req<{ fixture: TimelineExport }>(`/api/ui/tasks/${encodeURIComponent(id)}/timeline/export`, { signal }),
  /** A channel's newest tasks: a DM header counts the open ones. */
  channelTasks: (channel: string, signal?: AbortSignal) =>
    req<ChannelTaskPage>(`/api/ui/channels/${encodeURIComponent(channel)}/tasks`, { signal }),
  /** The Tasks view: every project's tasks, or one project's, optionally of one channel only. */
  tasks: (project: string | null, cursor?: string | null, channel?: string | null, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (project) query.set('project', project);
    if (channel) query.set('channel', channel);
    if (cursor) query.set('cursor', cursor);
    return req<TaskViewsPage>(`/api/ui/tasks${query.size ? `?${query}` : ''}`, { signal });
  },
  task: (id: string, signal?: AbortSignal) => req<{ item: TaskOverview }>(`/api/ui/tasks/${encodeURIComponent(id)}`, { signal }),
  controlTask: (id: string, body: TaskControlInput) =>
    req<{ task: TaskSnapshot }>(`/api/ui/tasks/${encodeURIComponent(id)}/control`, { method: 'POST', body: JSON.stringify(body) }),
  setAutoArchiveTaskChannels: (enabled: boolean) =>
    req<{ enabled: boolean; archived: number }>('/api/ui/settings/auto-archive-task-channels', { method: enabled ? 'POST' : 'DELETE' }),
  /** Turns the local UI usage counter on or off (docs/ui-usage.md). */
  setUiUsage: (enabled: boolean) =>
    req<UiUsagePolicy>('/api/ui/settings/ui-usage', { method: enabled ? 'POST' : 'DELETE' }),
  setChannelArchived: (channel: string, archived: boolean) =>
    req<{ archived: boolean }>(`/api/ui/channels/${encodeURIComponent(channel)}/archive`, { method: archived ? 'POST' : 'DELETE' }),
  /** With `host`, the context of a launch on that remote host (docs/remote-hosts.md#launch): its MCP is the host's. */
  launchContext: (project: string, host?: string | null) =>
    req<LaunchContext>(`/api/ui/launch-context?project=${encodeURIComponent(project)}${host ? `&host=${encodeURIComponent(host)}` : ""}`),
  /**
   * Each task-bound worker's profile as it is now: Launch agent reads it right before a launch, since that worker resumes
   * with its session's profile (docs/worker-templates.md#launch-agent).
   */
  launchPermissions: () => req<LaunchPermissionsView>("/api/ui/launch-permissions"),
  /** The remote hosts Hivemind Server reported (docs/remote-hosts.md#hosts); empty with none. */
  hosts: () => req<{ hosts: HostCatalogEntry[] }>("/api/ui/hosts"),
  /**
   * The project's authorization rules (docs/authorization-rules.md): revision 0 and none before the first save. `holders`
   * are its running agents whose orders hold older rules.
   */
  authorizationRules: (project: string) =>
    req<{ rules: AuthorizationRules; holders?: RuleHolder[] }>(`/api/ui/projects/${encodeURIComponent(project)}/authorization-rules`),
  /** Replaces the whole list; 409 when it changed since `expectedRevision`. */
  updateAuthorizationRules: (project: string, body: { expectedRevision: number; rules: AuthorizationRule[] }) =>
    req<{ rules: AuthorizationRules; holders?: RuleHolder[] }>(`/api/ui/projects/${encodeURIComponent(project)}/authorization-rules`,
      { method: "PUT", body: JSON.stringify(body) }),
  /**
   * Asks the agents Human was shown, at the revision Human was shown, to reread their orders: in the project's #general,
   * one message per 32 of them. A retry with the same `requestId` sends nothing again.
   */
  askToRereadRules: (project: string, body: RereadRequest) =>
    req<RereadResult>(`/api/ui/projects/${encodeURIComponent(project)}/authorization-rules/reread`,
      { method: "POST", body: JSON.stringify(body) }),
  workerTemplates: (project: string) =>
    req<{ templates: WorkerTemplate[] }>(`/api/ui/projects/${encodeURIComponent(project)}/worker-templates`),
  /** Statistics per template over a window (docs/worker-templates.md#statistics). */
  workerTemplateStats: (project: string, window: TemplateStatsWindow) =>
    req<TemplateStatsView>(`/api/ui/projects/${encodeURIComponent(project)}/worker-templates/stats?window=${encodeURIComponent(window)}`),
  createWorkerTemplate: (project: string, body: { slug: string; spec: WorkerTemplateSpec }) =>
    req<WorkerTemplate>(`/api/ui/projects/${encodeURIComponent(project)}/worker-templates`, { method: "POST", body: JSON.stringify(body) }),
  updateWorkerTemplate: (id: string, body: { expectedRevision: number; slug?: string; spec: WorkerTemplateSpec }) =>
    req<WorkerTemplate>(`/api/ui/worker-templates/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  /**
   * A reserved worker and its single-use launch ticket (docs/identity-lifecycle.md#reserved-workers). `revision` is the
   * one the launch was built from: the server refuses (409) when the template changed since.
   */
  reserveWorker: (id: string, label: string | null, revision: number) =>
    req<{ agent: Agent; ticket: string }>(`/api/ui/worker-templates/${encodeURIComponent(id)}/reserve`,
      { method: "POST", body: JSON.stringify({ label, revision }) }),
  deleteWorkerTemplate: (id: string, revision: number) =>
    req<{ ok: true }>(`/api/ui/worker-templates/${encodeURIComponent(id)}?revision=${revision}`, { method: "DELETE" }),
  accounts: () => req<AccountsWithUsage>("/api/ui/accounts"),
  createAccount: (body: AccountSpec) => req<AgentAccount>("/api/ui/accounts", { method: "POST", body: JSON.stringify(body) }),
  updateAccount: (id: string, body: { expectedRevision: number; label?: string; homePath?: string; shadowPath?: string; command?: string }) =>
    req<AgentAccount>(`/api/ui/accounts/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteAccount: (id: string, revision: number) =>
    req<{ ok: true }>(`/api/ui/accounts/${encodeURIComponent(id)}?revision=${revision}`, { method: "DELETE" }),
  /** `ids` is the driver's whole list in its new order. */
  reorderAccounts: (driver: AccountDriver, ids: string[]) =>
    req<AccountsView>("/api/ui/accounts/order", { method: "PUT", body: JSON.stringify({ driver, ids }) }),
  setAccountPolicy: (driver: AccountDriver, policy: AccountPolicy) =>
    req<AccountsView>("/api/ui/accounts/policy", { method: "PUT", body: JSON.stringify({ driver, policy }) }),
  /** The account a launch uses: the pin, else the driver's policy. `record` counts it as used (docs/accounts.md). */
  resolveAccount: (body: { driver: AccountDriver; accountId?: string | null; record?: boolean }) =>
    req<{ selection: AccountSelection }>("/api/ui/accounts/resolve", { method: "POST", body: JSON.stringify(body) }),
  snapshot: (signal?: AbortSignal) => req<Snapshot>("/api/ui/snapshot", { signal }),
  /** Each employee's last conversation on this Mac; `since` (Unix ms) looks further back than the last week. */
  agentConversations: (since?: number) => req<{ conversations: Record<string, CliConversation> }>(
    `/api/ui/agents/conversations${since === undefined ? "" : `?since=${Math.max(0, Math.floor(since))}`}`),
  /** What each worker started from a template last ran, and its template now (docs/worker-templates.md#resuming-a-template-worker). */
  recordedLaunches: () => req<RecordedLaunchesView>("/api/ui/agents/recorded-launches"),
  /** Records what a resume from the apps started a template worker with, once its session was created. */
  recordResumedLaunch: (agentId: string, settings: TemplateLaunchSettings) =>
    req<{ recorded: RecordedSettings | null }>(`/api/ui/agents/${encodeURIComponent(agentId)}/resumed-launch`,
      { method: "POST", body: JSON.stringify(settings) }),
  readState: (signal?: AbortSignal) => req<ReadSnapshot>("/api/ui/read-state", { signal }),
  navStatus: (signal?: AbortSignal) => req<NavStatus>("/api/ui/nav-status", { signal }),
  markMessagesSeen: (channelId: string, threadId: string | null, messageSeqs: number[], signal?: AbortSignal) =>
    req<ReadSnapshot>("/api/ui/read", {
      method: "POST", body: JSON.stringify({ channelId, threadId, messageSeqs }), signal,
    }),
  /** Also answers where the channel's "New messages" divider now starts (`firstUnreadSeq`). */
  markUnread: (channelId: string, fromSeq: number) =>
    req<ReadSnapshot & { firstUnreadSeq?: number | null }>("/api/ui/unread", { method: "POST", body: JSON.stringify({ channelId, fromSeq }) }),
  /** Which of these roots are settled task threads (task and job ended), drawn muted. */
  settledThreads: (rootIds: string[], signal?: AbortSignal) =>
    req<{ settledThreadIds: string[] }>("/api/ui/settled-threads", { method: "POST", body: JSON.stringify({ rootIds }), signal }),
  /** Mutes a channel for Human (no bold, no dot, only its For you number); answers with the read state. */
  setChannelMuted: (channel: string, muted: boolean) =>
    req<ReadSnapshot & { muted: boolean }>(`/api/ui/channels/${encodeURIComponent(channel)}/mute`, { method: muted ? "POST" : "DELETE" }),
  /** `limit`: entries per page (the server's default 30, at most 200). */
  activity: (view: { project: string; unreadOnly: boolean; reasons: readonly ActivityReason[]; beforeSeq?: number; limit?: number },
    signal?: AbortSignal) => {
    const q = new URLSearchParams({ project: view.project, unread: view.unreadOnly ? "1" : "0" });
    if (view.reasons.length) q.set("reason", view.reasons.join(","));
    if (view.beforeSeq) q.set("beforeSeq", String(view.beforeSeq));
    if (view.limit) q.set("limit", String(view.limit));
    return req<ActivityPage>(`/api/ui/activity?${q}`, { signal });
  },
  markMentionsSeen: (project?: string) =>
    req<MentionPage & { unread: Record<string, number>; readState: ReadSnapshot }>("/api/ui/mentions/seen", {
      method: "POST",
      body: JSON.stringify({ project }),
    }),
  createProject: (name: string, slug?: string, worktree?: string) =>
    req<{ project: Project }>("/api/ui/projects", {
      method: "POST",
      body: JSON.stringify({ name, slug, worktree }),
    }),
  /** `expectedMaxPermissionProfile`: the maximum the change was made against; another value now is refused (409). */
  updateProject: (slug: string, patch: { name?: string; worktree?: string | null; maxPermissionProfile?: PermissionProfile;
    expectedMaxPermissionProfile?: PermissionProfile }) =>
    req<{ project: Project }>(`/api/ui/projects/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteProject: (slug: string) =>
    req<{ ok: true }>(`/api/ui/projects/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  removeAgent: (name: string) =>
    req<{ ok: true; name: string }>(`/api/ui/agents/${encodeURIComponent(name)}`, { method: "DELETE" }),
  agentOverview: (id: string, signal?: AbortSignal) =>
    req<AgentOverview>(`/api/ui/agents/${encodeURIComponent(id)}/overview`, { signal }),
  editAgentIdentity: (id: string, body: { expectedRevision: number; focus?: string | null;
    seniority?: 'junior' | 'mid' | 'senior' }) =>
    req<{ agent: Agent; identityRevision: number }>(`/api/ui/agents/${encodeURIComponent(id)}/identity`,
      { method: 'PATCH', body: JSON.stringify(body) }),
  agentRemoveImpact: (id: string) => req<AgentRemoveImpact>(
    `/api/ui/agents/${encodeURIComponent(id)}/remove-impact`),
  removeAgentWithImpact: (id: string, impactToken: string) =>
    req<{ agent: Agent }>(`/api/ui/agents/${encodeURIComponent(id)}/remove`,
      { method: 'POST', body: JSON.stringify({ impactToken }) }),
  agentLifecycle: (id: string, before?: number) => req<{ items: AgentLifecycleEvent[]; hasMore: boolean; nextBefore: number | null }>(
    `/api/ui/agents/${encodeURIComponent(id)}/lifecycle${before === undefined ? '' : `?before=${before}`}`),
  agentRuntimeEvent: (id: string, kind: 'stop_requested' | 'stop_observed', session: string) =>
    req<{ event: AgentLifecycleEvent }>(`/api/ui/agents/${encodeURIComponent(id)}/runtime-event`,
      { method: 'POST', body: JSON.stringify({ kind, session }) }),
  search: (q: string, project: string, beforeSeq?: number, limit?: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ q, project });
    if (beforeSeq) params.set("beforeSeq", String(beforeSeq));
    if (limit) params.set("limit", String(limit));
    return req<{ hits: SearchHit[]; hasMore: boolean }>(`/api/ui/search?${params}`, { signal });
  },
  /** With `forYou`, the newest unread For you message: what the number beside a channel counts. */
  lastUnread: (id: string, signal?: AbortSignal, forYou = false) =>
    req<{ target: UnreadTarget | null }>(
      `/api/ui/channels/${encodeURIComponent(id)}/last-unread${forYou ? "?forYou=1" : ""}`, { signal }),
  messages: (id: string, threadId?: string | null, beforeSeq?: number, signal?: AbortSignal, afterSeq?: number) => {
    const q = new URLSearchParams();
    if (threadId) q.set("threadId", threadId);
    if (afterSeq !== undefined) q.set("afterSeq", String(afterSeq));
    if (beforeSeq) q.set("beforeSeq", String(beforeSeq));
    const suffix = q.toString() ? `?${q}` : "";
    return req<ChannelPayload>(`/api/ui/channels/${encodeURIComponent(id)}/messages${suffix}`, { signal });
  },
  /** Returns once the message is committed. `recipients` addresses it to those agents by name (their inbox wakes them). */
  send: (id: string, body: string, threadId?: string | null, attachmentIds?: string[], requestId?: string, recipients?: string[]) =>
    req<{ message: Message }>(`/api/ui/channels/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify({ body, threadId: threadId ?? null, attachmentIds, requestId, ...(recipients?.length ? { recipients } : {}) }),
    }),
  upload: async (file: File): Promise<AttachmentMeta> => {
    const res = await humanSession.request("/api/ui/files", {
      method: "POST",
      headers: {
        "x-file-name": file.name || "paste.png",
        "x-file-mime": resolveUploadMime(file.type, file.name || "paste.png"),
      },
      body: file,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.file as AttachmentMeta;
  },
  /**
   * The question sets that wait for Human's answer, oldest first (docs/questions.md); with `project`, that project's.
   * With `hasMore`, the next page starts after the last item's `seq` (`afterSeq`).
   */
  openQuestions: (options: { project?: string; afterSeq?: number } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (options.project) query.set("project", options.project);
    if (options.afterSeq !== undefined) query.set("afterSeq", String(options.afterSeq));
    const search = query.toString();
    return req<OpenQuestionsPage>(`/api/ui/questions${search ? `?${search}` : ""}`, { signal });
  },
  /**
   * Answers a question set, once: one choice per question, in order, the ids of Human's uploaded files, which the
   * answer's reply takes in that order, and the channel the card showed the set in. Returns the set's message and the
   * reply that carries the answer. A refusal because the set was answered, closed or moved meanwhile (409) carries the
   * set's message as it stands, in the error's `body.message`.
   */
  answerQuestions: (id: string, answers: QuestionChoice[], options: { attachmentIds?: string[]; channelId?: string } = {}) =>
    req<{ message: Message; answer: Message }>(`/api/ui/questions/${encodeURIComponent(id)}/answer`, {
      method: "POST",
      body: JSON.stringify({ answers, ...(options.attachmentIds?.length ? { attachmentIds: options.attachmentIds } : {}),
        ...(options.channelId ? { channelId: options.channelId } : {}) }),
    }),
  /** What waits for Human, per project, with what runs there (docs/needs-you.md). */
  needsYou: (signal?: AbortSignal) => req<NeedsYouView>("/api/ui/needs-you", { signal }),
  setNeedsYouSettings: (settings: NeedsYouSettingsInput) =>
    req<{ settings: NeedsYouSettings }>("/api/ui/needs-you/settings", { method: "PUT", body: JSON.stringify(settings) }),
  /** Records what one click of Wake up, made `at`, came to, for supervision statistics (docs/supervision.md). */
  recordWakeUp: (itemId: string, outcome: WakeUpOutcome, at: number) =>
    req<{ ok: true }>("/api/ui/needs-you/wake-ups", { method: "POST", body: JSON.stringify({ itemId, outcome, at }) }),
  /** Whether supervision is getting lighter, per project and overall, for 7, 30 and 90 days (docs/supervision.md). */
  supervision: (signal?: AbortSignal) => req<SupervisionView>("/api/ui/supervision", { signal }),
  /** One brain's open jobs with their tasks' status, for the top of its DM (docs/needs-you.md#jobs). */
  brainJobs: (brainId: string, signal?: AbortSignal) =>
    req<{ jobs: JobStatus[] }>(`/api/ui/jobs/status?brain=${encodeURIComponent(brainId)}`, { signal }),
  /** Human was shown these jobs, each up to `seq`: their seen markers move there. */
  markJobsSeen: (jobs: JobSeenInput["jobs"]) =>
    req<{ ok: true }>("/api/ui/jobs/seen", { method: "POST", body: JSON.stringify({ jobs }) }),
  /** Closes a settled job at its current revision: its brain can add no task to it any more (docs/task-orchestration.md). */
  closeJob: (id: string, expectedRevision: number) =>
    req<{ job: JobView }>(`/api/ui/jobs/${encodeURIComponent(id)}/close`, { method: "POST", body: JSON.stringify({ expectedRevision }) }),
  /** Human saw a finished job's finish: it leaves Needs you (docs/needs-you.md#finished-jobs). */
  seeJob: (id: string, finishedRevision: number) =>
    req<{ job: JobView }>(`/api/ui/jobs/${encodeURIComponent(id)}/seen`, { method: "POST", body: JSON.stringify({ finishedRevision }) }),
  fileUrl: (id: string) => `/api/ui/files/${encodeURIComponent(id)}`,
  /** The first `maxBytes` of a text attachment, read with a byte range; `truncated` when the file is longer. */
  fileText: async (id: string, maxBytes: number, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> => {
    const res = await humanSession.request(`/api/ui/files/${encodeURIComponent(id)}`, { headers: { range: `bytes=0-${maxBytes - 1}` }, signal });
    if (!res.ok) {
      const data = await res.json().catch(() => ({})) as { error?: string };
      throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    }
    const total = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? 0);
    return { text: await res.text(), truncated: res.status === 206 && total > maxBytes };
  },
  openDm: (name: string) =>
    req<{ channel: Channel }>("/api/ui/dms", { method: "POST", body: JSON.stringify({ name }) }),
  invite: (channelId: string, names: string[]) =>
    req<{ channel: Channel }>(`/api/ui/channels/${encodeURIComponent(channelId)}/invite`, {
      method: "POST",
      body: JSON.stringify({ names }),
    }),
};

/**
 * The primary actions the local UI usage counter counts (docs/ui-usage.md), by the API call Human's action makes: one
 * count per call. Calls the UI makes by itself (loads, read marks, refreshes, a launch's account) are not listed.
 */
countCalls(api, {
  send: (_channel, _body, threadId) => threadId ? "action.thread.reply" : "action.message.send",
  upload: () => "action.message.attach-file",
  markUnread: () => "action.message.mark-unread",
  answerQuestions: () => "action.question.answer",
  markMentionsSeen: () => "action.for-you.mark-all-read",
  openDm: () => "action.dm.open",
  invite: () => "action.channel.invite",
  setChannelArchived: (_channel, archived) => archived ? "action.channel.archive" : "action.channel.unarchive",
  controlTask: (_id, { action }) => action.type === "pause" ? `action.task.pause.${action.mode}` : `action.task.${action.type}`,
  exportTaskTimeline: () => "action.task-timeline.export",
  reserveWorker: () => "action.agent.launch.template",
  editAgentIdentity: () => "action.agent.edit-identity",
  removeAgentWithImpact: () => "action.agent.remove",
  createProject: () => "action.project.create",
  updateProject: () => "action.project.update",
  deleteProject: () => "action.project.delete",
  createWorkerTemplate: () => "action.worker-template.create",
  updateWorkerTemplate: () => "action.worker-template.update",
  deleteWorkerTemplate: () => "action.worker-template.delete",
  createAccount: () => "action.account.create",
  updateAccount: () => "action.account.update",
  deleteAccount: () => "action.account.remove",
  reorderAccounts: () => "action.account.reorder",
  setAccountPolicy: () => "action.account.policy",
  updateAuthorizationRules: () => "action.authorization-rules.save",
  setNeedsYouSettings: () => "action.needs-you.settings",
  setAutoArchiveTaskChannels: enabled => enabled ? "action.settings.auto-archive.on" : "action.settings.auto-archive.off",
});

export function connectWs(
  onEvent: (ev: { type: string; payload: unknown }) => void,
  onLive?: (ok: boolean) => void,
): () => void {
  return connectHumanWs(humanSession, onEvent, onLive);
}
