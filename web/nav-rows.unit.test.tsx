import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent, Channel } from "../src/shared/types.ts";
import type { Snapshot } from "./api.ts";
import { AgentList } from "./AgentList.tsx";
import { ChannelItem } from "./ChannelNav.tsx";
import { ProjectRail } from "./ProjectRail.tsx";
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

test("the unread badge's name starts with the count it shows (label in name)", () => {
  const html = renderToStaticMarkup(<ChannelItem ch={channel({})} unread={3} active={false} onClick={noop} onUnread={noop} />);
  assert.match(html, /<button type="button" class="unread-jump" title="Jump to last unread message" aria-label="3 unread in general: jump to last unread message"><em>3<\/em><\/button>/);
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
