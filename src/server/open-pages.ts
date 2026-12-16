import type { NeedsYouView } from "../shared/needs-you.ts";
import type { TaskSnapshot } from "../shared/tasks.ts";

/*
 * Task dependencies and task pause are gone (#474), but a Human page opened before the upgrade still runs the old web
 * bundle when it reconnects. Its task card joins `contract.dependencies`, and threw without it; its Needs you adds
 * `running.paused` to decide whether a project shows. What the Human UI reads of a task (a thread's task and the
 * `task` event) and Needs you carry both, empty, for one release. Agents never get them. Delete this file, and its uses,
 * in the release after the one that ships #474.
 */

export function forOpenPagesTask(task: TaskSnapshot): TaskSnapshot {
  return { ...task, contract: { ...task.contract, dependencies: [] } as TaskSnapshot["contract"] };
}

export function forOpenPagesNeedsYou(view: NeedsYouView): NeedsYouView {
  return { ...view, projects: view.projects.map(group => ({ ...group, running: { ...group.running, paused: 0 } })) };
}
