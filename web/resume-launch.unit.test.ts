import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentAccount } from "../src/shared/accounts.ts";
import type { CliConversation } from "../src/shared/cli-conversations.ts";

// A Resume card that follows its conversation (docs/accounts.md#resuming-a-conversation): its host, its account and the
// command that reaches its CLI home, why it cannot resume where it would launch, and what the sheet keeps of it.
// Pure: an in-memory localStorage, no DOM, no server.

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear(),
} });
const { accountFolder, approximateSize, conversationProblem, newestConversations, resolvedAccountProblem, withConversation } =
  await import("./resume-launch.ts");
const { emptyTune, loadLaunchSettings, rememberPlaces, rememberTunes, LAUNCH_STORE } = await import("./launch-settings.ts");

const host = "20000000-0000-4000-8000-000000000001";
const account = (id: string, driver: "codex" | "claude", label: string, homePath = ""): AgentAccount =>
  ({ id, driver, label, homePath, shadowPath: "" }) as AgentAccount;
const catalog = [account("cw", "claude", "Claude work", "~/.claude-work"), account("cp", "claude", "Claude personal", "~/.claude-personal"),
  account("xw", "codex", "Codex work")];
const conversation = (patch: Partial<CliConversation> = {}): CliConversation =>
  ({ cli: "claude", software: "claude", id: "d82369bf-ae2a-4505-9cf8-a007d0ede585", cwd: "/Users/me/acme", at: 1, ...patch });
const hostLabel = (id: string) => id === host ? "Build Mac" : id ? "another Mac" : "This Mac";

test("a card follows its conversation: its host, the account that holds it and the command that reaches it", () => {
  // In an account's folder: reached with that account, so with the driver's own command.
  const card = withConversation({ ...emptyTune(), software: "codex", model: "gpt-6-sol", effort: "high" },
    conversation({ software: "claude-personal", host, folder: "~/.claude-personal", accounts: ["cp", "cw"] }), "codex", { catalog });
  assert.deepEqual(card, { software: "claude", model: "", effort: "", conversation: "d82369bf-ae2a-4505-9cf8-a007d0ede585", host,
    account: "cp", found: { id: "d82369bf-ae2a-4505-9cf8-a007d0ede585", host, accounts: ["cp", "cw"], folder: "~/.claude-personal",
      cli: "claude", paths: { cp: "~/.claude-personal", cw: "~/.claude-work" }, at: 1 } },
    "another CLI starts its model again; the first account holding it is pinned, with each holder's folder, and when it was written");
  // Its size, when the scan read it, rides along for the card to show, as the agent panel does.
  assert.equal(withConversation(emptyTune(), conversation({ size: 2_204_000 }), "claude").found?.size, 2_204_000);
  // The account it ran under wins when it holds it, then the card's own pin.
  const found = conversation({ accounts: ["cp", "cw"] });
  assert.equal(withConversation(emptyTune(), found, "claude", { preferred: "cw" }).account, "cw");
  assert.equal(withConversation({ ...emptyTune(), account: "cw" }, found, "claude").account, "cw");
  assert.equal(withConversation({ ...emptyTune(), account: "xx" }, found, "claude", { preferred: "zz" }).account, "cp");
  // Its own CLI is on the card even when it is the sheet's, so a later change of the sheet's never moves it; this Mac is "".
  assert.equal(withConversation(emptyTune(), found, "claude").software, "claude");
  assert.equal(withConversation(emptyTune(), found, "claude").host, "");
  assert.equal(withConversation(emptyTune(), found, "claude").found?.paths, null, "without the catalog, the folders are not known");
  // In no account's folder: the command named after its home, and no pin.
  const alias = withConversation({ ...emptyTune(), account: "cw" }, conversation({ software: "claude2", folder: "~/.claude2", accounts: [] }), "claude");
  assert.equal(alias.software, "claude2");
  assert.equal("account" in alias, false);
  // An older scan did not say: the home's command, and nothing to check.
  const older = withConversation(emptyTune(), conversation({ software: "claude2" }), "claude");
  assert.equal(older.software, "claude2");
  assert.equal(older.found?.accounts, null);
});

