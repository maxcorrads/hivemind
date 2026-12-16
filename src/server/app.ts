import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context, type ErrorHandler } from "hono";
import { requestJson, validateRequest } from "./api-input.ts";
import { integerArgument, uploadLength } from "../shared/api-contract.ts";
import { DEFAULT_WAIT_MS, HiveError, type Agent } from "../shared/types.ts";
import { canonicalMime, isInlineMime, resolveUploadMime } from "../shared/mime.ts";
import { standingOrders } from "../shared/standing-orders.ts";
import type { RuleHolder } from "../shared/authorization.ts";
import { Hive, describeAgent } from "./hive.ts";
import { safeFileName } from "./files.ts";
import { parseProjectSlug } from "../shared/project.ts";
import { launchContext } from "./launch-context.ts";
import { assertLocalHumanRequest } from "./ingress.ts";
import { ACTIVITY_REASONS, type ActivityReason } from "../shared/read-state.ts";
import { installInstanceProof } from "./instance-proof.ts";
import { installLauncherChannel } from "./launcher-channel.ts";
import { lastConversations } from "./cli-conversations.ts";
import { sendAgentMessage } from './agent-send.ts';
import { parseByteRange } from "./byte-range.ts";
import { workLabel, type DiagnosticsSnapshot } from "./diagnostics.ts";
import { forOpenPagesNeedsYou, forOpenPagesTask } from "./open-pages.ts";

export type AppHooks = {
  /** Trusted listener origin for launched agents' MCP clients, never proxy/request headers. */
  serverOrigin?: () => string;
  /** Hivemind Server.app's per-start secret (instance-proof.ts); null or absent answers the challenge with 404. */
  instanceSecret?: Buffer | null;
  /** The slow statements and event-loop stalls so far (docs/diagnostics.md); null or absent while diagnostics are off. */
  diagnostics?: () => DiagnosticsSnapshot | null;
};
/**
 * Only the safe preview list (INLINE_MIMES) is served inline under its own type. Any other type, HTML
 * and SVG included, is an opaque sandboxed download, so a browser or WebView saves it and never runs it
 * on the Human UI's origin. `X-File-Mime` carries the sender's type for agents (fetch_file).
 */
