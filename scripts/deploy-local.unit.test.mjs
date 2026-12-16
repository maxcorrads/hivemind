import assert from "node:assert/strict";
import { test } from "node:test";
import { backupPath, buildPlan, checkRepo, DeployError, deploy, parseArgs, parsePort, dataHome, lockPid, countTmuxSessions, waitFor } from "./deploy-local.mjs";

/** Fake deps: `answers` maps "cmd args" prefixes to results; every command is recorded. */
function fake({ branch = "main", dirty = "", files = {}, alive = [], healthy = true, env = {}, platform = "darwin", answers = {} } = {}) {
  const calls = [], out = [], warns = [];
  let clock = Date.parse("2026-12-16T10:00:00Z");
  const deps = {
    platform, env, repo: "/repo", calls, out, warns,
    log: l => out.push(l), warn: l => warns.push(l),
    now: () => new Date(clock), sleep: async ms => { clock += ms; },
    exists: f => f in files, readText: f => files[f] ?? (f === "/repo/package.json" ? '{"version":"1.2.3"}' : ""),
    isAlive: pid => alive.includes(pid), health: async () => healthy, schemaVersion: async () => 50,
    run: (cmd, args) => {
      const line = `${cmd} ${args.join(" ")}`;
      calls.push(line);
      for (const [prefix, r] of Object.entries(answers)) if (line.startsWith(prefix)) return { status: 0, stdout: "", stderr: "", ...r };
      if (line === "git rev-parse --abbrev-ref HEAD") return { status: 0, stdout: `${branch}\n`, stderr: "" };
      if (line === "git status --porcelain") return { status: 0, stdout: dirty, stderr: "" };
      if (line === "git rev-parse --short HEAD") return { status: 0, stdout: "abc1234\n", stderr: "" };
      if (cmd === "defaults") return { status: 1, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return deps;
}

test("parseArgs accepts the flags and rejects the rest", () => {
  assert.deepEqual(parseArgs([]), { dryRun: false, branch: "main", help: false });
  assert.deepEqual(parseArgs(["--dry-run", "--branch", "dev"]), { dryRun: true, branch: "dev", help: false });
  assert.equal(parseArgs(["--branch=x"]).branch, "x");
  assert.equal(parseArgs(["-h"]).help, true);
  assert.throws(() => parseArgs(["--branch"]), DeployError);
  assert.throws(() => parseArgs(["--branch", "--dry-run"]), DeployError);
  assert.throws(() => parseArgs(["--force"]), /Unknown option/);
});

test("helpers: data home, backup name, port", () => {
  assert.equal(dataHome({ HIVEMIND_HOME: "/data/h" }, "/Users/x"), "/data/h");
  assert.equal(dataHome({}, "/Users/x"), "/Users/x/.hivemind");
  assert.equal(backupPath("/Users/x/.hivemind", "1.2.3", "abc1234", new Date("2026-12-16T10:05:09.123Z")), "/Users/x/.hivemind-backup-1.2.3-abc1234-20261216T100509");
  assert.equal(parsePort("7500\n"), 7500);
  for (const bad of ["", "0", "70000", "abc", undefined]) assert.equal(parsePort(bad), 7420);
});

test("checkRepo refuses other platforms, other branches and dirty trees", () => {
  assert.throws(() => checkRepo(fake({ platform: "linux" }), "main"), /macOS/);
  assert.throws(() => checkRepo(fake({ branch: "topic" }), "main"), /not "main"/);
  assert.throws(() => checkRepo(fake({ dirty: " M a.ts\n" }), "main"), /uncommitted/);
  assert.deepEqual(checkRepo(fake(), "main"), { sha: "abc1234", version: "1.2.3" });
  assert.equal(checkRepo(fake({ branch: "topic" }), "topic").sha, "abc1234");
});

test("lock pid, tmux count and waitFor", async () => {
  assert.equal(lockPid(fake(), "/h"), null);
  assert.equal(lockPid(fake({ files: { "/h/server.lock": '{"pid":42}' } }), "/h"), 42);
  assert.equal(lockPid(fake({ files: { "/h/server.lock": "garbage" } }), "/h"), null);
  assert.equal(countTmuxSessions(fake({ answers: { tmux: { stdout: "a\nb\n" } } })), 2);
  assert.equal(countTmuxSessions(fake({ answers: { tmux: { status: 1 } } })), 0);
  assert.equal(countTmuxSessions(fake({ answers: { tmux: { status: 127 } } })), null);
  await assert.rejects(waitFor(fake(), "x", () => false, { timeoutMs: 1000 }), /Timed out/);
});

test("buildPlan names every step and the signing mode", () => {
  const args = { branch: "main", home: "/h", backup: "/h-backup", port: 7420, repo: "/repo" };
  assert.equal(buildPlan({ ...args, identity: "" }).length, 9);
  assert.match(buildPlan({ ...args, identity: "" }).join("\n"), /ad-hoc/);
  assert.match(buildPlan({ ...args, identity: "id" }).join("\n"), /HIVEMIND_CODESIGN_IDENTITY/);
});

test("--dry-run prints the plan, warns about ad-hoc signing and runs only checks", async () => {
  const deps = fake({ env: { HIVEMIND_HOME: "/h" } });
  assert.equal(await deploy(["--dry-run"], deps), 0);
  assert.ok(deps.calls.every(c => /^(git|defaults) /.test(c)), deps.calls.join("\n"));
  assert.match(deps.out.join("\n"), /Plan \(dry run\)/);
  assert.match(deps.warns.join("\n"), /ad-hoc/);
});

test("a dirty checkout stops before anything runs", async () => {
  const deps = fake({ dirty: "?? x" });
  await assert.rejects(deploy([], deps), /uncommitted/);
  assert.ok(!deps.calls.some(c => c.startsWith("npm")));
});

test("a full run goes in order, backs up and reports", async () => {
  const lock = "/h/server.lock";
  const deps = fake({
    env: { HIVEMIND_HOME: "/h", HIVEMIND_CODESIGN_IDENTITY: "id" },
    files: { [lock]: '{"pid":7}', "/h": "", "/h/hive.db": "", "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" },
    answers: { "defaults": { stdout: "7500\n" }, "tmux": { stdout: "s1\n" } },
  });
  assert.equal(await deploy([], deps), 0);
  const order = ["npm install", "./macos/build.sh", "codesign --verify", "osascript", "ditto /h /h-backup-1.2.3-abc1234-20261216T100000", "open /repo/macos/dist/Hivemind Server.app", "open /repo/macos/dist/Hivemind.app", "tmux"];
  let at = -1;
  for (const want of order) {
    const i = deps.calls.findIndex((c, idx) => idx > at && c.startsWith(want));
    assert.ok(i > at, `${want} missing or out of order in\n${deps.calls.join("\n")}`);
    at = i;
  }
  assert.ok(!deps.calls.some(c => c.startsWith("npm ci") || c.startsWith("rm ")));
  assert.match(deps.out.join("\n"), /Schema version: 50/);
  assert.match(deps.out.join("\n"), /sessions.*: 1/);
  assert.match(deps.out.join("\n"), /survive/);
  assert.equal(deps.warns.length, 0);
});

test("a server that never exits times out clearly and nothing is backed up", async () => {
  const deps = fake({ env: { HIVEMIND_HOME: "/h", HIVEMIND_CODESIGN_IDENTITY: "id" }, alive: [7],
    files: { "/h/server.lock": '{"pid":7}', "/h": "", "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" } });
  await assert.rejects(deploy([], deps), /Timed out.*pid 7/);
  assert.ok(!deps.calls.some(c => c.startsWith("ditto")));
});

test("a failing build or signature check stops the run", async () => {
  const env = { HIVEMIND_HOME: "/h", HIVEMIND_CODESIGN_IDENTITY: "id" };
  const built = { "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" };
  const a = fake({ env, answers: { "./macos/build.sh": { status: 2, stderr: "boom" } } });
  await assert.rejects(deploy([], a), /Building the macOS apps failed.*boom/s);
  assert.ok(!a.calls.some(c => c.startsWith("osascript")));
  const b = fake({ env, files: built, answers: { codesign: { status: 1 } } });
  await assert.rejects(deploy([], b), /Signature check/);
  assert.ok(!b.calls.some(c => c.startsWith("osascript")));
});
