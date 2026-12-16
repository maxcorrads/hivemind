import type { AgentWork } from "../src/shared/tasks.ts";
import type { Agent, Channel, Project } from "../src/shared/types.ts";
import type { Snapshot } from "./api.ts";
import { agentRuntime } from "./agent-runtime.ts";
import { relativeTime } from "./RelativeTime.tsx";
import { hashFor, parseHash, type Sel } from "./selection.ts";

// Project rail, quick switcher, roster status and page title: pure helpers
// over the snapshot so the components stay thin and the rules are testable.

const PROJECT_KEY = "hivemind-project";
const VIEWS_KEY = "hivemind-project-views";

/** The project last shown in this browser, if any. */
export function loadSelectedProject(): string | null {
  try { return localStorage.getItem(PROJECT_KEY) || null; } catch { return null; }
}

export function saveSelectedProject(slug: string) {
  try { localStorage.setItem(PROJECT_KEY, slug); } catch { /* storage unavailable: the rail still works for this tab */ }
}

function loadViews(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
  } catch { return {}; }
}

/** Remembers the view last open in a project, so switching back returns to it. */
export function saveProjectView(slug: string, sel: Sel) {
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify({ ...loadViews(), [slug]: hashFor(sel) })); } catch { /* see above */ }
}

/**
 * Where selecting `slug` on the rail goes: Needs you while something of that project waits there
 * (docs/needs-you.md#the-view), else its last view while that still exists in the project, else For you.
 */
export function projectLanding(slug: string, snap: Pick<Snapshot, "channels"> & Partial<Pick<Snapshot, "projects" | "needsYou">>): Sel {
  const id = snap.projects?.find(project => project.slug === slug)?.id;
  if (id !== undefined && (snap.needsYou?.projects?.[id] ?? 0) > 0) return { kind: "needs-you", project: null };
  const saved = loadViews()[slug];
  const view = typeof saved === "string" ? parseHash(saved) : null;
  if (view?.kind === "channel" && snap.channels.some(channel => channel.id === view.id && channel.project === slug)) return view;
  if (view && view.kind !== "channel" && view.kind !== "needs-you") return { ...view, project: slug };
  return { kind: "inbox", project: slug };
}

/** DMs between the Human and one agent; conversations between agents never count as the Human's unread. */
export const isHumanDm = (channel: Channel) => channel.type === "dm" && channel.memberIds.includes("human");

export type ProjectAttention = {
  /**
   * The unread For you messages: mentions of the Human, replies in its threads, its task events and every message in
   * its DMs, each once (the server's For you count already holds the DMs).
   */
  alerts: number;
  /** Any unread message in an active channel or a Human DM. */
  unread: boolean;
};

export function projectAttention(snap: Pick<Snapshot, "channels" | "unread" | "mentionCounts" | "archivedChannelIds">,
  slug: string): ProjectAttention {
  const archived = new Set(snap.archivedChannelIds ?? []);
  let unread = false;
  for (const channel of snap.channels) {
    if (channel.project !== slug || !(snap.unread[channel.id] ?? 0)) continue;
    if (isHumanDm(channel) || (channel.type !== "dm" && !archived.has(channel.id))) unread = true;
  }
  return { alerts: snap.mentionCounts[slug] ?? 0, unread };
}

/**
 * The unread For you messages that are question sets still open, which Needs you counts too: one project's, or every
 * project's. A count that adds alerts and what waits in Needs you subtracts these, so one unanswered question is one.
 */
export function unreadWaiting(snap: Pick<Snapshot, "projects" | "questionUnread">, slug?: string): number {
  const counts = snap.questionUnread ?? {};
  return slug !== undefined ? counts[slug] ?? 0 : snap.projects.reduce((sum, project) => sum + (counts[project.slug] ?? 0), 0);
}

/** The count shown in the browser tab: every project's alerts. */
export function attentionTotal(snap: Pick<Snapshot, "projects" | "channels" | "unread" | "mentionCounts" | "archivedChannelIds">) {
  return snap.projects.reduce((sum, project) => sum + projectAttention(snap, project.slug).alerts, 0);
}

/**
 * The page title, which Hivemind.app shows as its window title: everything that asks for Human (alerts and what waits
 * in Needs you) as the count, and what waits in Needs you named: "(5) hivemind · 3 need you".
 */
export function documentTitle(count: number, needsYou = 0) {
  const total = count + needsYou;
  const title = total > 0 ? `(${total > 99 ? "99+" : total}) hivemind` : "hivemind";
  return needsYou > 0 ? `${title} · ${needsYou > 99 ? "99+" : needsYou} ${needsYou === 1 ? "needs" : "need"} you` : title;
}

