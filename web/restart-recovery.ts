import type { Agent, Project } from "../src/shared/types.ts";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import {
  accountDriverForSoftware, accountEnvironmentConflict, type AccountDriver, type AgentAccount, type LaunchAccount,
} from "../src/shared/accounts.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { codexSessionTitle, softwareFamily, type LaunchCommand, type LaunchContext } from "../src/shared/launch-prompt.ts";
import type { TemplateLaunchSettings, TemplateResume } from "../src/shared/recorded-launch.ts";
import { ownedLiveSession, ownsSession } from "./agent-runtime.ts";
import { api, type AccountsView } from "./api.ts";
import { launchWithClone, RELAUNCH_GAP_MS, type CloneHub, type CloneUi } from "./CloneLaunch.tsx";
import { emptyTune, keptEnvironment, type LaunchSettings, type Tune } from "./launch-settings.ts";
import { terminalSessionLaunchProblem, type RecoveredSession, type TerminalSessionLaunch } from "./native-bridge.ts";
import {
  conversationAccounts, conversationProblem, resolvedAccountProblem, resumedSettings, resumeSeat, templateShared, unpinnedAccount, withConversation,
  type SeatSettings,
} from "./resume-launch.ts";
import { accountOutcome } from "./TemplateLaunch.tsx";
import { agentTerminalSession, type TerminalHub, type TerminalState } from "./use-terminal.ts";

// Restart recovery (docs/terminal-broker.md#restart-recovery): Hivemind Server.app records the sessions that run, and
// after a restart of the app, the Mac or a host it offers the ones that are gone. The page maps each to its employee
// and resumes the ones Human picks where they ran: on their host, with their account and their last conversation,
// through the same command, account resolution and broker launch as Resume same employees. A worker started from a
// template resumes with the settings it was running with (docs/worker-templates.md#resuming-a-template-worker).

/** A lost session and the employee it ran. */
export type RecoveredAgent = { agent: Agent; session: RecoveredSession };

/** The host `agent` ran on before a restart took its session ("" for this Mac), or undefined when no lost session is its. */
export function recordedHost(agent: Agent, items: readonly RecoveredSession[] | null | undefined): string | undefined {
  const item = items?.find(lost => ownsSession(agent, lost));
  return item ? item.host ?? "" : undefined;
}

/**
 * The lost sessions Human can resume, oldest first: each one's employee (a brain or worker that joined, not archived or
 * removed), once, and only while no session of it runs again. A session belongs to the employee the broker recorded
 * for it; one recorded for no agent (hm-<project>-new-<n>) to the employee that reported it (ownsSession). Nothing
 * until the broker has listed the sessions, so a session that still runs is never offered. A reserved worker that never
 * joined is not offered: only its launch, with its ticket, can join it.
 */
export function recoveredAgents(items: readonly RecoveredSession[] | null | undefined, agents: readonly Agent[],
  terminals: Pick<TerminalState, "sessions">): RecoveredAgent[] {
  if (!items?.length || !terminals.sessions) return [];
  const sessions = terminals.sessions;
  const employees = agents.filter(agent => (agent.role === "brain" || agent.role === "worker") && agent.archivedAt == null &&
    agent.removedAt == null && !agent.pending);
  const out: RecoveredAgent[] = [];
  for (const item of items) {
    const agent = employees.find(candidate => ownsSession(candidate, item));
    if (!agent || ownedLiveSession(agent, sessions) || out.some(entry => entry.agent.id === agent.id)) continue;
    out.push({ agent, session: item });
  }
  return out;
}

/**
 * How each employee's resume went, by agent id, and the cards to remember for the sessions it created. `notes`: what
 * went wrong after a start (a template worker's settings that could not be recorded).
 */
export type RecoveryResult = { failed: Record<string, string>; started: string[]; tunes: Record<string, Tune>; notes: Record<string, string> };

const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor" };

const DAY_MS = 24 * 3_600_000;

/** How far back a host's scan looks for these sessions' conversations: to a day before the oldest of them started. */
function lookBack(entries: readonly RecoveredAgent[]): number {
  return Math.min(...entries.map(({ session }) => session.createdAt)) - DAY_MS;
}

