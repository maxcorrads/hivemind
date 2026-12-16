import assert from "node:assert/strict";
import { test } from "node:test";
import { appDataHome, backupPath, buildPlan, checkLocations, checkRepo, DeployError, deploy, parseArgs, parsePort, dataHome, lockPid, countTmuxSessions, resolveHome, waitFor } from "./deploy-local.mjs";

const HOME_H = { "defaults read com.maxcorrads.hivemind.server dataHome": { stdout: "/h\n" } };

/** Fake deps: `answers` maps "cmd args" prefixes to results; every command is recorded. */
function fake({ branch = "main", dirty = "", files = {}, alive = [], healthy = true, env = {}, platform = "darwin", answers = {} } = {}) {
  const calls = [], out = [], warns = [];
  let clock = Date.parse("2026-12-16T10:00:00Z");
  const deps = {
    platform, env, repo: "/repo", calls, out, warns, homedir: "/Users/x", realpath: f => f,
    mkdirExclusive: d => { if (d in files) throw new Error("EEXIST"); files[d] = ""; calls.push(`mkdir ${d}`); },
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
  assert.throws(() => lockPid(fake({ files: { "/h/server.lock": "garbage" } }), "/h"), /Cannot read/);
  assert.throws(() => lockPid(fake({ files: { "/h/server.lock": '{"pid":"x"}' } }), "/h"), /no valid server pid/);
  assert.equal(countTmuxSessions(fake({ answers: { tmux: { stdout: "a\nb\n" } } })), 2);
  assert.equal(countTmuxSessions(fake({ answers: { tmux: { status: 1, stderr: "no server running on /tmp/tmux-1/hivemind" } } })), 0);
  assert.throws(() => countTmuxSessions(fake({ answers: { tmux: { status: 1, stderr: "protocol version mismatch" } } })), /Could not list tmux/);
  assert.throws(() => countTmuxSessions(fake({ answers: { tmux: { status: 127 } } })), /Could not list tmux/);
  await assert.rejects(waitFor(fake(), "x", () => false, { timeoutMs: 1000 }), /Timed out/);
});

test("the data folder comes from the app's setting and HIVEMIND_HOME must agree", () => {
  const setting = { "defaults read com.maxcorrads.hivemind.server dataHome": { stdout: "/data/app\n" } };
  assert.equal(appDataHome(fake()), "/Users/x/.hivemind");
  assert.equal(appDataHome(fake({ answers: setting })), "/data/app");
  assert.equal(resolveHome(fake({ answers: setting })), "/data/app");
  assert.equal(resolveHome(fake({ answers: setting, env: { HIVEMIND_HOME: "/data/app" } })), "/data/app");
  assert.throws(() => resolveHome(fake({ answers: setting, env: { HIVEMIND_HOME: "/other" } })), /not the data folder the server app uses/);
  assert.throws(() => resolveHome(fake({ env: { HIVEMIND_HOME: "/other" } })), /not the data folder/);
});

test("data and backup folders inside the checkout are refused", () => {
  const deps = fake();
  checkLocations(deps, "/h", "/h-backup");
  assert.throws(() => checkLocations(deps, "/repo/macos/.cache/stage/data", "/repo/x"), /inside the checkout/);
  assert.throws(() => checkLocations(deps, "/h", "/repo/b"), /backup folder/);
  assert.throws(() => checkLocations({ ...deps, realpath: f => f.replace("/link", "/repo") }, "/link/dist", "/b"), /inside the checkout/);
});

test("buildPlan names every step and the signing mode", () => {
  const args = { branch: "main", home: "/h", backup: "/h-backup", port: 7420, repo: "/repo" };
  assert.equal(buildPlan({ ...args, identity: "" }).length, 9);
  assert.match(buildPlan({ ...args, identity: "" }).join("\n"), /ad-hoc/);
  assert.match(buildPlan({ ...args, identity: "id" }).join("\n"), /HIVEMIND_CODESIGN_IDENTITY/);
});

test("--dry-run prints the plan, warns about ad-hoc signing and runs only checks", async () => {
  const deps = fake();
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
    answers: { "defaults read com.maxcorrads.hivemind.server port": { stdout: "7500\n" }, "defaults read com.maxcorrads.hivemind.server dataHome": { stdout: "/h\n" }, "tmux": { stdout: "s1\n" } },
  });
  assert.equal(await deploy([], deps), 0);
  const order = ["npm install", "./macos/build.sh", "codesign --verify", "osascript", "mkdir /h-backup-1.2.3-abc1234-20261216T100000", "ditto /h /h-backup-1.2.3-abc1234-20261216T100000", "open /repo/macos/dist/Hivemind Server.app", "open /repo/macos/dist/Hivemind.app", "tmux"];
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
  const deps = fake({ env: { HIVEMIND_CODESIGN_IDENTITY: "id" }, alive: [7], answers: HOME_H,
    files: { "/h/server.lock": '{"pid":7}', "/h": "", "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" } });
  await assert.rejects(deploy([], deps), /Timed out.*pid 7/);
  assert.ok(!deps.calls.some(c => c.startsWith("ditto")));
});

