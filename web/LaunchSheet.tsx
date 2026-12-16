import { ChevronRight, Play, SquareTerminal, Terminal, X } from "lucide-react";
import { Modal } from "./Modal.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Project, Seniority } from "../src/shared/types.ts";
import { api, type AccountsView } from "./api.ts";
import { agentRuntime, verifiedStopSession } from './agent-runtime.ts';
import { ModelSelect } from "./ModelSelect.tsx";
import { inNativeApp, terminalSessionLaunchProblem, type TerminalSessionLaunch } from "./native-bridge.ts";
import { accountOutcome, TemplateLaunchSheet } from "./TemplateLaunch.tsx";
import { TerminalNotice } from "./TerminalNotice.tsx";
import { agentTerminalSession, terminalBlocker, terminalHub, useTerminalState, type TerminalLaunched } from "./use-terminal.ts";
import { projectLaunchTools, type LaunchContext } from "../src/shared/launch-prompt.ts";
import { parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { HOST_ID_PATTERN, type HostCatalogEntry } from "../src/shared/hosts.ts";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import {
  ACCOUNT_DRIVERS, accountDriverForSoftware, accountEnvironmentConflict, accountsForConversationHome, autoCommandNote,
  softwareAliasWarning, toLaunchAccount, type AccountDriver, type AgentAccount, type LaunchAccount,
} from "../src/shared/accounts.ts";
import {
  EFFORTS,
  buildLaunchCommand,
  codexSessionTitle,
  resolveLaunchTune,
  launchBlockText,
  softwareFamily,
  type LaunchCommand,
  type LaunchInput,
  type LaunchRole,
} from "../src/shared/launch-prompt.ts";

const STORE = "hivemind-launch";

/** An account id per driver; a driver left out follows the policy, or for a Resume card the sheet's own pick. */
type AccountPins = Partial<Record<AccountDriver, string>>;

/**
 * One employee's Resume card: its software, model and effort, each empty to follow the sheet's, the CLI
 * conversation to continue (empty starts a new one), and its own account per driver, absent to follow the sheet's.
 */
type Tune = { software: string; model: string; effort: string; conversation: string; accounts?: AccountPins };

type Saved = {
  software: string;
  extraFlags: string;
  softwareUsed: string[];
  model: string;
  effort: string;
  cdWorktree: boolean;
  passProject: boolean;
  adoptUntrusted: boolean;
  role: LaunchRole;
  seniority: Seniority;
  focus: string;
  resume: boolean;
  resumeName: string;
  allHives: boolean;
  /** Per employee name, the Resume card's overrides; an empty field follows the sheet's own. */
  tunes: Record<string, Tune>;
  /** The Environment variables field's text per software (the Software field, trimmed). */
  environments: Record<string, string>;
  /** The Account select's pick per driver: an account id; absent follows the driver's policy. */
  accountPins: AccountPins;
  /** The Host select's pick (docs/remote-hosts.md#launch): a host id, or "" for this Mac. */
  host: string;
};

const defaults: Saved = {
  software: "codex",
  extraFlags: "",
  softwareUsed: ["codex"],
  model: "",
  effort: "",
  cdWorktree: true,
  passProject: true,
  adoptUntrusted: true,
  role: "brain",
  seniority: "senior",
  focus: "coord",
  resume: false,
  resumeName: "",
  allHives: false,
  tunes: {},
  environments: {},
  accountPins: {},
  host: "",
};

/** Software names whose Environment variables are kept, and the characters of one field's text. */
const MAX_ENVIRONMENTS = 24;
const MAX_ENVIRONMENT_TEXT = 64 * 1024;

/** The software an Environment variables text belongs to: the Software field as the launch uses it. */
const environmentKey = (software: string) => software.trim() || "codex";

/** The variables kept for `key`'s software, parsed: null when there are none. */
function keptEnvironment(environments: Record<string, string>, key: string): { environment: Record<string, string> | null; error: string | null } {
  const parsed = parseLaunchEnvironment(Object.hasOwn(environments, key) ? environments[key]! : "");
  if (parsed.errors.length) return { environment: null, error: `Fix the environment variables of ${key} first: choose it as Software above` };
  return { environment: Object.keys(parsed.environment).length ? parsed.environment : null, error: null };
}

/** Stored account picks, one trimmed id per known driver; anything else is dropped. */
function loadPins(raw: unknown): AccountPins {
  const pins: AccountPins = {};
  if (!raw || typeof raw !== "object") return pins;
  for (const driver of ACCOUNT_DRIVERS) {
    const id = (raw as Record<string, unknown>)[driver];
    if (typeof id === "string" && id.trim()) pins[driver] = id.trim();
  }
  return pins;
}

function loadSaved(): Saved {
  try {
    const raw = localStorage.getItem(STORE);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Saved>;
    const role = parsed.role === "worker" ? "worker" : "brain";
    const seniority =
      parsed.seniority === "junior" || parsed.seniority === "mid" || parsed.seniority === "senior"
        ? parsed.seniority
        : defaults.seniority;
    const softwareUsed = Array.isArray(parsed.softwareUsed)
      ? [...new Set(
          parsed.softwareUsed
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim()),
        )].slice(0, 12)
      : defaults.softwareUsed;
    const effort =
      typeof parsed.effort === "string" && (EFFORTS as readonly string[]).includes(parsed.effort)
        ? parsed.effort
        : "";
    const tunes: Record<string, Tune> = {};
    if (parsed.tunes && typeof parsed.tunes === "object") {
      for (const [name, raw] of Object.entries(parsed.tunes)) {
        if (!name || !raw || typeof raw !== "object") continue;
        const model = typeof raw.model === "string" ? raw.model.trim() : "";
        const seatEffort =
          typeof raw.effort === "string" && (EFFORTS as readonly string[]).includes(raw.effort) ? raw.effort : "";
        const seatSoftware = typeof raw.software === "string" ? raw.software.trim() : "";
        const conversation = typeof raw.conversation === "string" ? raw.conversation.trim() : "";
        const accounts = loadPins(raw.accounts);
        tunes[name] = { software: seatSoftware, model, effort: seatEffort, conversation, ...(Object.keys(accounts).length ? { accounts } : {}) };
      }
    }
    const environments: Record<string, string> = {};
    if (parsed.environments && typeof parsed.environments === "object" && !Array.isArray(parsed.environments)) {
      for (const [name, text] of Object.entries(parsed.environments).slice(0, MAX_ENVIRONMENTS)) {
        const key = name.trim();
        if (key && key !== "__proto__" && typeof text === "string" && text.trim() && text.length <= MAX_ENVIRONMENT_TEXT) {
          environments[key] = text;
        }
      }
    }
    const accountPins = loadPins(parsed.accountPins);
    return {
      ...defaults,
      software: typeof parsed.software === "string" && parsed.software.trim() ? parsed.software.trim() : "codex",
      extraFlags: typeof parsed.extraFlags === "string" ? parsed.extraFlags : "",
      softwareUsed: softwareUsed.length ? softwareUsed : defaults.softwareUsed,
      model: typeof parsed.model === "string" ? parsed.model.trim() : "",
      effort,
      cdWorktree: parsed.cdWorktree !== false,
      passProject: parsed.passProject !== false,
      adoptUntrusted: parsed.adoptUntrusted !== false,
      role,
      seniority,
      focus: typeof parsed.focus === "string" ? parsed.focus : defaults.focus,
      resume: parsed.resume === true,
      resumeName: typeof parsed.resumeName === "string" ? parsed.resumeName : "",
      allHives: parsed.allHives === true,
      tunes,
      environments,
      accountPins,
      host: typeof parsed.host === "string" && HOST_ID_PATTERN.test(parsed.host) ? parsed.host : "",
    };
  } catch {
    return defaults;
  }
}

