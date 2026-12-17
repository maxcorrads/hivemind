import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { toLaunchAccount, usageSnapshotSchema } from "../shared/accounts.ts";
import { validated } from "../shared/api-contract.ts";
import { HiveError } from "../shared/types.ts";
import { requestJson } from "./api-input.ts";
import { readLimitedJson } from "./ingress.ts";
import type { Hive } from "./hive.ts";
import type { LauncherResult } from "./launcher-queue.ts";

export const LAUNCHER_CONTEXT = "hivemind-launcher-v1";
const HEX = /^[0-9a-f]{64}$/;
const MAX_BODY = 4096;
const USAGE_PATH = "/api/launcher/usage";
const HOSTS_PATH = "/api/launcher/hosts";
const SESSIONS_PATH = "/api/launcher/sessions";
const NEEDS_YOU_PATH = "/api/launcher/needs-you";
const PROMPT_CHECKS_PATH = "/api/launcher/prompt-checks";
const PROMPTS_PATH = "/api/launcher/prompts";
const PULL_REQUESTS_PATH = "/api/launcher/pull-requests";
const BACKUP_PATH = "/api/launcher/backup";
/**
 * Only the usage post, the host catalog, the session list, the prompt checks' results, a pull request's read and the
 * backup state may be larger: up to 16 snapshots, each a few kilobytes at most, 16 hosts, 512 sessions with their
 * labels, 32 results with a prompt's words each, 20 check names with 30 reviews, and a backup error line with its folder.
 */
const USAGE_BODY = 64 * 1024;
const HOSTS_BODY = 32 * 1024;
const SESSIONS_BODY = 256 * 1024;
const PROMPTS_BODY = 128 * 1024;
const PULL_REQUEST_BODY = 16 * 1024;
const BACKUP_BODY = 8 * 1024;
const SKEW_SECONDS = 60;
const usageInput = z.object({ snapshots: z.array(usageSnapshotSchema).max(16) }).strict();

