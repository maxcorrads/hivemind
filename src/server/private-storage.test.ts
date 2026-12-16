import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { preparePrivateDatabase } from "./private-database.ts";
import { readValue } from "./test-fixtures.ts";

// EXTENSIBILITY-SECURITY.md, "Credentials and storage": the database with its sidecars, the data directories and
// uploaded files are private to the user that runs Hivemind.

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-private-storage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const mode = (file: string) => statSync(file).mode & 0o777;

test("existing database files and sidecars become private; symlink targets are untouched", t => {
  const dir = temp(t), file = path.join(dir, "private-test.db");
  for (const suffix of ["", "-wal", "-shm"]) { writeFileSync(file + suffix, "fixture"); chmodSync(file + suffix, 0o644); }
  preparePrivateDatabase(file);
  for (const suffix of ["", "-wal", "-shm"]) assert.equal(mode(file + suffix), 0o600, `${file + suffix} is private`);
  preparePrivateDatabase(":memory:");
  const target = path.join(dir, "do-not-touch");
  writeFileSync(target, "unchanged");
  chmodSync(target, 0o644);
  const alias = path.join(dir, "linked.db");
  symlinkSync(target, alias);
  assert.throws(() => preparePrivateDatabase(alias));
  assert.throws(() => new Hive(alias), "a hive never opens a symlinked database");
  assert.equal(mode(target), 0o644);
  assert.equal(readFileSync(target, "utf8"), "unchanged");
});

test("a new hive creates a private home, database and sidecars", t => {
  const home = path.join(temp(t), "hive");
  const hive = new Hive(path.join(home, "hive.db"));
  t.after(() => hive.db.close());
  assert.equal(mode(home), 0o700);
  for (const name of ["hive.db", "hive.db-wal", "hive.db-shm"]) assert.equal(mode(path.join(home, name)), 0o600, `${name} is private`);
});

test("an agent's uploads are private files and leave no partial files behind", async t => {
  const home = path.join(temp(t), "hive");
  const hive = new Hive(path.join(home, "hive.db"));
  t.after(() => hive.db.close());
  const worker = hive.identity.join({ role: "worker", seniority: "mid" });
  const file = await hive.files.createFile(worker.agent, { name: "source.txt", mime: "text/plain", body: new Blob(["ordinary source"]).stream() });
  const files = path.join(home, "files");
  assert.equal(mode(files), 0o700);
  assert.equal(mode(path.join(files, String(readValue(hive, "attachments", "sha256", { id: file.id })))), 0o600);
  assert.equal(JSON.stringify(file).includes(worker.token), false);
  assert.deepEqual(readdirSync(files).filter(name => name.startsWith("part-")), []);
});