test("a card cannot resume where its conversation is not, and says what to pick", () => {
  const found = withConversation(emptyTune(), conversation({ folder: "~/.claude-personal", accounts: ["cp"] }), "claude", { catalog });
  const problem = (patch: { tune?: typeof found; software?: string; host?: string; pin?: string; accounts?: AgentAccount[] | null }) =>
    conversationProblem({ tune: patch.tune ?? found, software: patch.software ?? "claude", host: patch.host ?? "", pin: patch.pin ?? "cp",
      catalog: patch.accounts === undefined ? catalog : patch.accounts, hostLabel });
  assert.equal(problem({}), null);
  assert.equal(problem({ host }), "This conversation is on This Mac: pick that Host, or clear Conversation to start a new one.");
  assert.equal(problem({ pin: "cw" }),
    "This conversation is in `~/.claude-personal`, which Claude work does not use: pick Claude personal, or clear Conversation to start a new one.");
  assert.equal(problem({ pin: "" }), "This conversation is in `~/.claude-personal`: pick the account that holds it (Claude personal) instead of Auto.");
  assert.equal(problem({ pin: "gone" }), null, "a removed pin is refused when the launch resolves it");
  assert.equal(problem({ tune: { ...found, found: { ...found.found!, accounts: [] } } }),
    "This conversation is in `~/.claude-personal`, which no Claude account uses: add an account for that folder, or clear Conversation to start a new one.");
  assert.equal(problem({ pin: "", tune: { ...found, found: { ...found.found!, accounts: ["cp", "cw"], paths: null } } }), null,
    "Auto is fine when every account holds it");
  // No account uses that folder any more (the last one was removed): the driver's own command would not reach it.
  assert.equal(problem({ accounts: [] }),
    "This conversation is in `~/.claude-personal`, which no Claude account uses: add an account for that folder, or clear Conversation to start a new one.");
  assert.equal(problem({ accounts: [], tune: { ...found, found: { ...found.found!, accounts: [] } }, pin: "" }), null,
    "in no account's folder and no accounts: the home's own command reaches it");
  // The accounts could not be read: whether its account reaches it cannot be checked, so it does not launch.
  assert.equal(problem({ accounts: null }),
    "The accounts could not be read, so the account that reaches this conversation cannot be checked.");
  // The holder's config folder changed since: it no longer holds it.
  const moved = catalog.map(item => item.id === "cp" ? { ...item, homePath: "~/.different" } : item);
  assert.equal(problem({ accounts: moved }),
    "The config folder of Claude personal changed since this conversation was found in `~/.claude-personal`: Find last conversations again, or clear Conversation to start a new one.");
  // Its own CLI only: another one would resume another CLI's conversation id.
  assert.equal(problem({ software: "codex", pin: "" }),
    "This is a Claude conversation: set this card's Software to claude, or clear Conversation to start a new one.");
  assert.equal(problem({ software: "claude2" }), null, "an alias of its CLI takes no account");
  assert.equal(problem({ tune: { ...found, found: { ...found.found!, accounts: null } }, pin: "cw" }), null, "an older scan is not checked");
  assert.equal(problem({ tune: { ...found, conversation: "typed-by-hand" }, host }), null, "a conversation typed by hand is not checked");
  assert.equal(problem({ tune: undefined }), null);
});

test("the account a launch resolved is checked again against the conversation it continues", () => {
  const card = withConversation(emptyTune(), conversation({ folder: "~/.claude-work", accounts: ["cw"] }), "claude", { catalog });
  const launchAccount = (item: AgentAccount) => ({ id: item.id, driver: item.driver, label: item.label, homePath: item.homePath, shadowPath: item.shadowPath });
  assert.equal(resolvedAccountProblem(card, launchAccount(catalog[0]!)), null);
  assert.equal(resolvedAccountProblem(card, { ...launchAccount(catalog[0]!), homePath: "~/.different" }),
    "The config folder of Claude work changed since this conversation was found: Find last conversations again, or clear Conversation to start a new one.");
  assert.equal(resolvedAccountProblem(card, launchAccount(catalog[1]!)),
    "This conversation is not in Claude personal's folder: pick the account that holds it, or clear Conversation to start a new one.");
  assert.equal(resolvedAccountProblem(card, null), null, "no account: the card's own check already said");
  assert.equal(resolvedAccountProblem({ ...card, conversation: "other" }, launchAccount(catalog[1]!)), null, "a typed conversation is not checked");
  assert.equal(accountFolder(account("x", "codex", "Codex")), "~/.codex");
  assert.equal(accountFolder({ driver: "claude", homePath: "~/.claude-a", shadowPath: "~/.claude-a-shadow" }), "~/.claude-a-shadow");
});

