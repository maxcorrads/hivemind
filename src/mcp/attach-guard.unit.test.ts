import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { attachRoots, attachableForServer, attachablePath } from "./attach-guard.ts";
import { launchContext } from "../server/launch-context.ts";

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "attach-guard-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home"), work = path.join(dir, "work"), hive = path.join(dir, "hive");
  for (const sub of [".ssh", ".aws", ".gnupg", ".config/gcloud", ".hivemind", "project"]) mkdirSync(path.join(home, sub), { recursive: true });
  mkdirSync(work); mkdirSync(hive);
  const file = (target: string, content = "x") => { writeFileSync(target, content); return target; };
  return { home, work, hive, file, roots: { home, hiveHome: hive } };
}

test("a file upload allows ordinary files and returns their real path", t => {
  const f = fixture(t);
  const report = f.file(path.join(f.work, "report.md"));
  assert.equal(attachablePath(report, f.roots), report);
  for (const name of ["id_rsa.pub", "environment.ts", "notes.env.md", "keys.txt", "identity.json"])
    assert.equal(attachablePath(f.file(path.join(f.work, name)), f.roots), path.join(f.work, name));
  const project = f.file(path.join(f.home, "project", "readme.txt"));
  assert.equal(attachablePath(project, f.roots), project);
  assert.throws(() => attachablePath(path.join(f.work, "missing.txt"), f.roots), /File not found/);
  assert.throws(() => attachablePath(f.work, f.roots), /Not a regular file/);
});

test("a file upload refuses credential stores, dotenv files and private keys", t => {
  const f = fixture(t);
  const blocked = [
    path.join(f.home, ".ssh", "config"), path.join(f.home, ".aws", "credentials"), path.join(f.home, ".gnupg", "pubring.kbx"),
    path.join(f.home, ".config", "gcloud", "credentials.db"), path.join(f.home, ".hivemind", "hive.db"), path.join(f.home, ".netrc"),
    path.join(f.hive, "hive.db"), path.join(f.work, ".env"), path.join(f.work, ".env.local"), path.join(f.work, ".envrc"), path.join(f.work, ".env-prod"),
    path.join(f.work, ".ENV_backup"), path.join(f.work, "id_ed25519"),
    path.join(f.work, "server.pem"), path.join(f.work, "tls.key"), path.join(f.work, "cert.p12"),
  ];
  for (const target of blocked) {
    f.file(target);
    assert.throws(() => attachablePath(target, f.roots), /upload refused .*never uploaded/, target);
  }
  // Case variants of a protected directory are the same directory on case-insensitive file systems.
  assert.throws(() => attachablePath(path.join(f.home, ".ssh", "config").replace(".ssh", ".SSH"), f.roots), /upload refused|File not found/);
});

test("a file upload refuses deploy and daily backups of the data directory", t => {
  const f = fixture(t);
  const blocked = [
    path.join(f.work, "hive-backup-1.2.3-abc1234-20261216T100000", "hive.db"),
    path.join(f.home, ".hivemind-backup-1.2.3-abc1234-20261216T100000", "attachments", "blob"),
    path.join(f.work, "hive-backups", "2026-12-16T03-12-45Z", "hive.db"),
    path.join(f.home, ".hivemind-backups", "2026-12-16T03-12-45Z", "backup.json"),
  ];
  for (const target of blocked) {
    mkdirSync(path.dirname(target), { recursive: true });
    f.file(target);
    assert.throws(() => attachablePath(target, { home: f.home, hiveHome: path.join(f.work, "hive") }), /backup directory/, target);
  }
  const other = f.file(path.join(f.work, "hive-backups.txt"));
  assert.equal(attachablePath(other, { home: f.home, hiveHome: path.join(f.work, "hive") }), other);
});

