import { jobEventSchema } from '../shared/jobs.ts';
import { attachmentIdsSchema, cursorSchema, limitSchema, memberNamesSchema, messageBodySchema, nameSchema, normalizeChannelReference, referenceSchema, senioritySchema, sequenceSchema } from "../shared/api-contract.ts";
import type { HandoffList } from '../shared/handoffs.ts';
import { sendOperation } from "../client/send-operation.ts";
import { requestIdSchema } from "../shared/mutation.ts";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EmptyResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { HttpError, agentDownloadToFile, agentRequest } from "../client/http.ts";
import { imagePreview } from "../server/files.ts";
import { guessMime } from "../shared/mime.ts";
import { isTransientWaitError, waitHasMail, waitUntilMail } from "./wait-loop.ts";
import { createWaitView } from "./wait-view.ts";
import { CURSOR_CLIENT_NAME, CURSOR_HOOK_NEXT, CURSOR_IDLE_NEXT, cursorIdleSession, cursorIdleSocketPath, cursorStopHookConfigured,
  startCursorIdleServer } from "./cursor-idle.ts";
import { promptSocketPath, startPromptListener } from "./prompt-hook.ts";
import { digestExpansionSchema } from "../shared/digest.ts";
import { assignTaskSchema, taskEventSchema } from '../shared/tasks.ts';
import { requestWorkerSchema, releaseWorkerSchema, relaunchWorkerSchema } from '../shared/worker-orchestration.ts';
import { askHumanSchema } from '../shared/questions.ts';
import { decideAuthorizationSchema } from '../shared/authorization.ts';
import { packageVersion } from "../shared/package-root.ts";
import { attachablePath } from "./attach-guard.ts";
import { Listening, sessionHookSocketPath, startSessionHookServer } from "./session-hooks.ts";
import { inboxFolder } from "./inbox-folder.ts";
import { launchPermissionProfile } from "../shared/permission-profiles.ts";
import { leanToolList } from "./lean-schema.ts";
import { MCP_CLIENT_PING_MS, MCP_EXIT_GRACE_MS, pingAnswered, watchClient, type ClientGoneReason } from "./client-watch.ts";
import { MESSAGE_EVENT_TYPES } from "../shared/types.ts";
import { terminalSessionFields, terminalSessionName } from "../shared/terminal-session.ts";
import { JOIN_SESSION, PARAM_DESCRIPTIONS, SEARCH_NEXT, TOOL_DESCRIPTIONS, joinNext, type ToolName } from "./tool-text.ts";
import { TOOL_ANNOTATIONS } from "./tool-annotations.ts";
import { MCP_HEARTBEAT_MS, MCP_WAIT_POLL_MS, type Agent, type Channel, type WaitResult } from "../shared/types.ts";

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data) }] };
}

/** What every registration takes from its single home: the tool's description and its annotations. */
const declared = (name: ToolName) => ({ description: TOOL_DESCRIPTIONS[name], annotations: TOOL_ANNOTATIONS[name] });

export { normalizeChannelReference };
/** URL path segment for a channel reference (UUID, name or #name). */
const channelPath = (reference: string) => encodeURIComponent(normalizeChannelReference(reference));

/** Role is only a startup hint when this process has no preloaded credential. */
export function configuredToolRole(env: NodeJS.ProcessEnv): "brain" | "worker" | null {
  if (env.HIVEMIND_TOKEN) return null;
  return env.HIVEMIND_ROLE === "brain" || env.HIVEMIND_ROLE === "worker" ? env.HIVEMIND_ROLE : null;
}

