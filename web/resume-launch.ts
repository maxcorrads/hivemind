import type { Agent, Project } from "../src/shared/types.ts";
import type { CliConversation, ConversationAccount } from "../src/shared/cli-conversations.ts";
import { accountDriverForSoftware, type AccountDriver, type AgentAccount, type LaunchAccount } from "../src/shared/accounts.ts";
import {
  buildLaunchCommand, launchBlockText, projectLaunchTools, resolveLaunchTune, softwareFamily, type LaunchCommand, type LaunchContext,
  type LaunchInput,
} from "../src/shared/launch-prompt.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import {
  cappedPermissionProfile, DEFAULT_LAUNCH_PROFILE, DEFAULT_PROJECT_MAXIMUM, UNMANAGED_PROFILE, type LaunchPermissionsView,
  type PermissionProfile, type TemplatePermissionProfile,
} from "../src/shared/permission-profiles.ts";
import { api } from "./api.ts";
import { environmentKey, type FoundConversation, type LaunchSettings, type Tune } from "./launch-settings.ts";
import type { TerminalHub } from "./use-terminal.ts";

// What Resume same agents and restart recovery (docs/terminal-broker.md#restart-recovery) share: finding each
// employee's last conversation with the account folder that holds it, the card that follows it (its host, its account,
// the command that reaches its CLI home), why a card cannot resume there, its permission profile, and the command each
// one runs.

/** Each project's permission maximum by slug, as the server last said (LaunchPermissionsView.maximums). */
export type Maximums = Readonly<Record<string, PermissionProfile>>;

/**
 * A project's permission maximum (docs/worker-templates.md#the-projects-maximum-and-relaunches): as the server last
 * said (`fresh`), else as the page's project has it, Read-only when not known.
 */
export function projectMaximum(project: Partial<Pick<Project, "slug">> & Pick<Project, "maxPermissionProfile"> | undefined,
  fresh?: Maximums | null): PermissionProfile {
  const said = project?.slug && fresh && Object.hasOwn(fresh, project.slug) ? fresh[project.slug] : undefined;
  return said ?? project?.maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM;
}

/**
 * The Permissions select's profile for a new launch in `project` (docs/worker-templates.md#launch-agent): Human's last
 * pick there, else Unmanaged, capped at the project's maximum as it is now.
 */
export function sheetProfile(profiles: Readonly<Record<string, TemplatePermissionProfile>>,
  project: Pick<Project, "slug" | "maxPermissionProfile"> | undefined, fresh?: Maximums | null): TemplatePermissionProfile {
  const picked = project && Object.hasOwn(profiles, project.slug) ? profiles[project.slug]! : DEFAULT_LAUNCH_PROFILE;
  return cappedPermissionProfile(picked, projectMaximum(project, fresh));
}

/**
 * The profile a Resume card launches with: the one chosen on it, else the one its last launch started with, else
 * `fallback` (the sheet's Permissions), capped at its project's `maximum` as it is now.
 */
export function cardProfile(tune: Tune | undefined, fallback: TemplatePermissionProfile, maximum: PermissionProfile): TemplatePermissionProfile {
  return cappedPermissionProfile(tune?.profile ?? tune?.lastProfile ?? fallback, maximum);
}

/**
 * The profile restart recovery resumes a fixed agent with: the one its lost session started with, as the broker
 * recorded it, else as its card recorded it, else the one chosen on its card, else `fallback` (the sheet's pick for its
 * project), capped at its project's `maximum` as it is now.
 */
export function recoveredProfile(recorded: TemplatePermissionProfile | undefined, tune: Tune | undefined,
  fallback: TemplatePermissionProfile, maximum: PermissionProfile): TemplatePermissionProfile {
  return cappedPermissionProfile(recorded ?? tune?.lastProfile ?? tune?.profile ?? fallback, maximum);
}

/**
 * Whether Launch agent leaves `agent`'s permissions to its worker template (docs/worker-templates.md#launch-agent): a
 * task-bound worker's session runs with the profile its launch was handed out with, which the server keeps, never with
 * the project's pick.
 */
export function taskBound(agent: Pick<Agent, "role" | "templateId">): boolean {
  return agent.role === "worker" && Boolean(agent.templateId);
}

/** What a launch is checked against right before it starts: its profile, its project and, for a task-bound worker, its id. */
export type ProfiledSeat = { profile: TemplatePermissionProfile; project: string; worker: string | null };

/**
 * The profile `seat` launches with, by the server's answer right before the launch (`view`): a task-bound worker's is
 * its session's as the server has it (Unmanaged when it has none), any other's is its own capped at its project's
 * maximum now, so a maximum lowered since the page read it is never exceeded.
 */