/** The launches in batches the app takes at once (at most 24, within its size), and the ones it never takes alone. */
function batches<T extends { launch: TerminalSessionLaunch }>(seats: readonly T[]): { batches: T[][]; refused: { seat: T; problem: string }[] } {
  const out: T[][] = [];
  const refused: { seat: T; problem: string }[] = [];
  let current: T[] = [];
  for (const seat of seats) {
    const alone = terminalSessionLaunchProblem([seat.launch]);
    if (alone) { refused.push({ seat, problem: alone }); continue; }
    if (current.length && terminalSessionLaunchProblem([...current, seat].map(item => item.launch))) {
      out.push(current);
      current = [];
    }
    current.push(seat);
  }
  if (current.length) out.push(current);
  return { batches: out, refused };
}

/**
 * Resumes `picked` where they ran (docs/terminal-broker.md#restart-recovery). For each: its last conversation on the
 * host it ran on (this Mac's from the server's scan, a host's from the broker's, looking back to when its session
 * started), the account it started under pinned unless the conversation lives in another account's folder, and its
 * Resume card's software, model and environment (else the sheet's). A worker started from a template runs exactly the
 * plan the offer showed (`plans`, docs/worker-templates.md#resuming-a-template-worker), never its card's or the sheet's
 * settings, and only its own CLI's conversation; once its session is created the server records what it started with.
 * One whose conversation is not found, whose account cannot be checked, or whose plan is missing or cannot run, does
 * not start: it says why in `failed`, and Human chooses in Resume same employees. The others start in the background,
 * in batches the app takes, a missing project folder on a host cloned once Human agrees.
 */
