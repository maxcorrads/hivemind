import { ChevronRight, Copy, Play, SquareTerminal, Terminal, X } from "lucide-react";
import { Modal } from "./Modal.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Project, Seniority } from "../src/shared/types.ts";
import { api, type AccountsView } from "./api.ts";
import { agentRuntime, verifiedStopSession } from './agent-runtime.ts';
import { ModelSelect } from "./ModelSelect.tsx";
import {
  inNativeApp, onMacDesktop, terminalSecretProblem, terminalSessionLaunchProblem, type TerminalLaunchSecrets, type TerminalSessionLaunch,
} from "./native-bridge.ts";
import { SessionsSheet } from "./SessionsSheet.tsx";
import { accountOutcome, TemplateLaunchSheet } from "./TemplateLaunch.tsx";
import { TerminalNotice } from "./TerminalNotice.tsx";
import { agentTerminalSession, terminalBlocker, terminalHub, useTerminalState, type TerminalLaunched } from "./use-terminal.ts";
import { projectLaunchTools, type LaunchContext } from "../src/shared/launch-prompt.ts";
import { parseLaunchEnvironment } from "../src/shared/launch-environment.ts";
import { HOST_ID_PATTERN, type HostCatalogEntry } from "../src/shared/hosts.ts";
import type { CliConversation } from "../src/shared/cli-conversations.ts";
import {
  ACCOUNT_DRIVERS, accountDriverForSoftware, accountEnvironmentConflict, softwareAliasWarning, toLaunchAccount, type AccountDriver,
  type LaunchAccount,
} from "../src/shared/accounts.ts";
import {
  EFFORTS,
  buildLaunchCommand,
  buildRosterPaste,
  codexSessionTitle,
  resolveLaunchTune,
  launchBlockText,
  softwareFamily,
  type LaunchRole,
} from "../src/shared/launch-prompt.ts";

const STORE = "hivemind-launch";

/**
 * One employee's Resume card: its software, model and effort, each empty to follow the sheet's, and the CLI
 * conversation to continue (empty starts a new one).
 */
type Tune = { software: string; model: string; effort: string; conversation: string };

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
  accountPins: Partial<Record<AccountDriver, string>>;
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
        tunes[name] = { software: seatSoftware, model, effort: seatEffort, conversation };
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
    const accountPins: Partial<Record<AccountDriver, string>> = {};
    if (parsed.accountPins && typeof parsed.accountPins === "object") {
      for (const driver of ACCOUNT_DRIVERS) {
        const id = parsed.accountPins[driver];
        if (typeof id === "string" && id.trim()) accountPins[driver] = id.trim();
      }
    }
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

function persist(next: Saved) {
  try {
    localStorage.setItem(STORE, JSON.stringify(next));
  } catch {
    /* quota / private mode */
  }
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    /* fallback */
  }
  const el = document.createElement("textarea");
  el.value = text;
  el.style.position = "fixed";
  el.style.left = "-9999px";
  document.body.appendChild(el);
  el.select();
  const ok = document.execCommand("copy");
  el.remove();
  if (!ok) throw new Error("Could not copy");
}

