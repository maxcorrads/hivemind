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
  rememberSessionPlaces({ "hm-acme-new-1": { host: buildMac, account: "cw" } }, NOW);
  adoptPlaces([worker("Atlas")], null, NOW);
  assert.equal(cards().Atlas, undefined, "nobody reported it yet");
  adoptPlaces([worker("Atlas"), worker("Cy", { terminalSession: "hm-acme-new-1" })], null, NOW + 1);
  assert.equal(cards().Cy!.host, buildMac);
  assert.equal(cards().Cy!.lastAccount, "cw", "the account it started under, not a pin");
  assert.equal(cards().Cy!.account, undefined);
  assert.equal(store.get(SESSION_PLACES_STORE), undefined, "matched once, then forgotten");
  // The permission profile it started with goes to its card too (docs/worker-templates.md#launch-agent).
  rememberSessionPlaces({ "hm-acme-new-4": { host: "", profile: "development" }, "hm-acme-new-5": { host: "", profile: "bogus" as never } }, NOW);
  adoptPlaces([worker("Dee", { terminalSession: "hm-acme-new-4" }), worker("Eve", { terminalSession: "hm-acme-new-5" })], null, NOW + 1);
  assert.equal(cards().Dee!.profile, "development");
  assert.equal(cards().Eve!.profile, undefined, "what is not a profile is dropped");
  // A launch nobody reports is forgotten after a week.
  rememberSessionPlaces({ "hm-acme-new-2": { host: "" } }, NOW);
  adoptPlaces([], null, NOW + 8 * 24 * 3_600_000);
  rememberSessionPlaces({ "hm-acme-new-3": { host: "" } }, NOW + 8 * 24 * 3_600_000);
  assert.deepEqual(Object.keys(JSON.parse(store.get(SESSION_PLACES_STORE)!)), ["hm-acme-new-3"]);
});
