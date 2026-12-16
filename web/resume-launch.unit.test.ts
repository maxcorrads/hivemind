import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentAccount } from "../src/shared/accounts.ts";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import { withoutListeningHooks } from "../src/test-support/listening-hooks.ts";

// A Resume card that follows its conversation (docs/accounts.md#resuming-a-conversation): its host, its account and the
// command that reaches its CLI home, why it cannot resume where it would launch, and what the sheet keeps of it.
// Pure: an in-memory localStorage, no DOM, no server.

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear(),
} });
const { accountFolder, approximateSize, cardProfile, conversationProblem, newestConversations, profileNow, recoveredProfile,
  resolvedAccountProblem, resumedSettings, resumeSeat, sheetProfile, taskBound, templateShared, unpinnedAccount, withConversation,
} = await import("./resume-launch.ts");
const { emptyTune, loadLaunchSettings, rememberPlaces, rememberTunes, withLastLaunch, LAUNCH_STORE } = await import("./launch-settings.ts");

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
  // Where an agent last ran is kept on its card, its pin and conversation untouched.
  rememberPlaces({ Atlas: { host: "", account: "cp" }, Dee: { host } });
  const placed = loadLaunchSettings().tunes;
  assert.deepEqual({ host: placed.Atlas!.host, lastAccount: placed.Atlas!.lastAccount, account: placed.Atlas!.account,
    conversation: placed.Atlas!.conversation }, { host: "", lastAccount: "cp", account: "cp", conversation: "c1" });
  assert.deepEqual(placed.Dee, { ...emptyTune(), host });
});

test("a card resumes with the profile chosen on it, else its last launch's, else its project's pick, whatever the project's maximum", () => {
  // #468 (docs/worker-templates.md#launch-agent): the maximum limits brains only, so Human's choice is never capped.
  const acme = { id: "p1", slug: "acme", name: "Acme", worktree: "/Users/me/acme", createdAt: 0, maxPermissionProfile: "read-only" as const };
  assert.equal(sheetProfile({}, acme), "unmanaged", "nothing picked: as before profiles");
  assert.equal(sheetProfile({ acme: "full" }, acme), "full", "above the project's Read-only maximum");
  assert.equal(sheetProfile({ other: "read-only" }, acme), "unmanaged", "each project keeps its own pick");
  assert.equal(sheetProfile({ acme: "read-only" }, undefined), "unmanaged", "no project, no pick");
  assert.equal(cardProfile({ ...emptyTune(), profile: "full" }, "read-only"), "full");
  assert.equal(cardProfile({ ...emptyTune(), profile: "unmanaged" }, "read-only"), "unmanaged", "its own, even Unmanaged");
  assert.equal(cardProfile({ ...emptyTune(), lastProfile: "development" }, "read-only"), "development", "its last launch's");
  assert.equal(cardProfile({ ...emptyTune(), lastProfile: "full", profile: "read-only" }, "unmanaged"), "read-only",
    "the one chosen on it over its last launch's");
  assert.equal(cardProfile(emptyTune(), "read-only"), "read-only", "not known: the sheet's");
  assert.equal(cardProfile(undefined, "full"), "full");
  // Restart recovery: what the lost session started with, as the broker recorded it, before anything the card says.
  const card = { ...emptyTune(), lastProfile: "development" as const, profile: "read-only" as const };
  assert.equal(recoveredProfile("full", card, "unmanaged"), "full");
  assert.equal(recoveredProfile(undefined, card, "unmanaged"), "development", "else its card's record");
  assert.equal(recoveredProfile(undefined, { ...emptyTune(), profile: "read-only" }, "unmanaged"), "read-only", "else its pick");
  assert.equal(recoveredProfile(undefined, undefined, "unmanaged"), "unmanaged", "else the sheet's");

  // The command is the launch builder's, with the card's profile.
  const agent = { id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: null, online: false, lastSeenAt: 0, createdAt: 0,
    projectId: "p1", project: "acme" } as const;
  const context = { project: { id: "p1", slug: "acme" }, hivemindMcp: { command: "/fixture/node", args: ["mcp"], env: {} } };
  const shared = { software: "codex", extraFlags: "", model: "", effort: "", cdWorktree: false, passProject: true, adoptUntrusted: false };
  const seat = (permissionProfile?: "read-only" | "unmanaged") => resumeSeat({ agent, hive: acme, projectSlug: "acme", shared, tune: undefined,
    context, workspacePath: "/Users/me/acme", permissionProfile, environmentFor: () => ({ environment: null, error: null }) });
  const readOnly = seat("read-only");
  assert.ok(readOnly.ok && readOnly.launch.command.startsWith("HIVEMIND_ROLE='worker' codex -s read-only -a never "), readOnly.ok ? readOnly.launch.command : "");
  const before = seat();
  // Its notify (#463) is every Codex launch's, profile or not: src/shared/launch-prompt.test.ts checks it.
  assert.ok(before.ok && withoutListeningHooks(before.launch.command).startsWith("HIVEMIND_ROLE='worker' codex 'You are already a Hivemind worker."));
  const unmanaged = seat("unmanaged");
  assert.ok(unmanaged.ok && before.ok);
  assert.deepEqual(unmanaged.launch, before.launch, "Unmanaged builds the command as before profiles");
  // Built again with another profile: a task-bound worker's, as the server has it right before the launch.
  assert.ok(readOnly.ok && unmanaged.build(null, "read-only").command === readOnly.launch.command);
});