test("a failing build or signature check stops the run", async () => {
  const env = { HIVEMIND_CODESIGN_IDENTITY: "id" };
  const built = { "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" };
  const a = fake({ env, answers: { ...HOME_H, "./macos/build.sh": { status: 2, stderr: "boom" } } });
  await assert.rejects(deploy([], a), /Building the macOS apps failed.*boom/s);
  assert.ok(!a.calls.some(c => c.startsWith("osascript")));
  const b = fake({ env, files: built, answers: { ...HOME_H, codesign: { status: 1 } } });
  await assert.rejects(deploy([], b), /Signature check/);
  assert.ok(!b.calls.some(c => c.startsWith("osascript")));
});

const ready = () => ({ "/h": "", "/h/hive.db": "", "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" });

test("an existing backup folder is never reused, and nothing is copied", async () => {
  const deps = fake({ env: { HIVEMIND_CODESIGN_IDENTITY: "id" }, answers: HOME_H,
    files: { ...ready(), "/h-backup-1.2.3-abc1234-20261216T100000": "" } });
  await assert.rejects(deploy([], deps), /already exists/);
  assert.ok(!deps.calls.some(c => c.startsWith("ditto")));
  // The folder appearing after the check (a race) is caught by the exclusive create.
  const late = fake({ env: { HIVEMIND_CODESIGN_IDENTITY: "id" }, answers: HOME_H, files: ready() });
  late.mkdirExclusive = () => { throw new Error("EEXIST"); };
  await assert.rejects(deploy([], late), /Cannot reserve the backup folder/);
  assert.ok(!late.calls.some(c => c.startsWith("ditto")));
});

test("an unreadable lock or a replacement server stops before the backup", async () => {
  const env = { HIVEMIND_CODESIGN_IDENTITY: "id" };
  const bad = fake({ env, answers: HOME_H, files: { ...ready(), "/h/server.lock": "garbage" } });
  await assert.rejects(deploy([], bad), /Cannot read/);
  assert.ok(!bad.calls.some(c => c.startsWith("ditto")));
  const deps = fake({ env, answers: HOME_H, files: { ...ready(), "/h/server.lock": '{"pid":7}' } });
  let reads = 0;
  const original = deps.readText;
  deps.readText = f => (f === "/h/server.lock" && ++reads > 1 ? '{"pid":9}' : original(f));
  deps.isAlive = pid => pid === 9;
  await assert.rejects(deploy([], deps), /Another server \(pid 9\)/);
  assert.ok(!deps.calls.some(c => c.startsWith("ditto")));
});

test("a missing home skips the backup quietly, a failed copy does not report a backup", async () => {
  const env = { HIVEMIND_CODESIGN_IDENTITY: "id" };
  const files = { "/repo/macos/dist/Hivemind.app": "", "/repo/macos/dist/Hivemind Server.app": "" };
  const none = fake({ env, answers: HOME_H, files });
  await assert.rejects(deploy([], none), /hive\.db does not exist/);
  assert.ok(!none.calls.some(c => c.startsWith("ditto")) && !none.out.join("\n").includes("Backup:"));
  assert.match(none.warns.join("\n"), /nothing to back up/);
  const failing = fake({ env, answers: { ...HOME_H, ditto: { status: 1, stderr: "nope" } }, files: ready() });
  await assert.rejects(deploy([], failing), /incomplete.*nope/s);
  assert.ok(!failing.out.join("\n").includes("Backup:"));
});

test("reporting failures fail the run", async () => {
  const env = { HIVEMIND_CODESIGN_IDENTITY: "id" };
  const busy = fake({ env, answers: HOME_H, files: ready() });
  busy.schemaVersion = async () => { throw new Error("SQLITE_BUSY"); };
  await assert.rejects(deploy([], busy), /Could not read the schema version.*SQLITE_BUSY/);
  const tmux = fake({ env, answers: { ...HOME_H, tmux: { status: 1, stderr: "protocol version mismatch" } }, files: ready() });
  await assert.rejects(deploy([], tmux), /Could not list tmux/);
  const unhealthy = fake({ env, answers: HOME_H, files: ready(), healthy: false });
  await assert.rejects(deploy([], unhealthy), /answer as Hivemind/);
});

test("a data folder inside the checkout stops the dry run", async () => {
  const deps = fake({ answers: { "defaults read com.maxcorrads.hivemind.server dataHome": { stdout: "/repo/macos/.cache/stage/data\n" } } });
  await assert.rejects(deploy(["--dry-run"], deps), /inside the checkout/);
});