/** Up to two letters for a project's rail icon. */
export function projectInitials(name: string) {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

/** One line under an agent's name: its current task and state, what it waits on, or idle/offline. */
export function agentStatusLine(agent: Agent, work?: AgentWork): string | null {
  return agentRuntime(agent, null, { native: false, tmux: null, broker: null, sessions: null,
    lastError: null }, work).statusLine;
}

/**
 * Where a DM's peer is, in its header: its status line as the roster says it, and when it was last active ("working:
 * Ship the settings page · active 4m ago"); an agent that is offline, when it was last seen.
 */
export function dmPeerStatus(peer: Agent, work: AgentWork | undefined, now = Date.now()): string {
  if (peer.removedAt != null) return "removed";
  if (peer.archivedAt != null) return "archived";
  const line = agentStatusLine(peer, work) ?? (peer.online ? "online" : "offline");
  const active = peer.activity?.lastActiveAt;
  const when = peer.online && active !== undefined ? `active ${relativeTime(active, now)}`
    : !peer.online && peer.lastSeenAt > 0 ? `last seen ${relativeTime(peer.lastSeenAt, now)}` : null;
  return when ? `${line} · ${when}` : line;
}

/** The quick switcher's shortcut as this platform writes it. */
export const SWITCHER_SHORTCUT = typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

export type SwitchItem =
  | { key: string; kind: "project"; label: string; hint: string; project: Project }
  | { key: string; kind: "channel" | "dm"; label: string; hint: string; channel: Channel; unread: number }
  | { key: string; kind: "agent"; label: string; hint: string; agent: Agent };

const KIND_ORDER = { channel: 0, dm: 1, agent: 2, project: 3 } as const;

function score(label: string, q: string): number | null {
  const text = label.toLowerCase();
  if (text.startsWith(q)) return 0;
  if (new RegExp(`[\\s#_,.-]${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text)) return 1;
  return text.includes(q) ? 2 : null;
}

/**
 * Quick switcher entries for `query`: channels, DMs, agents and projects of the
 * whole hive, best match first and the current project ahead of others. An
 * empty query lists the current project's conversations, unread first.
 */
export function switcherItems(snap: Pick<Snapshot, "projects" | "channels" | "agents" | "unread" | "archivedChannelIds">,
  query: string, currentProject: string, limit = 50): SwitchItem[] {
  const projectName = (slug: string | null) => snap.projects.find(project => project.slug === slug)?.name ?? slug ?? "";
  const archived = new Set(snap.archivedChannelIds ?? []);
  const withHuman = new Set(snap.channels.filter(isHumanDm).flatMap(channel => channel.memberIds));
  const items: Array<{ item: SwitchItem; home: boolean; recent: boolean }> = [];
  for (const channel of snap.channels) {
    const dm = channel.type === "dm", unread = snap.unread[channel.id] ?? 0;
    const hint = [projectName(channel.project), dm && !isHumanDm(channel) ? "between agents" : "",
      archived.has(channel.id) ? "archived" : ""].filter(Boolean).join(" · ");
    items.push({ item: { key: `c:${channel.id}`, kind: dm ? "dm" : "channel", label: dm ? channel.name : `# ${channel.name}`, hint, channel, unread },
      home: channel.project === currentProject, recent: !archived.has(channel.id) && (!dm || isHumanDm(channel)) });
  }
  for (const agent of snap.agents) {
    // A DM with the Human already stands for this agent.
    if ((agent.role !== "brain" && agent.role !== "worker") || withHuman.has(agent.id)) continue;
    items.push({ item: { key: `a:${agent.id}`, kind: "agent", label: agent.name, hint: `${agent.role} · ${projectName(agent.project)}`, agent },
      home: agent.project === currentProject, recent: false });
  }
  for (const project of snap.projects)
    items.push({ item: { key: `p:${project.slug}`, kind: "project", label: project.name, hint: "project", project },
      home: project.slug === currentProject, recent: project.slug !== currentProject });
  const q = query.trim().toLowerCase().replace(/^#\s*/, "");
  const ranked = items.flatMap(({ item, home, recent }) => {
    if (!q) {
      // Nothing typed: this project's live conversations (unread first), then the other projects.
      if (item.kind === "project") return recent ? [{ item, rank: 2 }] : [];
      return home && recent ? [{ item, rank: item.kind !== "agent" && item.unread ? 0 : 1 }] : [];
    }
    const s = score(item.label.replace(/^# /, ""), q);
    return s === null ? [] : [{ item, rank: s * 2 + (home ? 0 : 1) }];
  });
  ranked.sort((a, b) => a.rank - b.rank || KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind] || a.item.label.localeCompare(b.item.label));
  return ranked.slice(0, limit).map(({ item }) => item);
}

/** The project picker behind the sidebar's project card: every project matching `query`, the current one first. */
export function projectSwitchItems(snap: Pick<Snapshot, "projects">, query: string, currentProject: string): SwitchItem[] {
  const q = query.trim().toLowerCase();
  return snap.projects
    .flatMap(project => {
      const rank = q ? score(project.name, q) : 0;
      return rank === null ? [] : [{ project, rank }];
    })
    .sort((a, b) => a.rank - b.rank || Number(b.project.slug === currentProject) - Number(a.project.slug === currentProject)
      || a.project.name.localeCompare(b.project.name))
    .map(({ project }) => ({ key: `p:${project.slug}`, kind: "project" as const, label: project.name,
      hint: project.slug === currentProject ? "current" : "", project }));
}