test("right before a launch, a fixed agent keeps the profile Human chose and a task-bound worker's is its session's", () => {
  const view = { workers: { w1: "development" as const } };
  for (const profile of ["read-only", "development", "full", "unmanaged"] as const) {
    assert.equal(profileNow({ profile, worker: null }, view), profile, "never capped: the maximum limits brains only");
  }
  // A worker template's profile is its session's: what its launch was handed out with.
  assert.equal(profileNow({ profile: "unmanaged", worker: "w1" }, view), "development");
  assert.equal(profileNow({ profile: "full", worker: "w2" }, view), "unmanaged", "none known: nothing passed");
  assert.equal(taskBound({ role: "worker", templateId: "t1" }), true);
  assert.equal(taskBound({ role: "worker" }), false, "a fixed worker");
  assert.equal(taskBound({ role: "brain", templateId: "t1" }), false);
});

test("the sheet keeps each project's pick and each card's profiles, drops what is not a profile, and a place records what it started with", () => {
  store.set(LAUNCH_STORE, JSON.stringify({ profiles: { acme: "development", beta: "everything", __proto__: "full", gamma: "unmanaged" },
    tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", profile: "full", lastProfile: "read-only" },
      Bea: { profile: "Full", lastProfile: "all" } } }));
  const settings = loadLaunchSettings();
  assert.deepEqual(settings.profiles, { acme: "development", gamma: "unmanaged" });
  assert.deepEqual([settings.tunes.Atlas!.profile, settings.tunes.Atlas!.lastProfile], ["full", "read-only"]);
  assert.equal("profile" in settings.tunes.Bea!, false);
  assert.equal("lastProfile" in settings.tunes.Bea!, false);
  store.set(LAUNCH_STORE, JSON.stringify({ profiles: ["development"] }));
  assert.deepEqual(loadLaunchSettings().profiles, {});
  // Where an employee runs is remembered without touching its profiles; a launch records the one it started with, never
  // as a pick on the card.
  store.set(LAUNCH_STORE, JSON.stringify({ tunes: { Atlas: { software: "", model: "", effort: "", conversation: "", profile: "full" } } }));
  rememberPlaces({ Atlas: { host }, Cy: { host: "", profile: "read-only" } });
  assert.deepEqual([loadLaunchSettings().tunes.Atlas!.profile, loadLaunchSettings().tunes.Atlas!.lastProfile], ["full", undefined]);
  assert.deepEqual([loadLaunchSettings().tunes.Cy!.profile, loadLaunchSettings().tunes.Cy!.lastProfile], [undefined, "read-only"]);
  rememberPlaces({ Atlas: { host, profile: "development" } });
  assert.deepEqual([loadLaunchSettings().tunes.Atlas!.profile, loadLaunchSettings().tunes.Atlas!.lastProfile], ["full", "development"]);
  // What the stored card knows of its last launch wins over what a sheet read before; the rest is the sheet's.
  const read = { ...emptyTune(), model: "opus", lastAccount: "old", lastProfile: "read-only" as const };
  assert.deepEqual(withLastLaunch(read, { ...emptyTune(), lastAccount: "cw", lastProfile: "full" }),
    { ...emptyTune(), model: "opus", lastAccount: "cw", lastProfile: "full" });
  assert.deepEqual(withLastLaunch(read, undefined), read);
});

