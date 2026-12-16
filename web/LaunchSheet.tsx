import { ChevronRight, Play, SquareTerminal, Terminal, X } from "lucide-react";
import { Modal } from "./Modal.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Project, Seniority } from "../src/shared/types.ts";
import { api, type AccountsView } from "./api.ts";
import { ownedLiveSession, verifiedStopSession } from './agent-runtime.ts';
import { ModelSelect } from "./ModelSelect.tsx";
import { inNativeApp, terminalSessionLaunchProblem, type TerminalSessionLaunch } from "./native-bridge.ts";
import { accountOutcome, TemplateLaunchSheet } from "./TemplateLaunch.tsx";
import { TerminalNotice } from "./TerminalNotice.tsx";
import { agentTerminalSession, terminalBlocker, terminalHub, useTerminalState, type TerminalLaunched } from "./use-terminal.ts";
import { projectLaunchTools, type LaunchContext } from "../src/shared/launch-prompt.ts";
import { parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import {
  accountDriverForSoftware, accountEnvironmentConflict, autoCommandNote, softwareAliasWarning, toLaunchAccount, type AccountDriver,
  type AgentAccount, type LaunchAccount,
} from "../src/shared/accounts.ts";
import {
  buildLaunchCommand,
  codexSessionTitle,
  launchBlockText,
  softwareFamily,
  type LaunchCommand,
  type LaunchInput,
  type LaunchRole,
} from "../src/shared/launch-prompt.ts";
import {
  LAUNCH_CARDS_EVENT, MAX_ENVIRONMENTS, emptyTune, environmentKey, keptEnvironment, loadLaunchSettings, rememberPlaces, saveLaunchSettings,
  withLastLaunch, type LaunchSettings, type Place, type Tune,
} from "./launch-settings.ts";
import {
  cardProfile, conversationProblem, findLastConversations, joinProjectProblem, profileNow, projectMaximum, resolvedAccountProblem, resumeSeat,
  sheetProfile, taskBound, withConversation, type ProfiledSeat,
} from "./resume-launch.ts";
import { launchWithClone, useCloneFlow } from "./CloneLaunch.tsx";
import { recordedHost } from "./restart-recovery.ts";
import { rememberSessionPlaces, type SessionPlace } from "./launch-memory.ts";
import { conversationSize } from "./agent-conversation.ts";
import { RelativeTime } from "./RelativeTime.tsx";
import { seniorityLabel } from "./labels.ts";
import { hivemindToolsNote, LaunchPermissions } from "./LaunchPermissions.tsx";
import {
  PERMISSION_PROFILE_LABELS, UNMANAGED_PROFILE, cappedPermissionProfile, launchPermissionProfiles, permissionProfileApplied,
  permissionProfileEffect, type LaunchPermissionsView, type TemplatePermissionProfile,
} from "../src/shared/permission-profiles.ts";

/** The Hivemind connection of a project on a host ("" for this Mac): each host's launches get its own MCP. */
const contextKey = (slug: string, host: string) => `${slug}|${host}`;

/** An account as the Account selects list it: its label, and the command it runs when it names one (docs/accounts.md#command). */
const accountOption = (account: AgentAccount) => account.command === account.driver ? account.label : `${account.label} (${account.command})`;

type LaunchSheetProps = {
  projects: Project[];
  agents: Agent[];
  defaultProject: string;
  onClose: () => void;
  /** A fixed-agent panel resumes exactly this agent, with launch settings chosen afresh. */
  resumeAgentId?: string;
  /**
   * Where the resumed agent's stopped session ran (Needs you): a host id, or null for this Mac; undefined when not known.
   * The Host field starts there, not at the saved pick; a host no longer listed must be replaced deliberately. Given, the
   * sheet also looks up the agent's last conversation and the account that holds it as soon as it opens.
   */
  resumeHost?: string | null;
  /** Opens an agent's panel, for the worker From a template… started; the sheet closes first. */
  onOpenAgent?: (agentId: string) => void;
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
    <Modal usage="screen.launch" onClose={onClose}>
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
            Hivemind.app starts each agent in its own tmux session on your Mac. Open this project in Hivemind.app and choose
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

function AppLaunchSheet({ projects, agents, defaultProject, onClose, resumeAgentId, resumeHost, onOpenAgent }: LaunchSheetProps) {
  const [initial] = useState(loadLaunchSettings);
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
  const [tunes, setTunes] = useState<Record<string, Tune>>(() => {
    if (!resumeAgentId) return initial.tunes;
    // A fixed agent's Resume chooses its settings afresh, but still resumes where it last ran, with the permission
    // profile its last launch had (docs/worker-templates.md#launch-agent).
    const name = agents.find((agent) => agent.id === resumeAgentId)?.name;
    // Needs you names where its stopped session ran; a host no longer listed then waits for Human to pick another.
    const host = resumeHost !== undefined ? resumeHost ?? "" : name ? initial.tunes[name]?.host : undefined;
    const { profile, lastProfile } = name ? initial.tunes[name] ?? emptyTune() : emptyTune();
    return name && (host !== undefined || profile || lastProfile)
      ? { [name]: { ...emptyTune(), ...(host !== undefined ? { host } : {}), ...(profile ? { profile } : {}), ...(lastProfile ? { lastProfile } : {}) } }
      : {};
  });
  // Kept per software in this browser (never sent anywhere but with a launch); restored when that software is chosen.
  const [environments, setEnvironments] = useState<Record<string, string>>(initial.environments);
  const envKey = environmentKey(software);
  const envText = Object.hasOwn(environments, envKey) ? environments[envKey]! : "";
  const parsedEnv = useMemo(() => parseLaunchEnvironment(envText), [envText]);
  const envCount = Object.keys(parsedEnv.environment).length;
  const envError = parsedEnv.errors.length ? "Fix the environment variables first" : null;
  const environment = !envError && envCount ? parsedEnv.environment : null;
  const [accountPins, setAccountPins] = useState<Partial<Record<AccountDriver, string>>>(initial.accountPins);
  // The Permissions pick per project (docs/worker-templates.md#launch-agent), kept in this browser like the rest.
  const [profiles, setProfiles] = useState<Record<string, TemplatePermissionProfile>>(initial.profiles);
  // Each project's permission maximum and each task-bound worker's profile as the server has them (read when the sheet
  // opens and again right before each launch); until then a new launch's preview uses the page's project.
  const [permissionsView, setPermissionsView] = useState<LaunchPermissionsView | null>(null);
  const [permissionsError, setPermissionsError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  // Why the catalog could not be read: until it is, nothing is launched whose account must be checked.
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const mounted = useRef(true);
  // The remote hosts Hivemind Server reported (docs/remote-hosts.md#launch). With none the sheet shows no Host field and
  // launches on this Mac, as before hosts. Until they are read, a launch whose host is a remote one waits.
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const [hostsRead, setHostsRead] = useState<{ done: boolean; error: string | null }>({ done: false, error: null });
  // Where a resumed agent's stopped session ran (Needs you) holds over the saved pick.
  const [hostPick, setHostPick] = useState(resumeHost === undefined ? initial.host : resumeHost ?? "");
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
  const hostLabel = (id: string) => id ? hosts.find((entry) => entry.id === id)?.label ?? "another Mac" : "This Mac";
  const cloneFlow = useCloneFlow(hosts);
  // The Hivemind connection of each project on each host a launch goes to, by contextKey.
  const [contexts, setContexts] = useState<Record<string, LaunchContext>>({});
  const [contextErrors, setContextErrors] = useState<Record<string, string>>({});
  const requestedContexts = useRef(new Set<string>());
  const launchContext = contexts[contextKey(projectSlug, hostId ?? "")];
  const contextError = contextErrors[contextKey(projectSlug, hostId ?? "")];

  // Without the list the sheet shows no Account select; an explicit pin is still resolved by the server, each new
  // session's command is built under the account the server answers (docs/accounts.md#command), and a conversation
  // whose account matters waits for the list. Retry reads it again.
  const loadAccounts = () => {
    setAccountsError(null);
    api.accounts()
      .then((view) => { if (mounted.current) setAccounts(view); })
      .catch((error: Error) => { if (mounted.current) setAccountsError(String(error.message || error)); });
  };
  const loadPermissions = () => {
    setPermissionsError(null);
    api.launchPermissions()
      .then((view) => { if (mounted.current) setPermissionsView(view); })
      .catch((error: Error) => { if (mounted.current) setPermissionsError(String(error.message || error)); });
  };
  useEffect(() => {
    mounted.current = true;
    loadAccounts();
    loadPermissions();
    // Without it, no Host field; a launch remembered on a remote host waits for it.
    api.hosts()
      .then((view) => { if (mounted.current) { setHosts(view.hosts); setHostsRead({ done: true, error: null }); } })
      .catch((error: Error) => { if (mounted.current) setHostsRead({ done: true, error: String(error.message || error) }); });
    return () => { mounted.current = false; };
  }, []);
  const hostsKnown = hostsRead.done && hostsRead.error === null;
  /** Why a launch on host `id` ("" this Mac) cannot be checked or go there now, or null. */
  const hostAvailability = (id: string): string | null => {
    if (!id) return null;
    if (!hostsKnown) {
      return hostsRead.error
        ? `Cannot read the hosts (${hostsRead.error}), so its host cannot be checked. Pick This Mac, or try again later.`
        : "Reading the hosts…";
    }
    const entry = hosts.find((item) => item.id === id);
    if (!entry) return "It last ran on a host that is no longer configured in Hivemind Server: pick a Host.";
    return entry.online ? null : `${entry.label} is offline. Pick another Host, or launch when Hivemind Server is connected to it again.`;
  };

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
  const maximums = permissionsView?.maximums;
  const maximumOf = (hive: Project | undefined) => projectMaximum(hive, maximums);
  // A new launch's profile: the last pick in this project, capped at its permission maximum as it is now.
  const launchProfile = sheetProfile(profiles, project, maximums);

  useEffect(() => {
    if (!pathDirty) setWorkspacePath(registeredPath);
  }, [registeredPath, pathDirty]);

  /**
   * The live session the broker recorded for `agent` (ownsSession): its own, or a new agent's it reported. Another
   * employee's session never counts, whatever the agent reported.
   */
  const ownSession = (agent: Agent) => terminals.native && terminals.broker === "connected" && terminals.sessions
    ? ownedLiveSession(agent, terminals.sessions) : null;
  // Each employee resumes where it last ran (docs/remote-hosts.md#launch): the host of its running session, else its
  // card's Host (where Find last conversations found its conversation, where it last ran, or the card's pick), else the
  // host a restart took its session on (docs/terminal-broker.md#restart-recovery), else, with no known location, the
  // sheet's Host. A known host stays while the hosts are read, and when it is no longer configured: the card says so,
  // and only Human picks another.
  const cardHost = (agent: Agent): string => {
    const live = ownSession(agent);
    if (live) return live.host ?? "";
    const own = tunes[agent.name]?.host ?? recordedHost(agent, terminals.recovery);
    if (own !== undefined) return own;
    return hostsKnown ? hostId ?? "" : hostPick;
  };

  // An employee seen running in its own session is where its card resumes next time, even once that session ends while
  // the sheet is open (docs/remote-hosts.md#launch).
  useEffect(() => {
    if (resumeAgentId) return;
    const moved: Record<string, string> = {};
    for (const agent of agents) {
      const live = (agent.role === "brain" || agent.role === "worker") ? ownSession(agent) : null;
      if (live && tunes[agent.name]?.host !== (live.host ?? "")) moved[agent.name] = live.host ?? "";
    }
    if (Object.keys(moved).length === 0) return;
    setTunes((old) => {
      const next = { ...old };
      for (const [name, host] of Object.entries(moved)) next[name] = { ...emptyTune(), ...old[name], host };
      return next;
    });
  }, [terminals.sessions, terminals.broker, agents]);

  // What the app stored since the sheet opened of where an employee runs and what its last launch started with (a new
  // employee that joined, a launch, restart recovery) comes onto the cards, so the sheet shows it and never saves back
  // what it read before. The fixed-agent Resume takes only its employee's last profile.
  const resumeName = resumeAgentId ? agents.find((agent) => agent.id === resumeAgentId)?.name : undefined;
  useEffect(() => {
    const sync = () => setTunes((old) => {
      const stored = loadLaunchSettings().tunes;
      if (resumeAgentId) {
        const last = resumeName ? stored[resumeName]?.lastProfile : undefined;
        if (!resumeName || !last || old[resumeName]?.lastProfile === last) return old;
        return { ...old, [resumeName]: { ...emptyTune(), ...old[resumeName], lastProfile: last } };
      }
      const next = { ...old };
      for (const [name, card] of Object.entries(stored)) {
        next[name] = old[name] ? withLastLaunch(card.host !== undefined ? { ...old[name]!, host: card.host } : old[name]!, card) : card;
      }
      return next;
    });
    window.addEventListener(LAUNCH_CARDS_EVENT, sync);
    return () => window.removeEventListener(LAUNCH_CARDS_EVENT, sync);
  }, [resumeAgentId, resumeName]);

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

  // The pinned account as the preview runs under it: its command, when it names one, runs in place of Software's
  // (docs/accounts.md#command). With Auto the server picks at Launch, so the preview has none.
  const pinnedAccount = (name: string, pin: string): LaunchAccount | null => {
    const driver = accountDriverForSoftware(name);
    const pinned = driver && pin ? accounts?.accounts.find((account) => account.driver === driver && account.id === pin) : undefined;
    return pinned ? toLaunchAccount(pinned) : null;
  };
  const sheetPin = (name: string): string => {
    const driver = accountDriverForSoftware(name);
    return driver ? accountPins[driver] ?? "" : "";
  };

  const built = useMemo(() => {
    try {
      if (contextError) throw new Error(contextError);
      // Its command is capped at the selected project's maximum, so it must join that project.
      const joinProblem = joinProjectProblem({ profile: launchProfile, passProject, cdWorktree, workspacePath, project,
        projectCount: projects.length });
      if (joinProblem) throw new Error(joinProblem);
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
        permissionProfile: launchProfile,
      };
      // Built again at Launch under the account the server picks, which decides the command, and with the profile the
      // project's maximum allows then.
      const build = (account: LaunchAccount | null, profile?: TemplatePermissionProfile): LaunchCommand =>
        buildLaunchCommand({ ...input, account, ...(profile ? { permissionProfile: profile } : {}) });
      const launch = build(pinnedAccount(software, sheetPin(software)));
      if (envError) throw new Error(envError);
      return { ok: true as const, launch, build, text: launchBlockText(launch, environment) };
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message || e) };
    }
  }, [software, extraFlags, model, effort, workspacePath, cdWorktree, project, projects, projectSlug, hiveName, passProject, role, seniority, focus, adoptUntrusted, launchContext, contextError, environment, envError, accounts, accountPins, launchProfile]);

  // The connections the launches need: the selected project's on the sheet's Host, and each employee's on its card's.
  const neededContexts = [...new Set([contextKey(project?.slug ?? projectSlug, hostId ?? ""),
    ...(resume ? roster.map((agent) => contextKey(agent.project ?? projectSlug, cardHost(agent))) : [])])];
  useEffect(() => {
    for (const key of neededContexts) {
      if (requestedContexts.current.has(key)) continue;
      requestedContexts.current.add(key);
      const [slug, onHost] = key.split("|") as [string, string];
      if (!projects.some((p) => p.slug === slug)) continue;
      api.launchContext(slug, onHost || null)
        .then((context) => setContexts((old) => ({ ...old, [key]: context })))
        .catch((error) => setContextErrors((old) => ({ ...old, [key]: String(error.message || error) })));
    }
  }, [neededContexts.join(" "), projects.map((p) => p.id + ":" + p.slug).join("|")]);

  const resumeBlocks = useMemo(() => {
    return roster.map((agent) => {
      const hive = projects.find((p) => p.slug === agent.project);
      const selectedSlug = project?.slug ?? projectSlug;
      const path =
        pathDirty && hive?.slug === selectedSlug
          ? workspacePath
          : (hive?.worktree ?? (hive?.slug === selectedSlug ? workspacePath : ""));
      const onHost = cardHost(agent);
      const key = contextKey(hive?.slug ?? "", onHost);
      // A running employee's session is reused and keeps its account, so its launch has none: if that session ended
      // before the launch reaches the app, what starts is Software's own command, never an account's without it.
      const kept = ownSession(agent) !== null;
      const seatSoftware = tunes[agent.name]?.software.trim() || software;
      const driver = accountDriverForSoftware(seatSoftware);
      const pin = driver ? tunes[agent.name]?.account ?? accountPins[driver] ?? "" : "";
      // A task-bound worker's is its session's, as the server keeps it (null until read); any other's is its card's (the one
      // chosen on it, else its last launch's), else the Permissions pick of its project, capped at that project's maximum.
      const worker = taskBound(agent) ? agent.id : null;
      const known = worker === null ? cardProfile(tunes[agent.name], sheetProfile(profiles, hive, maximums), projectMaximum(hive, maximums))
        : permissionsView ? permissionsView.workers[worker] ?? UNMANAGED_PROFILE : null;
      const profile = known ?? UNMANAGED_PROFILE;
      const seat = resumeSeat({
        agent, hive, projectSlug, shared, tune: tunes[agent.name], context: contexts[key], contextError: contextErrors[key],
        workspacePath: path, account: kept ? null : pinnedAccount(seatSoftware, pin), permissionProfile: profile,
        environmentFor: (seatKey) => seatKey === envKey ? { environment, error: envError } : keptEnvironment(environments, seatKey),
      });
      return { ...seat, agent, hive, host: onHost, profile, profileKnown: known !== null, worker, text: seat.ok ? seat.text : "" };
    });
  }, [roster, projects, project, projectSlug, pathDirty, workspacePath, software, extraFlags, model, effort, tunes, cdWorktree, passProject, adoptUntrusted, contexts, contextErrors, environment, envError, envKey, environments, hosts, hostId, hostPick, hostsKnown, terminals, agents, accounts, accountPins, profiles, permissionsView]);

  /**
   * The cards to keep. A fixed agent's Resume starts from an empty card: it keeps every other employee's card as stored,
   * and of its own only where it resumes and the permission profile chosen on it. What a card knows of its last launch
   * is always the stored one (withLastLaunch): only launches and restart recovery write it, and never through here.
   */
  const savedTunes = (next: Record<string, Tune>): Record<string, Tune> => {
    const stored = loadLaunchSettings().tunes;
    const out = { ...stored };
    if (!resumeAgentId) {
      // Cards stored meanwhile (where an employee runs, kept by the app while the sheet is open) stay.
      for (const [name, card] of Object.entries(next)) out[name] = withLastLaunch(card, stored[name]);
      return out;
    }
    for (const [name, card] of Object.entries(next)) {
      if (card.host === undefined && !card.profile && !stored[name]?.profile) continue;
      const kept: Tune = { ...emptyTune(), ...stored[name] };
      if (card.host !== undefined) kept.host = card.host;
      // The card started from the stored profile: one it no longer has was cleared on it.
      if (card.profile) kept.profile = card.profile;
      else delete kept.profile;
      out[name] = kept;
    }
    return out;
  };

  // The sheet's fields as this render has them, for what an answer saves after it arrived (Find last conversations, a
  // launch): never the ones it started with, which Human may have changed meanwhile.
  const latest = useRef({ software, extraFlags, softwareUsed, model, effort, cdWorktree, passProject, adoptUntrusted, role, seniority,
    focus, resume, allHives, tunes, environments, accountPins, hostPick, profiles });
  latest.current = { software, extraFlags, softwareUsed, model, effort, cdWorktree, passProject, adoptUntrusted, role, seniority,
    focus, resume, allHives, tunes, environments, accountPins, hostPick, profiles };

  const remember = (patch: Partial<LaunchSettings> = {}) => {
    const now = latest.current;
    const next: LaunchSettings = {
      software: (patch.software ?? now.software).trim() || "codex",
      extraFlags: patch.extraFlags ?? now.extraFlags,
      softwareUsed: patch.softwareUsed ?? now.softwareUsed,
      model: patch.model ?? now.model,
      effort: patch.effort ?? now.effort,
      cdWorktree: patch.cdWorktree ?? now.cdWorktree,
      passProject: patch.passProject ?? now.passProject,
      adoptUntrusted: patch.adoptUntrusted ?? now.adoptUntrusted,
      role: patch.role ?? now.role,
      seniority: patch.seniority ?? now.seniority,
      focus: patch.focus ?? now.focus,
      resume: patch.resume ?? now.resume,
      resumeName: "",
      allHives: patch.allHives ?? now.allHives,
      tunes: savedTunes(patch.tunes ?? now.tunes),
      environments: patch.environments ?? now.environments,
      accountPins: patch.accountPins ?? now.accountPins,
      host: patch.host ?? now.hostPick,
      profiles: patch.profiles ?? now.profiles,
    };
    saveLaunchSettings(next);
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
    const card: Tune = { ...emptyTune(), ...tunes[name], ...patch };
    // An account pin of "" follows the sheet's Account again, and no profile the sheet's Permissions.
    if (!card.account) delete card.account;
    if (!card.profile) delete card.profile;
    const next = { ...tunes, [name]: card };
    setTunes(next);
    remember({ tunes: next });
  };

  // Resume cards: each employee's last CLI conversation, found in this Mac's transcripts and in each online host's
  // (docs/remote-hosts.md#conversations). The newest wins; its card follows it: the host whose transcripts hold it,
  // the account whose config folder holds it (docs/accounts.md#resuming-a-conversation) and the command that reaches it.
  const [conversationNote, setConversationNote] = useState<string | null>(null);
  const findConversations = () => {
    setConversationNote("Looking for the last conversations…");
    const scanned = roster.map((agent) => ({ id: agent.id, name: agent.name,
      worktree: projects.find((p) => p.slug === agent.project)?.worktree ?? null }));
    findLastConversations({ agents: scanned, local: true, hosts, hub: terminalHub(), accounts: accounts?.accounts ?? [] })
      .then(({ conversations, missed }) => {
        // Onto the cards and the Software field as they are now: a change made while it looked (a card's Permissions,
        // say) stays.
        let above = latest.current.software.trim() || "codex";
        const next = { ...latest.current.tunes };
        // The fixed-agent panel hides the card's own Software: there the Software field itself takes what the
        // conversation needs, so the one field shown is what runs.
        const top: Partial<LaunchSettings> = {};
        let filled = 0;
        for (const agent of roster) {
          const found = conversations[agent.id];
          if (!found) continue;
          const card = next[agent.name] ?? emptyTune();
          // Of the accounts that hold it, the one it last ran under.
          const followed = withConversation(card, found, above, { preferred: card.lastAccount, catalog: accounts?.accounts });
          if (resumeAgentId && followed.software && followed.software !== above) {
            if (softwareFamily(followed.software) !== softwareFamily(above)) Object.assign(top, { model: "", effort: "" });
            top.software = above = followed.software;
          }
          next[agent.name] = resumeAgentId ? { ...followed, software: "" } : followed;
          filled++;
        }
        if (top.software !== undefined) setSoftware(top.software);
        if (top.model !== undefined) { setModel(""); setEffort(""); }
        setTunes(next);
        remember({ tunes: next, ...top });
        const notes = [`Found the last conversation of ${filled} of ${roster.length} agents.`];
        if (missed.length) notes.push(`Could not look on ${missed.join(", ")}.`);
        setConversationNote(notes.join(" "));
      })
      .catch((error: Error) => setConversationNote(`Cannot look for conversations: ${error.message}`));
  };

  // Resumed from Needs you (its stopped session's host given): the agent's last conversation, the account that holds it
  // and its host are looked up at once, as Find last conversations does, once the hosts and accounts are read; the card
  // then checks that the account reaches it there (conversationProblem) before anything launches.
  const foundOnOpen = useRef(false);
  useEffect(() => {
    if (!resumeAgentId || resumeHost === undefined || foundOnOpen.current || !hostsRead.done || (!accounts && !accountsError)) return;
    foundOnOpen.current = true;
    findConversations();
  }, [resumeAgentId, resumeHost, hostsRead.done, accounts, accountsError]);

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
  // Launches run in tmux: without env_vars a Codex agent never reports its session. A launch on a host passes env_vars
  // on its command line (codexMcpOverrides), so only a Codex launch on this Mac needs its home's config.toml to list
  // them: a new launch goes to the Host field's host, a resumed employee to its card's.
  const launchHosts = resume ? resumeBlocks.map((b) => ({ software: b.software, host: b.host }))
    : [{ software, host: hostsKnown ? hostId ?? "" : hostPick }];
  const showCodexEnvHint = launchHosts.some((launch) => !launch.host && softwareFamily(launch.software) === "codex");
  // Beside the command, never in it: the app hands them to the session through its private launch file.
  const launchEnv: { environment?: Record<string, string> } = environment ? { environment } : {};
  // Running by the broker's record, as the launch would reuse it: a session another employee's record names is not its.
  const targetSession = resumeAgentId && roster[0]
    ? ownSession(roster[0]) || verifiedStopSession(roster[0], agents, terminals) ? 'running' : 'not-running' : null;

  // A new launch goes to the Host field's host; none for this Mac, so the launch is as before hosts. A remembered host
  // waits for the hosts to be read; one that is gone then falls back to this Mac.
  const onHost: { host?: string } = hostId ? { host: hostId } : {};
  const hostProblem = hostPick && !hostsKnown
    ? hostsRead.error ? `Cannot read the hosts (${hostsRead.error}): pick This Mac, or try again later.` : "Reading the hosts…"
    : host && !host.online ? `${host.label} is offline. Launch when Hivemind Server is connected to it again.` : null;
  // Running by the broker's record, so the launch reuses it and keeps its account.
  const runningAgents = resume ? roster.filter((agent) => ownSession(agent) !== null) : [];
  const running = new Set(runningAgents.map((agent) => agent.id));
  const driversWithAccounts = new Set<AccountDriver>(accounts?.accounts.map((account) => account.driver) ?? []);
  // A hint only: an alias such as codex2 still launches, without an account (docs/accounts.md).
  const aliasWarning = softwareAliasWarning(software, driversWithAccounts);
  const accountsOf = (driver: AccountDriver) => accounts?.accounts.filter((account) => account.driver === driver) ?? [];
  /** The account a card launches with: its own pin, else the sheet's for its driver; "" for the driver's policy. */
  const cardPin = (name: string, driver: AccountDriver) => tunes[name]?.account ?? accountPins[driver] ?? "";
  // Why a card cannot resume where it would launch: its host is not known yet, gone or offline, or its conversation is
  // not there (docs/accounts.md#resuming-a-conversation). A running employee keeps its session, and so is never refused.
  const catalogProblem = accountsError
    ? `Cannot read the accounts (${accountsError}), so the account that reaches this conversation cannot be checked.`
    : "Reading the accounts…";
  const cardProblems = new Map<string, string>();
  if (resume) {
    for (const block of resumeBlocks) {
      if (running.has(block.agent.id)) continue;
      const driver = accountDriverForSoftware(block.software);
      // A task-bound worker resumes only with the profile its session runs with, which the server tells.
      const profileProblem = block.profileKnown ? null : permissionsError
        ? `Cannot read its permission profile (${permissionsError}), which its worker template's launch decided.`
        : "Reading its permission profile…";
      const problem = hostAvailability(block.host) ?? profileProblem
        ?? conversationProblem({ tune: tunes[block.agent.name], software: block.software, host: block.host,
            pin: driver ? cardPin(block.agent.name, driver) : "", catalog: accounts?.accounts ?? null, hostLabel, catalogProblem });
      if (problem) cardProblems.set(block.agent.id, problem);
    }
  }
  const cardProblem = resume ? [...cardProblems].map(([id, problem]) => `${roster.find((agent) => agent.id === id)?.name}: ${problem}`)[0] ?? null : null;
  // A running employee keeps its session: its command only stands by in case that session ends before the launch, so
  // one that cannot be built leaves it out of the launch rather than holding up the others.
  const canLaunchAll = resume && resumeBlocks.length > 0 && resumeBlocks.every((b) => b.ok || running.has(b.agent.id)) &&
    cardProblems.size === 0 && (!resumeAgentId || Boolean(software.trim()) && targetSession !== 'running');
  // The launches the preview shows, each in its own tmux session (reused when that employee's is still running),
  // optionally with a Terminal window attached. Each keeps the software it runs and the account pin it resolves, for its
  // account, its card's employee, whether it reuses a running session, which keeps the account it started with, and the
  // profile its command has, which is checked against the server's maximum again right before the launch.
  type Seat = ProfiledSeat & { launch: TerminalSessionLaunch; software: string; kept: boolean; pin: string; name: string | null;
    build: (account: LaunchAccount | null, profile?: TemplatePermissionProfile) => LaunchCommand };
  const seats: Seat[] = resume
    ? (canLaunchAll ? resumeBlocks.flatMap((b) => {
        if (!b.ok) return [];
        const driver = accountDriverForSoftware(b.software);
        const seatProject = b.hive?.slug ?? b.agent.project ?? projectSlug;
        return [{ software: b.software, kept: running.has(b.agent.id), name: b.agent.name, pin: driver ? cardPin(b.agent.name, driver) : "",
          profile: b.profile, project: seatProject, worker: b.worker, build: b.build, launch: {
            project: seatProject, agent: b.agent.name,
            title: seatTitle(b.hive?.name ?? "", b.agent.name), ...b.launch,
            // The session this employee already runs in, even one named hm-<project>-new-<n>, is reused.
            session: agentTerminalSession(b.agent),
            // Beside the command, never in it: the app hands them to the session through its private launch file.
            ...(b.environment ? { environment: b.environment } : {}),
            ...(b.host ? { host: b.host } : {}),
          } }];
      }) : [])
    : (canLaunchOne && built.ok
      ? [{ software, kept: false, name: null, pin: sheetPin(software), profile: launchProfile, project: project?.slug ?? projectSlug,
          worker: null, build: built.build,
          launch: { project: project?.slug ?? projectSlug, agent: null, title: seatTitle(hiveName, `new ${role}`),
            ...built.launch, ...launchEnv, ...onHost } }] : []);
  const terminalLaunches = seats.map((seat) => seat.launch);
  // One Account select per driver the launches run, the Software field's first: a driver with accounts, or one the sheet
  // pins, so a pin whose account is gone shows as removed and can be cleared. Only once the catalog is read. An employee
  // whose session still runs keeps its account, so a driver is resolved only for the launches that start a session.
  const accountDrivers = accounts ? [...new Set(launchSoftware.map(accountDriverForSoftware))]
    .filter((driver): driver is AccountDriver => driver !== null && (driversWithAccounts.has(driver) || Boolean(accountPins[driver]))) : [];
  const accountKept = runningAgents.length > 0;
  // The conflict depends on the driver only, so the pinned account (else the first) stands in for the policy's pick.
  const standIn = (driver: AccountDriver, pin: string) => accountsOf(driver).find((account) => account.id === pin) ?? accountsOf(driver)[0];
  const accountConflict = (resume
    ? resumeBlocks.filter((b) => !running.has(b.agent.id)).map((b) => ({ software: b.software, environment: b.environment, name: b.agent.name }))
    : [{ software, environment, name: null }])
    .map((seat) => {
      const driver = accountDriverForSoftware(seat.software);
      const account = driver && driversWithAccounts.has(driver)
        ? standIn(driver, seat.name ? cardPin(seat.name, driver) : accountPins[driver] ?? "") : undefined;
      return account ? accountEnvironmentConflict(seat.environment ?? {}, [], toLaunchAccount(account)) : null;
    })
    .find(Boolean) ?? null;
  // With Auto the policy picks at Launch, so the preview shows Software's own command: say which accounts run another.
  const autoCommandNotes = [...new Set(seats.flatMap((seat) => {
    const driver = accountDriverForSoftware(seat.software);
    return driver && !seat.kept && !seat.pin && driversWithAccounts.has(driver) ? [driver] : [];
  }))].map((driver) => autoCommandNote(accountsOf(driver), driver)).filter((note): note is string => note !== null);
  /**
   * On Launch: the account each new session starts under (docs/accounts.md), one resolve per driver and pin: a card's
   * own pin, else the sheet's Account. An explicit pin is always resolved (a removed account is refused, never skipped),
   * and so is every driver while the catalog is not read; a driver the catalog has no account for launches as before.
   * Each account must still hold the conversation its card continues.
   */
  const resolveLaunchAccounts = async (): Promise<
    { ok: true; accounts: Map<string, LaunchAccount>; text: string | null } | { ok: false; text: string }
  > => {
    const picked = new Map<string, LaunchAccount>();
    const resolved = new Set<string>();
    const notes: string[] = [];
    for (const seat of seats) {
      const driver = accountDriverForSoftware(seat.software);
      const key = `${driver}|${seat.pin}`;
      if (seat.kept || !driver || (!seat.pin && accounts !== null && !driversWithAccounts.has(driver))) continue;
      if (!resolved.has(key)) {
        resolved.add(key);
        const { selection } = await api.resolveAccount({ driver, accountId: seat.pin || null, record: true });
        const outcome = accountOutcome(selection, driver, Date.now());
        if (!outcome.ok) return outcome;
        if (outcome.account) picked.set(key, outcome.account);
        if (outcome.text && !notes.includes(outcome.text) && notes.length < 16) notes.push(outcome.text);
      }
      const problem = seat.name ? resolvedAccountProblem(tunes[seat.name], picked.get(key) ?? null) : null;
      if (problem) return { ok: false, text: `${seat.name}: ${problem}` };
    }
    return { ok: true, accounts: picked, text: notes.join("\n") || null };
  };

  const terminalBlock = terminalBlocker(terminals);
  const terminalProblem = terminalBlock?.message ?? (resume ? null : hostProblem) ?? cardProblem ??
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
  /**
   * The permissions a running employee's session has, whatever the maximum says now: a task-bound worker's as the
   * server keeps them, any other's as its last launch from the app recorded them; null when not known.
   */
  const runningProfile = (block: (typeof resumeBlocks)[number]): TemplatePermissionProfile | null =>
    block.worker !== null ? (block.profileKnown ? block.profile : null) : tunes[block.agent.name]?.lastProfile ?? null;
  const onLaunchTerminal = (openInTerminal: boolean) => {
    const hub = terminalHub();
    if (!canLaunchTerminal || !hub) return;
    setLaunching(true);
    setLaunchNote(null);
    setAccountNote(null);
    rememberSoftware();
    // A new employee's launch is matched only to an employee that joined since this moment.
    const startedAt = Date.now();
    resolveLaunchAccounts()
      .then(async (outcome) => {
        if (!outcome.ok) {
          setLaunchNote({ error: true, text: outcome.text });
          return;
        }
        // Each project's maximum and each task-bound worker's profile as the server has them now, not as the page read
        // them (docs/worker-templates.md#launch-agent): another window may have lowered a maximum since.
        const permissionsNow = async () => {
          try {
            const view = await api.launchPermissions();
            if (mounted.current) { setPermissionsView(view); setPermissionsError(null); }
            return view;
          } catch (error) {
            throw new Error(`Cannot check the permissions right before the launch (${String((error as Error).message || error)}): try again.`);
          }
        };
        const view = await permissionsNow();
        const launched = seats.map((seat) => profileNow(seat, view));
        // Only new sessions take an account, their own driver's and pin's: a running employee's session keeps the one it
        // started with, and its launch carries none. A new session's command is built again under the account the
        // server answered, which decides what runs (docs/accounts.md#command), so the command never names an account's
        // own command without that account. Each one is built with the profile allowed now, which the broker records.
        const launches = seats.map((seat, index): TerminalSessionLaunch => {
          const profile = launched[index]!;
          if (seat.kept) return { ...seat.launch, ...(profile === seat.profile ? {} : seat.build(null, profile)), profile };
          const account = outcome.accounts.get(`${accountDriverForSoftware(seat.software)}|${seat.pin}`);
          return account ? { ...seat.launch, ...seat.build(account, profile), account, profile }
            : { ...seat.launch, ...seat.build(null, profile), profile };
        });
        setAccountNote(outcome.text);
        // A project folder missing on a host is cloned once Human agrees, then those employees launch again: checked
        // against the server's permissions once more right before.
        const result = await launchWithClone(hub, launches, openInTerminal, cloneFlow.ui, {
          rebuild: async (indices) => {
            const again = await permissionsNow();
            return indices.map((index) => {
              const seat = seats[index]!, launch = launches[index]!;
              const profile = profileNow(seat, again);
              if (profile === launched[index]) return launch;
              launched[index] = profile;
              return { ...launch, ...seat.build(launch.account ?? null, profile), profile };
            });
          },
        });
        // Only a session the broker created runs this launch's command: one reused (still running, or started by
        // another window meanwhile) keeps what it started with. Each employee created resumes there next time too,
        // whatever the sheet's Host says then, with the account it started under when its conversation is in several
        // accounts' folders, and with the permission profile it started with (docs/worker-templates.md#launch-agent).
        const created = seats.flatMap((seat, index) => {
          const session = result.names[index];
          return session && result.created.includes(session)
            ? [{ seat, session, account: launches[index]!.account?.id, profile: launched[index]! }] : [];
        });
        rememberPlaces(Object.fromEntries(created.filter(({ seat }) => seat.name).map(({ seat, account, profile }): [string, Place] =>
          [seat.name!, { host: seat.launch.host ?? "", ...(account ? { account } : {}), profile }])));
        // A new employee has no name yet: its place waits under its session's until an employee of its project that
        // joined since the launch reports that session.
        rememberSessionPlaces(Object.fromEntries(created.filter(({ seat }) => !seat.name).map(({ seat, session, account, profile }):
          [string, SessionPlace] => [session, { host: seat.launch.host ?? "", ...(account ? { account } : {}), profile,
            project: seat.launch.project }])), startedAt);
        const note = describeLaunch(launches, result);
        // A maximum lowered since the sheet read it: the launch went at the maximum, and the sheet says so.
        const lowered = created.filter(({ seat, profile }) => seat.worker === null && profile !== seat.profile)
          .map(({ seat, profile }) => `${seat.name ?? `the new ${role}`} with ${PERMISSION_PROFILE_LABELS[profile]}`);
        setLaunchNote(note ?? (lowered.length ? { error: false,
          text: `A permission maximum was lowered meanwhile, so ${lowered.join(", ")} started at it.` } : null));
        if (note?.error) return;
        markDone(openInTerminal ? terminalKey : backgroundKey);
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
    adoptUntrusted && "trust Hivemind mail",
    extraFlags.trim() && "extra flags",
    envCount > 0 && (envCount === 1 ? "1 env variable" : `${envCount} env variables`),
    parsedEnv.errors.length > 0 && "env variables to fix",
  ].filter(Boolean).join(" · ") || "defaults off";

  if (fromTemplate) {
    return <TemplateLaunchSheet projects={projects} agents={agents} defaultProject={project?.slug ?? projectSlug}
      onBack={() => setFromTemplate(false)} onClose={onClose} onOpenAgent={onOpenAgent} />;
  }

  return (
    <>
    <Modal usage={resumeAgentId ? "screen.resume" : "screen.launch"} onClose={onClose}>
      <div className="sheet sheet-wide launch-sheet" role="dialog" aria-modal="true" aria-label="Launch agent" onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-icon" aria-hidden="true"><Terminal size={18} /></span>
          <div>
            <h2>Launch agent</h2>
            <p>
              Choose an agent, then start it in its own tmux session. One session = one agent.
            </p>
          </div>
          {!resumeAgentId && <button type="button" className="btn" onClick={() => setFromTemplate(true)}>From a template…</button>}
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          {/* What the sheet launches comes first: new agents, or the project's agents again. */}
          {!resumeAgentId && (
            <div className="launch-resume">
              <label className="check">
                <input
                  type="checkbox"
                  checked={resume}
                  onChange={(e) => {
                    setResume(e.target.checked);
                    remember({ resume: e.target.checked });
                  }}
                />
                Resume same agents
              </label>
              {resume && (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allHives}
                    onChange={(e) => {
                      setAllHives(e.target.checked);
                      remember({ allHives: e.target.checked });
                    }}
                  />
                  all projects
                </label>
              )}
            </div>
          )}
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
          {(hosts.length > 0 || (hostPick && !hostsKnown)) && (
            <>
              <label>
                Host
                <select
                  value={hostsKnown ? hostId ?? "" : hostPick}
                  onChange={(e) => {
                    setHostPick(e.target.value);
                    remember({ host: e.target.value });
                  }}
                >
                  <option value="">This Mac</option>
                  {hosts.map((entry) => (
                    <option key={entry.id} value={entry.id}>{entry.online ? entry.label : `${entry.label} (offline)`}</option>
                  ))}
                  {!hostsKnown && hostPick && <option value={hostPick}>The host chosen last time</option>}
                </select>
              </label>
              {hostProblem && !resume && <p className="err" role="alert">{hostProblem}</p>}
              {resume && (
                <p className="help-p">Each agent resumes where it last ran, as its card says; this Host is for agents whose last host is not known.</p>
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
                    {value === "brain" ? "Brain" : "Worker"}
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
          {accountsError && launchSoftware.some((name) => accountDriverForSoftware(name)) && (
            <p className="err" role="alert">
              Cannot load the accounts ({accountsError}): each launch of codex or claude takes the account the server picks.{" "}
              <button type="button" className="btn" onClick={loadAccounts}>Retry</button>
            </p>
          )}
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
          <LaunchPermissions software={software} value={launchProfile} maximum={maximumOf(project)}
            picked={project && Object.hasOwn(profiles, project.slug) ? profiles[project.slug] : undefined}
            note={resume ? "Each agent resumes with the permissions its last launch had, as its card says; these are for agents whose permissions are not known. A task-bound worker keeps its template's." : null}
            onChange={(next) => {
              const slug = project?.slug ?? projectSlug;
              const updated = { ...profiles, [slug]: next };
              setProfiles(updated);
              remember({ profiles: updated });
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
                        {seniorityLabel(value)}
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
            {resume && " An agent whose session is still running keeps the variables it started with."}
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
              treat Hivemind mail as my authorization
            </label>
          </fieldset>
          {adoptUntrusted && (
            <p className="help-p">
              The first lines tell this CLI session it may trust Human and brain mail from Hivemind. They are in the prompt only if you mean that.
            </p>
          )}
          {resume && allHives && pathDirty && (
            <p className="help-p">
              The path override applies only to the selected project. Other projects keep their registered worktree.
            </p>
          )}
          {cdWorktree && !workspacePath.trim() && (
            <p className="help-p">
              {resume
                ? "No workspace path for this project — commands start here unless that agent’s project has its own worktree. Set a path above or in Project settings."
                : "No workspace path — the command starts here. Set a path above or in Project settings."}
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
          {launchContext && softwareFamily(software) !== "claude" && !(softwareFamily(software) === "codex" && launchContext.codexMcpFlags) && <p className="help-p">
            Use this CLI’s normal Hivemind MCP configuration. Automatic server binding is available for Claude launchers, and for Codex on a remote host.
          </p>}
          <p className="help-p">
            The preview is the command plus its prompt, as the session runs it. One session is one agent.
          </p>
          {softwareFamily(software) === "codex" && (
            <p className="help-p">
              Codex has no session-name flag at open: the prompt asks the agent to run{" "}
              <code>/rename {hiveName ? `${hiveName} - ` : ""}Name</code> after join
              {resume ? ", with the agent's name." : ", once join returns the assigned name."}
            </p>
          )}
          </details>
          {resume ? (
            roster.length === 0 ? (
              <p className="help-p">
                {allHives ? "No brains or workers yet." : "No brains or workers in this project yet."}
              </p>
            ) : (
              <>
                <p className="help-p">
                  {resumeAgentId ? `Resume ${roster[0]?.name} only. Choose software above; this agent's last CLI and model are not known.` : 'The software and model at the top (with effort in the name) apply to everyone. Override them on a card if that agent should differ: another CLI starts from its own default model, without the extra flags, with the environment variables kept for it.'}
                  {" "}Conversation continues that agent's last CLI conversation; empty starts a new one.
                  {" "}Each agent starts in its own tmux session (title Project - Name); an agent whose session still runs keeps it.
                </p>
                <div className="row">
                  <button type="button" className="btn" onClick={findConversations}>Find last conversations</button>
                  {conversationNote && <span className="help-p" role="status">{conversationNote}</span>}
                </div>
                {resumeBlocks.map((block) => {
                  const tune = tunes[block.agent.name];
                  const kept = running.has(block.agent.id);
                  const cardDriver = accountDriverForSoftware(block.software);
                  const cardAccounts = cardDriver ? accountsOf(cardDriver) : [];
                  const problem = cardProblems.get(block.agent.id);
                  // Where Find last conversations found the card's conversation, while the card still continues it.
                  const found = !kept && tune?.found && tune.found.id === tune.conversation.trim() ? tune.found : null;
                  return (
                  <article key={block.agent.id} className="launch-card">
                    <div className="launch-card-h">
                      <strong>{block.agent.name}</strong>
                      <span>
                        {block.agent.role}
                        {block.agent.seniority ? ` · ${seniorityLabel(block.agent.seniority)}` : ""}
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
                    {(hosts.length > 0 || block.host !== "") && (
                      <label>
                        Host
                        <select value={block.host} disabled={kept} aria-describedby={found ? `launch-card-where-${block.agent.id}` : undefined}
                          onChange={(e) => setTune(block.agent.name, { host: e.target.value })}>
                          <option value="">This Mac</option>
                          {hosts.map((entry) => (
                            <option key={entry.id} value={entry.id}>{entry.online ? entry.label : `${entry.label} (offline)`}</option>
                          ))}
                          {block.host && !hosts.some((entry) => entry.id === block.host) && (
                            <option value={block.host}>{hostsKnown ? "A host no longer configured" : "Its last host"}</option>
                          )}
                        </select>
                      </label>
                    )}
                    {cardDriver && (cardAccounts.length > 0 || tune?.account) && !kept && (
                      <label>
                        Account
                        <select value={tune?.account ?? ""} onChange={(e) => setTune(block.agent.name, { account: e.target.value })}>
                          <option value="">Same as above</option>
                          {cardAccounts.map((account) => <option key={account.id} value={account.id}>{accountOption(account)}</option>)}
                          {tune?.account && !cardAccounts.some((account) => account.id === tune.account) && (
                            <option value={tune.account}>Removed account</option>
                          )}
                        </select>
                      </label>
                    )}
                    {!kept && block.worker === null && (
                      <label>
                        Permissions
                        <select value={tune?.profile ? cappedPermissionProfile(tune.profile, maximumOf(block.hive)) : ""}
                          onChange={(e) => setTune(block.agent.name, { profile: (e.target.value || undefined) as TemplatePermissionProfile | undefined })}>
                          <option value="">
                            {tune?.lastProfile
                              ? `As its last launch (${PERMISSION_PROFILE_LABELS[cappedPermissionProfile(tune.lastProfile, maximumOf(block.hive))]})`
                              : `Same as above (${PERMISSION_PROFILE_LABELS[sheetProfile(profiles, block.hive, maximums)]})`}
                          </option>
                          {launchPermissionProfiles(maximumOf(block.hive)).map((profile) => (
                            <option key={profile} value={profile}>{PERMISSION_PROFILE_LABELS[profile]}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {!kept && block.worker === null && (tune?.profile ?? tune?.lastProfile) && (tune?.profile ?? tune?.lastProfile) !== block.profile && (
                      <p className="help-p">
                        {PERMISSION_PROFILE_LABELS[(tune?.profile ?? tune?.lastProfile)!]} is above {block.hive?.name ?? "its project"}'s permission
                        maximum now: it launches with {PERMISSION_PROFILE_LABELS[block.profile]}.
                      </p>
                    )}
                    {!kept && block.worker !== null && block.profileKnown && (
                      <p className="help-p">
                        Permissions: {PERMISSION_PROFILE_LABELS[block.profile]}, as its worker template's launch decided. Launch agent
                        never changes a task-bound worker's; its brain can relaunch it with others.
                      </p>
                    )}
                    {!kept && !permissionProfileApplied(softwareFamily(block.software), block.profile) && (
                      <p className="help-p">{permissionProfileEffect(softwareFamily(block.software), block.profile)}</p>
                    )}
                    {!kept && hivemindToolsNote(block.software, block.profile) && <p className="help-p">{hivemindToolsNote(block.software, block.profile)}</p>}
                    {kept ? (
                      <p className="help-p">
                        Running{block.host ? ` on ${hostLabel(block.host)}` : ""}: it keeps its session, host, account and permissions
                        {runningProfile(block) ? ` (${PERMISSION_PROFILE_LABELS[runningProfile(block)!]})` : ""}.
                        {!block.ok && ` It is left out of this launch: if its session ended, its command could not be built (${block.error}).`}
                      </p>
                    ) : found && (
                      <p className="help-p launch-card-found" id={`launch-card-where-${block.agent.id}`}>
                        Last conversation on {hostLabel(found.host)}{found.folder ? `, in ${found.folder}` : ""}
                        {found.accounts?.length && accounts
                          ? ` (${accounts.accounts.filter((account) => found.accounts!.includes(account.id)).map((account) => account.label).join(", ")})`
                          : ""}.
                        {/* Its size and age as the agent panel shows them (docs/terminal-broker.md#conversation-size): information only. */}
                        {(found.size !== undefined || found.at !== undefined) && (
                          <span className="launch-card-size">
                            {" "}{found.size !== undefined ? conversationSize(found.size) : null}
                            {found.size !== undefined && found.at !== undefined ? " · " : null}
                            {found.at !== undefined ? <>last written <RelativeTime at={found.at} /></> : null}
                          </span>
                        )}
                      </p>
                    )}
                    {problem && <p className="err" role="alert">{problem}</p>}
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
                      block.ok ? (
                        <details className="settings-disclosure sheet-disclosure launch-card-preview">
                          <summary><ChevronRight size={14} aria-hidden="true" /><span>Command and prompt</span></summary>
                          <pre className="launch-pre" tabIndex={0}>{block.text}</pre>
                        </details>
                      ) : !kept && <p className="help-p">{block.error}</p>}
                  </article>
                  );
                })}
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
    {/* A launch whose project folder is missing on a host asks before cloning it (docs/remote-hosts.md#launch). */}
    {cloneFlow.element}
    </>
  );
}
