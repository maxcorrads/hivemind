import type { Snapshot } from "./api.ts";

export type InboxBox = "unread" | "all";

export type Sel =
  | { kind: "inbox"; project: string; box?: InboxBox }
  /** Project tasks or all projects when `project` is null; `channel` filters a project's tasks to that channel. */
  | { kind: "tasks"; project: string | null; channel?: string }
  /** Needs you (docs/needs-you.md): what waits for Human in every project; it belongs to no project. */
  | { kind: "needs-you"; project: null }
  /** Supervision statistics (docs/supervision.md): over all projects, or one chosen in the view; no project's own view. */
  | { kind: "supervision"; project: null }
  /** Mobile list screens (#223): a project's channels (`#/home/<project>`) and its direct messages (`#/dms/<project>`). */
  | { kind: "home"; project: string }
  | { kind: "dms"; project: string }
  | { kind: "channel"; id: string; thread?: string | null };

export function parseHash(hash: string = location.hash): Sel {
  const raw = hash.replace(/^#/, "") || "/c/general";
  const parts = raw.split("/").filter(Boolean);
  if (parts[0] === "inbox") {
    return {
      kind: "inbox",
      project: parts[1] ? decodeURIComponent(parts[1]) : "",
      box: parts[2] === "all" ? "all" : "unread",
    };
  }
  if (parts[0] === "tasks") {
    const project = parts[1] ? decodeURIComponent(parts[1]) : null;
    return project && parts[2] === "c" && parts[3] ? { kind: "tasks", project, channel: decodeURIComponent(parts[3]) } : { kind: "tasks", project };
  }
  if (parts[0] === "needs-you") return { kind: "needs-you", project: null };
  if (parts[0] === "supervision") return { kind: "supervision", project: null };
  // The Decisions view and the Routing log were removed: their old links open the project's For you.
  if (parts[0] === "decisions" || parts[0] === "routing-log" || parts[0] === "jev")
    return { kind: "inbox", project: parts[1] ? decodeURIComponent(parts[1]) : "", box: "unread" };
  if (parts[0] === "home" || parts[0] === "dms") return { kind: parts[0], project: parts[1] ? decodeURIComponent(parts[1]) : "" };
  // A channel's Tasks tab was removed: its old links open the project's Tasks view filtered to the channel (repairSel
  // fills in the project).
  if (parts[1] && parts[2] === "tasks") return { kind: "tasks", project: "", channel: decodeURIComponent(parts[1]) };
  if (parts[1]) {
    const thread = parts[2] === "t" && parts[3] ? decodeURIComponent(parts[3]) : undefined;
    return { kind: "channel", id: decodeURIComponent(parts[1]), thread };
  }
  return { kind: "channel", id: "general" };
}

/** The location hash (without `#`) that `parseHash` reads back as `sel`. */
export function hashFor(sel: Sel): string {
  return sel.kind === "inbox"
    ? `${sel.project ? `/inbox/${encodeURIComponent(sel.project)}` : "/inbox"}${sel.box === "all" ? "/all" : ""}`
    : sel.kind === "tasks" ? (sel.channel && !sel.project
      // An old channel tasks link keeps its form until repairSel finds the channel's project.
      ? `/c/${encodeURIComponent(sel.channel)}/tasks`
      : `/tasks${sel.project ? `/${encodeURIComponent(sel.project)}` : ""}${sel.channel ? `/c/${encodeURIComponent(sel.channel)}` : ""}`)
    : sel.kind === "needs-you" ? "/needs-you"
    : sel.kind === "supervision" ? "/supervision"
    : sel.kind !== "channel"
      ? `/${sel.kind}${sel.project ? `/${encodeURIComponent(sel.project)}` : ""}`
      : `/c/${encodeURIComponent(sel.id)}${sel.thread ? `/t/${encodeURIComponent(sel.thread)}` : ""}`;
}

export function setHash(sel: Sel) {
  location.hash = hashFor(sel);
}

/**
 * A valid replacement when `sel` points at a project or channel the snapshot no longer has; null when it is fine.
 * Replacements land in `preferred` (the project last shown in this browser) while it exists, else the first project.
 */
export function repairSel(sel: Sel, snap: Pick<Snapshot, "projects" | "channels">, preferred?: string | null): Sel | null {
  const fallback = snap.projects.find((p) => p.slug === preferred) ?? snap.projects[0];
  if (sel.kind === "tasks" && sel.channel !== undefined) {
    // A task list filtered to a channel belongs to the channel's project; a deleted channel lifts the filter.
    const channel = snap.channels.find((c) => c.id === sel.channel);
    if (channel && snap.projects.some((p) => p.slug === channel.project))
      return channel.project === sel.project ? null : { kind: "tasks", project: channel.project, channel: channel.id };
    return repairSel({ kind: "tasks", project: sel.project }, snap, preferred) ?? { kind: "tasks", project: sel.project };
  }
  if ((sel.kind === "tasks" && sel.project === null) || sel.kind === "needs-you" || sel.kind === "supervision") return null;
  if (sel.kind !== "channel") {
    if (!sel.project) return fallback ? { ...sel, project: fallback.slug } : null;
    if (snap.projects.some((p) => p.slug === sel.project)) return null;
    return fallback ? { ...sel, project: fallback.slug } : { ...sel, project: "" };
  }
  if (snap.channels.some((c) => c.id === sel.id)) return null;
  return fallback ? { kind: "inbox", project: fallback.slug } : { kind: "inbox", project: "" };
}