test("a template worker's card resumes over its template settings: their software, model, flags, profile and account", () => {
  const sheet = { software: "claude", extraFlags: "--verbose", model: "opus", effort: "", cdWorktree: true, passProject: true, adoptUntrusted: true };
  const ran = { revision: 2, software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", permissionProfile: "development" as const,
    accountId: "xw" };
  const shared = templateShared(sheet, ran);
  assert.deepEqual(shared, { ...sheet, software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search" });
  const agent = { id: "atlas", name: "Atlas", role: "worker", seniority: "mid", focus: null, project: "acme", templateId: "tpl" } as never;
  const hive = { id: "p1", slug: "acme", name: "Acme", worktree: "/Users/me/acme" } as never;
  const context = { project: { id: "p1", slug: "acme" }, hivemindMcp: { command: "hivemind-mcp", args: [], env: {} } };
  const seat = (tune = emptyTune()) => resumeSeat({ agent, hive, projectSlug: "acme", shared, tune, context,
    workspacePath: "/Users/me/acme", permissionProfile: ran.permissionProfile, environmentFor: () => ({ environment: null, error: null }) });
  const launched = seat();
  assert.ok(launched.ok);
  assert.match(launched.launch.command, /codex -s workspace-write .*-m gpt-6-sol .*--search/);
  assert.deepEqual(launched.settings, { software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search" });
  // What the server records of it: the settings it resumed from, what its command ran, and the pin it launched with.
  assert.deepEqual(resumedSettings(ran, launched.settings, ""), { ...ran, accountId: null });
  const tuned = seat({ ...emptyTune(), model: "gpt-6-terra", effort: "low" });
  assert.ok(tuned.ok);
  assert.deepEqual(resumedSettings(ran, tuned.settings, "xw"), { ...ran, model: "gpt-6-terra", effort: "low" });
  // Another CLI on the card starts from its own defaults, without the template's flags, but keeps the profile.
  const other = seat({ ...emptyTune(), software: "claude" });
  assert.ok(other.ok);
  assert.match(other.launch.command, /claude-settings development/);
  assert.doesNotMatch(other.launch.command, /--search|gpt-6-sol/);
  // A card without its own pin takes its template's for that driver (Auto: ""), and the sheet's for another.
  assert.equal(unpinnedAccount("codex", ran, { codex: "sheet" }), "xw");
  assert.equal(unpinnedAccount("codex", { ...ran, accountId: null }, { codex: "sheet" }), "");
  assert.equal(unpinnedAccount("claude", ran, { claude: "cw" }), "cw");
  assert.equal(unpinnedAccount("codex", null, { codex: "sheet" }), "sheet");
});

test("a template worker's conversation keeps its template's account when that account holds it; else a holder is pinned", () => {
  const found = conversation({ folder: "~/.claude-work", accounts: ["cp", "cw"] });
  // Its template pins Claude work, which holds it: the card pins nothing, so the template's pin applies.
  assert.equal("account" in withConversation(emptyTune(), found, "claude", { preferred: "cp", catalog, selected: "cw" }), false);
  // Its template's account does not hold it, or the template is on Auto: the account it ran under.
  assert.equal(withConversation(emptyTune(), found, "claude", { preferred: "cp", catalog, selected: "xx" }).account, "cp");
  assert.equal(withConversation(emptyTune(), found, "claude", { preferred: "cp", catalog, selected: null }).account, "cp");
  // A card may choose Auto over its template's pin; it is kept.
  store.set(LAUNCH_STORE, JSON.stringify({ tunes: { Atlas: { ...emptyTune(), account: "" } } }));
  assert.equal(loadLaunchSettings().tunes.Atlas!.account, "");
});
