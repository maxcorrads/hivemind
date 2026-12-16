import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "../src/shared/types.ts";
import type { TerminalSessionInfo } from "./native-bridge.ts";

// Where each employee last ran (docs/remote-hosts.md#launch), kept on its Resume card whatever launched it: the host
// of every employee seen running in its own session, and a new employee's launch once it reports its session. Pure:
// an in-memory localStorage, no DOM.

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear(),
} });
const { adoptPlaces, rememberSessionPlaces, SESSION_PLACES_STORE } = await import("./launch-memory.ts");
const { loadLaunchSettings, LAUNCH_STORE } = await import("./launch-settings.ts");

const buildMac = "20000000-0000-4000-8000-000000000001";
const NOW = 1_700_000_000_000;
const worker = (name: string, patch: Partial<Agent> = {}): Agent => ({ id: name.toLowerCase(), name, role: "worker", seniority: "mid",
  focus: null, online: true, lastSeenAt: 0, createdAt: 0, projectId: "p1", project: "acme", ...patch }) as Agent;
const session = (name: string, agent: string | null, host?: string): TerminalSessionInfo =>
  ({ name, project: "acme", agent, alive: true, attached: 0, createdAt: 1, ...(host ? { host } : {}) });
const cards = () => loadLaunchSettings().tunes;

test("an employee seen running leaves its host on its card, in its own session only", () => {
  store.clear();
  store.set(LAUNCH_STORE, JSON.stringify({ tunes: { Atlas: { software: "claude", model: "", effort: "", conversation: "c1", account: "cw" } } }));
  // Atlas runs on Build Mac; Bea reported Atlas's session as hers, which never makes it hers.
  adoptPlaces([worker("Atlas"), worker("Bea", { terminalSession: "hm-acme-atlas" })],
    [session("hm-acme-atlas", "Atlas", buildMac)], NOW);
  assert.equal(cards().Atlas!.host, buildMac);
  assert.equal(cards().Atlas!.account, "cw", "its pin and conversation stay");
  assert.equal(cards().Atlas!.conversation, "c1");
  assert.equal(cards().Bea, undefined);
  // Its session ended: the card keeps where it ran.
  adoptPlaces([worker("Atlas")], [], NOW);
  assert.equal(cards().Atlas!.host, buildMac);
});

test("a new employee's launch is kept under its session until the employee that joined from it reports it", () => {
  store.clear();
  rememberSessionPlaces({ "hm-acme-new-1": { host: buildMac, account: "cw", project: "acme" } }, NOW);
  adoptPlaces([worker("Atlas")], null, NOW);
  assert.equal(cards().Atlas, undefined, "nobody reported it yet");
  adoptPlaces([worker("Atlas"), worker("Cy", { terminalSession: "hm-acme-new-1", createdAt: NOW + 1 })], null, NOW + 1);
  assert.equal(cards().Cy!.host, buildMac);
  assert.equal(cards().Cy!.lastAccount, "cw", "the account it started under, not a pin");
  assert.equal(cards().Cy!.account, undefined);
  assert.equal(store.get(SESSION_PLACES_STORE), undefined, "matched once, then forgotten");
  // The permission profile it started with goes to its card too, as what its last launch had, not as a pick on the card
  // (docs/worker-templates.md#launch-agent).
  rememberSessionPlaces({ "hm-acme-new-4": { host: "", profile: "development", project: "acme" },
    "hm-acme-new-5": { host: "", profile: "bogus" as never, project: "acme" } }, NOW);
  adoptPlaces([worker("Dee", { terminalSession: "hm-acme-new-4", createdAt: NOW }), worker("Eve", { terminalSession: "hm-acme-new-5", createdAt: NOW })],
    null, NOW + 1);
  assert.equal(cards().Dee!.lastProfile, "development");
  assert.equal(cards().Dee!.profile, undefined);
  assert.equal(cards().Eve!.lastProfile, undefined, "what is not a profile is dropped");
  // A launch nobody reports is forgotten after a week.
  rememberSessionPlaces({ "hm-acme-new-2": { host: "", project: "acme" } }, NOW);
  adoptPlaces([], null, NOW + 8 * 24 * 3_600_000);
  rememberSessionPlaces({ "hm-acme-new-3": { host: "", project: "acme" } }, NOW + 8 * 24 * 3_600_000);
  assert.deepEqual(Object.keys(JSON.parse(store.get(SESSION_PLACES_STORE)!)), ["hm-acme-new-3"]);
});

test("a session name the broker gave again goes to the employee that joined from it, not to the one that still reports it", () => {
  store.clear();
  // Atlas joined from hm-acme-new-1 long ago; its session ended and the label stays with it until another join takes it.
  const atlas = worker("Atlas", { terminalSession: "hm-acme-new-1", createdAt: NOW - 3_600_000 });
  // The next new launch gets the same, lowest free name, with Full.
  rememberSessionPlaces({ "hm-acme-new-1": { host: buildMac, account: "cw", profile: "full", project: "acme" } }, NOW);
  // The broker's list changes before the new agent joins: Atlas still reports the name, and takes nothing of the launch.
  adoptPlaces([atlas], [session("hm-acme-new-1", null, buildMac)], NOW + 1);
  assert.equal(cards().Atlas!.lastProfile, undefined, "Atlas never ran with the new launch's permissions");
  assert.equal(cards().Atlas!.lastAccount, undefined);
  assert.ok(JSON.parse(store.get(SESSION_PLACES_STORE)!)["hm-acme-new-1"], "the launch waits for its own employee");
  // An employee of another project that reports the same name is not it either.
  adoptPlaces([worker("Zed", { terminalSession: "hm-acme-new-1", createdAt: NOW + 2, project: "beta", projectId: "p2" })], null, NOW + 2);
  assert.equal(cards().Zed, undefined);
  // The new employee joins from it: the label moves to it, and so does the launch's place.
  adoptPlaces([{ ...atlas, terminalSession: undefined }, worker("Bea", { terminalSession: "hm-acme-new-1", createdAt: NOW + 3 })], null, NOW + 3);
  assert.deepEqual([cards().Bea!.host, cards().Bea!.lastAccount, cards().Bea!.lastProfile], [buildMac, "cw", "full"]);
  assert.equal(store.get(SESSION_PLACES_STORE), undefined);
});
