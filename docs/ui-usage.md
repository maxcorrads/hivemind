# UI usage counter

Many features of the Human UI leave nothing behind when they are used: the quick switcher, the search page, the For you
filters, Mark unread, closing and reopening DMs, the in-app terminal, the task timeline, the Terminals sheet. To judge
whether such a feature earns its place, Hivemind counts how often each screen is opened and each action is taken, on
your Mac only.

## What is counted

The web UI (in a browser and in Hivemind.app) reports named events of two kinds:

- **Screens**: `screen.…`, counted each time one opens. A route change (For you, a channel, a DM, a thread, Tasks, All
  tasks, Needs you, the search results), a sheet (Launch agent, Accounts, Terminals, the agent panel, the quick switcher
  and every other sheet), a channel's Tasks or Terminal tab, the task timeline, the in-app terminal and the Settings
  menu. `screen.app.browser` or `screen.app.native` counts each page load, and `screen.app.phone` the ones on a phone
  layout. Only the route the desk shows is counted: a link to a deleted channel or without its project counts the
  screen it lands on, once, and a hive with no project (which shows only "No projects") counts no route.
- **Sections**: two parts of a sheet are counted on their own, once per opening, the first time they come into view:
  the agent panel's Lifecycle (`screen.agent.lifecycle`) and the Accounts sheet's usage figures
  (`screen.accounts.usage`, only once an account shows some; accounts with no usage yet do not count).
- **Actions**: `action.…`, counted each time Human starts one. Sending, replying, attaching a file, reacting, copying a
  message link, marking unread, answering a question, the For you filters, picking in the quick switcher, opening a
  search result, jumping to unread, opening, closing and reopening DMs, creating, inviting to, archiving and unarchiving
  channels, pausing, resuming and cancelling tasks, exporting a timeline, launching agents (and whether on a remote host
  or in Terminal.app), Wake up, clearing context, editing and removing agents, the Terminals sheet's actions, retrying a
  host, showing the Hosts log, starting the server, the changes to projects, worker templates, accounts, authorization
  rules and Needs you settings, and the theme, layout, notification and auto-archive settings.

An event is its name and nothing else: no message text, channel, agent, project, task, id or search query. The server
keeps one count per event name per day (the Mac's local calendar day) and stores only names from the catalog in
[`src/shared/ui-usage.ts`](../src/shared/ui-usage.ts); any other name it receives is dropped.

## What leaves the Mac

Nothing. The page sends its counts to the Hivemind server on `127.0.0.1` every few seconds while you use it (and when
the page is hidden or closed), and the server writes them to `hive.db`. Hivemind makes no network call for it.

## Turning it off

The counter is on by default. **Settings → Count UI usage** turns it off and on again; the setting is stored on the
server and applies to every window: each change reaches every open window at once. While it is off nothing is counted,
and what a page had not sent yet is discarded. Each change moves the setting's revision on, and a page sends its counts
with the revision it counted them under: the server drops a batch of any other revision, so what a window counted
while the counter was off (before it heard) is never stored, even when the counter is on again by the time it arrives.
Counts already stored stay until retention deletes them.

## Retention

The maintenance pass of `hivemind serve` deletes the counts of days more than 90 days before today. This window is
the counter's own: `HIVEMIND_RETENTION_DAYS`, which governs the operational logs, does not change it. See
[Retention and maintenance](storage-and-backup.md#retention-and-maintenance).

## Reading the counts

```bash
hivemind usage              # the last 28 days, today included
hivemind usage --days 14    # any window from 1 to 90 days
hivemind usage --json       # the same report as JSON
```

The command reads `hive.db` in `HIVEMIND_HOME` directly: it needs no running server and no agent token. It opens the
database read only, so it never upgrades its schema nor changes anything in the home, and it runs beside a running
server of any version. A hive that no server with the counter has opened yet has nothing to read: the command says so
(`--json` prints `null`). It lists every event of the catalog, used or not, most used first, with the number of days it
was used on, and says since when anything has been counted, so a zero before that day means nothing:

```text
UI usage, 2026-11-19 to 2026-12-16 (28 days): counter on; counting since 2026-11-25.
count  days  event
  412    20  screen.channel
   37    11  screen.quick-switcher
    0     0  screen.search
```

An event a later release no longer counts keeps its stored counts and is listed as `(no longer counted)`. Let the
counter run for two to four weeks of normal use before judging a feature by it. A development build (`npm run dev`)
runs React's checks, which open every sheet twice, so judge by the counts of the apps or a production build.

## Adding a screen or an action

- **Routes** are counted in one place, `routeEvents` in [`web/ui-usage.ts`](../web/ui-usage.ts), from the location hash
  once the desk shows it (`useRouteUsage` in `web/App.tsx`).
- **Sheets** are counted by [`web/Modal.tsx`](../web/Modal.tsx): every `<Modal>` names its screen in `usage`, which the
  type checker requires.
- **Actions that call the server** are counted in one place, the `countCalls` list at the end of
  [`web/api.ts`](../web/api.ts); the terminal broker's requests are counted in `web/use-terminal.ts`.
- **A section of a sheet** gives the element `useSeenUsage("…")` returns as its `ref`: it counts once per opening, when
  the element first comes into view.
- **Anything else** calls `trackUi("…")` where it happens.

Each name must be in `UI_EVENTS` in [`src/shared/ui-usage.ts`](../src/shared/ui-usage.ts); the type checker rejects any
other. Renaming an event starts a new count under the new name.

## API

- `POST /api/ui/usage` with `{ "counts": { "screen.search": 2 }, "revision": 0 }` adds to today's counts and answers
  `{ "recorded": 2 }` (0 while the counter is off or when `revision` is not the setting's current one). Each count is
  1 to 1000.
- `POST` and `DELETE /api/ui/settings/ui-usage` turn the counter on and off and answer the setting,
  `{ "enabled": false, "revision": 1 }`; `GET /api/ui/snapshot` carries it as `uiUsage`, and each change is published to
  every window as a `ui-usage` event with the same fields.

Both are Human routes, behind the [local Human session](local-human-security.md). Migration 58 (`ui_usage`) adds the
`ui_usage` and `ui_usage_policy` tables (the setting and its revision); see
[Storage, backup and restore](storage-and-backup.md#schema-migrations).
