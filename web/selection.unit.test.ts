import assert from "node:assert/strict";
import { test } from "node:test";
import type { Channel, Project } from "../src/shared/types.ts";
import { hashFor, parseHash, repairSel, type Sel } from "./selection.ts";

const project = (slug: string): Project => ({ id: `p-${slug}`, slug, name: slug, worktree: null, createdAt: 0 });
const channel = (id: string, slug = "alpha"): Channel => ({ id, name: id, type: "public", topic: null, createdBy: "human",
  createdAt: 0, memberIds: ["human"], projectId: `p-${slug}`, project: slug });

test("parseHash defaults to #general and reads every route", () => {
  assert.deepEqual(parseHash(""), { kind: "channel", id: "general", thread: undefined });
  assert.deepEqual(parseHash("#/"), { kind: "channel", id: "general" });
  assert.deepEqual(parseHash("#/c/ch%201"), { kind: "channel", id: "ch 1", thread: undefined });
  assert.deepEqual(parseHash("#/c/ch/t/root%2F1"), { kind: "channel", id: "ch", thread: "root/1" });
  assert.deepEqual(parseHash("#/c/ch/t"), { kind: "channel", id: "ch", thread: undefined });
  assert.deepEqual(parseHash("#/inbox"), { kind: "inbox", project: "", box: "unread" });
  assert.deepEqual(parseHash("#/inbox/alpha/all"), { kind: "inbox", project: "alpha", box: "all" });
  assert.deepEqual(parseHash("#/inbox/alpha/other"), { kind: "inbox", project: "alpha", box: "unread" });
  assert.deepEqual(parseHash("#/tasks"), { kind: "tasks", project: null });
  assert.deepEqual(parseHash("#/tasks/all"), { kind: "tasks", project: "all" });
  assert.deepEqual(parseHash("#/tasks/a%20b"), { kind: "tasks", project: "a b" });
  assert.deepEqual(parseHash("#/tasks/alpha/c/ch%201"), { kind: "tasks", project: "alpha", channel: "ch 1" });
  assert.deepEqual(parseHash("#/tasks/alpha/c"), { kind: "tasks", project: "alpha" });
  // The removed channel Tasks tab: its old links open the project's Tasks view filtered to the channel.
  assert.deepEqual(parseHash("#/c/ch%201/tasks"), { kind: "tasks", project: "", channel: "ch 1" });
  // The removed Decisions view: old links land on the project's For you.
  assert.deepEqual(parseHash("#/decisions/alpha"), { kind: "inbox", project: "alpha", box: "unread" });
  assert.deepEqual(parseHash("#/decisions"), { kind: "inbox", project: "", box: "unread" });
  // The removed Routing log: the same.
  assert.deepEqual(parseHash("#/routing-log/alpha"), { kind: "inbox", project: "alpha", box: "unread" });
  assert.deepEqual(parseHash("#/jev/alpha"), { kind: "inbox", project: "alpha", box: "unread" });
  assert.deepEqual(parseHash("#/routing-log"), { kind: "inbox", project: "", box: "unread" });
  assert.deepEqual(parseHash("#/home/alpha"), { kind: "home", project: "alpha" });
  assert.deepEqual(parseHash("#/dms"), { kind: "dms", project: "" });
  assert.deepEqual(parseHash("#/supervision"), { kind: "supervision", project: null });
});

test("hashFor round-trips through parseHash", () => {
  const selections: Sel[] = [
    { kind: "inbox", project: "alpha", box: "unread" },
    { kind: "inbox", project: "alpha", box: "all" },
    { kind: "inbox", project: "", box: "unread" },
    { kind: "tasks", project: "a b" },
    { kind: "tasks", project: "all" },
    { kind: "tasks", project: null },
    { kind: "tasks", project: "a b", channel: "ch/1" },
    { kind: "tasks", project: "", channel: "ch 1" },
    { kind: "home", project: "a b" },
    { kind: "dms", project: "alpha" },
    { kind: "channel", id: "ch/1", thread: undefined },
    { kind: "channel", id: "ch", thread: "root 1" },
    { kind: "supervision", project: null },
  ];
  for (const sel of selections) assert.deepEqual(parseHash(`#${hashFor(sel)}`), sel);
  assert.equal(hashFor({ kind: "home", project: "" }), "/home");
  assert.equal(hashFor({ kind: "inbox", project: "alpha" }), "/inbox/alpha");
  assert.equal(hashFor({ kind: "channel", id: "ch", thread: null }), "/c/ch");
  // Until repairSel resolves its project, an old channel tasks link keeps its own form, so navigating to it adds a history
  // entry for the redirect to replace instead of replacing the page it was opened from.
  assert.equal(hashFor({ kind: "tasks", project: "", channel: "ch" }), "/c/ch/tasks");
  assert.equal(hashFor({ kind: "tasks", project: null, channel: "ch" }), "/c/ch/tasks");
});

