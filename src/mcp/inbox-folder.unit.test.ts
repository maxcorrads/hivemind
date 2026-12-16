import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { inboxFolder } from "./inbox-folder.ts";

// fetch_file's folder (docs/worker-templates.md#permissions): a Read-only worker's attachments never land in its workspace.

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "inbox-folder-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "workspace"), tmp = path.join(dir, "tmp");
  mkdirSync(workspace);
  mkdirSync(tmp);
  return { workspace, tmp };
}

test("a Read-only worker's attachments go to a private folder outside its workspace, made once", t => {
  const f = fixture(t);
  const folder = inboxFolder("read-only", f.workspace, f.tmp);
  assert.ok(folder.startsWith(`${f.tmp}${path.sep}hivemind-inbox-`), folder);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(f.workspace), [], "nothing is created in the workspace");
  assert.equal(inboxFolder("read-only", f.workspace, f.tmp), folder, "the same folder for the whole process");
});

test("every other worker, and an agent without a profile, gets .hivemind-inbox in its workspace", t => {
  const f = fixture(t);
  for (const profile of ["development", "full", "unmanaged", undefined, null]) {
    assert.equal(inboxFolder(profile, f.workspace, f.tmp), path.join(f.workspace, ".hivemind-inbox"), String(profile));
  }
  assert.ok(existsSync(path.join(f.workspace, ".hivemind-inbox")));
  assert.deepEqual(readdirSync(f.tmp), []);
});
