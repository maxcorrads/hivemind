import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ACTIVITY_STALL_MS, ACTIVITY_TURN_END_STALL_MS } from "../shared/agent-activity.ts";
import { REMOTE_SUPPORT_FOLDER } from "../shared/hosts.ts";
import { buildLaunchCommand, type LaunchContext } from "../shared/launch-prompt.ts";
import { DEFAULT_STALLED_AFTER_MS, PROMPT_CHECK_EVERY_MS, PROMPT_CHECK_QUIET_MS } from "../shared/needs-you.ts";
import { packageVersion } from "../shared/package-root.ts";
import { Hive } from "../server/hive.ts";
import { INSTANCE_SECRET_ENV } from "../server/instance-proof.ts";
import { launchContext } from "../server/launch-context.ts";
import { launcherSignature } from "../server/launcher-channel.ts";
import { startServer } from "../server/serve.ts";
import { childEnv } from "../test-support/child-process.ts";
import { codexOwnNotify } from "./session-hooks.ts";

// A Codex agent that ends its turn without calling wait is listed in Needs you about a minute later (#534), end to end:
// a real server over HTTP, real MCP processes joined in Hivemind tmux sessions, the `notify` a Codex launch passes run
// as Codex runs it (on this Mac, and on a host, through the remote runtime's layout under the host's home), and the
// broker's reads of the agent's pane over the signed launcher channel, for a turn that ended in an error, after which
// Codex runs no notify.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SECRET = randomBytes(32);
/** The wall clock: the launcher channel's signatures are dated by it, whatever clock the test gives the hive. */
const wallClock = Date.now;