export function profileNow(seat: ProfiledSeat, view: LaunchPermissionsView): TemplatePermissionProfile {
  if (seat.worker !== null) return Object.hasOwn(view.workers, seat.worker) ? view.workers[seat.worker]! : UNMANAGED_PROFILE;
  return cappedPermissionProfile(seat.profile, view.maximums[seat.project] ?? DEFAULT_PROJECT_MAXIMUM);
}

const folderPath = (value: string) => value.trim().replace(/(.)\/+$/, "$1");

/**
 * Why a new launch with a managed `profile` would not reach `project` (docs/worker-templates.md#launch-agent), or null.
 * Without the project passed on join, the server takes the project whose registered worktree the agent starts in: with
 * more than one project that could be another one, whose maximum its command was never capped at. Such a launch must
 * pass the project, or start in the project's own registered worktree, as written there.
 */
export function joinProjectProblem(input: { profile: TemplatePermissionProfile; passProject: boolean; cdWorktree: boolean;
  workspacePath: string; project: Pick<Project, "name" | "worktree"> | undefined; projectCount: number }): string | null {
  const { project } = input;
  if (input.profile === UNMANAGED_PROFILE || input.passProject || input.projectCount < 2 || !project) return null;
  const own = folderPath(project.worktree ?? "");
  if (input.cdWorktree && own && folderPath(input.workspacePath) === own) return null;
  return `Without pass project on join, the agent joins the project whose worktree it starts in, which may not be ${project.name}: ` +
    `turn on pass project on join (Advanced launch options), or start it in ${project.name}'s own worktree, so its permissions ` +
    `follow ${project.name}'s maximum.`;
}

/** What a scan needs of the catalog: each account's paths, as stored. */
export function conversationAccounts(catalog: readonly AgentAccount[]): ConversationAccount[] {
  return catalog.map(({ id, driver, homePath, shadowPath }) => ({ id, driver, homePath, shadowPath }));
}

/** Each agent's newest conversation of `lists`. */
export function newestConversations(lists: readonly Record<string, CliConversation>[]): Record<string, CliConversation> {
  const out: Record<string, CliConversation> = {};
  for (const list of lists) {
    for (const [id, found] of Object.entries(list)) {
      if (!out[id] || found.at > out[id]!.at) out[id] = found;
    }
  }
  return out;
}

/** One employee to look for: the server's scan takes the agent's project folder. */
export type ScannedAgent = { id: string; name: string; worktree: string | null };

/**
 * The last conversations of `agents`: this Mac's (the server's scan, which knows the catalog) when `local`, and each of
 * `hosts`' (the broker runs the same scan there, given the catalog's accounts). A host that cannot be asked is named
 * in `missed`.
 */
export async function findLastConversations(input: {
  agents: ScannedAgent[]; local: boolean; hosts: readonly HostCatalogEntry[]; hub: TerminalHub | null; accounts: readonly AgentAccount[];
}): Promise<{ conversations: Record<string, CliConversation>; missed: string[] }> {
  const missed: string[] = [];
  const asked = input.hub ? input.hosts.filter(entry => entry.online) : [];
  const fromHosts = asked.map(entry => input.hub!.findConversations(entry.id, input.agents, { accounts: conversationAccounts(input.accounts) })
    .catch((error: Error) => { missed.push(`${entry.label} (${error.message})`); return {} as Record<string, CliConversation>; }));
  const here = input.local ? api.agentConversations().then(({ conversations }) => conversations) : Promise.resolve({});
  const lists = await Promise.all([here, ...fromHosts]);
  return { conversations: newestConversations(lists), missed };
}

/**
 * The config folder a driver's CLI reads with `account`, as stored (`~/…`): its shadow, else its home, else the
 * driver's default. The scan finds conversations there (src/server/cli-conversations.ts, configDir).
 */
export function accountFolder(account: Pick<AgentAccount, "driver" | "homePath" | "shadowPath">): string {
  return account.shadowPath || account.homePath || (account.driver === "codex" ? "~/.codex" : "~/.claude");
}

/**
 * `tune` following `found`: its conversation, its own CLI on the card (so the sheet's Software changing later never
 * sends it to another CLI), the host whose transcripts hold it and, when an account's config folder holds it, that
 * account pinned (`preferred`, the account it last ran under, when it is one of them, else the card's own pin when it
 * is, else the first), with each holder's folder as `catalog` has it now (none without it). A conversation in an account's folder is
 * reached with that account, and so with the driver's own command; any other with the command named after its home
 * (claude2, codex2, agent…). `above` is the sheet's Software.
 */