export async function startMcp() {
  let sessionToken = process.env.HIVEMIND_TOKEN;
  const toolRole = configuredToolRole(process.env);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  /** Set once the client is gone: nothing starts again while the process exits. */
  let closing = false;
  
  function token(): string {
    if (!sessionToken) throw new Error("Join first with the join tool.");
    return sessionToken;
  }
  
  function ensureHeartbeat() {
    if (heartbeat || closing) return;
    heartbeat = setInterval(() => {
      if (!sessionToken) return;
      agentRequest("POST", "/api/agent/ping", {}, sessionToken).catch(() => undefined);
    }, MCP_HEARTBEAT_MS);
    heartbeat.unref();
  }
  const server = new McpServer({ name: "hivemind", version: packageVersion() });
  const brainTools: RegisteredTool[] = [];
  // Serialize joins to prevent two concurrent first calls creating two identities. A join queued behind another does
  // not start once its call was cancelled or the client is gone: it could replace a live session or spend a claim.
  let joins: Promise<unknown> = Promise.resolve();
  const joinSerial = <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    const next = joins.catch(() => undefined).then(() => {
      if (closing) throw new Error("This MCP process is closing");
      signal.throwIfAborted();
      return work();
    });
    joins = next; return next;
  };
  let joinedName: string | undefined;
  let inboxId = randomUUID();
  let inboxReady: Promise<{ sessionId: string }> | undefined;
  let waitView = createWaitView();
  let hookView = createWaitView();
  const inboxSession = (signal?: AbortSignal) => {
    if (!inboxReady) {
      inboxReady = agentRequest<{ sessionId: string }>(
        "POST", "/api/agent/inbox/session", { sessionId: inboxId }, token(), 10_000, signal,
      ).catch((error) => {
        inboxReady = undefined;
        throw error;
      });
    }
    return inboxReady;
  };

  // Cursor ends every MCP tool call after 60 s, so with Hivemind's stop hook installed a Cursor session does not keep
  // wait in flight: it ends its turn and the hook asks this process to wait outside the model (./cursor-idle.ts).
  const idleSession = cursorIdleSession();
  let cursorHook: boolean | undefined;
  const cursorHookMode = () => {
    cursorHook ??= Boolean(idleSession) && server.server.getClientVersion()?.name === CURSOR_CLIENT_NAME && cursorStopHookConfigured();
    return cursorHook;
  };
  const cursorWaitView = (result: WaitResult) => ({ ...hookView(result), next: CURSOR_HOOK_NEXT });
  let idleServer: { close(): void } | undefined;
  const startIdleServer = () => {
    if (closing || idleServer || !sessionToken || !cursorHookMode()) return;
    try {
      idleServer = startCursorIdleServer(cursorIdleSocketPath(idleSession!), async (signal, maxMs) => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(maxMs)]);
        try {
          const { sessionId } = await inboxSession(deadline);
          // Hours long: a server restart in between is retried, never a reason to stop listening.
          const result = await waitUntilMail(
            () => agentRequest<WaitResult>("POST", "/api/agent/wait", { timeoutMs: MCP_WAIT_POLL_MS, compact: true, sessionId },
              token(), MCP_WAIT_POLL_MS + 10_000, deadline),
            { signal: deadline, maxServerErrors: Number.MAX_SAFE_INTEGER, maxTransientErrors: Number.MAX_SAFE_INTEGER },
          );
          return JSON.stringify(cursorWaitView(result));
        } catch (error) {
          if (!signal.aborted && deadline.aborted) return null;
          throw error;
        }
      });
    } catch (error) {
      cursorHook = false;
      console.error(`hivemind: Cursor idle listening is off: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Keeping agents listening (./session-hooks.ts): once joined in a Hivemind tmux session, this process answers the
  // session's Claude Stop hook and Codex notify, from what it knows of its own waits.
  const hookSession = terminalSessionName(process.env.HIVEMIND_TMUX_SESSION);
  const listening = new Listening();
  const reportTurnEnded = () => {
    if (!closing && sessionToken) agentRequest("POST", "/api/agent/turn-ended", {}, sessionToken, 10_000).catch(() => undefined);
  };
  let hookServer: ReturnType<typeof startSessionHookServer> | undefined;
  const startHookServer = () => {
    // Cursor's own stop hook waits for mail outside the model instead (./cursor-idle.ts).
    if (closing || !hookSession || !sessionToken || cursorHookMode()) return;
    // A process that replaced this one for the session took the path, and is gone again: listen there once more.
    if (hookServer && !hookServer.orphaned()) return;
    hookServer?.close();
    try {
      hookServer = startSessionHookServer(sessionHookSocketPath(hookSession), {
        claudeStop: stopHookActive => {
          const decision = listening.stop(Boolean(sessionToken), stopHookActive);
          if (decision.turnEnded) reportTurnEnded();
          return decision.block;
        },
        // A turn that ended while a wait still runs here (a host that left it in the background) is still listening.
        turnEnded: () => { if (listening.waits === 0) reportTurnEnded(); },
      });
    } catch (error) {
      hookServer = undefined;
      console.error(`hivemind: the session's hooks are off: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Claude Code's prompt hook (./prompt-hook.ts): in a Hivemind session, the permission prompts its CLI shows are
  // reported here and passed on with this process's session key, so Needs you lists the agent as waiting at its terminal.
  let promptListener: { close(): void } | undefined;
  const startPromptReports = () => {
    if (closing || promptListener || !sessionToken || !idleSession) return;
    try {
      promptListener = startPromptListener(promptSocketPath(idleSession), async text => {
        await agentRequest("POST", "/api/agent/prompt", { text }, token(), 10_000);
      });
    } catch (error) {
      console.error(`hivemind: prompt reports are off: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  server.registerTool(
    "join",
    { ...declared("join"), inputSchema: {
      role: z.enum(["brain", "worker"]),
      seniority: senioritySchema.optional(),
      focus: z.string().max(4000).optional(),
      resume: z.string().optional(),
      project: z.string().optional(),
      claim: z.string().optional().describe(PARAM_DESCRIPTIONS.claim),
    } },
    async ({ role, seniority, focus, resume, project, claim }, extra) => joinSerial(extra.signal, async () => {
      if (toolRole && role !== toolRole)
        throw new Error(`This MCP process is configured for ${toolRole}; join with role=${toolRole} or start another MCP process`);
      if (joinedName && claim)
        throw new Error("This process already has an identity; start a new MCP process to replace it");
      if (joinedName && resume && resume.toLowerCase() !== joinedName.toLowerCase())
        throw new Error("This process already has an identity; start a new MCP process to replace it");
      // The session key lives only in this process; resuming by name needs nothing stored.
      const auth = sessionToken;
      const result = await agentRequest<{
        agent: Agent;
        token: string;
        created: boolean;
        standingOrders?: string;
        authorizationRevision?: number; handoffs?: HandoffList;
        describe: string;
      }>(
        "POST",
        "/api/agent/join",
        {
          role,
          seniority: seniority ?? null,
          focus: focus ?? null,
          resume: resume ?? null,
          project: project ?? null,
          cwd: process.cwd(),
          ...(claim ? { claim } : {}),
          ...terminalSessionFields(process.env),
        },
        claim ? null : auth ?? null,
        undefined,
        extra.signal,
      );
      const newSession = sessionToken !== result.token;
      if (newSession) { inboxId = randomUUID(); inboxReady = undefined; waitView = createWaitView(); hookView = createWaitView(); }
      sessionToken = result.token;
      joinedName = result.agent.name;
      listening.joined(newSession);
      ensureHeartbeat();
      startIdleServer();
      startHookServer();
      startPromptReports();
      return text({
        name: result.agent.name,
        describe: result.describe,
        created: result.created,
        session: JOIN_SESSION,
        standingOrders: result.standingOrders,
        authorizationRevision: result.authorizationRevision,
        handoffs: result.handoffs,
        next: joinNext(result.created, Boolean(result.handoffs?.items.length), cursorHookMode()),
      });
    }),
  );

  server.registerTool("whoami", { ...declared("whoami"), inputSchema: { orders: z.boolean().optional() } }, async ({ orders }) => {
    const me = await agentRequest<{ you: { name: string } }>("GET", `/api/agent/me${orders ? "?orders=1" : ""}`, undefined, token());
    joinedName = me.you.name;
    return text(me);
  });

  server.registerTool("agents", declared("agents"), async () => {
    return text(await agentRequest("GET", "/api/agent/agents", undefined, token()));
  });

  server.registerTool("channels", { ...declared("channels"), inputSchema: {
    unread: z.boolean().optional(),
  } }, async ({ unread }) => {
    const q = unread ? "?unread=1" : "";
    return text(await agentRequest("GET", `/api/agent/channels${q}`, undefined, token()));
  });

  server.registerTool(
    "search",
    { ...declared("search"), inputSchema: {
      q: z.string(),
      channel: referenceSchema.optional(),
      limit: limitSchema.optional(),
      before: cursorSchema.optional(),
    } },
    async ({ q, channel, limit, before }) => {
      const params = new URLSearchParams({ q });
      if (channel) params.set("channel", normalizeChannelReference(channel));
      if (limit) params.set("limit", String(limit));
      if (before) params.set("beforeSeq", String(before));
      const result = await agentRequest<{ hits: unknown[]; hasMore: boolean }>(
        "GET",
        `/api/agent/search?${params}`,
        undefined,
        token(),
      );
      return text({
        ...result,
        next: result.hasMore
          ? SEARCH_NEXT
          : undefined,
      });
    },
  );

  server.registerTool(
    "history",
    { ...declared("history"), inputSchema: {
      channel: referenceSchema,
      threadId: z.string().uuid().optional(),
      limit: limitSchema.optional(),
      since: cursorSchema.optional(),
      before: cursorSchema.optional(),
      meta: z.boolean().optional(),
    } },
    async ({ channel, threadId, limit, since, before, meta }) => {
      const q = new URLSearchParams();
      if (threadId) q.set("threadId", threadId);
      if (limit) q.set("limit", String(limit));
      if (since !== undefined) q.set("afterSeq", String(since));
      if (before !== undefined) q.set("beforeSeq", String(before));
      if (meta === true) q.set("meta", "1");
      if (meta === false) q.set("meta", "0");
      const suffix = q.toString() ? `?${q}` : "";
      return text(
        await agentRequest(
          "GET",
          `/api/agent/channels/${channelPath(channel)}/messages${suffix}`,
          undefined,
          token(),
        ),
      );
    },
  );

  server.registerTool(
    "expand_digest",
    { ...declared("expand_digest"), inputSchema: digestExpansionSchema.shape },
    async (args) => text(await agentRequest("POST", "/api/agent/messages/expand",
      { ...args, channel: normalizeChannelReference(args.channel) }, token())),
  );

  server.registerTool(
    "send",
    { ...declared("send"), inputSchema: {
      body: messageBodySchema,
      requestId: requestIdSchema.optional(),
      channel: referenceSchema.optional(),
      to: nameSchema.optional(),
      threadId: z.string().uuid().optional(),
      attachmentIds: attachmentIdsSchema.optional(),
      recipients: memberNamesSchema.min(1).optional().describe(PARAM_DESCRIPTIONS.recipients),
      eventType: z.enum(MESSAGE_EVENT_TYPES).optional().describe(PARAM_DESCRIPTIONS.eventType),
      traceId: z.string().uuid().optional().describe(PARAM_DESCRIPTIONS.traceId),
      causeMessageId: z.string().uuid().optional().describe(PARAM_DESCRIPTIONS.causeMessageId),
    } },
    async ({ body, channel, to, threadId, attachmentIds, eventType, recipients, traceId, causeMessageId, requestId }) => {
      let channelId = channel ? normalizeChannelReference(channel) : channel;
      if (to) {
        const dm = await agentRequest<{ channel: Channel }>("POST", "/api/agent/dms", { name: to }, token());
        channelId = dm.channel.id;
      }
      if (!channelId) throw new Error("Provide channel or to");
      return text(await sendOperation({ channel: channelId, body, threadId, attachmentIds, eventType, recipients, traceId, causeMessageId }, token(), requestId));
    },
  );

  // The whole strict schema, as for assign_task: a field the tool does not take (a body, a recipient) is refused, not
  // dropped with the card posted without it.
  server.registerTool("ask_human",
    { ...declared("ask_human"), inputSchema: askHumanSchema },
    async ({ questions, authorization, channel, threadId, requestId }) => {
      // The key is chosen here, so a call whose response never arrived can be repeated without posting a second card.
      const key = requestId ?? randomUUID();
      try {
        return text(await agentRequest('POST', '/api/agent/questions',
          { questions, authorization, channel: channel ? normalizeChannelReference(channel) : undefined, threadId, requestId: key }, token()));
      } catch (error) {
        // A refusal (4xx) posted nothing. Anything else may follow a commit: only the same key is a safe retry.
        if (error instanceof HttpError && error.status < 500) throw error;
        throw new Error(`ask_human ${key} failed: ${error instanceof Error ? error.message : "unknown outcome"}. Retry the same request with requestId ${key}; do not choose a new key.`, { cause: error });
      }
    });

  // The decision of the brain that assigned a task on its worker's authorization request (docs/authorization-rules.md).
  // The same decision again answers the same, so a call whose response never arrived is repeated as it is. The whole
  // strict schema, not its shape: a field the tool does not take (a condition in `other`) refuses the decision, instead
  // of being dropped and the rest recorded as an unconditional approval.
  brainTools.push(server.registerTool("decide_authorization",
    { ...declared("decide_authorization"), inputSchema: decideAuthorizationSchema.extend({ questionId: z.string().uuid() }) },
    async ({ questionId, ...args }) => text(await agentRequest('POST', `/api/agent/questions/${questionId}/decision`, args, token()))));

  // The whole strict schema, not its shape: a field that no longer exists (the removed `room`) is refused here as
  // it is over HTTP, instead of being dropped and the rest assigned as ordinary work.
  brainTools.push(server.registerTool("assign_task",
    { ...declared("assign_task"), inputSchema: assignTaskSchema },
    async args => text(await agentRequest('POST', '/api/agent/tasks',
      { ...args, channel: args.channel ? normalizeChannelReference(args.channel) : undefined }, token()))));
  brainTools.push(server.registerTool("job_event", { ...declared("job_event"), inputSchema: jobEventSchema.shape },
    async args => text(await agentRequest('POST', '/api/agent/jobs/events', args, token()))));
  brainTools.push(server.registerTool("worker_templates", { ...declared("worker_templates"), inputSchema: {} },
    async () => text(await agentRequest('GET', '/api/agent/worker-templates', undefined, token()))));
  brainTools.push(server.registerTool("request_worker", { ...declared("request_worker"), inputSchema: requestWorkerSchema.shape },
    async args => text(await agentRequest('POST', '/api/agent/workers/request', requestWorkerSchema.parse(args), token()))));
  brainTools.push(server.registerTool("relaunch_worker", { ...declared("relaunch_worker"), inputSchema: relaunchWorkerSchema.shape },
    async args => text(await agentRequest('POST', '/api/agent/workers/relaunch', args, token()))));
  brainTools.push(server.registerTool("release_worker", { ...declared("release_worker"), inputSchema: releaseWorkerSchema.shape },
    async args => text(await agentRequest('POST', '/api/agent/workers/release', args, token()))));
  server.registerTool("get_handoffs",
    { ...declared("get_handoffs"), inputSchema: { taskId: z.string().uuid().optional(), beforeTask: z.string().uuid().optional() } },
    async ({ taskId, beforeTask }) => {
      if (taskId && beforeTask) throw new Error('Pass taskId (one checkpoint) or beforeTask (next page), not both');
      return text(await agentRequest('GET', taskId ? `/api/agent/tasks/${taskId}/handoff`
        : `/api/agent/handoffs${beforeTask ? `?beforeTask=${beforeTask}` : ''}`, undefined, token()));
    });
  server.registerTool("get_task",
    { ...declared("get_task"), inputSchema: { taskId: z.string().uuid() } },
    async ({ taskId }) => text(await agentRequest('GET', `/api/agent/tasks/${taskId}`, undefined, token())));
  server.registerTool("get_task_timeline",
    { ...declared("get_task_timeline"), inputSchema: { taskId: z.string().uuid(), export: z.boolean().optional() } },
    async ({ taskId, export: fixture }) => text(await agentRequest('GET',
      `/api/agent/tasks/${taskId}/timeline${fixture ? '/export' : ''}`, undefined, token())));
  server.registerTool("task_event",
    { ...declared("task_event"), inputSchema: { taskId: z.string().uuid(), ...taskEventSchema.shape } },
    async ({ taskId, ...args }) => text(await agentRequest('POST', `/api/agent/tasks/${taskId}/events`, args, token())));
  // The server checks repo and number in full (docs/pull-requests.md): the schema stays short in every agent's context.
  server.registerTool("watch_pr",
    { ...declared("watch_pr"), inputSchema: { taskId: z.string().uuid(), repo: z.string(), number: z.number() } },
    async ({ taskId, repo, number }) => text(await agentRequest('POST', `/api/agent/tasks/${taskId}/pull-requests`, { repo, number }, token())));

  server.registerTool(
    "wait",
    { ...declared("wait"), inputSchema: {} },
    async (_args, extra) => {
      // Counted for the session's Stop hook: a wait in flight is listening; new mail read is new work (a redelivery of
      // the same mail is not); a wait that fails for good (superseded, gone, protocol changed) means stop, as the
      // standing orders say.
      listening.waits += 1;
      try {
        startHookServer();
        const { sessionId } = await inboxSession(extra.signal);
        if (cursorHookMode()) {
          startIdleServer();
          // One short look; with nothing pending the session ends its turn and the stop hook waits outside the model.
          const result = await agentRequest<WaitResult>("POST", "/api/agent/wait", { timeoutMs: 1000, compact: true, sessionId },
            token(), 15_000, extra.signal);
          return text(waitHasMail(result) ? cursorWaitView(result) : { idle: true, next: CURSOR_IDLE_NEXT });
        }
        const result = await waitUntilMail(
          () =>
            agentRequest<WaitResult>(
              "POST",
              "/api/agent/wait",
              { timeoutMs: MCP_WAIT_POLL_MS, compact: true, sessionId },
              token(),
              MCP_WAIT_POLL_MS + 10_000,
              extra.signal,
            ),
          { signal: extra.signal },
        );
        listening.mailRead(result.delivery?.id);
        return text(waitView(result));
      } catch (error) {
        if (!extra.signal.aborted && !isTransientWaitError(error)) listening.waitFailed();
        throw error;
      } finally {
        listening.waits -= 1;
      }
    },
  );

  server.registerTool(
    "ack_delivery",
    { ...declared("ack_delivery"), inputSchema: { deliveryId: z.string().uuid() } },
    async ({ deliveryId }, extra) => {
      const { sessionId } = await inboxSession(extra.signal);
      return text(await agentRequest(
        "POST", "/api/agent/inbox/ack", { sessionId, deliveryId }, token(), 10_000, extra.signal,
      ));
    },
  );

  brainTools.push(server.registerTool(
    "create_channel",
    { ...declared("create_channel"), inputSchema: {
      name: nameSchema,
      type: z.enum(["public", "private"]).optional(),
      topic: z.string().optional(),
      members: memberNamesSchema.optional(),
    } },
    async ({ name, type, topic, members }) => {
      return text(
        await agentRequest(
          "POST",
          "/api/agent/channels",
          { name, type: type ?? "public", topic, memberNames: members },
          token(),
        ),
      );
    },
  ));

  server.registerTool(
    "set_thread_status",
    { ...declared("set_thread_status"), inputSchema: {
      threadId: z.string().uuid(),
      status: z.enum(["open", "in_progress", "blocked", "done"]),
    } },
    async ({ threadId, status }) => {
      return text(await agentRequest("POST", `/api/agent/threads/${threadId}/status`, { status }, token()));
    },
  );

  brainTools.push(server.registerTool(
    "invite",
    { ...declared("invite"), inputSchema: {
      channel: referenceSchema,
      members: memberNamesSchema,
    } },
    async ({ channel, members }) => {
      return text(
        await agentRequest(
          "POST",
          `/api/agent/channels/${channelPath(channel)}/invite`,
          { names: members },
          token(),
        ),
      );
    },
  ));

  brainTools.push(server.registerTool(
    "clear_context",
    { ...declared("clear_context"), inputSchema: { agent: z.string() } },
    async ({ agent }) => {
      return text(await agentRequest("POST", "/api/agent/clear-context", { name: agent }, token()));
    },
  ));

  server.registerTool(
    "attach",
    { ...declared("attach"), inputSchema: {
      path: z.string(),
      requestId: requestIdSchema.optional(),
      body: messageBodySchema.optional(),
      channel: referenceSchema.optional(),
      to: nameSchema.optional(),
      threadId: z.string().uuid().optional(),
      mime: z.string().optional(),
      eventType: z.enum(MESSAGE_EVENT_TYPES).optional(),
      recipients: memberNamesSchema.min(1).optional(),
      traceId: z.string().uuid().optional(),
      causeMessageId: z.string().uuid().optional(),
    } },
    async ({ path: filePath, body, channel, to, threadId, mime, eventType, recipients, traceId, causeMessageId, requestId }) => {
      // Refuses credential stores, dotenv files and private keys, following symlinks (#218).
      const resolved = attachablePath(filePath);
      const name = path.basename(path.resolve(filePath));
      const guessed = mime ?? guessMime(name);
      let channelId = channel ? normalizeChannelReference(channel) : channel;
      if (to) {
        const dm = await agentRequest<{ channel: Channel }>("POST", "/api/agent/dms", { name: to }, token());
        channelId = dm.channel.id;
      }
      if (!channelId) throw new Error("Provide channel or to");
      return text(await sendOperation({ channel: channelId, body: body ?? "", threadId, eventType, recipients, traceId, causeMessageId,
        file: { path: resolved, name, mime: guessed } }, token(), requestId));
    },
  );

  server.registerTool(
    "fetch_file",
    { ...declared("fetch_file"), inputSchema: { id: z.string().optional(), seq: sequenceSchema.optional(), index: cursorSchema.optional() } },
    async ({ id, seq, index }, extra) => {
      let fileId = id;
      if (!fileId) {
        if (seq == null) throw new Error("Provide id or seq");
        const listed = await agentRequest<{ message: { attachments?: Array<{ id: string }> } }>(
          "GET",
          `/api/agent/messages/${seq}`,
          undefined,
          token(),
          undefined,
          extra.signal,
        );
        const att = listed.message.attachments?.[index ?? 0];
        if (!att) throw new Error("No attachment at that seq/index");
        fileId = att.id;
      }
      // A Read-only worker's download stays out of its workspace (docs/worker-templates.md#permissions): the profile the
      // server knows (a task-bound worker's), else the one its launch handed this process (Launch agent's).
      const me = await agentRequest<{ you: { permissionProfile?: string } }>("GET", "/api/agent/me", undefined, token(), undefined, extra.signal);
      const dir = inboxFolder(me.you.permissionProfile ?? launchPermissionProfile(process.env), process.cwd());
      const file = await agentDownloadToFile(
        `/api/agent/files/${encodeURIComponent(fileId)}`,
        token(),
        dir,
        fileId.slice(0, 8),
        extra.signal,
      );
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: JSON.stringify({ ok: true, path: file.path, mime: file.mime, bytes: file.bytes }) },
      ];
      if (file.mime.startsWith("image/")) {
        const preview = await imagePreview(file.path, file.mime, { signal: extra.signal });
        if (preview) content.push({ type: "image", data: preview.data.toString("base64"), mimeType: preview.mime });
      }
      return { content };
    },
  );

  server.registerTool(
    "react",
    { ...declared("react"), inputSchema: { seq: sequenceSchema, emoji: z.string().trim().min(1).max(64), present: z.boolean().optional() } },
    async ({ seq, emoji, present }) => {
      return text(await agentRequest("POST", `/api/agent/messages/${seq}/reactions`, { emoji, present: present ?? true }, token()));
    },
  );

  // Disabled before connect: tools/list is stable for the life of this MCP process.
  // The HTTP server continues to enforce the real agent's permissions.
  if (toolRole === "worker") for (const tool of brainTools) tool.disable();
  if (sessionToken) { ensureHeartbeat(); startPromptReports(); }
  // Without a client nobody reads this agent's mail, so the process exits rather than keep it online (#439). Closing
  // the server aborts every tool call in flight: a pending wait ends on the server now, so the agent stops looking
  // ready, and with no more heartbeats the presence sweep marks it offline. The grace bounds whatever else is pending.
  const close = (reason?: ClientGoneReason) => {
    if (closing) return;
    closing = true;
    if (heartbeat) clearInterval(heartbeat);
    idleServer?.close();
    hookServer?.close();
    promptListener?.close();
    // Closing stdin is how a client normally ends its MCP server; the other reasons mean it died.
    if (reason && reason !== "stdin-end" && reason !== "stdin-close") console.error(`hivemind: the MCP client is gone (${reason}); exiting`);
    server.close().catch(() => undefined);
    setTimeout(() => process.exit(0), MCP_EXIT_GRACE_MS).unref();
  };
  watchClient(close, { clientAnswers: () => pingAnswered(() =>
    server.server.request({ method: "ping" }, EmptyResultSchema, { timeout: MCP_CLIENT_PING_MS })) });
  const previousClose = server.server.onclose;
  server.server.onclose = () => { previousClose?.(); close(); };
  const transport = new StdioServerTransport();
  // Every agent carries tools/list in its context: send its schemas without the keywords a model does not need.
  const send = transport.send.bind(transport);
  transport.send = message => send(leanToolList(message));
  await server.connect(transport);
}

const launchedDirectly = process.argv[1]?.endsWith("mcp/index.ts") || process.argv[1]?.endsWith("mcp/index.js");
if (launchedDirectly) {
  startMcp().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
