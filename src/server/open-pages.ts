import { NEEDS_YOU_NEWER_KINDS, type NeedsYouView } from "../shared/needs-you.ts";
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

/**
 * Needs you for a page that shows the newer item kinds it names (NEEDS_YOU_KINDS_HEADER, a comma list; src/shared/
 * needs-you.ts NEEDS_YOU_NEWER_KINDS) and no other: a page opened before the upgrade that brought one runs the old bundle,
 * which takes a kind it does not know for a disconnected agent's card and throws on it. The view it gets leaves them out,
 * and its count with them, so its headline says what it shows. Its sidebar count, from the `needs-you` events every page
 * shares, still counts them until it reloads. Unlike the rest of this file, this stays: every newer kind goes through it.
 */
export function forPageNeedsYou(view: NeedsYouView, shown: string | undefined): NeedsYouView {
  const names = new Set((shown ?? "").split(",").map(name => name.trim()));
  const hidden = new Set<string>(NEEDS_YOU_NEWER_KINDS.filter(kind => !names.has(kind)));
  if (!hidden.size) return view;
  let removed = 0;
  const projects = view.projects.map(group => {
    const items = group.items.filter(item => !hidden.has(item.kind));
    removed += group.items.length - items.length;
    return items.length === group.items.length ? group : { ...group, items };
  });
  return removed ? { ...view, projects, count: view.count - removed } : view;
}