export function withConversation(tune: Tune, found: CliConversation, above: string,
  options: { preferred?: string; catalog?: readonly AgentAccount[] } = {}): Tune {
  const current = tune.software.trim() || above;
  // An older scan does not say which accounts hold it: the card then follows its home's command, and is not checked.
  const accounts = found.accounts ?? [];
  const driver = found.cli === "codex" || found.cli === "claude" ? found.cli : null;
  const command = driver && accounts.length ? driver : found.software;
  // Another kind of CLI has other models: the card's model starts again from that CLI's default.
  const sameKind = softwareFamily(command) === softwareFamily(current);
  const { preferred } = options;
  const pin = preferred && accounts.includes(preferred) ? preferred
    : tune.account && accounts.includes(tune.account) ? tune.account : accounts[0];
  // Without the catalog, each holder's folder is not known: its id alone then says it holds the conversation.
  const { catalog } = options;
  const paths = found.accounts && catalog ? Object.fromEntries(found.accounts.flatMap(id => {
    const account = catalog.find(item => item.id === id);
    return account ? [[id, accountFolder(account)]] : [];
  })) : null;
  const next: Tune = { ...tune, software: command, conversation: found.id, ...(sameKind ? {} : { model: "", effort: "" }),
    host: found.host ?? "", found: { id: found.id, host: found.host ?? "", accounts: found.accounts ?? null, folder: found.folder ?? null,
      cli: found.cli, paths, at: found.at, ...(found.size === undefined ? {} : { size: found.size }) } };
  if (pin) next.account = pin;
  else delete next.account;
  return next;
}

const DRIVER_NAMES: Record<AccountDriver, string> = { codex: "Codex", claude: "Claude" };
const CLI_NAMES: Record<NonNullable<FoundConversation["cli"]>, { name: string; software: string }> = {
  claude: { name: "Claude", software: "claude" }, codex: { name: "Codex", software: "codex" }, cursor: { name: "Cursor", software: "agent" },
};

/** Whether `account` still holds the conversation `found` names: one of its holders, with the same config folder. */
function holds(found: FoundConversation, account: AgentAccount | LaunchAccount): boolean {
  if (!found.accounts?.includes(account.id)) return false;
  return found.paths === null || found.paths[account.id] === accountFolder(account);
}

/**
 * Why a card cannot resume its conversation where it would launch, or null (docs/accounts.md#resuming-a-conversation):
 * the conversation was found on another host, by another CLI, or in a folder the card's account does not use (now:
 * an account whose config folder changed since no longer holds it). `pin` is the account the card launches with (""
 * for the driver's policy). `catalog` null: the accounts could not be read, so a conversation whose account matters
 * is not launched (`catalogProblem` says why). A conversation typed by hand, or found before this check existed, is not
 * checked.
 */
export function conversationProblem(input: {
  tune: Tune | undefined; software: string; host: string; pin: string; catalog: readonly AgentAccount[] | null;
  hostLabel: (id: string) => string; catalogProblem?: string;
}): string | null {
  const { tune } = input;
  const found = tune?.found;
  const conversation = tune?.conversation.trim();
  if (!found || !conversation || found.id !== conversation) return null;
  if (found.host !== input.host) {
    return `This conversation is on ${input.hostLabel(found.host)}: pick that Host, or clear Conversation to start a new one.`;
  }
  if (found.cli && softwareFamily(input.software) !== found.cli) {
    const cli = CLI_NAMES[found.cli];
    return `This is a ${cli.name} conversation: set this card's Software to ${cli.software}, or clear Conversation to start a new one.`;
  }
  const driver = accountDriverForSoftware(input.software);
  // Without accounts the CLI home's own command reaches it; an older scan did not say which accounts hold it.
  const held = found.accounts;
  if (!driver || held === null) return null;
  if (input.catalog === null) {
    return input.catalogProblem ?? "The accounts could not be read, so the account that reaches this conversation cannot be checked.";
  }
  const pool = input.catalog.filter(account => account.driver === driver);
  if (pool.length === 0 && held.length === 0) return null;
  const folder = found.folder ? `\`${found.folder}\`` : "its folder";
  const holders = pool.filter(account => holds(found, account));
  const changed = pool.filter(account => held.includes(account.id) && !holds(found, account));
  if (holders.length === 0) {
    if (changed.length) {
      return `The config folder of ${changed.map(account => account.label).join(" and ")} changed since this conversation was found in ${folder}: Find last conversations again, or clear Conversation to start a new one.`;
    }
    return `This conversation is in ${folder}, which no ${DRIVER_NAMES[driver]} account uses: add an account for that folder, or clear Conversation to start a new one.`;
  }
  const names = holders.map(account => account.label).join(" or ");
  const chosen = input.pin ? pool.find(account => account.id === input.pin) : undefined;
  // A removed pin is refused when the launch resolves it ("That account was removed").
  if (input.pin && !chosen) return null;
  if (chosen && !holds(found, chosen)) {
    return `This conversation is in ${folder}, which ${chosen.label} does not use${changed.includes(chosen) ? " any more" : ""}: pick ${names}, or clear Conversation to start a new one.`;
  }
  if (!chosen && holders.length < pool.length) {
    return `This conversation is in ${folder}: pick the account that holds it (${names}) instead of Auto.`;
  }
  return null;
}