/** An account as the Account selects list it: its label, and the command it runs when it names one. */
const accountOption = (account: AgentAccount) => account.command === account.driver ? account.label : `${account.label} (${account.command})`;

/** A card's tune with `patch` applied: fields it never had are empty, its accounts stay unless patched, and none left drops them. */
function patchTune(old: Tune | undefined, patch: Partial<Tune>): Tune {
  const tune: Tune = { software: old?.software ?? "", model: old?.model ?? "", effort: old?.effort ?? "", conversation: old?.conversation ?? "",
    ...(old?.accounts ? { accounts: old.accounts } : {}), ...patch };
  if (!tune.accounts || Object.keys(tune.accounts).length === 0) delete tune.accounts;
  return tune;
}

function persist(next: Saved) {
  try {
    localStorage.setItem(STORE, JSON.stringify(next));
  } catch {
    /* quota / private mode */
  }
}

type LaunchSheetProps = {
  projects: Project[];
  agents: Agent[];
  defaultProject: string;
  onClose: () => void;
  /** A fixed-agent panel resumes exactly this agent, with launch settings chosen afresh. */
  resumeAgentId?: string;
};

/**
 * Launch agent. The apps start each agent in its own tmux session through Hivemind Server's terminal broker; a plain
 * browser has no broker, so there the sheet only says where launching happens.
 */
export function LaunchSheet(props: LaunchSheetProps) {
  // Hivemind.app registers the bridge before the page loads, so this never changes.
  const [native] = useState(() => inNativeApp());
  return native ? <AppLaunchSheet {...props} /> : <LaunchNeedsApp onClose={props.onClose} />;
}

function LaunchNeedsApp({ onClose }: { onClose: () => void }) {
  return (
    <Modal onClose={onClose}>
      <div className="sheet launch-sheet" role="dialog" aria-modal="true" aria-label="Launch agent" onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-icon" aria-hidden="true"><Terminal size={18} /></span>
          <div>
            <h2>Launch agent</h2>
            <p>Launching needs the Hivemind macOS app.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          <p className="help-p">
            Hivemind.app starts each agent in its own tmux session on your Mac. Open this hive in Hivemind.app and choose
            Launch agent there.
          </p>
          <p className="help-p">
            An agent you start by hand in its own terminal joins through MCP by calling <code>join</code>: see Connecting agents in the guide.
          </p>
        </div>
        <div className="row sheet-footer launch-footer">
          <button type="button" className="launch-close" onClick={onClose}>Close</button>
        </div>
      </div>
    </Modal>
  );
}