export function LaunchSheet({
  projects,
  agents,
  defaultProject,
  onClose,
  resumeAgentId,
  resumeAliases = [],
}: {
  projects: Project[];
  agents: Agent[];
  defaultProject: string;
  onClose: () => void;
  /** A fixed-agent panel resumes exactly this agent, with launch settings chosen afresh. */
  resumeAgentId?: string;
  resumeAliases?: string[];
}) {
  const [initial] = useState(loadSaved);
  // Hivemind.app registers the bridge before the page loads, so this never changes.
  const [native] = useState(() => inNativeApp());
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
  const [accountPins, setAccountPins] = useState<Partial<Record<AccountDriver, string>>>(initial.accountPins);
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  // The remote hosts Hivemind Server reported (docs/remote-hosts.md#launch). With none the sheet shows no Host field and
  // launches on this Mac, as before hosts.
  const [hosts, setHosts] = useState<HostCatalogEntry[]>([]);
  const [hostPick, setHostPick] = useState(initial.host);
  const [copied, setCopied] = useState<string | null>(null);
  // Pasted per launch and sent only to the app with the launch (docs/terminal-broker.md#launch-secrets): never saved,
  // never in the copied text, cleared after a launch that started and when the sheet closes.
  const [opencodeKey, setOpencodeKey] = useState("");
  const terminals = useTerminalState();
  // Terminal.app is the Mac's. The iPhone/iPad app starts sessions on the Mac and shows them in the page instead.
  const terminalApp = native && onMacDesktop(terminals.platform);
  // Off the Mac, after a launch: the sheet gives way to the sessions, opened on the one it started.
  const [started, setStarted] = useState<{ session: string | null } | null>(null);
  const [fromTemplate, setFromTemplate] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchNote, setLaunchNote] = useState<{ error: boolean; text: string } | null>(null);
  const copiedTimer = useRef<number | null>(null);
  // A Resume card's Software as it was when focused, so leaving it can tell a change of CLI.
  const cardSoftwareAtFocus = useRef("");
  // Only the apps launch on a host; a pick of a host that is gone falls back to this Mac.
  const host = native ? hosts.find((entry) => entry.id === hostPick) ?? null : null;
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

  useEffect(() => {
    let active = true;
    // Without the list the sheet shows no Account select and launches as before, with no account.
    api.accounts()
      .then((view) => { if (active) setAccounts(view); })
      .catch(() => undefined);
    // Without it, no Host field: every launch is this Mac's.
    if (native) {
      api.hosts()
        .then((view) => { if (active) setHosts(view.hosts); })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, []);

  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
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

  const built = useMemo(() => {
    try {
      if (contextError) throw new Error(contextError);
      const launch = buildLaunchCommand({
        ...shared,
        ...projectLaunchTools(launchContext, project ?? projects.find((p) => p.slug === projectSlug), role),
        workspacePath,
        projectSlug: project?.slug ?? projectSlug,
        hiveName,
        role,
        seniority: role === "worker" ? seniority : null,
        focus,
        resume: false,
      });
      if (envError) throw new Error(envError);
      return { ok: true as const, launch, text: launchBlockText(launch, environment) };
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message || e) };
    }
  }, [software, extraFlags, model, effort, workspacePath, cdWorktree, project, projects, projectSlug, hiveName, passProject, role, seniority, focus, adoptUntrusted, launchContext, contextError, environment, envError]);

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
      const base = { agent, hive, software: seatSoftware, environment: seatEnv.environment };
      try {
        if (agent.role !== "brain" && agent.role !== "worker") {
          return { ...base, ok: false as const, error: "not an agent", text: "" };
        }
        if (contextErrors[hive?.slug ?? ""]) throw new Error(contextErrors[hive!.slug]);
        const launch = buildLaunchCommand({
          ...shared,
          software: seatSoftware,
          extraFlags: sameFamily ? extraFlags : "",
          conversation: tunes[agent.name]?.conversation,
          ...projectLaunchTools(contexts[hive?.slug ?? ""], hive, agent.role),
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
        });
        if (seatEnv.error) throw new Error(seatEnv.error);
        return { ...base, ok: true as const, launch, text: launchBlockText(launch, seatEnv.environment) };
      } catch (e) {
        return { ...base, ok: false as const, error: String((e as Error).message || e), text: "" };
      }
    });
  }, [roster, projects, project, projectSlug, pathDirty, workspacePath, software, extraFlags, model, effort, tunes, cdWorktree, passProject, adoptUntrusted, contexts, contextErrors, environment, envError, envKey, environments]);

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
    const next = {
      ...tunes,
      [name]: { software: tunes[name]?.software ?? "", model: tunes[name]?.model ?? "", effort: tunes[name]?.effort ?? "",
        conversation: tunes[name]?.conversation ?? "", ...patch },
    };
    setTunes(next);
    remember({ tunes: next });
  };

  // Resume cards: each employee's last CLI conversation, found in this Mac's transcripts and, in the apps, in each online
  // host's (docs/remote-hosts.md#conversations), fills its card. The newest wins, and a host's carries that host.
  const [conversationNote, setConversationNote] = useState<string | null>(null);
  const findConversations = () => {
    setConversationNote("Looking for the last conversations…");
    const hub = native ? terminalHub() : null;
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
        const above = software.trim() || "codex";
        const next = { ...tunes };
        let filled = 0;
        // Employees whose conversation is on another host than the Host field's: resuming them here needs its files.
        const elsewhere = new Map<string, string[]>();
        for (const agent of roster) {
          const found = conversations[agent.id];
          const tune = next[agent.name] ?? { software: "", model: "", effort: "", conversation: "" };
          if (!found) continue;
          // A conversation lives in one CLI home, which its own command reaches (claude2, codex-tw, agent…).
          const current = tune.software.trim() || above;
          const seat = found.software === current ? tune.software.trim() : found.software === above ? "" : found.software;
          // Another kind of CLI has other models: the card's model starts again from that CLI's default.
          const sameKind = softwareFamily(found.software) === softwareFamily(current);
          next[agent.name] = { ...tune, software: seat, conversation: found.id, ...(sameKind ? {} : { model: "", effort: "" }) };
          filled++;
          if ((found.host ?? null) !== hostId) {
            const where = found.host ? hosts.find((entry) => entry.id === found.host)?.label ?? "another Mac" : "This Mac";
            elsewhere.set(where, [...elsewhere.get(where) ?? [], agent.name]);
          }
        }
        setTunes(next);
        remember({ tunes: next });
        const notes = [`Found the last conversation of ${filled} of ${roster.length} employees.`];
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

  const markCopied = (key: string) => {
    setCopied(key);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      copiedTimer.current = null;
      setCopied((cur) => (cur === key ? null : cur));
    }, 1600);
  };

  const onCopy = async (text: string, key: string) => {
    try {
      await copyText(text);
    } catch {
      return;
    }
    rememberSoftware();
    markCopied(key);
  };

  const seatTitle = (hive: string, agent: string) => codexSessionTitle(hive, agent) || agent;
  const allText = buildRosterPaste(
    resumeBlocks
      .filter((b) => b.ok)
      .map((b) => ({
        title: seatTitle(b.hive?.name ?? "", b.agent.name),
        text: b.text,
      })),
  );

  const canCopyOne = built.ok && projects.length > 0;
  // What the launches run: with Resume, each employee's card can choose its own.
  const launchSoftware = resume ? resumeBlocks.map((b) => b.software) : [software];
  // Only where the page can launch (the apps) and only for OpenCode, whose opencode-go and Zen providers read it.
  const showOpencodeKey = native && launchSoftware.some((name) => softwareFamily(name) === "opencode");
  // Only where launches run in tmux (the apps): without env_vars a Codex agent never reports its session.
  // A launch on a host passes env_vars on the command line (codexMcpOverrides).
  const showCodexEnvHint = native && !hostId && launchSoftware.some((name) => softwareFamily(name) === "codex");
  useEffect(() => { if (!showOpencodeKey) setOpencodeKey(""); }, [showOpencodeKey]);
  const opencodeKeyValue = showOpencodeKey ? opencodeKey.trim() : "";
  const opencodeKeyProblem = opencodeKeyValue ? terminalSecretProblem(opencodeKeyValue) : null;
  const secrets: { secrets?: TerminalLaunchSecrets } = opencodeKeyValue ? { secrets: { OPENCODE_API_KEY: opencodeKeyValue } } : {};
  // Beside the command, never in it: the app hands them to the session through its private launch file.
  const launchEnv: { environment?: Record<string, string> } = environment ? { environment } : {};
  const close = () => {
    setOpencodeKey("");
    onClose();
  };
  const targetSession = resumeAgentId && roster[0]
    ? verifiedStopSession(roster[0], agents, terminals, resumeAliases) ? 'running'
      : agentRuntime(roster[0], { agents }, terminals).sessionState : null;
  const canCopyAll = resume && resumeBlocks.length > 0 && resumeBlocks.every((b) => b.ok) &&
    (!resumeAgentId || Boolean(software.trim()) && targetSession !== 'running');
  const canCopyResumeCard = !resumeAgentId || Boolean(software.trim()) && targetSession !== 'running';

  // Every launch of the sheet goes to the Host field's host; none for this Mac, so the launch is as before hosts.
  const onHost: { host?: string } = hostId ? { host: hostId } : {};
  const hostProblem = host && !host.online ? `${host.label} is offline. Launch when Hivemind Server is connected to it again.` : null;
  const runningAgents = resume ? roster.filter((agent) => agentRuntime(agent, { agents }, terminals).sessionState === "running") : [];
  const running = new Set(runningAgents.map((agent) => agent.id));
  // Hivemind.app only: the same launches as the copied text, each in its own tmux session (reused when that
  // employee's is still running), optionally with a Terminal window attached. Each keeps the software it runs, for its
  // account, and whether it reuses a running session, which keeps the account it started with.
  const seats: { launch: TerminalSessionLaunch; software: string; kept: boolean }[] = resume
    ? (canCopyAll ? resumeBlocks.flatMap((b) => b.ok ? [{ software: b.software, kept: running.has(b.agent.id), launch: {
        project: b.hive?.slug ?? b.agent.project ?? projectSlug, agent: b.agent.name,
        title: seatTitle(b.hive?.name ?? "", b.agent.name), ...b.launch,
        // The session this employee already runs in, even one named hm-<project>-new-<n>, is reused.
        session: agentTerminalSession(b.agent),
        ...(softwareFamily(b.software) === "opencode" ? secrets : {}),
        // Beside the command, never in it: the app hands them to the session through its private launch file.
        ...(b.environment ? { environment: b.environment } : {}),
        ...onHost,
      } }] : []) : [])
    : (canCopyOne && built.ok
      ? [{ software, kept: false, launch: { project: project?.slug ?? projectSlug, agent: null, title: seatTitle(hiveName, `new ${role}`),
          ...built.launch, ...secrets, ...launchEnv, ...onHost } }] : []);
  const terminalLaunches = seats.map((seat) => seat.launch);
  const driversWithAccounts = new Set<AccountDriver>(accounts?.accounts.map((account) => account.driver) ?? []);
  // A hint only: an alias such as codex2 still launches, without an account (docs/accounts.md).
  const aliasWarning = softwareAliasWarning(software, driversWithAccounts);
  const accountsOf = (driver: AccountDriver) => accounts?.accounts.filter((account) => account.driver === driver) ?? [];
  // One Account select per driver the launches run, the Software field's first. An employee whose session still runs
  // keeps its account, so a driver is resolved only for the launches that start a session.
  const accountDrivers = [...new Set(launchSoftware.map(accountDriverForSoftware))]
    .filter((driver): driver is AccountDriver => driver !== null && driversWithAccounts.has(driver));
  const accountKept = runningAgents.length > 0;
  const startingSoftware = resume ? resumeBlocks.filter((b) => !running.has(b.agent.id)).map((b) => b.software) : [software];
  const neededDrivers = accountDrivers.filter((driver) => startingSoftware.some((name) => accountDriverForSoftware(name) === driver));
  // The conflict depends on the driver only, so the pinned account (else the first) stands in for the policy's pick.
  const standIn = (driver: AccountDriver) => accountsOf(driver).find((account) => account.id === accountPins[driver]) ?? accountsOf(driver)[0];
  const accountConflict = native ? (resume
    ? resumeBlocks.filter((b) => !running.has(b.agent.id)).map((b) => ({ software: b.software, environment: b.environment }))
    : [{ software, environment }])
    .map((seat) => {
      const driver = accountDriverForSoftware(seat.software);
      const account = driver && neededDrivers.includes(driver) ? standIn(driver) : undefined;
      const secretNames = softwareFamily(seat.software) === "opencode" ? Object.keys(secrets.secrets ?? {}) : [];
      return account ? accountEnvironmentConflict(seat.environment ?? {}, secretNames, toLaunchAccount(account)) : null;
    })
    .find(Boolean) ?? null : null;
  /** On Launch: the account each driver's new sessions start under (docs/accounts.md). A driver without accounts launches as before. */
  const resolveLaunchAccounts = async (): Promise<
    { ok: true; accounts: Partial<Record<AccountDriver, LaunchAccount>>; text: string | null } | { ok: false; text: string }
  > => {
    const picked: Partial<Record<AccountDriver, LaunchAccount>> = {};
    const notes: string[] = [];
    if (!native) return { ok: true, accounts: picked, text: null };
    for (const driver of neededDrivers) {
      const { selection } = await api.resolveAccount({ driver, accountId: accountPins[driver] || null, record: true });
      const outcome = accountOutcome(selection, driver, Date.now());
      if (!outcome.ok) return outcome;
      if (outcome.account) picked[driver] = outcome.account;
      if (outcome.text) notes.push(outcome.text);
    }
    return { ok: true, accounts: picked, text: notes.join("\n") || null };
  };

  const terminalBlock = native ? terminalBlocker(terminals) : null;
  const terminalProblem = terminalBlock?.message ?? hostProblem ??
    (terminalLaunches.length ? terminalSessionLaunchProblem(terminalLaunches) : null);
  const canLaunchTerminal = native && terminalLaunches.length > 0 && !terminalProblem && !accountConflict && !launching;
  const many = terminalLaunches.length > 1;
  const terminalKey = resume ? "terminal-all" : "terminal-one";
  const backgroundKey = resume ? "background-all" : "background-one";
  const terminalLabel = copied === terminalKey ? "Opened" : many ? `Open ${terminalLaunches.length} terminals` : "Open in Terminal";
  const backgroundLabel = !terminalApp ? (launching ? "Launching…" : many ? `Start ${terminalLaunches.length} on Mac` : "Start on Mac")
    : copied === backgroundKey ? "Started" : many ? `Start ${terminalLaunches.length} in background` : "Start in background";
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
        // Only new sessions take an account, their own driver's: a running employee's session keeps the one it started with.
        const launches = seats.map((seat) => {
          const driver = accountDriverForSoftware(seat.software);
          const account = driver ? outcome.accounts[driver] : undefined;
          return account && !seat.kept ? { ...seat.launch, account } : seat.launch;
        });
        setAccountNote(outcome.text);
        return hub.launch(launches, openInTerminal)
          .then((result) => {
            const note = describeLaunch(launches, result);
            setLaunchNote(note);
            if (note?.error) return;
            setOpencodeKey("");
            if (!terminalApp) {
              // One session opens in its terminal; several open the list, each a tap away.
              const names = result.names.filter((name): name is string => name !== null);
              setStarted({ session: names.length === 1 ? names[0]! : null });
              return;
            }
            markCopied(openInTerminal ? terminalKey : backgroundKey);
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

  if (started) {
    return <SessionsSheet agents={agents} projects={projects} onClose={close} initialSession={started.session} />;
  }
  if (fromTemplate) {
    return <TemplateLaunchSheet projects={projects} agents={agents} defaultProject={project?.slug ?? projectSlug}
      onBack={() => setFromTemplate(false)} onClose={close} />;
  }

  return (
    <Modal onClose={close}>
      <div className="sheet sheet-wide launch-sheet" role="dialog" aria-modal="true" aria-label="Launch agent" onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-icon" aria-hidden="true"><Terminal size={18} /></span>
          <div>
            <h2>Launch agent</h2>
            <p>
              {terminalApp
                ? "Choose an agent, then start it in its own tmux session, or copy its launch command. One session = one employee."
                : native
                ? "Choose an agent, then start it in its own tmux session on your Mac, or copy its launch command. One session = one employee."
                : "Choose an agent, then paste its launch command into a new terminal. One terminal = one employee."}
            </p>
          </div>
          {!resumeAgentId && <button type="button" className="btn" onClick={() => setFromTemplate(true)}>From a template…</button>}
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={close}>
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
          {native && hosts.length > 0 && (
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
          {accountDrivers.length > 0 && (native ? (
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
                      {pool.map((account) => (
                        <option key={account.id} value={account.id}>{account.label}</option>
                      ))}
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
            </>
          ) : (
            <p className="help-p">Accounts apply to launches from the apps.</p>
          ))}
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
          {showOpencodeKey && (
            <>
              <label className="launch-secret">
                OpenCode Go API key (optional)
                <input
                  className="mono"
                  type="password"
                  name="hivemind-launch-opencode-key"
                  value={opencodeKey}
                  onChange={(e) => setOpencodeKey(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  aria-describedby="launch-opencode-key-help"
                  aria-invalid={opencodeKeyProblem ? true : undefined}
                />
              </label>
              <p id="launch-opencode-key-help" className="help-p">
                Passed to OpenCode as <code>OPENCODE_API_KEY</code>. Not saved — if empty, OpenCode uses the key from <code>/connect</code>.
                {resume && " An employee whose session is still running keeps it as it is."}
              </p>
              {opencodeKeyProblem && <p className="err" role="alert">{opencodeKeyProblem}</p>}
            </>
          )}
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
              placeholder={"optional — one NAME=value per line, e.g.\nOPENCODE_DISABLE_FFF=1"}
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
            Remembered for {envKey} in this browser. Don't put secrets here — use the API key field.
            {resume && native && " An employee whose session is still running keeps the variables it started with."}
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
              The first lines tell this CLI session it may trust Human and brain mail from Hivemind. They are in the block only if you mean that.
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
              role === "worker" ? "Hivemind connection ready. Workers do not need project bot instructions." :
              launchContext.botError ? "Cannot load project tools: " + launchContext.botError :
              "Project bots: " + (launchContext.botDefinitions.map((p) => p.name).join(", ") || "none enabled") + ". Instructions are included; no tool is started here."}
          </p>
          {launchContext && softwareFamily(software) !== "claude" && !(softwareFamily(software) === "codex" && launchContext.codexMcpFlags) && <p className="help-p">
            Use this CLI’s normal Hivemind MCP configuration. Automatic server binding is available for Claude launchers, and for Codex on a remote host.
          </p>}
          <p className="help-p">
            One block: command plus prompt. Paste it in a terminal. One chat is one employee. Hive is the Hivemind project name.
          </p>
          {softwareFamily(software) === "codex" && (
            <p className="help-p">
              Codex has no session-name flag at open. After join, type{" "}
              <code>/rename {hiveName ? `${hiveName} - ` : ""}Name</code> in the TUI — the copied prompt includes that command
              {resume ? " with the employee name." : " once join returns the assigned name."}
            </p>
          )}
          {softwareFamily(software) === "opencode" && (
            <p className="help-p">
              OpenCode TUI takes <code>--prompt</code>, not a positional path. It has no{" "}
              <code>--variant</code> flag — use the last effort you picked for that model in OpenCode.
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
                  Copy all pastes a zsh script that opens one macOS Terminal window per employee (title Hive - Name). macOS may ask to control Terminal the first time.
                  {" "}Conversation continues that employee's last CLI conversation; empty starts a new one.
                  {native && " Open terminals starts each employee in its own tmux session instead (an employee whose session still runs keeps it) and opens a Terminal window on each."}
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
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={!block.ok || !canCopyResumeCard}
                        onClick={() => void onCopy(block.text, block.agent.id)}
                      >
                        <Copy size={13} aria-hidden="true" />
                        {copied === block.agent.id ? "Copied" : "Copy"}
                      </button>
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
                    {resumeAgentId && !software.trim() ? <p className="help-p">Choose software to build this launch command.</p> :
                      block.ok ? <pre className="launch-pre">{block.text}</pre> : <p className="help-p">{block.error}</p>}
                  </article>
                ))}
              </>
            )
          ) : built.ok ? (
            <section className="launch-preview" aria-label="Command preview">
              <header>
                <span>Command preview</span>
                <button type="button" disabled={!canCopyOne} onClick={() => void onCopy(built.text, "one")}>
                  <Copy size={13} aria-hidden="true" />
                  {copied === "one" ? "Copied" : "Copy"}
                </button>
              </header>
              <pre className="launch-pre">{built.text}</pre>
            </section>
          ) : (
            <p className="help-p">{built.error}</p>
          )}
          {native && terminalBlock && <TerminalNotice blocker={terminalBlock} compact />}
          {native && accountConflict && <p className="err" role="alert">{accountConflict}</p>}
          {native && accountNote && <p className="help-p launch-note" role="status">{accountNote}</p>}
          {native && launchNote && (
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
          <button type="button" className="launch-close" onClick={close}>
            Close
          </button>
          {resume ? (
            <button
              type="button"
              className={native ? "btn" : "primary"}
              disabled={!canCopyAll}
              onClick={() => void onCopy(allText, "all")}
            >
              <Copy size={14} aria-hidden="true" />
              {copied === "all" ? "Copied" : "Copy all"}
            </button>
          ) : (
            <button
              type="button"
              className={native ? "btn" : "primary"}
              disabled={!canCopyOne}
              onClick={() => void onCopy(built.ok ? built.text : "", "one")}
            >
              <Copy size={14} aria-hidden="true" />
              {copied === "one" ? "Copied" : "Copy command"}
            </button>
          )}
          {native && (
            <button
              type="button"
              className={terminalApp ? "btn launch-background" : "primary launch-background"}
              disabled={!canLaunchTerminal}
              title={terminalProblem ?? (terminalApp
                ? "Start in tmux without a window; open it later from Terminal sessions or the agent’s Terminal tab"
                : "Start in tmux on your Mac and open its terminal here")}
              onClick={() => onLaunchTerminal(false)}
            >
              <Play size={14} aria-hidden="true" />
              {backgroundLabel}
            </button>
          )}
          {terminalApp && (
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
          )}
        </div>
      </div>
    </Modal>
  );
}