export async function resumeRecovered(input: {
  picked: readonly RecoveredAgent[];
  projects: readonly Project[];
  hub: TerminalHub;
  hosts: readonly HostCatalogEntry[];
  accounts: AccountsView | null;
  settings: LaunchSettings;
  clone: CloneUi;
  /** What each template worker resumes with, by agent id: the plans the offer showed. */
  plans?: Readonly<Record<string, TemplateResume>>;
  progress?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
}): Promise<RecoveryResult> {
  const { picked, settings, hub } = input;
  const catalog: readonly AgentAccount[] | null = input.accounts?.accounts ?? null;
  const failed: Record<string, string> = {};
  const hostLabel = (id: string) => id ? input.hosts.find(entry => entry.id === id)?.label ?? "a host that is no longer configured" : "This Mac";
  const chooseInSheet = "Choose one, or a new conversation, in Launch agent → Resume same employees.";
  // A template worker runs the settings shown, or does not start.
  const templateSettingsOf = new Map<string, TemplateLaunchSettings>();
  for (const { agent } of picked) {
    if (agent.role !== "worker" || !agent.templateId) continue;
    const plan = input.plans?.[agent.id];
    if (!plan) failed[agent.id] = "The settings it was running with could not be read. Try again.";
    else if (!plan.settings) {
      failed[agent.id] = plan.currentRevision === null
        ? "Its launch did not record every setting it ran with, and its template was deleted: it cannot resume from here."
        : "Its launch did not record every setting it ran with: choose Use the template's current settings to resume it.";
    } else templateSettingsOf.set(agent.id, plan.settings);
  }

  // Each one's last conversation, looked for only where it ran, as far back as its session ran.
  input.progress?.("Looking for the last conversations…");
  const byHost = new Map<string, RecoveredAgent[]>();
  for (const entry of picked) {
    if (!failed[entry.agent.id]) byHost.set(entry.session.host ?? "", [...byHost.get(entry.session.host ?? "") ?? [], entry]);
  }
  const conversations: Record<string, CliConversation> = {};
  await Promise.all([...byHost].map(async ([host, entries]) => {
    const fail = (message: string) => { for (const { agent } of entries) failed[agent.id] = message; };
    const scanned = entries.map(({ agent }) => ({ id: agent.id, name: agent.name,
      worktree: input.projects.find(project => project.slug === agent.project)?.worktree ?? null }));
    try {
      if (!host) {
        const { conversations: found } = await api.agentConversations(lookBack(entries));
        for (const { agent } of entries) if (found[agent.id] && !found[agent.id]!.host) conversations[agent.id] = found[agent.id]!;
        return;
      }
      const entry = input.hosts.find(item => item.id === host);
      if (!entry) return fail("It ran on a host that is no longer configured in Hivemind Server.");
      if (!entry.online) return fail(`${entry.label} is offline. Resume it when Hivemind Server is connected to it again.`);
      const found = await hub.findConversations(host, scanned, { accounts: conversationAccounts(catalog ?? []), since: lookBack(entries) });
      for (const { agent } of entries) if (found[agent.id]?.host === host) conversations[agent.id] = found[agent.id]!;
    } catch (error) {
      fail(`Cannot look for its last conversation on ${hostLabel(host)}: ${String((error as Error).message || error)}`);
    }
  }));

  // The Hivemind connection of each project on each host, as the Launch sheet asks for it.
  const contexts = new Map<string, Promise<{ context?: LaunchContext; error?: string }>>();
  const contextOf = (slug: string, host: string) => {
    const key = `${slug}|${host}`;
    if (!contexts.has(key)) {
      contexts.set(key, api.launchContext(slug, host || null).then(context => ({ context }),
        (error: Error) => ({ error: String(error.message || error) })));
    }
    return contexts.get(key)!;
  };

  type Seat = { agent: Agent; tune: Tune; software: string; pin: string; launch: TerminalSessionLaunch;
    build: (account: LaunchAccount | null) => LaunchCommand; resumed?: { settings: TemplateLaunchSettings; seat: SeatSettings } };
  const seats: Seat[] = [];
  for (const { agent, session } of picked) {
    if (failed[agent.id]) continue;
    const host = session.host ?? "";
    const project = input.projects.find(item => item.slug === agent.project);
    if (!project) { failed[agent.id] = "Its project is gone."; continue; }
    const found = conversations[agent.id];
    // Never a new conversation in its place, nor one a card remembers: Human chooses that deliberately.
    if (!found) {
      failed[agent.id] = `Its last conversation was not found on ${hostLabel(host)}. ${chooseInSheet}`;
      continue;
    }
    const template = templateSettingsOf.get(agent.id) ?? null;
    // A template worker's card adds nothing of its own CLI, model or effort: it runs the plan shown.
    const stored = template ? { ...settings.tunes[agent.name] ?? emptyTune(), software: "", model: "", effort: "" }
      : settings.tunes[agent.name] ?? emptyTune();
    const shared = template ? templateShared(settings, template) : settings;
    if (template && found.cli && found.cli !== softwareFamily(template.software)) {
      failed[agent.id] = `Its last conversation is a ${CLI_NAMES[found.cli]} one, and it resumes with ${template.software}. ${chooseInSheet}`;
      continue;
    }
    // The account it started under (else the one it last ran under), while the catalog still has it.
    const known = (id: string | undefined) => id && catalog?.some(account => account.id === id &&
      (!session.driver || id !== session.account || account.driver === session.driver)) ? id : undefined;
    const recorded = known(session.account) ?? known(stored.lastAccount);
    const tune: Tune = { ...withConversation(stored, found, shared.software, { preferred: recorded, catalog: catalog ?? undefined,
      ...(template && stored.account === undefined ? { selected: template.accountId } : {}) }), host };
    const { context, error: contextError } = await contextOf(project.slug, host);
    const seat = resumeSeat({
      agent, hive: project, projectSlug: project.slug, shared, tune, context, contextError, permissionProfile: template?.permissionProfile,
      workspacePath: project.worktree ?? "", environmentFor: key => keptEnvironment(settings.environments, key),
    });
    if (!seat.ok) { failed[agent.id] = seat.error; continue; }
    const driver = accountDriverForSoftware(seat.software);
    const pin = driver ? tune.account ?? unpinnedAccount(driver, template, settings.accountPins) : "";
    const problem = conversationProblem({ tune, software: seat.software, host, pin, catalog, hostLabel,
      catalogProblem: "The accounts could not be read, so its account cannot be checked. Try again." });
    if (problem) { failed[agent.id] = `${problem} ${chooseInSheet}`; continue; }
    seats.push({ agent, tune, software: seat.software, pin, build: seat.build,
      ...(template ? { resumed: { settings: template, seat: seat.settings } } : {}), launch: {
      project: project.slug, agent: agent.name, title: codexSessionTitle(project.name, agent.name) || agent.name, ...seat.launch,
      session: agentTerminalSession(agent),
      ...(seat.environment ? { environment: seat.environment } : {}),
      ...(host ? { host } : {}),
    } });
  }

  // The account each new session starts under: one resolve per driver and pin, as the Launch sheet does. An explicit
  // pin is always resolved, so a removed account is refused rather than skipped.
  const resolved = new Map<string, { account: LaunchAccount | null } | { error: string }>();
  for (const seat of seats) {
    const driver: AccountDriver | null = accountDriverForSoftware(seat.software);
    if (!driver || (!seat.pin && catalog !== null && !catalog.some(account => account.driver === driver))) continue;
    const key = `${driver}|${seat.pin}`;
    if (!resolved.has(key)) {
      try {
        const { selection } = await api.resolveAccount({ driver, accountId: seat.pin || null, record: true });
        const outcome = accountOutcome(selection, driver, Date.now());
        resolved.set(key, outcome.ok ? { account: outcome.account } : { error: outcome.text });
      } catch (error) {
        resolved.set(key, { error: String((error as Error).message || error) });
      }
    }
    const outcome = resolved.get(key)!;
    if ("error" in outcome) { failed[seat.agent.id] = outcome.error; continue; }
    // The account as the catalog has it now must still hold the conversation.
    const problem = resolvedAccountProblem(seat.tune, outcome.account);
    if (problem) { failed[seat.agent.id] = `${problem} ${chooseInSheet}`; continue; }
    if (!outcome.account) continue;
    const conflict = accountEnvironmentConflict(seat.launch.environment ?? {}, [], outcome.account);
    if (conflict) { failed[seat.agent.id] = conflict; continue; }
    // The account's own command runs in Software's place (docs/accounts.md#command).
    seat.launch = { ...seat.launch, ...seat.build(outcome.account), account: outcome.account };
    seat.tune = { ...seat.tune, lastAccount: outcome.account.id };
  }

  const ready = seats.filter(seat => !failed[seat.agent.id]);
  const started: string[] = [];
  const created: Seat[] = [];
  const planned = batches(ready);
  for (const { seat, problem } of planned.refused) failed[seat.agent.id] = problem;
  // The app takes one terminal-launch a second per window: each batch, and each launch again after a clone, waits.
  const sleep = input.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let lastLaunch = 0;
  const paced: CloneHub = {
    clone: (host, cwd, progress) => hub.clone(host, cwd, progress),
    launch: async (launches, openInTerminal) => {
      const wait = lastLaunch + RELAUNCH_GAP_MS - Date.now();
      if (lastLaunch && wait > 0) await sleep(wait);
      lastLaunch = Date.now();
      return hub.launch(launches, openInTerminal);
    },
  };
  const count = planned.batches.reduce((sum, batch) => sum + batch.length, 0);
  let done = 0;
  for (const batch of planned.batches) {
    input.progress?.(count === 1 ? `Starting ${batch[0]!.agent.name}…`
      : planned.batches.length === 1 ? `Starting ${count} agents…` : `Starting ${done + 1}–${done + batch.length} of ${count} agents…`);
    try {
      const result = await launchWithClone(paced, batch.map(seat => seat.launch), false, input.clone, { sleep });
      batch.forEach((seat, index) => {
        const name = result.names[index];
        if (name) {
          started.push(seat.agent.id);
          if (result.created.includes(name)) created.push(seat);
          return;
        }
        failed[seat.agent.id] = result.errors.find(error => error.index === index)?.message ?? "It did not start.";
      });
    } catch (error) {
      for (const seat of batch) failed[seat.agent.id] = String((error as Error).message || error);
    }
    done += batch.length;
  }
  // Only a session it created ran what its seat says: one found running keeps what it started with.
  const remembered: Record<string, Tune> = {};
  const notes: Record<string, string> = {};
  await Promise.all(created.map(async seat => {
    remembered[seat.agent.name] = seat.tune;
    if (!seat.resumed) return;
    try {
      await api.recordResumedLaunch(seat.agent.id, resumedSettings(seat.resumed.settings, seat.resumed.seat, seat.pin));
    } catch (error) {
      notes[seat.agent.id] = `It started, but the settings it runs with could not be recorded (${String((error as Error).message || error)}): ` +
        "its next resume may offer other ones.";
    }
  }));
  return { failed, started, tunes: remembered, notes };
}