/** Swift's HivemindKit launcher signer uses this exact UTF-8 string. */
export function launcherSignature(secret: Buffer, method: string, pathAndQuery: string, timestamp: string,
  nonce: string, body: Uint8Array): string {
  const hash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${LAUNCHER_CONTEXT}\n${method.toUpperCase()}\n${pathAndQuery}\n${timestamp}\n${nonce}\n${hash}`)
    .digest("hex");
}

async function boundedBody(request: Request, maxBody: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBody))
    throw new HiveError(413, "Launcher body is too large");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  let rejectDeadline!: (error: HiveError) => void;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const timeout = setTimeout(() => {
    rejectDeadline(new HiveError(408, "Launcher body deadline exceeded"));
    void reader.cancel().catch(() => {});
  }, 10_000);
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBody) {
        void reader.cancel().catch(() => {});
        throw new HiveError(413, "Launcher body is too large");
      }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

/** Process-lifetime replay cache: requests are accepted once, inside a ±60 second clock window. */
export class LauncherVerifier {
  private readonly nonces = new Map<string, number>();
  constructor(private readonly secret: Buffer | null, private readonly now: () => number = Date.now) {}

  async verify(request: Request): Promise<void> {
    if (!this.secret) throw new HiveError(404, "Launcher unavailable");
    const timestamp = request.headers.get("x-hivemind-timestamp") ?? "";
    const nonce = request.headers.get("x-hivemind-nonce") ?? "";
    const signature = request.headers.get("x-hivemind-signature") ?? "";
    if (!/^(0|[1-9]\d{0,11})$/.test(timestamp) || !HEX.test(nonce) || !HEX.test(signature))
      throw new HiveError(401, "Invalid launcher proof");
    const at = Number(timestamp), now = Math.floor(this.now() / 1000);
    if (!Number.isSafeInteger(at) || Math.abs(now - at) > SKEW_SECONDS) throw new HiveError(401, "Invalid launcher proof");
    const url = new URL(request.url), pathAndQuery = url.pathname + url.search;
    const body = await boundedBody(request.clone(), url.pathname === USAGE_PATH ? USAGE_BODY
      : url.pathname === HOSTS_PATH ? HOSTS_BODY : url.pathname === SESSIONS_PATH ? SESSIONS_BODY
      : url.pathname === PROMPTS_PATH ? PROMPTS_BODY : url.pathname === BACKUP_PATH ? BACKUP_BODY
        : url.pathname.startsWith(`${PULL_REQUESTS_PATH}/`) ? PULL_REQUEST_BODY : MAX_BODY);
    if (request.method === "GET" && body.byteLength !== 0) throw new HiveError(400, "GET launcher request has a body");
    const expected = launcherSignature(this.secret, request.method, pathAndQuery, timestamp, nonce, body);
    if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex")))
      throw new HiveError(401, "Invalid launcher proof");
    for (const [key, signedAt] of this.nonces) if (now > signedAt + SKEW_SECONDS) this.nonces.delete(key);
    if (this.nonces.has(nonce) || this.nonces.size >= 2048) throw new HiveError(401, "Invalid launcher proof");
    this.nonces.set(nonce, at);
  }
}

/** Signed Server.app channel. It never shares Human cookies or agent bearer authentication. */
/** A long poll's `timeoutMs`: 0 to 30 000, 25 000 when absent; refused when repeated or malformed. */
function pollTimeout(c: Context): number {
  const raw = c.req.query("timeoutMs");
  if (c.req.queries("timeoutMs")?.length && c.req.queries("timeoutMs")!.length !== 1)
    throw new HiveError(400, "Repeated timeoutMs");
  if (raw !== undefined && (!/^(0|[1-9]\d{0,4})$/.test(raw) || Number(raw) > 30_000))
    throw new HiveError(400, "timeoutMs must be 0..30000");
  return raw === undefined ? 25_000 : Number(raw);
}

export function installLauncherChannel(app: Hono, hive: Hive, secret: Buffer | null): void {
  const verifier = new LauncherVerifier(secret);
  app.use("/api/launcher/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await verifier.verify(c.req.raw);
    await next();
  });
  app.get("/api/launcher/next", async c => {
    const timeoutMs = pollTimeout(c);
    const serverUrl = new URL(c.req.url).origin;
    const first = hive.launcherQueue.next(serverUrl);
    if (first || timeoutMs === 0) return c.json({ command: first });
    const command = await new Promise<ReturnType<typeof hive.launcherQueue.next>>((resolve, reject) => {
      let done = false;
      const cleanup = () => { clearTimeout(timer); hive.bus.off("launcher-queue", settle);
        c.req.raw.signal.removeEventListener("abort", abort); };
      const abort = () => { if (done) return; done = true; cleanup(); resolve(null); };
      const settle = () => {
        if (done) return;
        try {
          const next = hive.launcherQueue.next(serverUrl);
          if (!next) return;
          done = true; cleanup(); resolve(next);
        } catch (error) { done = true; cleanup(); reject(error); }
      };
      const timer = setTimeout(() => {
        done = true; cleanup(); resolve(null);
      }, timeoutMs);
      hive.bus.on("launcher-queue", settle);
      c.req.raw.signal.addEventListener("abort", abort, { once: true });
      if (c.req.raw.signal.aborted) { abort(); return; }
      settle();
    });
    return c.json({ command });
  });
  app.get("/api/launcher/accounts", c => c.json({ accounts: hive.accounts.list().accounts.map(toLaunchAccount) }));
  app.post(USAGE_PATH, async c => {
    const { snapshots } = validated(usageInput, await readLimitedJson(c.req.raw, USAGE_BODY));
    // One transaction: an unknown account refuses the whole post, so a batch is never half kept.
    hive.storage.transaction(() => { for (const snapshot of snapshots) hive.accountUsage.record(snapshot); });
    return c.json({ ok: true });
  });
  // The whole host catalog (docs/remote-hosts.md#hosts), which replaces the one the server held.
  app.put(HOSTS_PATH, async c => {
    hive.hosts.replace(await readLimitedJson(c.req.raw, HOSTS_BODY));
    // A host that came online may take the launches that waited for it.
    hive.bus.emit("launcher-queue");
    // A host's problem is listed in Needs you once it has lasted the grace period (the sweep catches it then).
    hive.needsYou.refresh();
    return c.json({ ok: true });
  });
  // The broker's whole session list (docs/needs-you.md#what-serverapp-reports), which replaces the one the server held.
  app.put(SESSIONS_PATH, async c => {
    hive.terminalSessions.replace(await readLimitedJson(c.req.raw, SESSIONS_BODY));
    hive.needsYou.refresh();
    return c.json({ ok: true });
  });
  // Whether the daily backups fail (docs/needs-you.md#backup): the whole state, which replaces the one the server held.
  app.put(BACKUP_PATH, async c => {
    hive.backupStatus.replace(await readLimitedJson(c.req.raw, BACKUP_BODY));
    hive.needsYou.refresh();
    return c.json({ ok: true });
  });
  // Needs you's prompt check (docs/needs-you.md#waiting-at-its-terminal): the agents whose panes the broker should read,
  // then what it read there.
  app.get(PROMPT_CHECKS_PATH, c => c.json(hive.needsYou.promptChecks()));
  app.put(PROMPTS_PATH, async c => {
    hive.needsYou.recordPromptChecks(await readLimitedJson(c.req.raw, PROMPTS_BODY));
    return c.json({ ok: true });
  });
  // What Server.app notifies of (docs/needs-you.md#notifications). With `after` the revision it holds, the answer waits
  // (up to `timeoutMs`) until the view changes; any other revision, or none, is answered at once.
  app.get(NEEDS_YOU_PATH, async c => {
    const timeoutMs = pollTimeout(c);
    const after = c.req.query("after");
    if (after !== undefined && !/^[A-Za-z0-9.]{1,64}$/.test(after)) throw new HiveError(400, "Invalid revision");
    if (after === undefined || timeoutMs === 0 || hive.needsYou.refresh().revision !== after) return c.json(hive.needsYou.notices());
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); hive.bus.off("needs-you", done); c.req.raw.signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      hive.bus.on("needs-you", done);
      c.req.raw.signal.addEventListener("abort", done, { once: true });
      if (c.req.raw.signal.aborted) done();
    });
    return c.json(hive.needsYou.notices());
  });
  // Pull request watches (docs/pull-requests.md): the ones to read now, then one read of each, as `gh` gave it.
  app.get(PULL_REQUESTS_PATH, c => c.json(hive.pullRequests.active()));
  app.post(`${PULL_REQUESTS_PATH}/:id`, async c =>
    c.json(hive.pullRequests.report(c.req.param("id"), await readLimitedJson(c.req.raw, PULL_REQUEST_BODY))));
  app.post("/api/launcher/:id/result", async c => {
    hive.launcherQueue.result(c.req.param("id"), await requestJson(c.req.raw) as LauncherResult);
    return c.json({ ok: true });
  });
}