/**
 * Why the account a launch resolved cannot continue the card's conversation, or null: checked again right before
 * the launch, since the catalog can change after the card was checked (an account's folder edited, say).
 */
export function resolvedAccountProblem(tune: Tune | undefined, account: LaunchAccount | null): string | null {
  const found = tune?.found;
  if (!found || !account || found.id !== tune.conversation.trim() || found.accounts === null) return null;
  if (holds(found, account)) return null;
  return found.accounts.includes(account.id)
    ? `The config folder of ${account.label} changed since this conversation was found: Find last conversations again, or clear Conversation to start a new one.`
    : `This conversation is not in ${account.label}'s folder: pick the account that holds it, or clear Conversation to start a new one.`;
}

/** The fields of the sheet a resume reads. */
export type ResumeShared = Pick<LaunchSettings, "software" | "extraFlags" | "model" | "effort" | "cdWorktree" | "passProject" | "adoptUntrusted">;

export type ResumeSeat =
  | { ok: true; software: string; environment: Record<string, string> | null; launch: LaunchCommand; text: string;
      /**
       * The same command under `account`, whose own command runs in Software's place (docs/accounts.md#command), and
       * with `profile` in place of the card's when given (a maximum lowered right before the launch).
       */
      build: (account: LaunchAccount | null, profile?: TemplatePermissionProfile) => LaunchCommand }
  | { ok: false; software: string; environment: Record<string, string> | null; error: string };

/**
 * The command that resumes `agent` with its card: the card's software (else the sheet's), its model and effort (another
 * CLI starts from its own defaults, without the sheet's extra flags), its conversation, and the environment variables
 * kept for that software. `context` is the Hivemind connection for the agent's project on the host it launches on.
 * `account`: the one the preview runs under (a pinned account's command runs in Software's place); the launch builds
 * the command again under the account the server resolves. `permissionProfile`: the card's (cardProfile).
 */
export function resumeSeat(input: {
  agent: Agent; hive: Project | undefined; projectSlug: string; shared: ResumeShared; tune: Tune | undefined;
  context: LaunchContext | undefined; contextError?: string; workspacePath: string; account?: LaunchAccount | null;
  permissionProfile?: TemplatePermissionProfile | null;
  environmentFor: (key: string) => { environment: Record<string, string> | null; error: string | null };
}): ResumeSeat {
  const { agent, hive, shared, tune } = input;
  const software = tune?.software.trim() || shared.software;
  const sameFamily = softwareFamily(software) === softwareFamily(shared.software);
  const seat = resolveLaunchTune(sameFamily ? { model: shared.model, effort: shared.effort } : { model: "", effort: "" }, tune);
  const seatEnv = input.environmentFor(environmentKey(software));
  const base = { software, environment: seatEnv.environment };
  try {
    if (agent.role !== "brain" && agent.role !== "worker") return { ...base, ok: false, error: "not an agent" };
    if (input.contextError) throw new Error(input.contextError);
    const command: LaunchInput = {
      ...shared,
      software,
      extraFlags: sameFamily ? shared.extraFlags : "",
      conversation: tune?.conversation,
      ...projectLaunchTools(input.context, hive),
      model: seat.model,
      effort: seat.effort,
      workspacePath: input.workspacePath,
      projectSlug: hive?.slug ?? agent.project ?? input.projectSlug,
      hiveName: hive?.name ?? "",
      role: agent.role,
      seniority: agent.role === "worker" ? agent.seniority : null,
      focus: agent.focus,
      resume: true,
      resumeName: agent.name,
      permissionProfile: input.permissionProfile ?? null,
    };
    const build = (account: LaunchAccount | null, profile?: TemplatePermissionProfile): LaunchCommand =>
      buildLaunchCommand({ ...command, account, ...(profile ? { permissionProfile: profile } : {}) });
    const launch = build(input.account ?? null);
    if (seatEnv.error) throw new Error(seatEnv.error);
    return { ...base, ok: true, launch, build, text: launchBlockText(launch, seatEnv.environment) };
  } catch (e) {
    return { ...base, ok: false, error: String((e as Error).message || e) };
  }
}

/** "about 12 MB", for a clone's size. */
export function approximateSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `about ${unit === 0 ? value : value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