test("the newest conversation of each agent wins, and a clone's size reads plainly", () => {
  const older = conversation({ at: 1 }), newer = conversation({ at: 2, host });
  assert.deepEqual(newestConversations([{ atlas: older }, { atlas: newer, bea: older }]), { atlas: newer, bea: older });
  assert.equal(approximateSize(512), "about 512 bytes");
  assert.equal(approximateSize(4_200_000), "about 4.2 MB");
  assert.equal(approximateSize(37_000_000_000), "about 37 GB");
});

test("the sheet keeps each card's host, pin and where its conversation was found, and drops what is off", () => {
  store.set(LAUNCH_STORE, JSON.stringify({ tunes: {
    Atlas: { software: "claude", model: "", effort: "", conversation: "c1", host, account: "cp", lastAccount: "cw",
      found: { id: "c1", host, accounts: ["cp"], folder: "~/.claude-personal", cli: "claude", paths: { cp: "~/.claude-personal", other: 5 } } },
    Bea: { software: "", model: "", effort: "", conversation: "", host: "Build Mac", account: 5, found: { id: "c2", host: "x", accounts: [] } },
    Cy: { software: "", model: "", effort: "", conversation: "c3", host: "", found: { id: "c3", host: "", accounts: null, folder: null } },
    Fay: { software: "", model: "", effort: "", conversation: "c4", found: { id: "c4", host: "", accounts: null, folder: null, at: 5, size: 731_000 } },
    Gus: { software: "", model: "", effort: "", conversation: "c5", found: { id: "c5", host: "", accounts: null, at: "soon", size: -1 } },
  } }));
  const { tunes } = loadLaunchSettings();
  assert.deepEqual(tunes.Atlas, { software: "claude", model: "", effort: "", conversation: "c1", host, account: "cp", lastAccount: "cw",
    found: { id: "c1", host, accounts: ["cp"], folder: "~/.claude-personal", cli: "claude", paths: { cp: "~/.claude-personal" } } });
  assert.deepEqual(tunes.Bea, emptyTune(), "a host that is not a host id, a pin that is not text and a bad find are dropped");
  assert.deepEqual(tunes.Cy!.found, { id: "c3", host: "", accounts: null, folder: null, cli: null, paths: null });
  assert.deepEqual([tunes.Fay!.found?.at, tunes.Fay!.found?.size], [5, 731_000], "when its conversation was written, and its size");
  assert.deepEqual([tunes.Gus!.found?.at, tunes.Gus!.found?.size], [undefined, undefined], "a time or size that is not one is dropped");
  // Restart recovery merges what it learned into the stored cards.
  rememberTunes({ Bea: { ...emptyTune(), host } });
  const after = loadLaunchSettings().tunes;
  assert.equal(after.Bea!.host, host);
  assert.equal(after.Atlas!.account, "cp", "the other cards stay");
  // Where an employee last ran is kept on its card, its pin and conversation untouched.
  rememberPlaces({ Atlas: { host: "", account: "cp" }, Dee: { host } });
  const placed = loadLaunchSettings().tunes;
  assert.deepEqual({ host: placed.Atlas!.host, lastAccount: placed.Atlas!.lastAccount, account: placed.Atlas!.account,
    conversation: placed.Atlas!.conversation }, { host: "", lastAccount: "cp", account: "cp", conversation: "c1" });
  assert.deepEqual(placed.Dee, { ...emptyTune(), host });
});
