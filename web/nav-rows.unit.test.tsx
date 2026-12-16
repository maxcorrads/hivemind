import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent, Channel } from "../src/shared/types.ts";
import type { Snapshot } from "./api.ts";
import { AgentList } from "./AgentList.tsx";
import { ChannelItem, ChannelRow } from "./ChannelNav.tsx";
import { ProjectRail } from "./ProjectRail.tsx";
import { QuickSwitcher } from "./QuickSwitcher.tsx";
import { SettingsMenu, type SettingsMenuProps } from "./SettingsMenu.tsx";

const channel = (patch: Partial<Channel>): Channel => ({ id: "c", name: "general", type: "public", topic: null, createdBy: "human", createdAt: 0,
  memberIds: ["human"], projectId: "p", project: "example", ...patch });
const agent = (patch: Partial<Agent>): Agent => ({ id: "a", name: "Atlas", role: "brain", seniority: null, focus: null, online: true, lastSeenAt: 0,
  createdAt: 0, projectId: "p", project: "example", ...patch });
const noop = () => {};

test("a channel row draws its icon but still reads as \"# name\"; a DM shows its agent without renaming the row", () => {
  const html = renderToStaticMarkup(<ChannelItem ch={channel({ type: "private" })} unread={0} active={false} onClick={noop} onUnread={noop} />);
  assert.match(html, /lucide-lock/);
  assert.match(html, /<span><span class="sr-only"># <\/span>general<\/span>/);
  const dm = renderToStaticMarkup(<ChannelItem ch={channel({ type: "dm", name: "Atlas" })} unread={0} active={false}
    peer={agent({})} onClick={noop} onUnread={noop} />);
  assert.match(dm, /<span class="nav-avatar" aria-hidden="true"><span class="avatar xs role-brain"[^>]*data-on="1"/);
  assert.match(dm, /<span>Atlas<\/span><\/button>/);
});

test("sidebar rows: bold with a dot for unread, a number only for For you, a muted channel only its number (#461); each badge is named by its count first", () => {
  const row = (props: { unread: number; forYou?: number; muted?: boolean }) =>
    renderToStaticMarkup(<ChannelItem ch={channel({})} active={false} onClick={noop} onUnread={noop} {...props} />);
  const plain = row({ unread: 4 });
  assert.match(plain, /^<div class="nav  unread ">/);
  assert.match(plain, /aria-label="4 unread in general: jump to last unread message"><i class="unread-dot" aria-hidden="true"><\/i><\/button>/);
  assert.doesNotMatch(plain, /<em>/, "no number without For you messages");
  const mentioned = row({ unread: 4, forYou: 2 });
  assert.match(mentioned, /^<div class="nav  unread ">/);
  assert.match(mentioned, /aria-label="2 for you in general: jump to the latest message for you"><em>2<\/em><\/button>/);
  assert.doesNotMatch(mentioned, /unread-dot/);
  assert.match(row({ unread: 1, forYou: 120 }), /aria-label="99\+ for you in general: jump to the latest message for you"><em>99\+<\/em>/);
  const muted = row({ unread: 4, muted: true });
  assert.match(muted, /^<div class="nav   muted">/, "muted: not bold");
  assert.doesNotMatch(muted, /unread-jump|unread-dot/, "muted: no dot");
  assert.match(muted, /general<span class="sr-only">, muted<\/span><\/span><\/button><svg[^>]*lucide-bell-off/);
  // A muted row is named outright, so every browser reads the same name (Chromium spaced ", muted" off the content).
  assert.match(muted, /<button type="button" class="nav-open" aria-label="# general, muted">/);
  assert.match(plain, /<button type="button" class="nav-open">/, "others are named by their content");
  const mutedMention = row({ unread: 4, forYou: 1, muted: true });
  assert.match(mutedMention, /^<div class="nav   muted">/);
  assert.match(mutedMention, /<em>1<\/em>/, "a muted channel still numbers what is For you");
  assert.doesNotMatch(row({ unread: 0 }), /unread-jump/);
});

test("a channel row's ··· menu mutes or unmutes it", () => {
  const menu = (muted: boolean) => renderToStaticMarkup(<ChannelRow ch={channel({})} unread={0} muted={muted} active={false} menuOpen
    onClick={noop} onMenu={noop} onMute={noop} onUnread={noop} />);
  assert.match(menu(false), /aria-label="Channel actions for general"[^>]*>.*role="menu" aria-label="Channel actions for general"/);
  assert.match(menu(false), /role="menuitem">Mute channel<\/button>/);
  assert.match(menu(true), /role="menuitem">Unmute channel<\/button>/);
});

test("the project rail numbers For you and dots other unread messages, muted channels left out", () => {
  const projects = [{ id: "p", slug: "example", name: "Example Place", worktree: null, createdAt: 0 },
    { id: "q", slug: "other", name: "Other", worktree: null, createdAt: 0 }];
  const channels = [channel({ id: "c" }), channel({ id: "d", projectId: "q", project: "other" })];
  const rail = (reads: Partial<Snapshot>) => renderToStaticMarkup(<ProjectRail snap={{ projects, channels, unread: {}, mentionCounts: {},
    archivedChannelIds: [], ...reads } as unknown as Snapshot} selectedProject="example" onSelect={noop} onNewProject={noop} />);
  const marks = rail({ unread: { c: 5, d: 2 }, mentionCounts: { example: 3 } });
  assert.match(marks, /Example Place, 3 unread for you<\/span>.*<em class="rail-badge" aria-hidden="true">3<\/em>/);
  assert.match(marks, /Other, unread messages<\/span>.*<i class="rail-dot" aria-hidden="true"><\/i>/);
  assert.doesNotMatch(rail({ unread: { d: 2 }, mutedChannelIds: ["d"] }), /rail-dot|rail-badge/);
});

test("roster rows put role and status on the name line", () => {
  const html = renderToStaticMarkup(<AgentList projectName="Example" queued={{}} onOpen={noop} onAskClear={noop} onAskRemove={noop}
    agents={[agent({}), agent({ id: "w", name: "Forge", role: "worker", seniority: "senior", focus: "frontend", online: false })]}
    work={{ w: { assigned: 1, delegated: 0, toReview: 0, task: { state: "blocked", needed: "API contract", objective: "UI" } } as never }} />);
  assert.match(html, /<span class="pn" title="Atlas">Atlas<\/span><span class="person-role">brain<\/span><span class="person-status "/);
  assert.match(html, /<i class="sdot " aria-hidden="true"><\/i>.*Forge.*<span class="person-role">senior<\/span><span class="person-status blocked"[^>]*>blocked: API contract</);
  assert.match(html, /<span class="person-meta"><span class="focus" title="frontend">frontend<\/span><\/span>/);
});

test("the project rail holds Help, Settings and the Human only when it is given the settings", () => {
  const snap = { projects: [{ id: "p", slug: "example", name: "Example Place", worktree: null, createdAt: 0 }], channels: [], unread: {}, mentionCounts: {},
    archivedChannelIds: [] } as unknown as Snapshot;
  const bare = renderToStaticMarkup(<ProjectRail snap={snap} selectedProject="example" onSelect={noop} onNewProject={noop} />);
  assert.match(bare, /class="rail-project active "[^>]*aria-current="page"[^>]*><span class="sr-only">Example Place<\/span>/);
  assert.doesNotMatch(bare, /rail-tools|tools-menu/);
  const settings = { theme: "light", onToggleTheme: noop, layout: "rail", onLayout: noop,
    onHelp: noop, notifications: { supported: false, enabled: false, blocked: false, toggle: async () => {} } } as unknown as SettingsMenuProps;
  const full = renderToStaticMarkup(<ProjectRail snap={snap} selectedProject="example" onSelect={noop} onNewProject={noop} settings={settings} live />);
  assert.match(full, /class="rail-tools"><button type="button" class="icon-btn" title="How to join" aria-label="Help">/);
  assert.match(full, /class="tools-menu"/);
  assert.match(full, /role="img" aria-label="You are Human"[^>]*>Hu<i class="sdot ok"/);
});

test("the settings menu shows the auto-archive toggle with its state once the snapshot knows it", () => {
  const base = { theme: "light", onToggleTheme: noop, layout: "rail", onLayout: noop,
    onHelp: noop, notifications: { supported: false, enabled: false, blocked: false, toggle: async () => {} } } as unknown as SettingsMenuProps;
  assert.doesNotMatch(renderToStaticMarkup(<SettingsMenu {...base} />), /Auto-archive/);
  const on = renderToStaticMarkup(<SettingsMenu {...base} autoArchive={{ enabled: true, onToggle: noop }} />);
  assert.match(on, /aria-pressed="true"[^>]*>Auto-archive task channels: on</);
  const off = renderToStaticMarkup(<SettingsMenu {...base} autoArchive={{ enabled: false, onToggle: noop }} />);
  assert.match(off, /aria-pressed="false"[^>]*>Auto-archive task channels: off</);
});

test("the settings menu groups This device and Hive, and leaves Launch agent to the sidebar", () => {
  const base = { theme: "light", onToggleTheme: noop, layout: "rail", onLayout: noop, onAccounts: noop,
    onHelp: noop, notifications: { supported: false, enabled: false, blocked: false, toggle: async () => {} } } as unknown as SettingsMenuProps;
  const html = renderToStaticMarkup(<SettingsMenu {...base} autoArchive={{ enabled: true, onToggle: noop }} />);
  const sections = html.split('class="tool-section"').slice(1);
  assert.equal(sections.length, 2);
  assert.match(sections[0]!, /This device<\/span>.*Layout.*Dark theme/);
  assert.match(sections[1]!, /Hive<\/span>.*Auto-archive task channels.*Accounts.*Help/);
  assert.doesNotMatch(html, /Launch agent/);
});

test("with nothing typed, the switcher lists every marked conversation first, whatever its kind; then the rest by kind (#461)", () => {
  const room = channel({ id: "c-build", name: "build" }), noisy = channel({ id: "c-noisy", name: "noisy" });
  const dm = channel({ id: "c-atlas", name: "Atlas", type: "dm", memberIds: ["human", "a"] });
  const snap = { projects: [{ id: "p", slug: "example", name: "Example", worktree: null, createdAt: 0 }], channels: [room, noisy, dm],
    agents: [agent({ id: "human", name: "Human", role: "human", project: null, projectId: null }), agent({})], archivedChannelIds: [],
    // A dotted channel, a numbered DM, and a muted channel with nothing For you.
    unread: { "c-build": 2, "c-atlas": 1, "c-noisy": 5 }, forYou: { "c-atlas": 1 }, mutedChannelIds: ["c-noisy"], mentionCounts: { example: 1 },
  } as unknown as Snapshot;
  const html = renderToStaticMarkup(<QuickSwitcher snap={snap} currentProject="example" onPick={noop} onClose={noop} />);
  const rows = [...html.matchAll(/id="switch-(group-[a-z]+|[pca]:[^"]+)"/g)].map(match => match[1]!);
  assert.deepEqual(rows, ["group-unread", "c:c-build", "c:c-atlas", "group-channel", "c:c-noisy"],
    "the numbered DM before the muted channel, as they rank; the keys walk the rows in this order");
});
