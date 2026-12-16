import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cursorIdleSocketPath } from "./cursor-idle.ts";
import {
  CLAUDE_STOP_REASON, CODEX_NOTIFY_CHAINED, claudeStopDecision, claudeStopHookOutput, codexNotify, codexOwnNotify, Listening,
  sessionHookSocketPath, type ListeningState, type SessionHookRequest,
} from "./session-hooks.ts";

// Keeping agents listening (#463): the Stop hook's decision, the hooks' answers, and Codex's own notify kept.

const joined: ListeningState = { joined: true, waits: 0, ended: false, blocked: false };
const allow = { block: false, turnEnded: false };

test("a joined agent with no wait in flight is told to wait, once per stretch without mail, so the hook cannot loop", () => {
  assert.deepEqual(claudeStopDecision(false, joined), { block: true, turnEnded: false });
  // After a block, the turn goes on (stop_hook_active): ending it again without reading mail is allowed, and the server
  // hears that the turn ended. That is how an agent told to stop stops.
  assert.deepEqual(claudeStopDecision(true, { ...joined, blocked: true }), { block: false, turnEnded: true });
  // Mail read since the block is new work: ending the turn after it is blocked again, however long the chain.
  assert.deepEqual(claudeStopDecision(true, { ...joined, blocked: false }), { block: true, turnEnded: false });
  // A new prompt (no stop_hook_active) is a new stretch.
  assert.deepEqual(claudeStopDecision(false, { ...joined, blocked: true }), { block: true, turnEnded: false });
});

test("only new mail rearms the hook: a redelivery of the same unacknowledged batch, or the same session joined again, does not", () => {
  const block = { block: true, turnEnded: false };
  const end = { block: false, turnEnded: true };
  const listening = new Listening();
  listening.joined(true);
  listening.mailRead("delivery-1");
  assert.deepEqual(listening.stop(true, false), block, "a joined agent with no wait in flight is sent back to wait");
  // It calls wait without acknowledging: the same batch comes back with the same delivery, again and again.
  for (let replay = 0; replay < 3; replay += 1) {
    listening.mailRead("delivery-1");
    assert.deepEqual(listening.stop(true, true), end, `replay ${replay}: the same mail is no new work, so the turn ends`);
  }
  // Joined again with the same session key (a repeated join): the block stands.
  listening.joined(false);
  assert.deepEqual(listening.stop(true, true), end);
  // New mail is new work: ending the turn after it is blocked once more, then allowed.
  listening.mailRead("delivery-2");
  assert.deepEqual(listening.stop(true, true), block);
  listening.mailRead("delivery-2");
  assert.deepEqual(listening.stop(true, true), end);
  // A new session key starts afresh, even for a delivery the old session was given (a takeover offers it again).
  listening.joined(true);
  assert.deepEqual(listening.stop(true, true), block);
  listening.mailRead("delivery-2");
  assert.deepEqual(listening.stop(true, true), end, "the first mail of the new session rearms nothing it was not blocked for");
  // A wait in flight, or one that failed for good, lets the turn end; mail read clears the failure.
  listening.waits += 1;
  assert.deepEqual(listening.stop(true, false), allow);
  listening.waits -= 1;
  listening.waitFailed();
  assert.deepEqual(listening.stop(true, false), allow);
  listening.mailRead("delivery-3");
  assert.deepEqual(listening.stop(true, false), block);
  assert.deepEqual(listening.stop(false, false), allow, "never before join");
});

test("the turn ends as usual before join, while a wait is in flight, and after a wait that failed for good", () => {
  for (const active of [false, true]) {
    assert.deepEqual(claudeStopDecision(active, { ...joined, joined: false }), allow, "not a Hivemind agent (yet)");
    assert.deepEqual(claudeStopDecision(active, { ...joined, waits: 1 }), allow, "listening");
    assert.deepEqual(claudeStopDecision(active, { ...joined, ended: true }), allow, "superseded, gone or a protocol change: stop");
  }
});

test("Claude's hook blocks only what the session's MCP process says to block, and only in a Hivemind session", async () => {
  const env = { HIVEMIND_TMUX_SESSION: "hm-acme-forge" };
  const asked: Array<{ socketPath: string; request: SessionHookRequest }> = [];
  const answer = (reply: Record<string, unknown> | null) => async (socketPath: string, request: SessionHookRequest) => {
    asked.push({ socketPath, request }); return reply;
  };
  const stop = (active: boolean) => JSON.stringify({ hook_event_name: "Stop", stop_hook_active: active, session_id: "s1" });
  assert.deepEqual(await claudeStopHookOutput(stop(false), env, answer({ block: true })), { decision: "block", reason: CLAUDE_STOP_REASON });
  assert.deepEqual(await claudeStopHookOutput(stop(true), env, answer({ block: false })), {});
  assert.deepEqual(await claudeStopHookOutput(stop(false), env, answer(null)), {}, "no MCP process answers: the turn ends");
  assert.deepEqual(await claudeStopHookOutput(stop(false), env, answer({ block: "yes" })), {}, "only a plain true blocks");
  assert.deepEqual(asked.map(entry => entry.request), [{ op: "claude-stop", stopHookActive: false }, { op: "claude-stop", stopHookActive: true },
    { op: "claude-stop", stopHookActive: false }, { op: "claude-stop", stopHookActive: false }]);
  assert.ok(asked.every(entry => entry.socketPath === sessionHookSocketPath("hm-acme-forge")));
  asked.length = 0;
  assert.deepEqual(await claudeStopHookOutput(stop(false), {}, answer({ block: true })), {}, "outside a Hivemind session");
  assert.deepEqual(await claudeStopHookOutput(stop(false), { HIVEMIND_TMUX_SESSION: "my-own" }, answer({ block: true })), {});
  assert.deepEqual(await claudeStopHookOutput(JSON.stringify({ hook_event_name: "SubagentStop" }), env, answer({ block: true })), {});
  assert.deepEqual(await claudeStopHookOutput("not json", env, answer({ block: true })), {});
  assert.equal(asked.length, 0, "none of those asks the MCP process");
  assert.match(CLAUDE_STOP_REASON, /Call the Hivemind wait tool now/);
  assert.match(CLAUDE_STOP_REASON, /explicitly told to stop, end your turn again/);
  // Its own socket, never Cursor's, and short enough for macOS.
  assert.notEqual(sessionHookSocketPath("hm-acme-forge"), cursorIdleSocketPath("hm-acme-forge"));
  assert.ok(Buffer.byteLength(sessionHookSocketPath("hm-" + "x".repeat(80))) < 104);
});

