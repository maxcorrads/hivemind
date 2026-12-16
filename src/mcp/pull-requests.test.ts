import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hive } from "../server/hive.ts";
import { startServer } from "../server/serve.ts";
import { markInboxRead } from "../server/test-fixtures.ts";
import type { WatchPrResult } from "../shared/pull-requests.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";
import type { WaitMailItem } from "../shared/types.ts";
import { childEnv } from "../test-support/child-process.ts";

test("real MCP: a worker watches its task's pull request, and the reports reach its wait as typed mail", { timeout: 30_000 }, async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hive-pull-request-clients-"));
  const hive = new Hive(path.join(dir, "hive.db"), { routineBatchMs: 0 });
  const server = startServer({ port: 0, hive }); const base = `http://127.0.0.1:${await server.ready}`;
  const brain = hive.identity.join({ role: "brain" }), worker = hive.identity.join({ role: "worker", seniority: "mid" });
  // The project's worktree, whose git remotes are the repositories Server.app reads.
  hive.projects.updateProject(hive.identity.getAgent("human"), brain.agent.project!, { worktree: dir });
  const task = hive.tasks.assign(brain.agent, { requestId: randomUUID(), worker: worker.agent.name, contract: { objective: "Ship the importer",
    scope: [], nonGoals: [], acceptanceCriteria: ["Done"], dependencies: [], evidenceSeqs: [] } }).task as TaskSnapshot;
  markInboxRead(hive);
  const client = new Client({ name: "pull-request-fixture", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", path.join(root, "node_modules/tsx/dist/loader.mjs"), path.join(root, "src/cli.ts"), "mcp"], cwd: dir,
      env: childEnv({ PATH: process.env.PATH ?? "", HIVEMIND_TOKEN: worker.token, HIVEMIND_ROLE: "worker",
        HIVEMIND_HOME: path.join(dir, "identities"), HIVEMIND_URL: base }), stderr: "pipe" }));
    const raw = async (name: string, input: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: input });
      return { isError: result.isError === true, text: (result.content as { type: string; text: string }[]).find(c => c.type === "text")!.text };
    };
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "watch_pr"), "a worker's tool list has watch_pr");

    const watched = await raw("watch_pr", { taskId: task.id, repo: "Alpha/atlas", number: 12 });
    assert.equal(watched.isError, false, watched.text);
    const result = JSON.parse(watched.text) as WatchPrResult;
    assert.deepEqual([result.watch.taskId, result.watch.repo, result.watch.number, result.watch.watching], [task.id, "Alpha/atlas", 12, true]);
    assert.match(result.next, /Keep waiting for mail/);
    const again = JSON.parse((await raw("watch_pr", { taskId: task.id, repo: "Alpha/atlas", number: 12 })).text) as WatchPrResult;
    assert.deepEqual([again.watch.id, again.duplicate], [result.watch.id, true]);
    // The server checks what the short schema lets through, and says which field.
    for (const [input, reason] of [[{ repo: "--hostname=x/atlas", number: 12 }, /Invalid request field: repo/],
      [{ repo: "Alpha/atlas", number: 0 }, /Invalid request field: number/], [{ repo: "Alpha/atlas", number: 1.5 }, /Invalid request field: number/]] as const) {
      const refused = await raw("watch_pr", { taskId: task.id, ...input });
      assert.equal(refused.isError, true, JSON.stringify(input));
      assert.match(refused.text, reason);
    }

    // What Hivemind Server.app reads (its signed channel is tested in src/server/pull-requests.test.ts) wakes the worker.
    hive.pullRequests.report(result.watch.id, { snapshot: { state: "OPEN", mergeable: "MERGEABLE", head: "0123456789abcdef",
      url: "https://github.com/Alpha/atlas/pull/12", checks: { total: 2, pending: 0, failed: 1, failedNames: ["lint"], fingerprint: "a".repeat(64) }, reviews: [] } });
    const woke = await raw("wait");
    assert.equal(woke.isError, false, woke.text);
    const mail = (JSON.parse(woke.text) as { mail: WaitMailItem[] }).mail;
    assert.deepEqual(mail.map(item => [item.from, item.kind, item.eventType, item.rootId, item.body, item.pullRequest?.kind,
      item.pullRequest?.checks?.failedNames]), [["Human", "system", "action_required", task.id,
      "Pull request Alpha/atlas#12: checks failed (1 of 2) on 0123456: lint.", "checks_failed", ["lint"]]]);
  } finally {
    await client.close();
    await server.shutdown();
    hive.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