test("a Codex turn's end reaches Needs you: reported by the launch's notify, or read on the pane when Codex ran none",
  { timeout: 90_000 }, async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hive-codex-turn-end-"));
    const codexHome = path.join(dir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    const hive = new Hive(path.join(dir, "data", "hive.db"));
    process.env[INSTANCE_SECRET_ENV] = SECRET.toString("hex");
    const started = startServer({ port: 0, hive });
    const port = await started.ready;
    const url = `http://127.0.0.1:${port}`;
    const local = launchContext(dir, url);
    // A host's home with the remote runtime of this version where Server.app installs it: its Node.js, and its
    // `server/bin/hivemind.mjs`, here this checkout's. Its MCP talks to this server, not to an agent forward.
    const hostHome = path.join(dir, "host-home");
    const runtime = path.join(hostHome, REMOTE_SUPPORT_FOLDER, "remote", packageVersion());
    mkdirSync(path.join(runtime, "server", "bin"), { recursive: true });
    symlinkSync(process.execPath, path.join(runtime, "node"));
    symlinkSync(path.join(root, "bin", "hivemind.mjs"), path.join(runtime, "server", "bin", "hivemind.mjs"));
    const host = launchContext(dir, url, undefined, "4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f");
    const clients: Array<{ client: Client; transport: StdioClientTransport }> = [];
    const human = hive.identity.getAgent("human");
    try {
      /** A worker launched in its own tmux session: its MCP process as the launch configures it, joined. */
      const launch = async (label: string, context: LaunchContext, home: string) => {
        const session = `hm-acme-${label}-${randomUUID().slice(0, 8)}`;
        const { token } = hive.identity.join({ role: "worker", seniority: "mid", project: "acme" });
        const transport = new StdioClientTransport({ command: context.hivemindMcp.command, args: context.hivemindMcp.args,
          cwd: dir, stderr: "pipe", env: childEnv({ ...context.hivemindMcp.env, HIVEMIND_URL: url, PATH: process.env.PATH ?? "",
            HOME: home, HIVEMIND_TOKEN: token, HIVEMIND_TMUX_SESSION: session }) });
        const client = new Client({ name: "codex-mcp-client", version: "1.0.0" });
        clients.push({ client, transport });
        await client.connect(transport);
        const result = await client.callTool({ name: "join", arguments: { role: "worker", seniority: "mid", project: "acme" } });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        const { name } = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { name: string };
        return { session, home, context, agent: hive.identity.getAgentByName(name)! };
      };
      const mail = (name: string) =>
        hive.messages.postMessage(human, { channel: hive.channels.openDm(human, name).id, body: "An invented question; no external effects" });
      /** The agent's not-listening card in Needs you at `at`, if any: the threshold is Human's default, ten minutes. */
      const listed = (id: string, at: number) => hive.needsYou.view(human, at).projects.flatMap(group => group.items)
        .some(item => item.kind === "stalled" && item.agent.id === id);
      const until = async (check: () => boolean, what: string) => {
        for (const begun = Date.now(); !check(); await new Promise(resolve => setTimeout(resolve, 50)))
          if (Date.now() - begun > 20_000) assert.fail(`timed out waiting for ${what}`);
      };
      const soon = () => Date.now() + ACTIVITY_TURN_END_STALL_MS + 1_000;
      assert.ok(ACTIVITY_TURN_END_STALL_MS + 1_000 < ACTIVITY_STALL_MS + DEFAULT_STALLED_AFTER_MS, "a minute is well before the threshold");

      /**
       * A turn that ends as usual: Codex runs the launch's notify with its JSON as the last argument. The override is
       * taken from the command a Codex launch runs, as the session's shell hands it to Codex, and read as Codex reads it,
       * as TOML; it runs in the session's environment.
       */
      const turnEnds = async ({ session, home, context }: Awaited<ReturnType<typeof launch>>) => {
        const { command } = buildLaunchCommand({ ...context, software: "codex", workspacePath: null, cdWorktree: false,
          projectSlug: "acme", passProject: true, role: "worker", seniority: "mid", adoptUntrusted: false });
        const quoted = / -c ('notify=(?:[^']|'\\'')*') /.exec(command)?.[1];
        assert.ok(quoted, command);
        const word = spawnSync("/bin/sh", ["-c", `printf '%s' ${quoted}`],
          { encoding: "utf8", env: childEnv({ PATH: process.env.PATH ?? "" }) }).stdout;
        assert.match(word, /^notify=\[/);
        const argv = codexOwnNotify(`notify = ${word.slice("notify=".length)}\n`);
        assert.equal(argv?.[0], "/bin/sh");
        const exit = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(argv![0]!, [...argv!.slice(1), JSON.stringify({ type: "agent-turn-complete", "turn-id": "t1",
            "input-messages": ["Fix the login form"], "last-assistant-message": "Done." })],
          { cwd: dir, stdio: "ignore", env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: codexHome,
            HIVEMIND_TMUX_SESSION: session }) });
          child.on("error", reject);
          child.on("close", resolve);
        });
        assert.equal(exit, 0);
      };
      for (const [label, context, home] of [["local", local, dir], ["host", host, hostHome]] as const) {
        const finished = await launch(label, context, home);
        mail(finished.agent.name);
        assert.equal(listed(finished.agent.id, soon()), false, `${label}: working, as far as Hivemind knows`);
        await turnEnds(finished);
        await until(() => listed(finished.agent.id, soon()), `${label}: Needs you to list the agent whose turn Codex reported ended`);
      }

      // A turn that ends in an error (a refused request, a usage limit): Codex runs no notify. The broker reads the pane
      // of an agent quiet for three minutes, then every two; it finds Codex at its composer. From here the server's
      // clock is the test's, so the reads come minutes apart.
      const failed = await launch("error", local, dir);
      const createdAt = Date.now() - 60_000;
      const signed = async (method: string, target: string, body: unknown) => {
        const raw = JSON.stringify(body), at = String(Math.floor(wallClock() / 1000)), nonce = randomBytes(32).toString("hex");
        const response = await fetch(`${url}${target}`, { method, body: raw, headers: { "content-type": "application/json",
          "x-hivemind-timestamp": at, "x-hivemind-nonce": nonce,
          "x-hivemind-signature": launcherSignature(SECRET, method, target, at, nonce, Buffer.from(raw)) } });
        assert.equal(response.status, 200, `${method} ${target}: ${await response.text()}`);
      };
      await signed("PUT", "/api/launcher/sessions", { sessions: [{ name: failed.session, project: "acme", agent: failed.agent.name,
        createdAt }] });
      mail(failed.agent.name);
      const begun = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now: begun });
      /** The broker's read at `at`, after the agents' heartbeats then (which keep them online). */
      const read = async (rule: string, at: number) => {
        t.mock.timers.setTime(at);
        hive.identity.touch(failed.agent.id);
        await signed("PUT", "/api/launcher/prompts", { results: [{ agentId: failed.agent.id,
          session: { name: failed.session, createdAt }, state: "clear", rule, at }] });
      };
      const first = begun + PROMPT_CHECK_QUIET_MS;
      assert.ok(hive.needsYou.promptChecks(first).checks.some(check => check.agentId === failed.agent.id),
        "its pane is read once it has been quiet for three minutes");
      // A turn that runs is no end of one: the agent is busy in it.
      await read("busy.interrupt", first);
      assert.equal(listed(failed.agent.id, first + ACTIVITY_TURN_END_STALL_MS), false, "busy in its turn: the threshold applies");
      // At its composer: one read is no proof, the next one is.
      await read("footer.shortcuts", first + PROMPT_CHECK_EVERY_MS);
      assert.equal(listed(failed.agent.id, first + PROMPT_CHECK_EVERY_MS + ACTIVITY_TURN_END_STALL_MS), false, "one read");
      const second = first + 2 * PROMPT_CHECK_EVERY_MS;
      await read("footer.shortcuts", second);
      assert.ok(second - begun < ACTIVITY_STALL_MS + DEFAULT_STALLED_AFTER_MS);
      assert.equal(listed(failed.agent.id, second), true, "at its composer at two reads: listed at the second");
    } finally {
      for (const { client, transport } of clients) { await client.close(); await transport.close(); }
      await started.shutdown(); hive.db.close();
      delete process.env[INSTANCE_SECRET_ENV];
      rmSync(dir, { recursive: true, force: true });
    }
  });
