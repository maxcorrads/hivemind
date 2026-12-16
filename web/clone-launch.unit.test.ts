import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloneOffer, TerminalSessionLaunch } from "./native-bridge.ts";
import type { TerminalLaunched } from "./use-terminal.ts";

// A launch whose project folder is missing on a host (docs/remote-hosts.md#launch): cloned once Human agrees, then
// launched again, unless Human cancelled the clone or the sheet went away meanwhile. Pure: a fake hub, no DOM.

const { launchWithClone } = await import("./CloneLaunch.tsx");

const offer: CloneOffer = { host: "20000000-0000-4000-8000-000000000001", cwd: "/Users/me/acme", bytes: null };
const item = (agent: string): TerminalSessionLaunch => ({ project: "acme", agent, title: `Acme - ${agent}`, cwd: "/Users/me/acme",
  command: "codex", host: offer.host });
const refused = (count: number): TerminalLaunched => ({ type: "terminal-launched", id: null, names: Array(count).fill(null), created: [],
  errors: Array.from({ length: count }, (_, index) => ({ index, code: "clone-required", message: "missing", clone: offer })) });

/** A hub whose first launch asks for a clone, and whose clone ends when the test says. */
function fakeHub(count = 1) {
  const launches: TerminalSessionLaunch[][] = [];
  let finish: (ok: boolean) => void = () => undefined;
  const cancels: number[] = [];
  const hub = {
    launch: async (items: readonly TerminalSessionLaunch[]): Promise<TerminalLaunched> => {
      launches.push([...items]);
      if (launches.length === 1) return refused(count);
      const names = items.map(entry => `hm-acme-${entry.agent!.toLowerCase()}`);
      return { type: "terminal-launched", id: null, names, created: names, errors: [] };
    },
    clone: () => ({
      done: new Promise<void>((resolve, reject) => { finish = ok => ok ? resolve() : reject(new Error("The clone was cancelled; Build Mac removed what it had cloned")); }),
      cancel: () => { cancels.push(1); },
    }),
  };
  return { hub, launches, cancels, finish: (ok: boolean) => finish(ok) };
}

/** A clone UI that answers `yes`, and whose launch Human can cancel (`cancel`) or whose sheet can go away (`gone`). */
function fakeUi(yes = true) {
  const flow = { cancelled: false, gone: false, cancel: () => undefined as void, asked: 0 };
  return {
    flow,
    ui: {
      begin: () => ({ cancelled: () => flow.cancelled || flow.gone }),
      ask: async () => { flow.asked++; return yes; },
      cloning: (_: CloneOffer, cancel: () => void) => { flow.cancel = cancel; },
      progress: () => undefined,
      done: () => undefined,
    },
  };
}

const sleep = async () => undefined;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("a clone that ends well launches those employees again", async () => {
  const { hub, launches, finish } = fakeHub();
  const { ui } = fakeUi();
  const running = launchWithClone(hub, [item("Atlas")], false, ui, { sleep });
  await tick();
  finish(true);
  const result = await running;
  assert.equal(launches.length, 2);
  assert.deepEqual(result.names, ["hm-acme-atlas"]);
  assert.deepEqual(result.errors, []);
});

test("a clone Human cancelled that still ends well launches nobody", async () => {
  const { hub, launches, cancels, finish } = fakeHub();
  const { ui, flow } = fakeUi();
  const running = launchWithClone(hub, [item("Atlas")], false, ui, { sleep });
  await tick();
  // Cancel clone: the host is told, but git had already finished and the answer is a success.
  flow.cancelled = true;
  flow.cancel();
  finish(true);
  const result = await running;
  assert.equal(cancels.length, 1);
  assert.equal(launches.length, 1, "never launched again");
  assert.deepEqual(result.names, [null]);
  assert.deepEqual(result.errors.map(error => [error.code, error.message]), [["not-cloned", "Not launched: the clone was cancelled."]]);
});

test("a sheet that went away while the clone ran launches nobody, and a cancelled clone says what the host did", async () => {
  const gone = fakeHub();
  const away = fakeUi();
  const running = launchWithClone(gone.hub, [item("Atlas")], false, away.ui, { sleep });
  await tick();
  away.flow.gone = true;
  gone.finish(true);
  assert.deepEqual((await running).names, [null]);
  assert.equal(gone.launches.length, 1);

  const failed = fakeHub();
  const human = fakeUi();
  const cancelled = launchWithClone(failed.hub, [item("Atlas")], false, human.ui, { sleep });
  await tick();
  human.flow.cancelled = true;
  failed.finish(false);
  assert.deepEqual((await cancelled).errors.map(error => error.message), ["The clone was cancelled; Build Mac removed what it had cloned"]);
});

test("what a launch holds is given back while Human decides, and built again right before it launches again", async () => {
  const { hub, launches, finish } = fakeHub();
  const { ui } = fakeUi();
  const steps: string[] = [];
  const running = launchWithClone(hub, [item("Atlas")], false, ui, {
    sleep,
    release: async indices => { steps.push(`release ${indices.join(",")}`); },
    rebuild: async indices => { steps.push(`rebuild ${indices.join(",")}`); return [item("Bea")]; },
  });
  await tick();
  assert.deepEqual(steps, ["release 0"], "given back before Human is asked");
  finish(true);
  const result = await running;
  assert.deepEqual(steps, ["release 0", "rebuild 0"]);
  assert.deepEqual(launches[1]!.map(entry => entry.agent), ["Bea"], "the launch again is the rebuilt one");
  assert.deepEqual(result.names, ["hm-acme-bea"]);

  // Declined: given back, never rebuilt.
  const declined = fakeHub();
  const no = fakeUi(false);
  const built: string[] = [];
  const answer = await launchWithClone(declined.hub, [item("Atlas")], false, no.ui, {
    sleep, release: async () => { built.push("release"); }, rebuild: async () => { built.push("rebuild"); return []; },
  });
  assert.deepEqual(built, ["release"]);
  assert.equal(answer.errors[0]?.code, "not-cloned");
});
