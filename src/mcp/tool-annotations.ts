import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ToolName } from "./tool-text.ts";

/**
 * MCP annotations of every tool: what a client may assume about a call before it runs it. Clients act on them (Codex
 * decides from them whether to ask the person, Claude Code runs read-only calls side by side), so each one states what
 * the server does, never what would be convenient. The rules, and what each client does with them, are in
 * docs/agent-connection.md ("Tool annotations").
 *
 * - Read-only: the call changes nothing in the hive, on disk or anywhere else. The caller's own presence and activity,
 *   which every request records, do not count. src/mcp/tool-annotations.test.ts holds every read-only tool to this.
 * - Destructive: the call can end, cancel or discard something that is not the caller's own to set again: another
 *   session, a worker's terminal, a worker's task memory.
 * - Repeatable: the same call again succeeds, answers the same and changes nothing more.
 * - Outside: the call reaches a system of the agent's choosing outside the hive. No tool does: watch_pr leads to reads
 *   of GitHub, but only of the repositories Human chose for the project (the git remotes of its worktree).
 */
const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const writes = ({ destructive = false, repeatable = false } = {}): ToolAnnotations =>
  ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: repeatable, openWorldHint: false });

export const TOOL_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  // resume cuts off the earlier session of that name; another process resuming it gets a new session each time.
  join: writes({ destructive: true }),
  whoami: READS,
  agents: READS,
  channels: READS,
  search: READS,
  history: READS,
  expand_digest: READS,
  // Without requestId every call posts another message.
  send: writes(),
  // Without requestId every call posts another question set.
  ask_human: writes(),
  // The same decision again answers the same; another is refused.
  decide_authorization: writes({ repeatable: true }),
  assign_task: writes({ repeatable: true }),
  job_event: writes({ repeatable: true }),
  worker_templates: READS,
  request_worker: writes({ repeatable: true }),
  // Closes the worker's terminal and starts it again.
  relaunch_worker: writes({ destructive: true, repeatable: true }),
  // Archives the worker and closes its terminal.
  release_worker: writes({ destructive: true, repeatable: true }),
  get_handoffs: READS,
  get_task: READS,
  get_task_timeline: READS,
  // An accepted review archives a task-bound worker and closes its terminal.
  task_event: writes({ destructive: true, repeatable: true }),
  // Records a watch in the hive. Server.app's later reads, with Human's own gh, change nothing on GitHub and only ever
  // read a repository that is a git remote of the project's worktree, which Human set: not one of the agent's choosing.
  // Not repeatable: the same call after a close (or a refusal, or the end of a revised task) starts the watch again.
  watch_pr: writes(),
  // Offers mail: it records the delivery and moves the inbox on.
  wait: writes(),
  ack_delivery: writes({ repeatable: true }),
  // The same name is refused the second time.
  create_channel: writes(),
  set_thread_status: writes({ repeatable: true }),
  // Every call posts another "invited" line.
  invite: writes(),
  // Tells a worker to discard its task memory; every call sends the order again.
  clear_context: writes({ destructive: true }),
  attach: writes(),
  // Writes the file into .hivemind-inbox of the workspace, at the same path every time.
  fetch_file: writes({ repeatable: true }),
  react: writes({ repeatable: true }),
};