test("a launched agent's MCP refuses its server's custom data folder and the backups beside it", t => {
  const f = fixture(t);
  // Hivemind Server.app with a data folder chosen in the menu, reached through a symlink, its backups on another disk.
  const data = path.join(f.work, "Data", "Hive");
  mkdirSync(data, { recursive: true });
  const linked = path.join(f.work, "Hive");
  symlinkSync(data, linked);
  const elsewhere = path.join(f.work, "Disk", "hive-backups");
  mkdirSync(path.join(elsewhere, "2026-12-16T03-12-45Z"), { recursive: true });
  symlinkSync(elsewhere, `${data}-backups`);
  const env = launchContext(linked, "http://127.0.0.1:7480").hivemindMcp.env;
  assert.equal(env.HIVEMIND_HOME, path.join(linked, "clients"), "the MCP's own home is the clients folder");
  const roots = { ...attachRoots(env), home: f.home };
  const blocked = [
    f.file(path.join(data, "hive.db")),
    f.file(path.join(elsewhere, "2026-12-16T03-12-45Z", "hive.db")),
  ];
  mkdirSync(`${linked}-backups`, { recursive: true });
  blocked.push(f.file(path.join(`${linked}-backups`, "backup.json")));
  for (const target of blocked) assert.throws(() => attachablePath(target, roots), /upload refused/, target);
  assert.throws(() => attachablePath(path.join(`${data}-backups`, "2026-12-16T03-12-45Z", "hive.db"), roots), /backup directory/);
  const report = f.file(path.join(f.work, "report.md"));
  assert.equal(attachablePath(report, roots), report);
  // Without the server's folder (an MCP configured by hand), its own HIVEMIND_HOME is what it protects.
  assert.deepEqual(attachRoots({ HIVEMIND_HOME: "/x/clients", HIVEMIND_SERVER_HOME: "relative" }).serverHome, undefined);
});

test("symlinks cannot bypass the denylist in either direction", t => {
  const f = fixture(t);
  const key = f.file(path.join(f.home, ".ssh", "deploy"), "PRIVATE");
  const fileLink = path.join(f.work, "notes.txt"); symlinkSync(key, fileLink);
  assert.throws(() => attachablePath(fileLink, f.roots), /inside ~\/\.ssh/);
  const dirLink = path.join(f.work, "innocent"); symlinkSync(path.join(f.home, ".aws"), dirLink);
  f.file(path.join(f.home, ".aws", "config"));
  assert.throws(() => attachablePath(path.join(dirLink, "config"), f.roots), /inside ~\/\.aws/);
  const dotenv = f.file(path.join(f.work, ".env"), "TOKEN=1");
  const renamed = path.join(f.work, "settings.txt"); symlinkSync(dotenv, renamed);
  assert.throws(() => attachablePath(renamed, f.roots), /looks like a secret/);
  // A key-looking name is refused even when it points at a harmless file.
  const harmless = f.file(path.join(f.work, "plain.txt"));
  const disguised = path.join(f.work, "id_rsa"); symlinkSync(harmless, disguised);
  assert.throws(() => attachablePath(disguised, f.roots), /looks like a secret/);
  // A harmless link to a harmless file resolves to the target.
  const link = path.join(f.work, "alias.txt"); symlinkSync(harmless, link);
  assert.equal(attachablePath(link, f.roots), harmless);
});

test("a file to send is checked against the data folder the server reports, an absolute path only", async t => {
  const f = fixture(t);
  const data = path.join(f.work, "Server Data");
  mkdirSync(data);
  const database = f.file(path.join(data, "hive.db"));
  const roots = { home: f.home, hiveHome: path.join(f.work, "client") };
  let asked = 0;
  const reports = (value: unknown) => async () => { asked++; return value; };
  await assert.rejects(attachableForServer(database, reports(data), roots), /inside the Hivemind data directory/);
  assert.equal(await attachableForServer(database, reports("Server Data"), roots), database, "a relative path is no data folder");
  assert.equal(await attachableForServer(database, reports(undefined), roots), database, "an older server reports none");
  // A file refused by this process's own roots is refused before the server is asked.
  const key = f.file(path.join(f.work, "id_ed25519"));
  await assert.rejects(attachableForServer(key, reports(data), roots), /looks like a secret/);
  assert.equal(asked, 3);
});
