import { REQUEST_BODY_MS, REQUEST_HEADER_MS, integerArgument } from "../shared/api-contract.ts";
import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { getRequestListener } from "@hono/node-server";
import { DEFAULT_PORT, HiveError, PRESENCE_IDLE_MS, type Agent, type Message } from "../shared/types.ts";
import { createRealtimeStream } from "../shared/realtime-client.ts";
import { Hive } from "./hive.ts";
import type { HiveEvents } from "./hive-events.ts";
import { createApps } from "./app.ts";
import { forOpenPagesTask } from "./open-pages.ts";
import { LocalHumanAuth, isAgentListenerPath } from "./local-auth.ts";
import { acquireInstanceLock } from "./instance-lock.ts";
import { hiveHome } from "./paths.ts";
import { createStaticWeb } from "./static-web.ts";
import { WS_HEARTBEAT_MS } from "../shared/realtime.ts";
import { heartbeatClients, sendRealtime } from "./websocket-policy.ts";
import { packageRoot } from "../shared/package-root.ts";
import { retentionDays, startMaintenance, startSearchIndexBackfill } from "./maintenance.ts";
import { takeInstanceSecret } from "./instance-proof.ts";
import { Diagnostics, runWork, type DiagnosticsOptions, type DiagnosticsSettings } from "./diagnostics.ts";

/** Hive events forwarded verbatim to every web UI socket. */
const FORWARDED_EVENTS = [
  "message", "activity", "agent", "channel", "reaction", "question", "queued", "project",
  "task", "job", "agent-work", "channel-archive", "channel-mute", "read-state", "worker-templates", "accounts", "launch-requests", "needs-you", "ui-usage",
] as const satisfies ReadonlyArray<keyof HiveEvents>;
type ForwardedEvent = (typeof FORWARDED_EVENTS)[number];
/**
 * Events after which Needs you is computed again (coalesced): what it lists comes from tasks, jobs (one opened before
 * its first task, and finished ones), agents and question sets.
 */
const NEEDS_YOU_INPUTS = new Set<ForwardedEvent>(["question", "agent", "channel", "project", "task", "job", "channel-archive"]);
/** How long a burst of those events is gathered before one recomputation. */
const NEEDS_YOU_COALESCE_MS = 200;
/**
 * How often the server sweeps presence, expired launches and activity, then Needs you (docs/diagnostics.md#sweeps):
 * a round starts this long after the one before it started, plus the time its sweeps took.
 */
export const SWEEP_INTERVAL_MS = 15_000;
/** The pause between two sweeps of a round, from the end of one to the start of the next: each runs in its own turn. */
export const SWEEP_STAGGER_MS = 1_000;

/** A brain that can no longer decide the authorization requests left to it (docs/authorization-rules.md#brain-approves). */
const isAwayBrain = (agent: Agent) =>
  agent.role === "brain" && (!agent.online || agent.removedAt !== undefined || agent.archivedAt !== undefined);

/** A JSON answer from the Node handler itself, before any gate or router runs. */
function refuse(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { ...headers, "Content-Type": "application/json" });
  res.end(JSON.stringify({ error }));
}

/**
 * `agentPort` turns on the agent-only listener (docs/remote-hosts.md#agent-listener).
 * Absent or null, only the Human listener is bound, as before remote hosts.
 * `diagnostics` turns on the slow-query log and the event-loop monitor (docs/diagnostics.md):
 * `hivemind serve` passes the environment's settings; absent (embedded and test servers) or both 0, nothing is timed.
 */