function fileDownload(hive: Hive, actor: Agent, id: string, rangeHeader?: string) {
  const { meta } = hive.files.getAttachment(actor, id);
  const { mime, bytes } = meta, inline = isInlineMime(mime);
  const headers: Record<string, string> = {
    "content-type": inline ? canonicalMime(mime) : "application/octet-stream", "accept-ranges": "bytes",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${safeFileName(meta.name)}"`,
    "x-content-type-options": "nosniff", "x-file-mime": mime,
    // Not on inline types: Chromium's PDF viewer does not render a sandboxed document.
    ...(inline ? {} : { "content-security-policy": "sandbox; frame-ancestors 'none'" }),
  };
  // A video plays in Safari and WebKit only when its file answers byte ranges.
  const range = parseByteRange(rangeHeader, bytes);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${bytes}` } });
  }
  const opened = hive.files.openAttachment(actor, id, range ?? undefined);
  return new Response(Readable.toWeb(opened.stream) as ReadableStream, {
    status: range ? 206 : 200,
    headers: range
      ? { ...headers, "content-length": String(range.end - range.start + 1), "content-range": `bytes ${range.start}-${range.end}/${bytes}` }
      : { ...headers, "content-length": String(bytes) },
  });
}
/** Thread roots a message page shows: its messages and the open thread; aggregates are scoped to them. */
function windowRoots(messages: readonly { id: string }[], threadId: string | null): string[] {
  return threadId ? [threadId, ...messages.map(message => message.id)] : messages.map(message => message.id);
}

export function createApp(hive: Hive, hooks: AppHooks = {}) {
  return createApps(hive, hooks).app;
}

/**
 * The Human listener's app and the agent listener's (docs/remote-hosts.md#agent-listener).
 * Both mount the same agent routes on the same Hive; the agent app has nothing else to route to.
 */
export function createApps(hive: Hive, hooks: AppHooks = {}) {
  // HTTP hosting supplies its actual bound address. Request-only apps retain their own origin.
  const serverOrigin = (requestUrl: string) => hooks.serverOrigin ? hooks.serverOrigin() : requestUrl;
  const onError: ErrorHandler = (err, c) => {
    if (err instanceof HiveError) {
      if (err.status === 429) c.header("Retry-After", "1");
      return c.json({ error: err.message }, err.status as 400);
    }
    console.error("Unexpected Hivemind request failure");
    return c.json({ error: "Internal server error" }, 500);
  };
  const health = (c: Context) => c.json({ ok: true, name: "hivemind" });
  const app = new Hono();
  app.onError(onError);
  // First: what a stall or a slow statement names as running is the request's route.
  app.use("*", workLabel);
  app.get("/api/health", health);
  installInstanceProof(app, hooks.instanceSecret ?? null);
  installLauncherChannel(app, hive, hooks.instanceSecret ?? null);
  /** The channel and root of a thread id (a message or task id); null when the id is unknown. */
  const threadOwner = (id: string): { channelId: string; threadId: string } | null => {
    const ref = hive.messageQueries.messageRef(id);
    if (ref) return { channelId: ref.channelId, threadId: ref.threadId ?? ref.id };
    const human = hive.identity.getAgent('human');
    if (hive.tasks.has(id)) return { channelId: hive.tasks.get(human, id).channelId, threadId: id };
    return null;
  };
  const ui = new Hono();
  ui.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    assertLocalHumanRequest(c.req.raw);
    await validateRequest(c.req.raw);
    await next();
  });
  ui.get("/launch-context", c => {
    const slug = c.req.query("project");
    // A launch on a remote host (docs/remote-hosts.md#launch) gets that host's MCP; the host must be in the catalog.
    const host = c.req.query("host") || null;
    if (host !== null && !hive.hosts.get(host)) throw new HiveError(404, "Host not found");
    return c.json(launchContext(hive.home, serverOrigin(c.req.url), slug ? hive.projects.getProjectBySlug(slug) : undefined, host));
  });
  // Read-only: the slowest statements and worst event-loop stalls of this period and the last summary (docs/diagnostics.md).
  ui.get("/diagnostics", c => c.json({ diagnostics: hooks.diagnostics?.() ?? null }));
  // The remote hosts Server.app reported (docs/remote-hosts.md#hosts): id, label and online only; empty with no host.
  // Launch agent's permission maxima and task-bound workers' profiles as they are now (docs/worker-templates.md#launch-agent).
  ui.get("/launch-permissions", c => c.json(hive.workerOrchestration.launchPermissions()));
  ui.get("/hosts", c => {
    hive.identity.getAgent("human");
    return c.json({ hosts: hive.hosts.list() });
  });
  const projectRef = (ref: string) => { try { return hive.projects.getProjectBySlug(ref); } catch { return hive.projects.getProject(ref); } };
  ui.get("/snapshot", c => {
    const human = hive.identity.getAgent("human");
    const channels = hive.channels.listChannels(human);
    const queue = hive.delivery.queueSnapshot();
    // The activity keeps its own queue count (past the first scan window); the snapshot's estimate would cut it short.
    const agents = hive.identity.listAgents().map(agent => ({ ...agent, activity: hive.activity.forAgent(agent) }));
    return c.json({ you: human, projects: hive.projects.listProjects(), agents, channels,
      agentTraffic: hive.traffic.snapshot(agents.map(item => item.id)),
      archivedChannelIds: hive.archives.archivedChannelIds(channels), autoArchiveTaskChannels: hive.archives.autoArchiveTaskChannels(),
      ...hive.reads.readSnapshot(human), ...queue, agentWork: hive.tasks.workStatus(), needsYou: hive.needsYou.summary(),
      uiUsage: hive.uiUsage.policy(),
      });
  });
  // Resume same agents: each employee's last CLI conversation, from the transcripts on this Mac (docs/terminal-broker.md).
  ui.get("/agents/conversations", async c => {
    hive.identity.getAgent("human");
    const agents = hive.identity.listAgents().filter(agent => agent.role === "brain" || agent.role === "worker")
      .map(agent => ({ id: agent.id, name: agent.name,
        worktree: agent.projectId ? hive.projects.getProject(agent.projectId).worktree ?? null : null }));
    // Each conversation names the accounts whose folder holds it (docs/accounts.md#resuming-a-conversation).
    const accounts = hive.accounts.list().accounts.map(({ id, driver, homePath, shadowPath }) => ({ id, driver, homePath, shadowPath }));
    // `since` (Unix ms) looks further back than the last week: restart recovery, for sessions that ran long.
    const since = Number(c.req.query("since"));
    return c.json({ conversations: await lastConversations(process.env.HIVEMIND_CLI_HOME || os.homedir(), agents, Date.now(), accounts,
      Number.isSafeInteger(since) && since >= 0 ? since : undefined) });
  });
  // What each worker started from a template last ran, and its template now (docs/worker-templates.md#resuming-a-template-worker).
  ui.get("/agents/recorded-launches", c => {
    hive.identity.getAgent("human");
    return c.json(hive.workerOrchestration.recordedLaunches());
  });
  // What Human's resume from the apps started a template worker with, once its session was created.
  ui.post("/agents/:id/resumed-launch", async c => c.json(hive.workerOrchestration.recordResume(hive.identity.getAgent("human"),
    c.req.param("id"), await requestJson(c.req.raw))));
  // Roster status lines, refreshed on task events.
  ui.get("/nav-status", c => c.json({ agentWork: hive.tasks.workStatus() }));
  ui.get("/read-state", c => c.json(hive.reads.readSnapshot(hive.identity.getAgent("human"))));
  ui.post("/projects", async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ project: hive.projects.createProject(hive.identity.getAgent('human'), { name: String(body.name ?? ''), slug: body.slug, worktree: body.worktree ?? null }) });
  });
  ui.patch("/projects/:slug", async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ project: hive.projects.updateProject(hive.identity.getAgent('human'), c.req.param('slug'), { name: body.name, worktree: body.worktree,
      maxPermissionProfile: body.maxPermissionProfile, expectedMaxPermissionProfile: body.expectedMaxPermissionProfile }) });
  });
  ui.delete("/agents/:name", (c) => {
    const human = hive.identity.getAgent("human");
    const agent = hive.identity.removeAgent(human, decodeURIComponent(c.req.param("name")));
    return c.json({ ok: true, name: agent.name });
  });
  ui.get('/agents/:id/overview', c => c.json(hive.management.overview(hive.identity.getAgent('human'), c.req.param('id'))));
  ui.patch('/agents/:id/identity', async c => c.json(hive.management.editIdentity(hive.identity.getAgent('human'),
    c.req.param('id'), await requestJson(c.req.raw))));
  ui.get('/agents/:id/remove-impact', c => c.json(hive.management.removeImpact(hive.identity.getAgent('human'), c.req.param('id'))));
  ui.post('/agents/:id/remove', async c => c.json({ agent: hive.management.remove(hive.identity.getAgent('human'),
    c.req.param('id'), await requestJson(c.req.raw)) }));
  ui.get('/agents/:id/lifecycle', c => c.json(hive.management.lifecycle(hive.identity.getAgent('human'),
    c.req.param('id'), c.req.query('before') ? Number(c.req.query('before')) : undefined,
    c.req.query('limit') ? Number(c.req.query('limit')) : undefined)));
  ui.post('/agents/:id/runtime-event', async c => c.json({ event: hive.management.runtimeEvent(hive.identity.getAgent('human'),
    c.req.param('id'), await requestJson(c.req.raw)) }));
  ui.get('/tasks', c => {
    const projectId = c.req.query('project') ? projectRef(c.req.query('project')!).id : undefined;
    // The project Tasks view's channel filter: a channel id or name, looked up in the project when one is given.
    const channel = c.req.query('channel');
    return c.json(hive.taskViews.list(hive.identity.getAgent('human'), {
      projectId, channelId: channel ? hive.channels.getChannel(channel, projectId).id : undefined,
      cursor: c.req.query('cursor'), limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    }));
  });
  ui.get('/tasks/:id', c => c.json({ item: hive.taskViews.get(hive.identity.getAgent('human'), c.req.param('id')) }));
  ui.get('/jobs', c => c.json({ jobs: hive.jobs.list(hive.identity.getAgent('human'),
    c.req.query('project') ? projectRef(c.req.query('project')!).id : undefined) }));
  // Each open job's status (docs/needs-you.md#jobs): one brain's for its DM, and Human's seen marker per job.
  ui.get('/jobs/status', c => c.json({ jobs: hive.jobStatus.view(hive.identity.getAgent('human'), c.req.query('brain') || undefined) }));
  ui.post('/jobs/seen', async c => {
    hive.needsYou.markJobsSeen(hive.identity.getAgent('human'), await requestJson(c.req.raw));
    return c.json({ ok: true });
  });
  ui.post('/jobs/:id/close', async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ job: hive.jobs.close(hive.identity.getAgent('human'), c.req.param('id'), body.expectedRevision) });
  });
  // Human saw a finished job: its finish leaves Needs you (docs/needs-you.md#finished-jobs).
  ui.post('/jobs/:id/seen', async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ job: hive.jobs.seen(hive.identity.getAgent('human'), c.req.param('id'), body.finishedRevision) });
  });
  ui.post('/tasks/:id/control', async c => c.json(hive.tasks.control(hive.identity.getAgent('human'),
    c.req.param('id'), await requestJson(c.req.raw))));
  ui.delete("/projects/:slug", c => {
    hive.projects.deleteProject(hive.identity.getAgent('human'), parseProjectSlug(c.req.param('slug')));
    return c.json({ ok: true });
  });
  ui.get("/mentions", c => {
    const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
    const project = c.req.query('project') ? hive.projects.getProjectBySlug(String(c.req.query('project'))).id : undefined;
    return c.json(hive.reads.mentionInbox(hive.identity.getAgent('human'), 30, beforeSeq, project));
  });
  ui.get("/activity", c => {
    const project = c.req.query('project') ? hive.projects.getProjectBySlug(String(c.req.query('project'))).id : undefined;
    const reasons = (c.req.query('reason') ?? '').split(',').filter(Boolean);
    if (reasons.length > ACTIVITY_REASONS.length || reasons.some(reason => !(ACTIVITY_REASONS as readonly string[]).includes(reason)))
      throw new HiveError(400, 'Unknown activity reason');
    return c.json(hive.reads.activity(hive.identity.getAgent('human'), {
      projectId: project, unreadOnly: c.req.query('unread') === '1', reasons: reasons as ActivityReason[],
      beforeSeq: c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    }));
  });
  ui.post("/mentions/seen", async c => {
    const human = hive.identity.getAgent('human'), body = await requestJson(c.req.raw);
    const project = body.project ? hive.projects.getProjectBySlug(String(body.project)).id : undefined;
    hive.reads.markMentionsSeen(human, project);
    const inbox = hive.reads.mentionInbox(human, 30, undefined, project), readState = hive.reads.readSnapshot(human);
    return c.json({ ...inbox, unread: readState.unread, readState });
  });
  ui.get("/search", c => c.json(hive.messageQueries.searchMessages(hive.identity.getAgent('human'), {
    q: String(c.req.query('q') ?? ''), project: c.req.query('project'), channel: c.req.query('channel') || undefined,
    beforeSeq: c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined,
    limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
  })));
  // `forYou=1`: the newest unread For you message, what the number beside a channel counts (docs/unread-navigation.md).
  ui.get("/channels/:id/last-unread", c => c.json({
    target: hive.reads.latestUnread(hive.identity.getAgent('human'), c.req.param('id'), c.req.query('forYou') === '1'),
  }));
  ui.get("/channels/:id/messages", c => {
    const human = hive.identity.getAgent('human'), id = c.req.param('id'), threadId = c.req.query('threadId') || null;
    const after = c.req.query('afterSeq'), before = c.req.query('beforeSeq');
    const ch = hive.channels.getChannel(id);
    // A thread opened under the wrong channel (a stale or hand-edited link) must not show another channel's task:
    // name the owning channel so the UI can redirect there.
    const owner = threadId ? threadOwner(threadId) : null;
    if (owner && owner.channelId !== ch.id) {
      return hive.channels.canSeeChannel(human, hive.channels.getChannel(owner.channelId))
        ? c.json({ error: 'This thread belongs to another channel', channelId: owner.channelId, threadId: owner.threadId }, 409)
        : c.json({ error: 'Thread not found in this channel' }, 404);
    }
    const listed = hive.messageQueries.listMessages(human, id, { threadId, afterSeq: after !== undefined ? Number(after) : undefined,
      beforeSeq: before !== undefined ? Number(before) : undefined, limit: Number(c.req.query('limit') ?? 80) });
    const roots = windowRoots(listed.messages, threadId);
    return c.json({ channel: ch, threadId, messages: listed.messages, hasOlder: listed.hasOlder, hasNewer: listed.hasNewer,
      // Thread status is gone (#472), but a page opened before the upgrade still runs the old web bundle, which spreads
      // `threads` when it reconnects and crashes without it. Drop this empty list in the release after the one that ships #472.
      threads: [],
      cursors: listed.cursors, replyCounts: hive.messageQueries.replyCounts(ch.id, roots), snapshotSeq: hive.messageQueries.latestSeq(ch.id),
      firstUnreadSeq: threadId ? undefined : hive.reads.firstUnreadSeq(human, ch.id),
      settledThreadIds: threadId ? undefined : hive.reads.settledThreads(roots),
      task: threadId && hive.tasks.has(threadId) ? forOpenPagesTask(hive.tasks.view(human, threadId)) : undefined });
  });
  ui.get('/channels/:id/tasks', c => c.json(hive.tasks.listForChannel(hive.identity.getAgent('human'), c.req.param('id'))));
  ui.post('/channels/:id/archive', c => c.json(hive.archives.setArchived(hive.identity.getAgent('human'), c.req.param('id'), true)));
  ui.delete('/channels/:id/archive', c => c.json(hive.archives.setArchived(hive.identity.getAgent('human'), c.req.param('id'), false)));
  // Mute (docs/unread-navigation.md#mute): no bold and no dot for the channel, only its For you number.
  ui.post('/channels/:id/mute', c => c.json(hive.reads.setMuted(hive.identity.getAgent('human'), c.req.param('id'), true)));
  ui.delete('/channels/:id/mute', c => c.json(hive.reads.setMuted(hive.identity.getAgent('human'), c.req.param('id'), false)));
  // Needs you (docs/needs-you.md): what waits for Human, per project, and the threshold for disconnected sessions.
  ui.get('/needs-you', c => c.json(forOpenPagesNeedsYou(hive.needsYou.view(hive.identity.getAgent('human')))));
  ui.put('/needs-you/settings', async c => c.json({ settings: hive.needsYou.setSettings(hive.identity.getAgent('human'),
    await requestJson(c.req.raw)) }));
  // Supervision statistics (docs/supervision.md): what one click of Wake up came to, and the statistics themselves.
  ui.post('/needs-you/wake-ups', async c => c.json(hive.needsYou.recordWakeUp(hive.identity.getAgent('human'),
    await requestJson(c.req.raw)), 201));
  ui.get('/supervision', c => c.json(hive.supervision.view(hive.identity.getAgent('human'))));
  ui.post('/settings/auto-archive-task-channels', c => c.json(hive.workerOrchestration.setAutoArchiveTaskChannels(hive.identity.getAgent('human'), true)));
  ui.delete('/settings/auto-archive-task-channels', c => c.json(hive.workerOrchestration.setAutoArchiveTaskChannels(hive.identity.getAgent('human'), false)));
  // The local UI usage counter (docs/ui-usage.md): the page's batches of event counts, and Human's on/off.
  ui.post('/usage', async c => c.json(hive.uiUsage.record(hive.identity.getAgent('human'), await requestJson(c.req.raw))));
  ui.post('/settings/ui-usage', c => c.json(hive.uiUsage.setEnabled(hive.identity.getAgent('human'), true)));
  ui.delete('/settings/ui-usage', c => c.json(hive.uiUsage.setEnabled(hive.identity.getAgent('human'), false)));
  // Per-project authorization rules (docs/authorization-rules.md): the whole list, fenced by its revision.
  // `holders`: the running agents whose orders hold older rules, so Human can ask them to reread after a change.
  ui.get('/projects/:id/authorization-rules', c => {
    const id = projectRef(c.req.param('id')).id;
    return c.json({ rules: hive.authorization.get(id), holders: hive.authorization.holders(id) });
  });
  ui.put('/projects/:id/authorization-rules', async c => {
    const id = projectRef(c.req.param('id')).id;
    const rules = hive.authorization.update(hive.identity.getAgent('human'), id, await requestJson(c.req.raw));
    // The save is committed: what follows only reports on it, so a failure there never turns it into an error.
    // Needs you names the projects without rules, so a save changes what it lists; its 15-second sweep catches up.
    try { hive.needsYou.refresh(); } catch { console.error("Needs you could not refresh after a rules save"); }
    let holders: RuleHolder[] = [];
    try { holders = hive.authorization.holders(id); } catch { console.error("The running agents that hold older rules could not be listed"); }
    return c.json({ rules, holders });
  });
  // One message per 32 agents, bound to the revision Human saw and to the agents named to Human (docs/authorization-rules.md).
  ui.post('/projects/:id/authorization-rules/reread', async c => c.json(hive.authorization.askToReread(hive.identity.getAgent('human'),
    projectRef(c.req.param('id')).id, await requestJson(c.req.raw))));
  ui.get('/projects/:id/worker-templates', c => c.json({ templates: hive.workerTemplates.list(projectRef(c.req.param('id')).id) }));
  // Statistics per template over a window (docs/worker-templates.md#statistics), from task history and launch records.
  ui.get('/projects/:id/worker-templates/stats', c => c.json(hive.templateStats.forProject(hive.identity.getAgent('human'),
    projectRef(c.req.param('id')).id, c.req.query('window') ?? '30d')));
  ui.post('/projects/:id/worker-templates', async c => c.json(hive.workerTemplates.create(hive.identity.getAgent('human'),
    projectRef(c.req.param('id')).id, await requestJson(c.req.raw)), 201));
  ui.put('/worker-templates/:id', async c => c.json(hive.workerTemplates.update(hive.identity.getAgent('human'), c.req.param('id'), await requestJson(c.req.raw))));
  // A reserved worker and its single-use launch ticket (docs/identity-lifecycle.md#reserved-workers). The sheet names the
  // revision it built the command from, so the worker records what it runs (docs/worker-templates.md#statistics).
  ui.post('/worker-templates/:id/reserve', async c => {
    c.header('Cache-Control', 'no-store');
    const body = await requestJson(c.req.raw);
    const template = hive.workerTemplates.get(c.req.param('id'));
    if (body.revision !== undefined && body.revision !== template.revision)
      throw new HiveError(409, 'Worker template changed: reload it before launching');
    return c.json(hive.identity.reserve(hive.identity.getAgent('human'), template, body.label ?? null), 201);
  });
  ui.delete('/worker-templates/:id', c => {
    hive.workerTemplates.delete(hive.identity.getAgent('human'), c.req.param('id'), integerArgument(c.req.query('revision') ?? '', 1));
    return c.json({ ok: true });
  });
  // The named account catalog (docs/accounts.md). Order and policy are registered before /accounts/:id, which would match them.
  // Each account's latest usage rides along; an account with no entry has no snapshot yet.
  ui.get('/accounts', c => c.json({ ...hive.accounts.list(), usage: hive.accountUsage.list() }));
  ui.post('/accounts', async c => c.json(hive.accounts.create(hive.identity.getAgent('human'), await requestJson(c.req.raw)), 201));
  ui.put('/accounts/order', async c => {
    const body = await requestJson(c.req.raw);
    return c.json(hive.accounts.reorder(hive.identity.getAgent('human'), body.driver, body.ids));
  });
  ui.put('/accounts/policy', async c => {
    const body = await requestJson(c.req.raw);
    return c.json(hive.accounts.setPolicy(hive.identity.getAgent('human'), body.driver, body.policy));
  });
  ui.post('/accounts/resolve', async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ selection: hive.accounts.resolve(hive.identity.getAgent('human'),
      { driver: body.driver, accountId: body.accountId, record: body.record }, Date.now()) });
  });
  ui.put('/accounts/:id', async c => c.json(hive.accounts.update(hive.identity.getAgent('human'), c.req.param('id'), await requestJson(c.req.raw))));
  ui.delete('/accounts/:id', c => {
    hive.accounts.delete(hive.identity.getAgent('human'), c.req.param('id'), integerArgument(c.req.query('revision') ?? '', 1));
    return c.json({ ok: true });
  });
  ui.post('/channels/:id/messages', async c => {
    const human = hive.identity.getAgent('human'), body = await requestJson(c.req.raw), channel = hive.channels.getChannel(c.req.param('id'));
    const originalBody = String(body.body ?? ''), threadId = body.threadId ?? null;
    const messageInput = { channel: channel.id, body: originalBody, requestId: body.requestId, threadId,
      eventType: body.eventType, causeMessageId: body.causeMessageId, recipients: body.recipients,
      attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds.map(String) : undefined };
    return c.json({ message: hive.messages.postMessage(human, messageInput) });
  });
  ui.post('/files', async c => {
    const human = hive.identity.getAgent('human'), name = c.req.header('x-file-name') || 'paste.png';
    const file = await hive.files.createFile(human, { name, mime: resolveUploadMime(c.req.header('x-file-mime'), name),
      body: c.req.raw.body, signal: c.req.raw.signal, declaredBytes: uploadLength(c.req.header('content-length') ?? null) });
    return c.json({ file });
  });
  ui.get('/files/:id', c => fileDownload(hive, hive.identity.getAgent('human'), c.req.param('id'), c.req.header('range')));
  ui.post('/dms', async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ channel: hive.channels.openDm(hive.identity.getAgent('human'), String(body.name ?? '')) });
  });
  // Question sets that wait for Human's answer (docs/questions.md), oldest first; with `project`, that project's.
  ui.get('/questions', c => c.json(hive.questions.open(hive.identity.getAgent('human'), {
    projectId: c.req.query('project') ? projectRef(c.req.query('project')!).id : undefined,
    limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    afterSeq: c.req.query('afterSeq') ? Number(c.req.query('afterSeq')) : undefined,
  })));
  ui.post('/questions/:id/answer', async c => {
    const human = hive.identity.getAgent('human'), id = c.req.param('id'), body = await requestJson(c.req.raw);
    try {
      return c.json(hive.questions.answer(human, id, body));
    } catch (error) {
      // Answered elsewhere, or closed: the refusal carries the set as it stands now, so the card shows it at once.
      const message = error instanceof HiveError && error.status === 409 ? hive.messageQueries.loadMessagesByIds([id], human.id)[0] : undefined;
      if (message?.questionSet) return c.json({ error: (error as HiveError).message, message }, 409);
      throw error;
    }
  });
  ui.post('/channels/:id/invite', async c => {
    const body = await requestJson(c.req.raw);
    const names = Array.isArray(body.names) ? body.names.map(String) : [String(body.name ?? '')];
    return c.json({ channel: hive.channels.invite(hive.identity.getAgent('human'), c.req.param('id'), names.filter(Boolean)) });
  });
  ui.post('/read', async c => {
    const human = hive.identity.getAgent('human'), body = await requestJson(c.req.raw);
    if (body.messageSeqs !== undefined) hive.reads.markMessagesRead(human, String(body.channelId), body.messageSeqs, body.threadId ?? null);
    else {
      const seq = Number(body.seq);
      if (!Number.isSafeInteger(seq) || seq < 1) throw new HiveError(400, 'Invalid read-through sequence');
      const channel = hive.channels.getChannel(String(body.channelId));
      if (seq > hive.messageQueries.latestSeq(channel.id)) throw new HiveError(400, 'Read-through sequence is beyond the channel history');
      hive.reads.markRead(human, channel.id, seq);
    }
    return c.json({ ok: true, ...hive.reads.readSnapshot(human) });
  });
  ui.post('/unread', async c => {
    const human = hive.identity.getAgent('human'), body = await requestJson(c.req.raw);
    hive.reads.markUnreadFrom(human, String(body.channelId), body.fromSeq);
    // Where "New messages" now starts: a root that does not count (a settled task's) is passed over.
    return c.json({ ok: true, ...hive.reads.readSnapshot(human), firstUnreadSeq: hive.reads.firstUnreadSeq(human, String(body.channelId)) });
  });
  // Which of the roots a channel shows are settled task threads, again after a task or job changed (drawn muted).
  ui.post('/settled-threads', async c => {
    hive.identity.getAgent('human');
    const body = await requestJson(c.req.raw);
    return c.json({ settledThreadIds: hive.reads.settledThreads(body.rootIds as string[]) });
  });
  ui.get('/tasks/:id/timeline', c => c.json({ timeline: hive.timeline.traceForTask(hive.identity.getAgent('human'), c.req.param('id')) }));
  ui.get('/tasks/:id/timeline/export', c => c.json({ fixture: hive.timeline.exportTask(hive.identity.getAgent('human'), c.req.param('id')) }));

  const agent = new Hono();
  const jsonBytes = async (res: Response) =>
    res.headers.get('content-type')?.startsWith('application/json') ? (await res.clone().arrayBuffer()).byteLength : null;
  agent.use('*', async (c, next) => {
    if (c.req.path === '/api/agent/join' && c.req.method === 'POST') {
      await validateRequest(c.req.raw);
      await next();
      const bytes = await jsonBytes(c.res);
      if (bytes !== null && c.res.ok) {
        const id = ((await c.res.clone().json()) as { agent?: { id?: unknown } }).agent?.id;
        if (typeof id === 'string') hive.traffic.record(id, c.req.routePath, bytes);
      }
      return;
    }
    const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!token) throw new HiveError(401, 'Missing token. Join first.');
    let me = hive.identity.agentByToken(token);
    if (me.role !== 'brain' && me.role !== 'worker') throw new HiveError(403, 'Only brains and workers use the agent API');
    if (me.role !== 'brain' && c.req.method === 'POST' && c.req.path.endsWith('/invite')) throw new HiveError(403, 'This mutation requires a brain');
    await validateRequest(c.req.raw);
    me = hive.identity.agentByToken(token);
    hive.identity.touch(me.id, true); c.set('me', me); c.set('token', token);
    await next();
    const bytes = await jsonBytes(c.res);
    if (bytes !== null) hive.traffic.record(me.id, c.req.routePath, bytes);
    // A turn's end and a prompt report are the CLI's, not the agent's: they say it stopped or waits, so neither counts as
    // its action.
    if (c.res.ok && !["/api/agent/ping", "/api/agent/wait", "/api/agent/inbox/session", "/api/agent/turn-ended", "/api/agent/prompt"]
      .includes(c.req.path))
      hive.activity.action(me.id);
  });
  agent.post('/join', async c => {
    const body = await requestJson(c.req.raw);
    const bearer = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    const token = bearer || body.token || null;
    const result = hive.identity.join({ role: body.role, seniority: body.seniority ?? null, focus: body.focus ?? null,
      token, resumeName: body.resume || body.resumeName || null, project: body.project ?? null, cwd: body.cwd ?? null,
      terminalSession: body.terminalSession ?? null, claim: body.claim ?? null });
    // The join is the agent at work. Another session key starts its session's activity evidence afresh: Needs you then
    // reads that session for a prompt, and forgets one of before (docs/needs-you.md#waiting-at-its-terminal).
    hive.activity.joined(result.agent.id, result.token !== token);
    // A returning agent is not sent its orders again, only the revision of its project's authorization rules: when its
    // orders show another one, it rereads them (docs/authorization-rules.md).
    const authorization = hive.authorization.snapshot(result.agent.projectId);
    const readOnly = hive.workerOrchestration.sessionProfile(result.agent) === 'read-only';
    if (result.created) hive.authorization.recordRead(result.agent, authorization.revision);
    return c.json({ ...result, describe: describeAgent(result.agent),
      standingOrders: result.created ? standingOrders(result.agent, { readOnly, authorization }) : undefined,
      authorizationRevision: authorization.revision, handoffs: hive.tasks.handoffs(result.agent) });
  });
  agent.get('/me', c => {
    const me = c.get('me');
    // A task-bound worker's permission profile: fetch_file keeps a Read-only worker's downloads out of its workspace.
    const permissionProfile = hive.workerOrchestration.sessionProfile(me);
    const you = { name: me.name, role: me.role, seniority: me.seniority, focus: me.focus, online: me.online, project: me.project,
      ...(permissionProfile ? { permissionProfile } : {}) };
    const authorization = hive.authorization.snapshot(me.projectId);
    // This server's data folder: a file upload refuses it and the backups beside it, whatever the MCP's own config says
    // (src/mcp/attach-guard.ts).
    const dataFolder = path.resolve(hive.home);
    if (c.req.query('orders') === '1') {
      hive.authorization.recordRead(me, authorization.revision);
      return c.json({ you, standingOrders: standingOrders(me, { readOnly: permissionProfile === 'read-only', authorization }),
        authorizationRevision: authorization.revision, dataFolder });
    }
    return c.json({ you, authorizationRevision: authorization.revision, dataFolder });
  });
  // terminalSession is a Human UI label; agents' roster stays as it was.
  agent.get('/agents', c => c.json({ agents: hive.workerOrchestration.roster(c.get('me')).map(agent => { const { createdAt: _c, terminalSession: _t, ...a } = agent; return { ...a, activity: hive.activity.forAgent(agent) }; }) }));
  agent.get('/worker-templates', c => c.json(hive.workerOrchestration.templates(c.get('me'))));
  agent.post('/workers/request', async c => c.json(hive.workerOrchestration.request(c.get('me'), await requestJson(c.req.raw))));
  // The transcript lookup is asynchronous: the session key is read again before anything is closed (docs/api-boundaries.md).
  agent.post('/workers/relaunch', async c => c.json(await hive.workerOrchestration.relaunch(c.get('me'), await requestJson(c.req.raw),
    undefined, () => hive.identity.agentByToken(c.get('token')))));
  agent.post('/workers/release', async c => c.json(hive.workerOrchestration.release(c.get('me'), await requestJson(c.req.raw))));
  agent.get('/search', c => {
    const me = c.get('me');
    return c.json(hive.messageQueries.searchMessages(me, { q: String(c.req.query('q') ?? ''), project: c.req.query('project') || me.project,
      channel: c.req.query('channel') || undefined, beforeSeq: c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined }));
  });
  agent.get('/channels', c => {
    const me = c.get('me');
    return c.json({ channels: hive.channels.listChannels(me), unread: c.req.query('unread') === '1' ? hive.reads.unreadCounts(me) : undefined });
  });
  agent.get('/channels/:id/messages', c => {
    const me = c.get('me'), after = c.req.query('afterSeq'), before = c.req.query('beforeSeq');
    const threadId = c.req.query('threadId') || null;
    // A task thread moves to a new private channel when its worker is replaced, so saved history arguments (a digest's)
    // can name the old one. As in the UI route: name the current channel, only to an agent that can read it.
    const owner = threadId ? threadOwner(threadId) : null;
    if (owner && owner.channelId !== hive.channels.getChannel(c.req.param('id'), me.projectId).id) {
      const current = hive.channels.getChannel(owner.channelId);
      if (hive.channels.canSeeChannel(me, current)) return c.json({ channelId: current.id, threadId: owner.threadId,
        error: `This thread moved to channel ${current.id} (#${current.name}): call history with that channel` }, 409);
    }
    const listed = hive.messageQueries.listMessages(me, c.req.param('id'), { threadId,
      afterSeq: after !== undefined ? Number(after) : undefined, beforeSeq: before !== undefined ? Number(before) : undefined,
      limit: Number(c.req.query('limit') ?? 20) });
    const ch = hive.channels.getChannel(c.req.param('id'), me.projectId), meta = c.req.query('meta') === '1';
    return c.json({ channel: { id: ch.id, name: ch.name, type: ch.type }, messages: listed.messages,
      hasOlder: listed.hasOlder, hasNewer: listed.hasNewer, cursors: listed.cursors,
      replyCounts: meta ? hive.messageQueries.replyCounts(ch.id, windowRoots(listed.messages, threadId)) : undefined });
  });
  agent.post('/channels/:id/messages', async c => c.json(sendAgentMessage(
    hive, c.get('me'), c.req.param('id'), await requestJson(c.req.raw))));
  agent.get('/messages/:seq', c => c.json({ message: hive.messageQueries.getVisibleMessage(c.get('me'), Number(c.req.param('seq'))) }));
  agent.post('/questions', async c => c.json(hive.questions.ask(c.get('me'), await requestJson(c.req.raw))));
  // The brain's decision on a worker's authorization request the rules leave to it (docs/authorization-rules.md).
  agent.post('/questions/:id/decision', async c => c.json(hive.questions.decide(c.get('me'), c.req.param('id'), await requestJson(c.req.raw))));
  agent.get('/handoffs', c => c.json(hive.tasks.handoffs(c.get('me'), c.req.query('beforeTask'))));
  agent.get('/tasks/:id/handoff', c => c.json(hive.tasks.handoff(c.get('me'), c.req.param('id'))));
  agent.get('/tasks/:id', c => c.json({ task: hive.tasks.view(c.get('me'), c.req.param('id')) }));
  agent.post('/tasks/:id/events', async c => c.json(hive.tasks.event(c.get('me'), c.req.param('id'), await requestJson(c.req.raw))));
  // Watch a pull request of the task (docs/pull-requests.md): Hivemind Server.app reads it, the thread hears what changed.
  agent.post('/tasks/:id/pull-requests', async c => c.json(hive.pullRequests.watch(c.get('me'), c.req.param('id'), await requestJson(c.req.raw))));
  agent.post('/files', async c => {
    const name = c.req.header('x-file-name') || 'file';
    const file = await hive.files.createFile(c.get('me'), { authorize: () => hive.identity.agentByToken(c.get('token')), name,
      mime: resolveUploadMime(c.req.header('x-file-mime'), name), body: c.req.raw.body, signal: c.req.raw.signal,
      declaredBytes: uploadLength(c.req.header('content-length') ?? null) });
    return c.json({ file });
  });
  agent.get('/files/:id', c => fileDownload(hive, c.get('me'), c.req.param('id'), c.req.header('range')));
  agent.post('/messages/:seq/reactions', async c => {
    const body = await requestJson(c.req.raw);
    const result = hive.messages.setReaction(c.get('me'), Number(c.req.param('seq')), String(body.emoji ?? ''), body.present);
    return c.json({ ok: true, added: result.added, seq: result.message.seq });
  });
  agent.post('/dms', async c => {
    const body = await requestJson(c.req.raw);
    return c.json({ channel: hive.channels.openDm(c.get('me'), String(body.name ?? body.to ?? '')) });
  });
  agent.post('/channels/:id/invite', async c => {
    const body = await requestJson(c.req.raw);
    const names = Array.isArray(body.names) ? body.names.map(String) : [String(body.name ?? body.member ?? '')];
    return c.json({ channel: hive.channels.invite(c.get('me'), c.req.param('id'), names.filter(Boolean)) });
  });
  agent.post('/wait', async c => {
    const me = c.get('me'), body = await requestJson(c.req.raw);
    if (body?.sessionId == null) throw new HiveError(409, 'HTTP 409: Inbox delivery protocol changed. Restart the Hivemind MCP client and rejoin. HTTP/CLI clients must open an inbox session and include sessionId in wait. Do not retry this wait unchanged.');
    if (typeof body.sessionId !== 'string') throw new HiveError(400, 'Expected sessionId');
    return c.json(await hive.delivery.wait(me, Number(body.timeoutMs ?? DEFAULT_WAIT_MS), c.req.raw.signal, { compact: Boolean(body.compact), sessionId: body.sessionId }));
  });
  agent.post('/inbox/session', async c => {
    const body = await requestJson(c.req.raw);
    if (typeof body?.sessionId !== 'string') throw new HiveError(400, 'Expected sessionId');
    return c.json({ sessionId: hive.delivery.openInboxSession(c.get('me'), body.sessionId) });
  });
  agent.post('/inbox/ack', async c => {
    const body = await requestJson(c.req.raw);
    if (typeof body?.sessionId !== 'string' || typeof body?.deliveryId !== 'string') throw new HiveError(400, 'Expected sessionId and deliveryId');
    return c.json(hive.delivery.acknowledgeInbox(c.get('me'), body.sessionId, body.deliveryId));
  });
  agent.post('/ping', c => c.json({ ok: true, name: c.get('me').name, online: true }));
  // The agent's CLI finished a turn (docs/agent-connection.md#keeping-agents-listening): evidence, never an action.
  agent.post('/turn-ended', c => { hive.activity.turnEnded(c.get('me').id); return c.json({ ok: true }); });
  // Claude Code's Notification hook saw a permission prompt in this agent's session, and its MCP process says so
  // (docs/needs-you.md#waiting-at-its-terminal): Needs you lists the agent as waiting at its terminal.
  agent.post('/prompt', async c => {
    // The words come plain and trimmed (promptReportSchema in api-input.ts).
    const { text } = await requestJson(c.req.raw) as { text: string };
    hive.activity.promptReported(c.get('me').id, text);
    hive.needsYou.refresh();
    return c.json({ ok: true });
  });
  agent.post('/leave', c => { hive.identity.setOffline(c.get('me').id); return c.json({ ok: true }); });

  app.route('/api/ui', ui); app.route('/api/agent', agent);
  // What a remote host reaches: the agent API (join and claim included) and the health check `hivemind doctor` reads.
  const agentApp = new Hono();
  agentApp.onError(onError);
  agentApp.use("*", workLabel);
  agentApp.notFound(c => c.json({ error: "Not found" }, 404));
  agentApp.get("/api/health", health);
  agentApp.route('/api/agent', agent);
  return { app, agentApp };
}
declare module 'hono' {
  interface ContextVariableMap { me: import('../shared/types.ts').Agent; token: string; }
}
