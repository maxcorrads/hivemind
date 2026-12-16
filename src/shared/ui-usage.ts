import { z } from "zod";

/**
 * The local UI usage counter (docs/ui-usage.md). The web UI reports named events, a screen opened or an action taken,
 * and the server keeps one count per event per day. An event is only its name, from this catalog: no content, ids or
 * text. Nothing leaves the Mac. Human turns it off in Settings, and `hivemind usage` lists the counts.
 *
 * A screen is counted where the UI shows it: routes in web/ui-usage.ts (`routeEvents`), every sheet through
 * web/Modal.tsx's `usage`, the panels that name theirs and the sections `useSeenUsage` counts when they come into view.
 * An action is counted where it starts: the API calls in web/api.ts (its `countCalls` list), the terminal broker's
 * requests in web/use-terminal.ts and `trackUi` for the others.
 * The server stores only names from this list, so renaming or removing one leaves its old counts under the old name.
 */
export const UI_EVENTS = [
  // Where the UI runs, once per page load.
  "screen.app.browser", "screen.app.native", "screen.app.phone",
  // Routes (the location hash) and the search results.
  "screen.for-you.unread", "screen.for-you.activity", "screen.channel", "screen.dm", "screen.thread",
  "screen.tasks", "screen.tasks.all", "screen.needs-you", "screen.search", "screen.home", "screen.dms",
  // Panels and menus.
  "screen.channel.tasks", "screen.channel.terminal", "screen.terminal", "screen.task-timeline", "screen.settings",
  // Sections of a sheet, once per opening when they come into view: the agent panel's Lifecycle, and the Accounts
  // sheet's usage figures (only once an account shows some).
  "screen.agent.lifecycle", "screen.accounts.usage",
  // Sheets.
  "screen.quick-switcher", "screen.project-picker", "screen.launch", "screen.resume", "screen.launch.template",
  "screen.launch.clone", "screen.sessions", "screen.sessions.terminate", "screen.sessions.terminate-all", "screen.agent",
  "screen.agent.clear-context", "screen.agent.remove", "screen.accounts", "screen.accounts.remove", "screen.worker-templates",
  "screen.worker-templates.delete", "screen.authorization-rules", "screen.project.create", "screen.project.settings",
  "screen.channel.create", "screen.channel.invite", "screen.attachment", "screen.restart-recovery", "screen.help",
  // Messages and threads.
  "action.message.send", "action.message.attach-file", "action.message.react", "action.message.copy-link",
  "action.message.mark-unread", "action.thread.reply", "action.thread.status", "action.question.answer",
  // For you.
  "action.for-you.filter.all", "action.for-you.filter.direct", "action.for-you.filter.mention", "action.for-you.filter.thread",
  "action.for-you.filter.review", "action.for-you.mark-read", "action.for-you.mark-all-read",
  // Navigation.
  "action.quick-switcher.pick", "action.search.open-result", "action.channel.jump-to-unread",
  // Direct messages and channels.
  "action.dm.open", "action.dm.close", "action.dm.reopen", "action.channel.create", "action.channel.invite",
  "action.channel.archive", "action.channel.unarchive",
  // Tasks.
  "action.task.pause.soft", "action.task.pause.hard", "action.task.resume", "action.task.cancel", "action.task-timeline.export",
  // Agents.
  "action.agent.launch", "action.agent.launch.remote-host", "action.agent.launch.terminal-app", "action.agent.launch.template",
  "action.agent.wake-up", "action.agent.clear-context", "action.agent.edit-identity", "action.agent.remove",
  "action.agent.lifecycle.load-older",
  // Terminals, hosts and the server app.
  "action.terminal.open-in-terminal-app", "action.terminal.copy-attach-command", "action.terminal.terminate",
  "action.terminal.terminate-all", "action.hosts.retry", "action.hosts.show-log", "action.server.start",
  // Projects, templates, accounts and rules.
  "action.project.create", "action.project.update", "action.project.delete", "action.worker-template.create",
  "action.worker-template.update", "action.worker-template.delete", "action.account.create", "action.account.update",
  "action.account.remove", "action.account.reorder", "action.account.policy", "action.authorization-rules.save",
  "action.needs-you.settings",
  // Settings.
  "action.settings.theme.light", "action.settings.theme.dark", "action.settings.layout.rail", "action.settings.layout.unified",
  "action.settings.desktop-notifications", "action.settings.auto-archive.on", "action.settings.auto-archive.off",
] as const;
export type UiEvent = (typeof UI_EVENTS)[number];
export type UiScreen = Extract<UiEvent, `screen.${string}`>;

const KNOWN: ReadonlySet<string> = new Set(UI_EVENTS);
export function isUiEvent(name: string): name is UiEvent {
  return KNOWN.has(name);
}

/** Counts older than this many days are deleted by the maintenance pass. */
export const UI_USAGE_RETENTION_DAYS = 90;
/** The window `hivemind usage` lists by default, and the longest one it takes (nothing older is kept). */
export const UI_USAGE_DEFAULT_DAYS = 28;
/** The most one batch adds to one event: a page sends its counts every few seconds. */
export const UI_USAGE_MAX_BATCH_COUNT = 1000;

/**
 * Human's setting, shared by every window. `revision` moves on with each change, so a page knows which setting its
 * counts were made under, and an older answer never replaces a newer one.
 */
export type UiUsagePolicy = { enabled: boolean; revision: number };

/**
 * One batch from the UI (`POST /api/ui/usage`): a count per event name, and the revision of the setting the page
 * counted them under. The server drops the whole batch unless that is the current revision and it is on, so what a
 * window counted while the counter was off (it had not heard yet) is never stored. A name not in the catalog (a page
 * older or newer than the server) is dropped, never stored.
 */
export const uiUsageBatchSchema = z.object({
  counts: z.record(z.string().min(1).max(80), z.number().int().min(1).max(UI_USAGE_MAX_BATCH_COUNT))
    .refine(counts => Object.keys(counts).length <= UI_EVENTS.length, { message: "Too many events" }),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export type UiUsageBatch = z.infer<typeof uiUsageBatchSchema>;

/** One event over a window: its count and on how many days it happened. */
export type UiUsageRow = { event: string; count: number; days: number };
/**
 * The counts over a window of whole local days, `from` to `to` (YYYY-MM-DD, `to` being today). `events` lists every
 * catalog event, used or not, then any stored name the catalog no longer has, most used first. `since` is the first
 * day anything was counted (null before the first count), so zeros before it mean nothing.
 */
export type UiUsageReport = {
  enabled: boolean;
  days: number;
  from: string;
  to: string;
  since: string | null;
  events: UiUsageRow[];
};

/** The local calendar day of `at` (YYYY-MM-DD): counts are per day as the Mac's clock shows it. */
export function usageDay(at: number | Date): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The local day `days` calendar days before the day of `now` (DST-safe: it moves by calendar days, not hours). */
export function usageDayBefore(now: number, days: number): string {
  const date = new Date(now);
  return usageDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() - days));
}