test("repairSel keeps valid selections and falls back to the first project", () => {
  const snap = { projects: [project("alpha"), project("beta")], channels: [channel("general")] };
  assert.equal(repairSel({ kind: "channel", id: "general" }, snap), null);
  assert.equal(repairSel({ kind: "inbox", project: "beta" }, snap), null);
  assert.equal(repairSel({ kind: "tasks", project: null }, snap), null);
  assert.equal(repairSel({ kind: "supervision", project: null }, snap), null, "supervision spans every project");
  assert.equal(repairSel({ kind: "tasks", project: "beta" }, snap), null);
  assert.deepEqual(repairSel({ kind: "tasks", project: "gone" }, snap), { kind: "tasks", project: "alpha" });
  assert.deepEqual(repairSel({ kind: "inbox", project: "", box: "all" }, snap), { kind: "inbox", project: "alpha", box: "all" });
  assert.deepEqual(repairSel({ kind: "home", project: "" }, snap), { kind: "home", project: "alpha" });
  assert.deepEqual(repairSel({ kind: "dms", project: "gone" }, snap), { kind: "dms", project: "alpha" });
  assert.equal(repairSel({ kind: "dms", project: "beta" }, snap), null);
  assert.deepEqual(repairSel({ kind: "channel", id: "gone" }, snap), { kind: "inbox", project: "alpha" });
});

test("repairSel moves a channel's task filter to the channel's project and lifts it once the channel is gone", () => {
  const snap = { projects: [project("alpha"), project("beta")], channels: [channel("general"), channel("ops", "beta")] };
  assert.equal(repairSel({ kind: "tasks", project: "beta", channel: "ops" }, snap), null);
  assert.deepEqual(repairSel({ kind: "tasks", project: "", channel: "ops" }, snap), { kind: "tasks", project: "beta", channel: "ops" },
    "an old channel tasks link finds its project");
  assert.deepEqual(repairSel({ kind: "tasks", project: "alpha", channel: "ops" }, snap), { kind: "tasks", project: "beta", channel: "ops" });
  assert.deepEqual(repairSel({ kind: "tasks", project: "beta", channel: "gone" }, snap), { kind: "tasks", project: "beta" });
  assert.deepEqual(repairSel({ kind: "tasks", project: "", channel: "gone" }, snap, "beta"), { kind: "tasks", project: "beta" });
  assert.deepEqual(repairSel({ kind: "tasks", project: "", channel: "gone" }, { projects: [], channels: [] }), { kind: "tasks", project: "" });
});

test("repairSel prefers the project last shown in this browser while it exists", () => {
  const snap = { projects: [project("alpha"), project("beta")], channels: [channel("general")] };
  assert.deepEqual(repairSel({ kind: "channel", id: "gone" }, snap, "beta"), { kind: "inbox", project: "beta" });
  assert.deepEqual(repairSel({ kind: "home", project: "" }, snap, "beta"), { kind: "home", project: "beta" });
  assert.deepEqual(repairSel({ kind: "channel", id: "gone" }, snap, "deleted"), { kind: "inbox", project: "alpha" });
  assert.equal(repairSel({ kind: "inbox", project: "alpha" }, snap, "beta"), null, "a valid selection is never moved");
});

test("repairSel without projects", () => {
  const empty = { projects: [], channels: [] };
  assert.equal(repairSel({ kind: "inbox", project: "" }, empty), null);
  assert.deepEqual(repairSel({ kind: "dms", project: "gone" }, empty), { kind: "dms", project: "" });
  assert.deepEqual(repairSel({ kind: "channel", id: "gone" }, empty), { kind: "inbox", project: "" });
});