test("a Codex config's own notify is read as TOML: the top-level array of strings, nothing in a table", () => {
  const app = "/Users/me/Applications/Turn Notifier.app/Contents/MacOS/notifier";
  assert.deepEqual(codexOwnNotify(`model = "gpt-6"\nnotify = [${JSON.stringify(app)}, "turn-ended"]\n[mcp_servers.x]\ncommand = "y"\n`),
    [app, "turn-ended"]);
  assert.deepEqual(codexOwnNotify(`# a comment\nnotify = [ # spread\n  'C:\\no escapes',  # literal\n  "tab\\there \\u00e9",\n]\n`),
    ["C:\\no escapes", "tab\there é"], "multi-line arrays, comments, both string kinds");
  // Other keys of every shape are skipped on the way.
  assert.deepEqual(codexOwnNotify([
    `approval_policy = "never"`, `tools = { web_search = true, "a]b" = 1 }`, `limits = [[1, 2], [3]]`, `big = 1_000`,
    `text = """`, `notify = ["fake"]`, `"""`, `when = 1979-05-27T07:32:00Z`, `"quoted key" = 'x' # trailing`,
    `notify = ["/usr/local/bin/notifier", "--from", "codex"]`, ``].join("\n")), ["/usr/local/bin/notifier", "--from", "codex"]);
  // Dotted keys, of any kind of part and with spaces around the dots, are other keys on the way.
  assert.deepEqual(codexOwnNotify([`features.shell_tool = true`, `"tools" . 'web_search'.enabled = false`,
    `sandbox_workspace_write.network_access=true`, `notify.x = 1`, `notify = ["/opt/notifier"]`, ``].join("\n")), ["/opt/notifier"]);
  // An argument may be empty; the program may not.
  assert.deepEqual(codexOwnNotify(`notify = ["/opt/notifier", "", "--quiet"]\n`), ["/opt/notifier", "", "--quiet"]);
  for (const text of ["", `model = "gpt-6"\n`, `[profiles.fast]\nnotify = ["in a table"]\n`, `notify = []\n`, `notify = "one string"\n`,
    `notify = ["ok", 1]\n`, `notify = [""]\n`, `notify = ["", "turn-ended"]\n`, `notify = ["unterminated]\n`, `notify = ["a"\n`, `= ["x"]\n`,
    `features. = true\nnotify = ["x"]\n`, `"""multi""" = 1\nnotify = ["x"]\n`])
    assert.equal(codexOwnNotify(text), null, JSON.stringify(text));
});

test("Codex's notify runs the home's own notify with the same JSON, then tells the session's MCP process the turn ended", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-codex-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "config.toml"), `notify = ["/opt/own notify", "turn-ended"]\n`);
  const started: Array<{ command: string; args: string[]; chained?: string }> = [];
  const start = (command: string, args: string[], env: NodeJS.ProcessEnv) => { started.push({ command, args, chained: env[CODEX_NOTIFY_CHAINED] }); };
  const asked: Array<{ socketPath: string; request: SessionHookRequest }> = [];
  const ask = async (socketPath: string, request: SessionHookRequest) => { asked.push({ socketPath, request }); return { ok: true }; };
  const payload = JSON.stringify({ type: "agent-turn-complete", "thread-id": "t1", "last-assistant-message": "Done." });
  const env = { CODEX_HOME: dir, HIVEMIND_TMUX_SESSION: "hm-acme-quill" };

  await codexNotify([payload], env, ask, start);
  assert.deepEqual(started, [{ command: "/opt/own notify", args: ["turn-ended", payload], chained: "1" }]);
  assert.deepEqual(asked, [{ socketPath: sessionHookSocketPath("hm-acme-quill"), request: { op: "turn-ended" } }]);

  // Another event still reaches the home's notify; only a finished turn is Hivemind's business.
  started.length = 0; asked.length = 0;
  await codexNotify([JSON.stringify({ type: "approval-requested" })], env, ask, start);
  assert.equal(started.length, 1);
  assert.deepEqual(asked, []);
  // Run as the home's own notify (its config named Hivemind's command too): no second round.
  started.length = 0;
  await codexNotify([payload], { ...env, [CODEX_NOTIFY_CHAINED]: "1" }, ask, start);
  assert.deepEqual(started, []);
  // Outside a Hivemind session, or with no config of its own, it does only what applies.
  started.length = 0; asked.length = 0;
  await codexNotify([payload], { CODEX_HOME: path.join(dir, "missing") }, ask, start);
  await codexNotify(["not json"], { HOME: dir, HIVEMIND_TMUX_SESSION: "hm-acme-quill" }, ask, start);
  assert.deepEqual([started, asked], [[], []]);
});
