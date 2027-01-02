import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Hive } from "./hive.ts";
import { MMAP_BYTES, PAGE_CACHE_KIB } from "./sqlite-settings.ts";
import { pragmaValue } from "./test-fixtures.ts";

function tempHive(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-sqlite-settings-"));
  const file = path.join(dir, "hive.db");
  const hive = new Hive(file);
  t.after(() => { try { hive.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });
  return { hive, dir, file };
}

test("the hive's connection reads through a memory map with a 64 MB page cache", t => {
  const { hive } = tempHive(t);
  assert.equal(pragmaValue(hive, "mmap_size"), MMAP_BYTES);
  assert.equal(pragmaValue(hive, "cache_size"), -PAGE_CACHE_KIB);
  assert.equal(MMAP_BYTES, 1024 ** 3);
  assert.equal(PAGE_CACHE_KIB, 65_536);
  // The settings only change how pages are read: a write and its read back are unaffected.
  const human = hive.identity.getAgent("human");
  const sent = hive.messages.postMessage(human, { channel: "general", body: "mapped" });
  assert.equal(hive.messageQueries.getMessageById(sent.id).body, "mapped");
});

test("commits do not wait for the disk: synchronous is NORMAL, in WAL mode only", t => {
  const { hive } = tempHive(t);
  assert.equal(pragmaValue(hive, "journal_mode"), "wal", "NORMAL is safe from corruption with the WAL");
  assert.equal(pragmaValue(hive, "synchronous"), 1);
});