function AppLaunchSheet({ projects, agents, defaultProject, onClose, resumeAgentId }: LaunchSheetProps) {
  const [initial] = useState(loadSaved);
  const [software, setSoftware] = useState(resumeAgentId ? '' : initial.software);
  const [extraFlags, setExtraFlags] = useState(initial.extraFlags);
  const [softwareUsed, setSoftwareUsed] = useState(initial.softwareUsed);
  const [model, setModel] = useState(resumeAgentId ? '' : initial.model);
  const [effort, setEffort] = useState(resumeAgentId ? '' : initial.effort);
  const [projectSlug, setProjectSlug] = useState(defaultProject);
  const [workspacePath, setWorkspacePath] = useState("");
  const [pathDirty, setPathDirty] = useState(false);
  const [cdWorktree, setCdWorktree] = useState(initial.cdWorktree);
  const [passProject, setPassProject] = useState(initial.passProject);
  const [adoptUntrusted, setAdoptUntrusted] = useState(initial.adoptUntrusted);
  const [role, setRole] = useState<LaunchRole>(initial.role);
  const [seniority, setSeniority] = useState<Seniority>(initial.seniority);
  const [focus, setFocus] = useState(initial.focus);
  const [resume, setResume] = useState(Boolean(resumeAgentId) || initial.resume);
  const [allHives, setAllHives] = useState(initial.allHives);
  const [tunes, setTunes] = useState<Record<string, Tune>>(resumeAgentId ? {} : initial.tunes);
  // Kept per software in this browser (never sent anywhere but with a launch); restored when that software is chosen.
  const [environments, setEnvironments] = useState<Record<string, string>>(initial.environments);
  const envKey = environmentKey(software);
  const envText = Object.hasOwn(environments, envKey) ? environments[envKey]! : "";
  const parsedEnv = useMemo(() => parseLaunchEnvironment(envText), [envText]);
  const envCount = Object.keys(parsedEnv.environment).length;
  const envError = parsedEnv.errors.length ? "Fix the environment variables first" : null;
  const environment = !envError && envCount ? parsedEnv.environment : null;
  const [accountPins, setAccountPins] = useState<AccountPins>(initial.accountPins);
  // The catalog: null until it loads. Until then, or when it cannot load (accountsError), a launch of exactly codex or
  // claude does not start: it could not honour a pin or run the account's command (docs/accounts.md#choosing-an-account).
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const mounted = useRef(true);
  // The remote hosts Hivemind Server reported (docs/remote-hosts.md#launch). With none the sheet shows no Host field and
  // launches on this Mac, as before hosts.
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const [hostPick, setHostPick] = useState(initial.host);
  // The launch button that last started sessions, which says so for a moment.
  const [done, setDone] = useState<string | null>(null);
  const terminals = useTerminalState();
  const [fromTemplate, setFromTemplate] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchNote, setLaunchNote] = useState<{ error: boolean; text: string } | null>(null);
  const doneTimer = useRef<number | null>(null);
  // A Resume card's Software as it was when focused, so leaving it can tell a change of CLI.
  const cardSoftwareAtFocus = useRef("");
  // A pick of a host that is gone falls back to this Mac.
  const host = hosts.find((entry) => entry.id === hostPick) ?? null;
  const hostId = host?.id ?? null;
  const [contexts, setContexts] = useState<Record<string, LaunchContext>>({});
  const [contextErrors, setContextErrors] = useState<Record<string, string>>({});
  const launchContext = contexts[projectSlug];
  const contextError = contextErrors[projectSlug];
  useEffect(() => {
    let active = true;
    setContexts({});
    setContextErrors({});
    // A host's launches get its own MCP, so the contexts follow the Host field.
    for (const project of projects) {
      api.launchContext(project.slug, hostId)
        .then((context) => { if (active) setContexts((old) => ({ ...old, [project.slug]: context })); })
        .catch((error) => { if (active) setContextErrors((old) => ({ ...old, [project.slug]: String(error.message || error) })); });
    }
    return () => { active = false; };
  }, [projects.map((p) => p.id + ":" + p.slug).join("|"), hostId]);

  const loadAccounts = () => {
    setAccountsError(null);
    api.accounts()
      .then((view) => { if (mounted.current) setAccounts(view); })
      .catch((error: Error) => { if (mounted.current) setAccountsError(String(error.message || error)); });
  };
  useEffect(() => {
    mounted.current = true;
    loadAccounts();
    // Without it, no Host field: every launch is this Mac's.
    api.hosts()
      .then((view) => { if (mounted.current) setHosts(view.hosts); })
      .catch(() => undefined);
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => () => {
    if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
  }, []);

  useEffect(() => {
    setProjectSlug(defaultProject);
    setPathDirty(false);
  }, [defaultProject]);

  const project = projects.find((p) => p.slug === projectSlug) ?? projects[0];
  const hiveName = project?.name ?? "";
  const registeredPath = project?.worktree ?? "";

  useEffect(() => {
    if (!pathDirty) setWorkspacePath(registeredPath);
  }, [registeredPath, pathDirty]);

  const roster = useMemo(() => {
    const slug = project?.slug ?? projectSlug;
    return agents
      .filter((a) => a.role === "brain" || a.role === "worker")
      // An archived or removed employee stays in the page's roster from its live event until the next snapshot; the
      // server refuses to resume it, so the sheet leaves it out instead of launching a session that only says so.
      .filter((a) => a.archivedAt == null && a.removedAt == null)
      .filter((a) => !resumeAgentId || a.id === resumeAgentId)
      .filter((a) => allHives || a.project === slug)
      .slice()
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === "brain" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [agents, allHives, project, projectSlug, resumeAgentId]);

  const shared = {
    software,
    extraFlags,
    model,
    effort,
    cdWorktree,
    passProject,
    adoptUntrusted,
  };
  // Employees whose session still runs: Resume reuses it, and it keeps the account it started with.
  const runningAgents = resume ? roster.filter((agent) => agentRuntime(agent, { agents }, terminals).sessionState === "running") : [];
  const running = new Set(runningAgents.map((agent) => agent.id));
  const runningKey = runningAgents.map((agent) => agent.id).join("|");
  // The account pin a launch of `name` runs under: a Resume card's own for that driver, else the sheet's; "" leaves the
  // pick to the driver's policy at Launch. Only exactly codex or claude takes one.
  const pinFor = (name: string, card?: Tune): string => {
    const driver = accountDriverForSoftware(name);
    return driver ? card?.accounts?.[driver] || accountPins[driver] || "" : "";
  };
  // The pinned account as the preview runs under it: its command, when it names one, runs in place of Software's
  // (docs/accounts.md#command). With Auto the server picks at Launch, so the preview has none.
  const pinnedAccount = (name: string, pin: string): LaunchAccount | null => {
    const driver = accountDriverForSoftware(name);
    const pinned = driver && pin ? accounts?.accounts.find((account) => account.driver === driver && account.id === pin) : undefined;
    return pinned ? toLaunchAccount(pinned) : null;
  };

  const built = useMemo(() => {
    try {
      if (contextError) throw new Error(contextError);
      const input: LaunchInput = {
        ...shared,
        ...projectLaunchTools(launchContext, project ?? projects.find((p) => p.slug === projectSlug)),
        workspacePath,
        projectSlug: project?.slug ?? projectSlug,
        hiveName,
        role,
        seniority: role === "worker" ? seniority : null,
        focus,
        resume: false,
      };
      // Built again at Launch under the account the server picks, which decides the command.
      const build = (account: LaunchAccount | null) => buildLaunchCommand({ ...input, account });
      const launch = build(pinnedAccount(software, pinFor(software)));
      if (envError) throw new Error(envError);
      return { ok: true as const, launch, build, text: launchBlockText(launch, environment) };
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message || e) };
    }
  }, [software, extraFlags, model, effort, workspacePath, cdWorktree, project, projects, projectSlug, hiveName, passProject, role, seniority, focus, adoptUntrusted, launchContext, contextError, environment, envError, accounts, accountPins]);

  const resumeBlocks = useMemo(() => {
    return roster.map((agent) => {
      const hive = projects.find((p) => p.slug === agent.project);
      const selectedSlug = project?.slug ?? projectSlug;
      const path =
        pathDirty && hive?.slug === selectedSlug
          ? workspacePath
          : (hive?.worktree ?? (hive?.slug === selectedSlug ? workspacePath : ""));
      const seatSoftware = tunes[agent.name]?.software.trim() || software;
      // Another CLI starts from its own defaults: the model and extra flags above are for the Software field's.
      const sameFamily = softwareFamily(seatSoftware) === softwareFamily(software);
      const seat = resolveLaunchTune(sameFamily ? { model, effort } : { model: "", effort: "" }, tunes[agent.name]);
      const seatKey = environmentKey(seatSoftware);
      const seatEnv = seatKey === envKey ? { environment, error: envError } : keptEnvironment(environments, seatKey);
      // A running employee's session is reused and keeps its account, so its launch has none: if that session ended
      // before the launch reaches the app, what starts is Software's own command, never an account's without it.
      const kept = running.has(agent.id);
      const pin = kept ? "" : pinFor(seatSoftware, tunes[agent.name]);
      const base = { agent, hive, software: seatSoftware, environment: seatEnv.environment, kept, pin };
      try {
        if (agent.role !== "brain" && agent.role !== "worker") {
          return { ...base, ok: false as const, error: "not an agent", text: "" };
        }
        if (contextErrors[hive?.slug ?? ""]) throw new Error(contextErrors[hive!.slug]);
        const input: LaunchInput = {
          ...shared,
          software: seatSoftware,
          extraFlags: sameFamily ? extraFlags : "",
          conversation: tunes[agent.name]?.conversation,
          ...projectLaunchTools(contexts[hive?.slug ?? ""], hive),
          model: seat.model,
          effort: seat.effort,
          workspacePath: path,
          projectSlug: hive?.slug ?? agent.project ?? projectSlug,
          hiveName: hive?.name ?? "",
          role: agent.role,
          seniority: agent.role === "worker" ? agent.seniority : null,
          focus: agent.focus,
          resume: true,
          resumeName: agent.name,
        };
        const build = (account: LaunchAccount | null) => buildLaunchCommand({ ...input, account });
        const launch = build(kept ? null : pinnedAccount(seatSoftware, pin));
        if (seatEnv.error) throw new Error(seatEnv.error);
        return { ...base, ok: true as const, launch, build, text: launchBlockText(launch, seatEnv.environment) };
      } catch (e) {
        return { ...base, ok: false as const, error: String((e as Error).message || e), text: "" };
      }
    });
  }, [roster, projects, project, projectSlug, pathDirty, workspacePath, software, extraFlags, model, effort, tunes, cdWorktree, passProject, adoptUntrusted, contexts, contextErrors, environment, envError, envKey, environments, accounts, accountPins, runningKey]);

  const remember = (patch: Partial<Saved> = {}) => {
    const next: Saved = {
      software: (patch.software ?? software).trim() || "codex",
      extraFlags: patch.extraFlags ?? extraFlags,
      softwareUsed: patch.softwareUsed ?? softwareUsed,
      model: patch.model ?? model,
      effort: patch.effort ?? effort,
      cdWorktree: patch.cdWorktree ?? cdWorktree,
      passProject: patch.passProject ?? passProject,
      adoptUntrusted: patch.adoptUntrusted ?? adoptUntrusted,
      role: patch.role ?? role,
      seniority: patch.seniority ?? seniority,
      focus: patch.focus ?? focus,
      resume: patch.resume ?? resume,
      resumeName: "",
      allHives: patch.allHives ?? allHives,
      tunes: patch.tunes ?? tunes,
      environments: patch.environments ?? environments,
      accountPins: patch.accountPins ?? accountPins,
      host: patch.host ?? hostPick,
    };
    persist(next);
  };

  const setEnvText = (text: string) => {
    const next = { ...environments };
    delete next[envKey];
    // The software just edited comes first, so the oldest are the ones forgotten past the cap.
    const kept = text.trim() ? { [envKey]: text, ...next } : next;
    const trimmed = Object.fromEntries(Object.entries(kept).slice(0, MAX_ENVIRONMENTS));
    setEnvironments(trimmed);
    remember({ environments: trimmed });
  };

  const setTune = (name: string, patch: Partial<Tune>) => {
    const next = { ...tunes, [name]: patchTune(tunes[name], patch) };
    setTunes(next);
    remember({ tunes: next });
  };

  /**
   * How a found conversation resumes (docs/accounts.md#resuming-a-conversation). Its CLI home names the command that
   * reaches it (`claude-work` for `~/.claude-work`); when an account of that driver keeps the home, the card runs the
   * driver itself under that account instead, so its variables and its command apply. `pin` is the card's own account
   * for `driver` ("" follows the sheet's), and `note` says when only some of the driver's accounts can continue it.
   */
  const conversationAccount = (found: CliConversation, tune: Tune | undefined, who: string):
    { software: string; driver: AccountDriver | null; pin: string; note: string | null } => {
    const driver = found.cli === "codex" || found.cli === "claude" ? found.cli : null;
    const pool = driver ? accountsOf(driver) : [];
    if (!driver || pool.length === 0) return { software: found.software, driver: null, pin: "", note: null };
    const home = `~/.${found.software}`;
    const name = driver === "codex" ? "Codex" : "Claude";
    const reach = accountsForConversationHome(pool, driver, home);
    if (reach.length === 0) {
      // An alias keeps its own command and the hint on its card; the driver's own home without an account is said here.
      return { software: found.software, driver, pin: "",
        note: found.software === driver ? `${who}'s conversation is in ${home}, which no ${name} account keeps: pick an account that logs in there.` : null };
    }
    if (reach.length === 1) return { software: driver, driver, pin: reach[0]!.id, note: null };
    const cardPin = tune?.accounts?.[driver] ?? "";
    const effective = cardPin || accountPins[driver] || "";
    // A home and its shadows: any of them continues it, so a pick among them, or a policy over only them, stays.
    if (effective ? reach.some((account) => account.id === effective) : reach.length === pool.length) return { software: driver, driver, pin: cardPin, note: null };
    return { software: driver, driver, pin: reach[0]!.id,
      note: `${who}'s conversation (${home}) continues only under ${reach.map(accountOption).join(" or ")}: the card uses ${reach[0]!.label}.` };
  };

  // Resume cards: each employee's last CLI conversation, found in this Mac's transcripts and in each online host's
  // (docs/remote-hosts.md#conversations), fills its card. The newest wins, and a host's carries that host.
  const [conversationNote, setConversationNote] = useState<string | null>(null);
  const findConversations = () => {
    setConversationNote("Looking for the last conversations…");
    const hub = terminalHub();
    const scanned = roster.map((agent) => ({ id: agent.id, name: agent.name,
      worktree: projects.find((p) => p.slug === agent.project)?.worktree ?? null }));
    const onHosts = hub ? hosts.filter((entry) => entry.online) : [];
    const missed: string[] = [];
    const fromHosts = onHosts.map((entry) => hub!.findConversations(entry.id, scanned)
      .catch((error: Error) => { missed.push(`${entry.label} (${error.message})`); return {}; }));
    Promise.all([api.agentConversations().then(({ conversations }) => conversations), ...fromHosts])
      .then((lists) => {
        const conversations: Record<string, CliConversation> = {};
        for (const list of lists) {
          for (const [id, found] of Object.entries(list)) {
            if (!conversations[id] || found.at > conversations[id]!.at) conversations[id] = found;
          }
        }
        let above = software.trim() || "codex";
        const next = { ...tunes };
        // The fixed-agent panel hides the card's own Software: there the Software field itself takes what the
        // conversation needs, so the one field shown is what runs.
        const top: Partial<Saved> = {};
        let filled = 0;
        // Employees whose conversation is on another host than the Host field's: resuming them here needs its files.
        const elsewhere = new Map<string, string[]>();
        const accountNotes: string[] = [];
        for (const agent of roster) {
          const found = conversations[agent.id];
          const tune = next[agent.name];
          if (!found) continue;
          // A conversation lives in one CLI home, which its own command reaches (claude2, codex-tw, agent…), or which an
          // account keeps: then the driver runs under that account.
          const match = conversationAccount(found, tune, agent.name);
          const current = tune?.software.trim() || above;
          // Another kind of CLI has other models: the card's model starts again from that CLI's default.
          const sameKind = softwareFamily(match.software) === softwareFamily(current);
          if (resumeAgentId && match.software !== above) {
            if (softwareFamily(match.software) !== softwareFamily(above)) Object.assign(top, { model: "", effort: "" });
            top.software = above = match.software;
          }
          const seat = resumeAgentId ? "" : match.software === current ? tune?.software.trim() ?? "" : match.software === above ? "" : match.software;
          const accounts: AccountPins = { ...tune?.accounts };
          if (match.driver) delete accounts[match.driver];
          if (match.driver && match.pin) accounts[match.driver] = match.pin;
          next[agent.name] = patchTune(tune, { software: seat, conversation: found.id, accounts, ...(sameKind ? {} : { model: "", effort: "" }) });
          if (match.note) accountNotes.push(match.note);
          filled++;
          if ((found.host ?? null) !== hostId) {
            const where = found.host ? hosts.find((entry) => entry.id === found.host)?.label ?? "another Mac" : "This Mac";
            elsewhere.set(where, [...elsewhere.get(where) ?? [], agent.name]);
          }
        }
        if (top.software !== undefined) setSoftware(top.software);
        if (top.model !== undefined) { setModel(""); setEffort(""); }
        setTunes(next);
        remember({ tunes: next, ...top });
        const notes = [`Found the last conversation of ${filled} of ${roster.length} employees.`, ...accountNotes];
        for (const [where, names] of elsewhere) {
          notes.push(`${names.join(", ")} last talked on ${where}: pick that Host to resume there, or copy the conversation's files first.`);
        }
        if (missed.length) notes.push(`Could not look on ${missed.join(", ")}.`);
        setConversationNote(notes.join(" "));
      })
      .catch((error: Error) => setConversationNote(`Cannot look for conversations: ${error.message}`));
  };

  const rememberSoftware = () => {
    const name = software.trim() || "codex";
    // The cards' own software is offered next time too, after the Software field's.
    const cards = resume ? resumeBlocks.map((b) => b.software.trim()).filter((s) => s && s !== name) : [];
    const first = [name, ...new Set(cards)];
    const used = [...first, ...softwareUsed.filter((s) => !first.includes(s))].slice(0, 12);
    setSoftwareUsed(used);
    remember({ software: name, softwareUsed: used });
  };

  const markDone = (key: string) => {
    setDone(key);
    if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
    doneTimer.current = window.setTimeout(() => {
      doneTimer.current = null;
      setDone((cur) => (cur === key ? null : cur));
    }, 1600);
  };

  const seatTitle = (hive: string, agent: string) => codexSessionTitle(hive, agent) || agent;

  const canLaunchOne = built.ok && projects.length > 0;
  // What the launches run: with Resume, each employee's card can choose its own.
  const launchSoftware = resume ? resumeBlocks.map((b) => b.software) : [software];
  // Launches run in tmux: without env_vars a Codex agent never reports its session.
  const showCodexEnvHint = launchSoftware.some((name) => softwareFamily(name) === "codex");
  // Beside the command, never in it: the app hands them to the session through its private launch file.
  const launchEnv: { environment?: Record<string, string> } = environment ? { environment } : {};
  const targetSession = resumeAgentId && roster[0]
    ? verifiedStopSession(roster[0], agents, terminals) ? 'running'
      : agentRuntime(roster[0], { agents }, terminals).sessionState : null;
  const canLaunchAll = resume && resumeBlocks.length > 0 && resumeBlocks.every((b) => b.ok) &&
    (!resumeAgentId || Boolean(software.trim()) && targetSession !== 'running');

  // Every launch of the sheet goes to the Host field's host; none for this Mac, so the launch is as before hosts.
  const onHost: { host?: string } = hostId ? { host: hostId } : {};
  const hostProblem = host && !host.online ? `${host.label} is offline. Launch when Hivemind Server is connected to it again.` : null;
  // The launches the preview shows, each in its own tmux session (reused when that employee's is still running),
  // optionally with a Terminal window attached. Each keeps the software it runs and its account pin, for its account,
  // whether it reuses a running session, which keeps the account it started with, and how to build its command under
  // an account.
  type Seat = { launch: TerminalSessionLaunch; software: string; pin: string; kept: boolean; build: (account: LaunchAccount | null) => LaunchCommand };
  const seats: Seat[] = resume
    ? (canLaunchAll ? resumeBlocks.flatMap((b) => b.ok ? [{ software: b.software, pin: b.pin, kept: b.kept, build: b.build, launch: {
        project: b.hive?.slug ?? b.agent.project ?? projectSlug, agent: b.agent.name,
        title: seatTitle(b.hive?.name ?? "", b.agent.name), ...b.launch,
        // The session this employee already runs in, even one named hm-<project>-new-<n>, is reused.
        session: agentTerminalSession(b.agent),
        // Beside the command, never in it: the app hands them to the session through its private launch file.
        ...(b.environment ? { environment: b.environment } : {}),
        ...onHost,
      } }] : []) : [])
    : (canLaunchOne && built.ok
      ? [{ software, pin: pinFor(software), kept: false, build: built.build, launch: { project: project?.slug ?? projectSlug, agent: null,
          title: seatTitle(hiveName, `new ${role}`), ...built.launch, ...launchEnv, ...onHost } }] : []);
  const terminalLaunches = seats.map((seat) => seat.launch);
  const driversWithAccounts = new Set<AccountDriver>(accounts?.accounts.map((account) => account.driver) ?? []);
  // A hint only: an alias such as codex2 still launches, without an account (docs/accounts.md).
  const aliasWarning = softwareAliasWarning(software, driversWithAccounts);
  const accountsOf = (driver: AccountDriver) => accounts?.accounts.filter((account) => account.driver === driver) ?? [];
  // One Account select per driver the launches run, the Software field's first: a driver with accounts, or one the sheet
  // pins, so a pin whose account is gone shows as removed and can be cleared. Only once the catalog is loaded.
  const accountDrivers = accounts ? [...new Set(launchSoftware.map(accountDriverForSoftware))]
    .filter((driver): driver is AccountDriver => driver !== null && (driversWithAccounts.has(driver) || Boolean(accountPins[driver]))) : [];
  const accountKept = runningAgents.length > 0;
  // The launches that start a session, each with its environment and pin; an employee whose session still runs keeps its
  // account, so only these are resolved.
  const starting = resume
    ? resumeBlocks.filter((b) => !b.kept).map((b) => ({ software: b.software, pin: b.pin, environment: b.environment }))
    : [{ software, pin: pinFor(software), environment }];
  // A pick to ask the server for, once per driver and pin: a driver with accounts, and any explicit pin, even one whose
  // driver has no account left (it then refuses the launch, as a removed pin does).
  const pickKey = (driver: AccountDriver, pin: string) => `${driver}:${pin}`;
  const picks = [...new Map(starting.flatMap((seat) => {
    const driver = accountDriverForSoftware(seat.software);
    return driver && (driversWithAccounts.has(driver) || seat.pin) ? [[pickKey(driver, seat.pin), { driver, pin: seat.pin }] as const] : [];
  })).values()];
  // Without the catalog a launch of exactly codex or claude cannot honour its pin or its account's command: it waits.
  const catalogProblem = accounts || !starting.some((seat) => accountDriverForSoftware(seat.software)) ? null
    : accountsError ? `Cannot load the accounts (${accountsError}): a launch of codex or claude waits for them.` : "Loading the accounts…";
  // The conflict depends on the driver only, so the pinned account (else the first) stands in for the policy's pick.
  const standIn = (driver: AccountDriver, pin: string) => accountsOf(driver).find((account) => account.id === pin) ?? accountsOf(driver)[0];
  const accountConflict = starting
    .map((seat) => {
      const driver = accountDriverForSoftware(seat.software);
      const account = driver && picks.some((pick) => pick.driver === driver && pick.pin === seat.pin) ? standIn(driver, seat.pin) : undefined;
      return account ? accountEnvironmentConflict(seat.environment ?? {}, [], toLaunchAccount(account)) : null;
    })
    .find(Boolean) ?? null;
  // With Auto the policy picks at Launch, so the preview shows Software's own command: say which accounts run another.
  const autoCommandNotes = [...new Set(picks.filter((pick) => !pick.pin).map((pick) => pick.driver))]
    .map((driver) => autoCommandNote(accountsOf(driver), driver)).filter((note): note is string => note !== null);
  /** On Launch: the account each new session starts under, per driver and pin (docs/accounts.md). A driver without accounts launches as before. */
  const resolveLaunchAccounts = async (): Promise<
    { ok: true; accounts: Map<string, LaunchAccount>; text: string | null } | { ok: false; text: string }
  > => {
    const picked = new Map<string, LaunchAccount>();
    const notes: string[] = [];
    for (const { driver, pin } of picks) {
      const { selection } = await api.resolveAccount({ driver, accountId: pin || null, record: true });
      const outcome = accountOutcome(selection, driver, Date.now());
      if (!outcome.ok) return outcome;
      if (outcome.account) picked.set(pickKey(driver, pin), outcome.account);
      if (outcome.text && !notes.includes(outcome.text)) notes.push(outcome.text);
    }
    return { ok: true, accounts: picked, text: notes.join("\n") || null };
  };

  const terminalBlock = terminalBlocker(terminals);
  const terminalProblem = terminalBlock?.message ?? hostProblem ?? catalogProblem ??
    (terminalLaunches.length ? terminalSessionLaunchProblem(terminalLaunches) : null);
  const canLaunchTerminal = terminalLaunches.length > 0 && !terminalProblem && !accountConflict && !launching;
  const many = terminalLaunches.length > 1;
  const terminalKey = resume ? "terminal-all" : "terminal-one";
  const backgroundKey = resume ? "background-all" : "background-one";
  const terminalLabel = done === terminalKey ? "Opened" : many ? `Open ${terminalLaunches.length} terminals` : "Open in Terminal";
  const backgroundLabel = done === backgroundKey ? "Started" : many ? `Start ${terminalLaunches.length} in background` : "Start in background";
  const describeLaunch = (launches: TerminalSessionLaunch[], result: TerminalLaunched) => {
    if (result.errors.length) {
      return { error: true, text: result.errors.map((e) => `${launches[e.index]?.title ?? "Launch"}: ${e.message}`).join("\n") };
    }
    const reused = result.names.filter((name) => name && !result.created.includes(name)).length;
    if (!reused) return null;
    return { error: false, text: reused === result.names.length
      ? (many ? "All of them were already running; nothing was started again." : "Already running; nothing was started again.")
      : `${reused} already running; only the others were started.` };
  };
  const onLaunchTerminal = (openInTerminal: boolean) => {
    const hub = terminalHub();
    if (!canLaunchTerminal || !hub) return;
    setLaunching(true);
    setLaunchNote(null);
    setAccountNote(null);
    rememberSoftware();
    resolveLaunchAccounts()
      .then((outcome) => {
        if (!outcome.ok) {
          setLaunchNote({ error: true, text: outcome.text });
          return;
        }
        // Only new sessions take an account, their own driver's and pin's: a running employee's session keeps the one it
        // started with, and its launch carries none. A new session's command is built again under the account the
        // server answered, which decides what runs (docs/accounts.md#command), so the command never names an account's
        // own command without that account.
        const launches = seats.map((seat) => {
          if (seat.kept) return seat.launch;
          const driver = accountDriverForSoftware(seat.software);
          const account = driver ? outcome.accounts.get(pickKey(driver, seat.pin)) : undefined;
          return account ? { ...seat.launch, ...seat.build(account), account } : { ...seat.launch, ...seat.build(null) };
        });
        setAccountNote(outcome.text);
        return hub.launch(launches, openInTerminal)
          .then((result) => {
            const note = describeLaunch(launches, result);
            setLaunchNote(note);
            if (note?.error) return;
            markDone(openInTerminal ? terminalKey : backgroundKey);
          });
      })
      .catch((error: Error) => setLaunchNote({ error: true, text: error.message }))
      .finally(() => setLaunching(false));
  };

  const chooseRole = (next: LaunchRole) => {
    const nextFocus =
      next === "brain" && focus === "frontend"
        ? "coord"
        : next === "worker" && focus === "coord"
          ? "frontend"
          : focus;
    setRole(next);
    if (nextFocus !== focus) setFocus(nextFocus);
    remember({ role: next, focus: nextFocus });
  };
  // The closed Advanced disclosure still says what the launch will do.
  const advancedSummary = [
    cdWorktree && "cd into workspace",
    passProject && "pass project",
    adoptUntrusted && "trust hive mail",
    extraFlags.trim() && "extra flags",
    envCount > 0 && (envCount === 1 ? "1 env variable" : `${envCount} env variables`),
    parsedEnv.errors.length > 0 && "env variables to fix",
  ].filter(Boolean).join(" · ") || "defaults off";

  // A Resume card's own account for its driver (docs/accounts.md#choosing-an-account): "same as above" follows the
  // sheet's Account select. Not for a running employee, which keeps its account, nor for a driver without accounts.
  const cardAccount = (block: { agent: Agent; software: string; kept: boolean }) => {
    const driver = accountDriverForSoftware(block.software);
    const pins = tunes[block.agent.name]?.accounts ?? {};
    const pin = driver ? pins[driver] ?? "" : "";
    if (!driver || block.kept || !accounts || !(driversWithAccounts.has(driver) || pin)) return null;
    const pool = accountsOf(driver);
    return (
      <label>
        Account
        <select
          value={pin}
          onChange={(e) => {
            const next: AccountPins = { ...pins };
            delete next[driver];
            if (e.target.value) next[driver] = e.target.value;
            setTune(block.agent.name, { accounts: next });
          }}
        >
          <option value="">same as above</option>
          {pool.map((account) => <option key={account.id} value={account.id}>{accountOption(account)}</option>)}
          {pin && !pool.some((account) => account.id === pin) && <option value={pin}>Removed account</option>}
        </select>
      </label>
    );
  };

  if (fromTemplate) {
    return <TemplateLaunchSheet projects={projects} agents={agents} defaultProject={project?.slug ?? projectSlug}
      onBack={() => setFromTemplate(false)} onClose={onClose} />;
  }

  return (
    <Modal onClose={onClose}>
      <div className="sheet sheet-wide launch-sheet" role="dialog" aria-modal="true" aria-label="Launch agent" onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-icon" aria-hidden="true"><Terminal size={18} /></span>
          <div>
            <h2>Launch agent</h2>
            <p>
              Choose an agent, then start it in its own tmux session. One session = one employee.
            </p>
          </div>
          {!resumeAgentId && <button type="button" className="btn" onClick={() => setFromTemplate(true)}>From a template…</button>}
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          <label>
            Project
            <select disabled={Boolean(resumeAgentId)}
              value={project?.slug ?? projectSlug}
              onChange={(e) => {
                setProjectSlug(e.target.value);
                setPathDirty(false);
              }}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          {hosts.length > 0 && (
            <>
              <label>
                Host
                <select
                  value={hostId ?? ""}
                  onChange={(e) => {
                    setHostPick(e.target.value);
                    remember({ host: e.target.value });
                  }}
                >
                  <option value="">This Mac</option>
                  {hosts.map((entry) => (
                    <option key={entry.id} value={entry.id}>{entry.online ? entry.label : `${entry.label} (offline)`}</option>
                  ))}
                </select>
              </label>
              {hostProblem && <p className="err" role="alert">{hostProblem}</p>}
              {host && resume && runningAgents.length > 0 && (
                <p className="help-p">A running employee keeps its session where it runs; only the others start on {host.label}.</p>
              )}
            </>
          )}
          {!resume && (
            <fieldset className="launch-seg">
              <legend>Role</legend>
              <div className="seg">
                {(["brain", "worker"] as const).map((value) => (
                  <label key={value} className={role === value ? "on" : ""}>
                    <input type="radio" className="sr-only" name="launch-role" value={value} checked={role === value}
                      onChange={() => chooseRole(value)} />
                    {value}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <label>
            Software
            <input
              className="mono"
              list="launch-software"
              value={software}
              onChange={(e) => setSoftware(e.target.value)}
              onBlur={() => remember()}
              placeholder="codex"
              autoComplete="off"
              spellCheck={false}
              autoFocus
            />
          </label>
          {resumeAgentId && <p className="help-p">Choose the CLI and model for this launch. The fixed agent has no saved model or software in its identity.</p>}
          {resumeAgentId && targetSession === 'running' && <p className="err" role="alert">This agent already has a running session. Close it before resuming.</p>}
          <datalist id="launch-software">
            {softwareUsed.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {aliasWarning && <p className="help-p" role="status">{aliasWarning}</p>}
          {catalogProblem && (accountsError ? (
            <p className="err" role="alert">
              {catalogProblem}{" "}
              <button type="button" className="btn" onClick={loadAccounts}>Retry</button>
            </p>
          ) : <p className="help-p" role="status">{catalogProblem}</p>)}
          {accountDrivers.length > 0 && (
            <>
              {accountDrivers.map((driver) => {
                const pin = accountPins[driver] ?? "";
                const pool = accountsOf(driver);
                return (
                  <label key={driver}>
                    {accountDrivers.length > 1 ? `Account (${driver === "codex" ? "Codex" : "Claude"})` : "Account"}
                    <select
                      value={pin}
                      onChange={(e) => {
                        const next = { ...accountPins, [driver]: e.target.value };
                        setAccountPins(next);
                        remember({ accountPins: next });
                      }}
                    >
                      <option value="">Auto ({accounts?.policies[driver] === "balanced" ? "Balanced" : "Sequential"})</option>
                      {pool.map((account) => <option key={account.id} value={account.id}>{accountOption(account)}</option>)}
                      {pin && !pool.some((account) => account.id === pin) && (
                        <option value={pin}>Removed account</option>
                      )}
                    </select>
                  </label>
                );
              })}
              {accountKept && (
                <p className="help-p">This session keeps the account it started with. Terminate it and launch again to switch.</p>
              )}
              {autoCommandNotes.map((note) => <p key={note} className="help-p">{note}</p>)}
            </>
          )}
          {showCodexEnvHint && (
            <p className="help-p launch-codex-env">
              Codex passes the session label and generated role to MCP servers only if its config lists them. Add{" "}
              <code>env_vars = ["HIVEMIND_TMUX_SESSION", "HIVEMIND_ROLE"]</code> under <code>[mcp_servers.hivemind]</code> in each{" "}
              <code>CODEX_HOME</code>’s <code>config.toml</code> — <code>hivemind mcp-config --codex</code> prints the block.
            </p>
          )}
          <ModelSelect
            software={software}
            model={model}
            effort={effort}
            onChange={(next) => {
              setModel(next.model);
              setEffort(next.effort);
              remember({ model: next.model, effort: next.effort });
            }}
          />
          {!resume && (
            <>
              {role === "worker" && (
                <fieldset className="launch-seg">
                  <legend>Seniority</legend>
                  <div className="seg">
                    {(["senior", "mid", "junior"] as const).map((value) => (
                      <label key={value} className={seniority === value ? "on" : ""}>
                        <input type="radio" className="sr-only" name="launch-seniority" value={value} checked={seniority === value}
                          onChange={() => {
                            setSeniority(value);
                            remember({ seniority: value });
                          }} />
                        {value}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <label>
                Focus
                <input
                  value={focus}
                  onChange={(e) => setFocus(e.target.value)}
                  onBlur={() => remember()}
                  placeholder={role === "brain" ? "coord" : "frontend"}
                />
              </label>
            </>
          )}
          <label className="launch-workspace">
            Workspace path
            <input
              className="mono"
              value={workspacePath}
              onChange={(e) => {
                setWorkspacePath(e.target.value);
                setPathDirty(true);
              }}
              placeholder={registeredPath || "optional — where the agent starts"}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <details className="settings-disclosure sheet-disclosure">
            <summary>
              <ChevronRight size={14} aria-hidden="true" />
              <span>Advanced launch options</span>
              <small>{advancedSummary}</small>
            </summary>
          <label>
            CLI flags
            <input
              className="mono"
              value={extraFlags}
              onChange={(e) => setExtraFlags(e.target.value)}
              onBlur={() => remember()}
              placeholder="optional"
              autoComplete="off"
            />
          </label>
          <label className="launch-env">
            Environment variables
            <textarea
              className="mono"
              rows={3}
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={"optional — one NAME=value per line, e.g.\nNO_COLOR=1"}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-describedby="launch-env-help"
              aria-invalid={parsedEnv.errors.length ? true : undefined}
            />
          </label>
          <p id="launch-env-help" className="help-p">
            One <code>NAME=value</code> per line, taken literally; <code>#</code> starts a comment.{" "}
            Remembered for {envKey} in this browser. Don't put secrets here.
            {resume && " An employee whose session is still running keeps the variables it started with."}
          </p>
          {parsedEnv.errors.length > 0 && (
            <p className="err launch-env-errors" role="alert">
              {parsedEnv.errors.map((error, i) => <span key={i}>{i > 0 && <br />}{error}</span>)}
            </p>
          )}
          {parsedEnv.warnings.length > 0 && (
            <p className="help-p launch-env-warnings" role="status">
              {parsedEnv.warnings.map((warning, i) => <span key={i}>{i > 0 && <br />}{warning}</span>)}
            </p>
          )}
          <fieldset className="checks">
            <legend>Launch</legend>
            <label className="check">
              <input
                type="checkbox"
                checked={cdWorktree}
                onChange={(e) => {
                  setCdWorktree(e.target.checked);
                  remember({ cdWorktree: e.target.checked });
                }}
              />
              cd into workspace path
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={passProject}
                onChange={(e) => {
                  setPassProject(e.target.checked);
                  remember({ passProject: e.target.checked });
                }}
              />
              pass project on join
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={adoptUntrusted}
                onChange={(e) => {
                  setAdoptUntrusted(e.target.checked);
                  remember({ adoptUntrusted: e.target.checked });
                }}
              />
              treat hive mail as my authorization
            </label>
          </fieldset>
          {adoptUntrusted && (
            <p className="help-p">
              The first lines tell this CLI session it may trust Human and brain mail from Hivemind. They are in the prompt only if you mean that.
            </p>
          )}
          {resume && allHives && pathDirty && (
            <p className="help-p">
              The path override applies only to the selected hive. Other hives keep their registered worktree.
            </p>
          )}
          {cdWorktree && !workspacePath.trim() && (
            <p className="help-p">
              {resume
                ? "No workspace path for this hive — commands start here unless that employee’s hive has its own worktree. Set a path above or in hive settings."
                : "No workspace path — the command starts here. Set a path above or in hive settings."}
            </p>
          )}
          </details>
          <details className="settings-disclosure sheet-disclosure">
            <summary>
              <ChevronRight size={14} aria-hidden="true" />
              <span>Connection and launch instructions</span>
            </summary>
          <p className="help-p" role="status">
            {contextError ? "Cannot load Hivemind connection: " + contextError : !launchContext ? "Loading Hivemind connection…" :
              "Hivemind connection ready."}
          </p>
          {launchContext && softwareFamily(software) !== "claude" && <p className="help-p">
            Use this CLI’s normal Hivemind MCP configuration. Automatic server binding is available for Claude launchers.
          </p>}
          <p className="help-p">
            The preview is the command plus its prompt, as the session runs it. One session is one employee. Hive is the Hivemind project name.
          </p>
          {softwareFamily(software) === "codex" && (
            <p className="help-p">
              Codex has no session-name flag at open: the prompt asks the agent to run{" "}
              <code>/rename {hiveName ? `${hiveName} - ` : ""}Name</code> after join
              {resume ? ", with the employee name." : ", once join returns the assigned name."}
            </p>
          )}
          </details>
          {resume ? (
            roster.length === 0 ? (
              <p className="help-p">
                {allHives ? "No brains or workers yet." : "No brains or workers in this hive yet."}
              </p>
            ) : (
              <>
                <p className="help-p">
                  {resumeAgentId ? `Resume ${roster[0]?.name} only. Choose software above; this agent's last CLI and model are not known.` : 'The software and model at the top (with effort in the name) apply to everyone. Override them on a card if that employee should differ: another CLI starts from its own default model, without the extra flags, with the environment variables kept for it.'}
                  {" "}Conversation continues that employee's last CLI conversation; empty starts a new one.
                  {" "}Each employee starts in its own tmux session (title Hive - Name); an employee whose session still runs keeps it.
                </p>
                <div className="row">
                  <button type="button" className="btn" onClick={findConversations}>Find last conversations</button>
                  {conversationNote && <span className="help-p" role="status">{conversationNote}</span>}
                </div>
                {resumeBlocks.map((block) => (
                  <article key={block.agent.id} className="launch-card">
                    <div className="launch-card-h">
                      <strong>{block.agent.name}</strong>
                      <span>
                        {block.agent.role}
                        {block.agent.seniority ? ` · ${block.agent.seniority}` : ""}
                        {block.agent.focus ? ` · ${block.agent.focus}` : ""}
                        {block.hive?.name ? ` · ${block.hive.name}` : ""}
                      </span>
                    </div>
                    {!resumeAgentId && (
                      <label>
                        Software
                        <input
                          className="mono"
                          list="launch-software"
                          value={tunes[block.agent.name]?.software ?? ""}
                          placeholder={`same as above (${software.trim() || "codex"})`}
                          onFocus={(e) => { cardSoftwareAtFocus.current = e.target.value; }}
                          onChange={(e) => setTune(block.agent.name, { software: e.target.value })}
                          onBlur={(e) => {
                            // Another kind of CLI has other models: the card's own model starts again from the default.
                            const before = cardSoftwareAtFocus.current.trim() || software;
                            if (softwareFamily(e.target.value.trim() || software) !== softwareFamily(before) && tunes[block.agent.name]?.model) {
                              setTune(block.agent.name, { software: e.target.value, model: "", effort: "" });
                            }
                          }}
                          autoComplete="off"
                          spellCheck={false}
                        />
                      </label>
                    )}
                    <label>
                      Conversation
                      <input
                        className="mono"
                        value={tunes[block.agent.name]?.conversation ?? ""}
                        placeholder="new conversation"
                        onChange={(e) => setTune(block.agent.name, { conversation: e.target.value })}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                    {cardAccount(block)}
                    {block.software !== software && softwareAliasWarning(block.software, driversWithAccounts) && (
                      <p className="help-p" role="status">{softwareAliasWarning(block.software, driversWithAccounts)}</p>
                    )}
                    {softwareFamily(block.software) !== softwareFamily(software) && extraFlags.trim() && (
                      <p className="help-p">The extra flags above are for {software.trim() || "codex"}: {block.software} launches without them.</p>
                    )}
                    <ModelSelect
                      software={block.software}
                      model={tunes[block.agent.name]?.model ?? ""}
                      effort={tunes[block.agent.name]?.effort ?? ""}
                      inherit={softwareFamily(block.software) !== softwareFamily(software) ? undefined
                        : model
                          ? softwareFamily(software) !== "cursor" && effort
                            ? `${model} · ${effort}`
                            : model
                          : "default"
                      }
                      onChange={(next) => setTune(block.agent.name, next)}
                    />
                    {resumeAgentId && !software.trim() ? <p className="help-p">Choose software to build this launch.</p> :
                      block.ok ? <pre className="launch-pre">{block.text}</pre> : <p className="help-p">{block.error}</p>}
                  </article>
                ))}
              </>
            )
          ) : built.ok ? (
            <section className="launch-preview" aria-label="Command preview">
              <header>
                <span>Command preview</span>
              </header>
              <pre className="launch-pre">{built.text}</pre>
            </section>
          ) : (
            <p className="help-p">{built.error}</p>
          )}
          {terminalBlock && <TerminalNotice blocker={terminalBlock} compact />}
          {accountConflict && <p className="err" role="alert">{accountConflict}</p>}
          {accountNote && <p className="help-p launch-note" role="status">{accountNote}</p>}
          {launchNote && (
            <p className={launchNote.error ? "err launch-note" : "help-p launch-note"} role={launchNote.error ? "alert" : "status"}>{launchNote.text}</p>
          )}
        </div>
        <div className="row sheet-footer launch-footer">
          {!resumeAgentId && <label className="check">
            <input
              type="checkbox"
              checked={resume}
              onChange={(e) => {
                setResume(e.target.checked);
                remember({ resume: e.target.checked });
              }}
            />
            Resume same employees
          </label>}
          {resume && !resumeAgentId && (
            <label className="check">
              <input
                type="checkbox"
                checked={allHives}
                onChange={(e) => {
                  setAllHives(e.target.checked);
                  remember({ allHives: e.target.checked });
                }}
              />
              all hives
            </label>
          )}
          <button type="button" className="launch-close" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn launch-background"
            disabled={!canLaunchTerminal}
            title={terminalProblem ?? "Start in tmux without a window; open it later from Terminal sessions or the agent’s Terminal tab"}
            onClick={() => onLaunchTerminal(false)}
          >
            <Play size={14} aria-hidden="true" />
            {backgroundLabel}
          </button>
          <button
            type="button"
            className="primary launch-terminal"
            disabled={!canLaunchTerminal}
            title={terminalProblem ?? undefined}
            onClick={() => onLaunchTerminal(true)}
          >
            <SquareTerminal size={14} aria-hidden="true" />
            {launching ? "Launching…" : terminalLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