export function startServer(opts: { port?: number; agentPort?: number | null; hive?: Hive; shutdownGraceMs?: number; retentionDays?: number;
  diagnostics?: DiagnosticsSettings & DiagnosticsOptions } = {}) {
  // First, before anything can spawn a child that would inherit it.
  const instanceSecret = takeInstanceSecret();
  const port = integerArgument(String(opts.port ?? process.env.HIVEMIND_PORT ?? DEFAULT_PORT), 0, 65535);
  const agentPort = opts.agentPort == null ? null : integerArgument(String(opts.agentPort), 0, 65535);
  const retention = opts.retentionDays ?? retentionDays();
  // Fail fast, before migrating the database, if this home is already served.
  const lock = acquireInstanceLock(opts.hive?.home ?? hiveHome());
  let hive: Hive;
  try {
    hive = opts.hive ?? new Hive();
  } catch (error) {
    lock.release();
    throw error;
  }
  const diagnostics = opts.diagnostics && (opts.diagnostics.slowQueryMs > 0 || opts.diagnostics.stallMs > 0)
    ? new Diagnostics(opts.diagnostics, opts.diagnostics) : null;
  const uninstrument = diagnostics ? hive.storage.instrument(diagnostics) : () => {};
  const stopDiagnostics = diagnostics?.start() ?? (() => {});
  let diagnosticsStopped = false;
  // Exactly once, before the lock is released and before the database closes (the last summary reads query plans):
  // a server restarted on the same Hive must not time its statements on top of this one.
  const stopTiming = () => {
    if (diagnosticsStopped) return;
    diagnosticsStopped = true;
    stopDiagnostics();
    uninstrument();
  };
  // No agent listener, no remote host: Server.app passes --agent-port while it has one.
  if (agentPort === null) hive.hosts.noneConfigured();
  const { app, agentApp } = createApps(hive, {
    serverOrigin: () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new HiveError(503, 'Server is not listening');
      // The listener is loopback-only. The actual port also covers port:0 in embedded/test servers.
      // Always the Human listener's: local MCP clients use it, also for agent-listener calls.
      return `http://127.0.0.1:${address.port}`;
    },
    instanceSecret,
    diagnostics: () => diagnostics?.snapshot() ?? null,
  });

  const humanAuth = new LocalHumanAuth();
  const serveWeb = createStaticWeb(path.join(packageRoot(), "dist/web"));
  let closing = false;
  const sockets = new Set<Socket>();
  const listener = getRequestListener(app.fetch);
  const server = createServer((req, res) => {
    if (closing) { refuse(res, 503, "Server is shutting down", { "Connection": "close" }); return; }
    if (!humanAuth.handleHttp(req, res)) return;
    const url = req.url ?? "/";
    if (url.startsWith("/api") || url.startsWith("/ws")) { listener(req, res); return; }
    if (serveWeb(res, url)) return;
    listener(req, res);
  });
  // What a remote host's forward reaches. No static UI and no WebSocket server; its app
  // routes the agent API only, and the path allowlist answers 404 before the ingress gate,
  // so not even the Human session bootstrap is handled here.
  const agentListener = getRequestListener(agentApp.fetch);
  const agentServer = agentPort === null ? null : createServer((req, res) => {
    if (closing) { refuse(res, 503, "Server is shutting down", { "Connection": "close" }); return; }
    if (!isAgentListenerPath(req.url ?? "/")) { refuse(res, 404, "Not found", { "Cache-Control": "no-store" }); req.resume(); return; }
    // The same Host, Origin and Fetch Metadata checks as the agent API on the Human listener.
    if (!humanAuth.handleHttp(req, res)) return;
    agentListener(req, res);
  });
  const listeners = agentServer ? [server, agentServer] : [server];

  for (const target of listeners) target.on("connection", socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const wss = new WebSocketServer({
    server, path: "/ws",
    verifyClient: ({ req }, done) => {
      if (closing) { done(false, 503, "Server is shutting down"); return; }
      const allowed = humanAuth.allowsWebSocket(req);
      done(allowed, allowed ? undefined : 403, allowed ? undefined : "Forbidden");
    },
  });
  const clients = new Set<WebSocket>();
  const responsive = new WeakSet<WebSocket>();
  const stream = createRealtimeStream(randomUUID());
  wss.on("connection", ws => {
    if (closing) { ws.terminate(); return; }
    clients.add(ws);
    responsive.add(ws);
    ws.on("pong", () => responsive.add(ws));
    ws.on("error", () => ws.terminate());
    sendRealtime(ws, JSON.stringify({ ...stream.hello(), at: Date.now() }));
    ws.on("close", () => clients.delete(ws));
  });

  const emit = (type: ForwardedEvent, payload: unknown) => {
    const data = JSON.stringify(stream.event(type, payload));
    const bytes = Buffer.byteLength(data);
    for (const ws of clients) sendRealtime(ws, data, bytes);
  };
  let needsYouTimer: ReturnType<typeof setTimeout> | null = null;
  const refreshNeedsYou = () => runWork("needs-you refresh", () => {
    // A failed pass (a busy database) is retried by the next event or sweep; it never stops the server.
    try { hive.needsYou.refresh(); } catch (error) { console.error(`hivemind needs-you refresh failed: ${String((error as Error)?.message ?? error)}`); }
  });
  const escalateRequests = () => runWork("authorization escalation", () => {
    // A failed pass (a busy database) is retried by the next sweep.
    try { hive.questions.escalate(); } catch (error) { console.error(`hivemind authorization escalation failed: ${String((error as Error)?.message ?? error)}`); }
  });
  const refreshNeedsYouSoon = () => {
    // Until the coalesced refresh runs, a snapshot computes the summary itself rather than give the one from before.
    hive.needsYou.invalidate();
    if (needsYouTimer || closing) return;
    needsYouTimer = setTimeout(() => { needsYouTimer = null; refreshNeedsYou(); }, NEEDS_YOU_COALESCE_MS);
    needsYouTimer.unref();
  };
  const forwarders = FORWARDED_EVENTS.map(type => [type, (payload: unknown) => {
    const outgoing = type === "agent" ? { ...(payload as import("../shared/types.ts").Agent),
      activity: hive.activity.forAgent(payload as import("../shared/types.ts").Agent) }
      : type === "task" ? forOpenPagesTask(payload as import("../shared/tasks.ts").TaskSnapshot) : payload;
    emit(type, outgoing);
    if (type === "task" || type === "channel-archive" || type === "project")
      hive.bus.emit("agent-work", { agentWork: hive.tasks.workStatus() });
    // The Human's For you feed follows each committed message: `activity` goes out on the bus.
    if (type === "message") hive.reads.publishActivity(payload as Message);
    // A request the rules leave to a brain goes to Human as soon as that brain goes offline or leaves the hive, not at
    // the next sweep: a brain that comes back in between may no longer decide it.
    if (type === "agent" && isAwayBrain(payload as Agent)) escalateRequests();
    if (NEEDS_YOU_INPUTS.has(type) || (type === "message" && (payload as Message).questionSet)) refreshNeedsYouSoon();
  }] as const);
  for (const [type, forward] of forwarders) hive.bus.on(type, forward);

  for (const target of listeners) {
    target.requestTimeout = REQUEST_BODY_MS;
    target.headersTimeout = REQUEST_HEADER_MS;
    target.maxHeadersCount = 100;
    target.timeout = 0;
  }
  // Requests that passed their deadline, or whose brain went offline, while the server was stopped go to Human now.
  escalateRequests();
  // Needs you also changes with time alone: a disconnected agent passes its threshold, a host problem its grace period,
  // an authorization request its brain did not decide in time (or whose brain went offline) escalates to Human.
  // The sweeps run in this order, each in its own turn of the event loop: in one turn their blocks would add up to one
  // stall, and nothing else could run between them (docs/diagnostics.md#sweeps). One timer at a time, set when a sweep
  // ends: SWEEP_STAGGER_MS to the next of the round, the rest of SWEEP_INTERVAL_MS to the next round. So a round ends
  // before another starts, and a timer that fired late (a blocked event loop) never runs two sweeps in one turn.
  // The presence and launch-queue sweeps expire reservations by the same time, the round's: one that runs out between
  // them is left to the next round's presence sweep, as when both ran in one turn.
  let roundAt = 0;
  const sweeps = [
    () => { roundAt = Date.now(); runWork("presence sweep", () => hive.identity.sweepPresence(PRESENCE_IDLE_MS, roundAt)); },
    () => runWork("launch queue sweep", () => hive.launcherQueue.sweepExpired(roundAt)),
    () => {
      runWork("activity sweep", () => hive.activity.sweep());
      // A stop during the sweep (one of the listeners of what it published) ends the round there.
      if (!closing) escalateRequests();
      if (!closing) refreshNeedsYou();
    },
  ];
  let nextSweep: ReturnType<typeof setTimeout> | null = null;
  const sweepAfter = (delay: number, step: number) => {
    if (closing) return;
    nextSweep = setTimeout(() => {
      nextSweep = null;
      if (closing) return;
      try {
        sweeps[step]!();
      } finally {
        const next = (step + 1) % sweeps.length;
        sweepAfter(next ? SWEEP_STAGGER_MS : SWEEP_INTERVAL_MS - (sweeps.length - 1) * SWEEP_STAGGER_MS, next);
      }
    }, delay);
    nextSweep.unref();
  };
  sweepAfter(SWEEP_INTERVAL_MS, 0);
  const heartbeat = setInterval(() => heartbeatClients(clients, responsive), WS_HEARTBEAT_MS);
  heartbeat.unref();
  const stopMaintenance = startMaintenance(hive, { retentionDays: retention });
  const stopSearchBackfill = startSearchIndexBackfill(hive);
  // An injected Hive belongs to its caller, who keeps SQLite's own checkpoints (tests); a served one checkpoints
  // its WAL on a worker thread, not inside the commits of message sends.
  if (!opts.hive) hive.walCheckpoints.start();
  const listen = (target: Server, wanted: number, announce: (actual: number) => void) => new Promise<number>((resolve, reject) => {
    target.once("error", reject);
    target.listen(wanted, "127.0.0.1", () => {
      const addr = target.address();
      const actual = typeof addr === "object" && addr ? addr.port : wanted;
      announce(actual);
      resolve(actual);
    });
  });
  // Server.app takes this stderr line as "ready" (ServerOutput.listeningPort).
  const humanReady = listen(server, port, actual => console.error(`hivemind on http://127.0.0.1:${actual}`));
  // On stdout: Server.app would show any other stderr line as the server's last error.
  const agentReady = agentServer && agentPort !== null
    ? listen(agentServer, agentPort, actual => console.log(`hivemind agent listener on http://127.0.0.1:${actual}`))
    : Promise.resolve(null);
  // An enabled agent listener that cannot bind fails the start, as a taken Human port does.
  const ready = Promise.all([humanReady, agentReady]).then(([actual]) => actual);

  let shutdownTask: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownTask) return shutdownTask;
    closing = true;
    const closeHttp = (target: Server) => new Promise<void>((resolve, reject) => {
      target.close(error => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      });
      target.closeIdleConnections();
    });
    const closeListening = (target: Server, listening: Promise<unknown>) =>
      target.listening ? closeHttp(target) : listening.then(() => closeHttp(target), () => undefined);
    const httpClosed = Promise.all([closeListening(server, humanReady),
      ...(agentServer ? [closeListening(agentServer, agentReady)] : [])]);
    if (nextSweep) clearTimeout(nextSweep);
    nextSweep = null;
    clearInterval(heartbeat);
    if (needsYouTimer) clearTimeout(needsYouTimer);
    stopMaintenance();
    stopSearchBackfill();
    // Its connection must close before the hive's: the last one to close checkpoints and removes the WAL.
    const checkpointerStopped = opts.hive ? Promise.resolve() : hive.walCheckpoints.stop();
    for (const [type, forward] of forwarders) hive.bus.off(type, forward);
    hive.delivery.cancelWaits();
    for (const ws of clients) ws.close(1001, "server shutdown");
    const wsClosed = new Promise<void>(resolve => wss.close(() => resolve()));
    const grace = Math.min(30_000, Math.max(50, opts.shutdownGraceMs ?? 5_000));
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        for (const ws of clients) ws.terminate();
        for (const socket of sockets) socket.destroy();
        reject(new Error("Shutdown drain deadline exceeded; connections terminated"));
      }, grace);
    });
    // The deadline bounds the connections' drain only. The hive closes once they are closed and the checkpoint
    // worker's connection too, and the home stays locked until then, deadline or not: no other server or
    // `hivemind gc --compact` takes it while this one still has the database open.
    const network = Promise.allSettled([httpClosed, wsClosed]).then(results => {
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
    const drained = Promise.race([network, deadline]).finally(() => clearTimeout(timer));
    const closed = Promise.allSettled([httpClosed, wsClosed, checkpointerStopped]).then(() => {
      stopTiming();
      // An injected Hive belongs to its caller and may be reused by another server.
      if (!opts.hive) hive.close();
    });
    shutdownTask = Promise.allSettled([drained, closed]).then(results => {
      try { stopTiming(); } finally { lock.release(); }
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
    return shutdownTask;
  };
  return { server, agentServer, hive, port, agentPort, shutdown, ready, agentReady };
}
