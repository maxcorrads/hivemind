import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Channel } from "../src/shared/types.ts";
import type { TaskOverview } from "../src/shared/task-views.ts";
import { AccountsSheet } from "./AccountsSheet.tsx";
import { api } from "./api.ts";
import { ChannelDesk } from "./ChannelDesk.tsx";
import { InviteSheet } from "./ChannelSheets.tsx";
import { useDesktopNotifications } from "./desktop-notifications.ts";
import { upsertById } from "./labels.ts";
import { HelpSheet } from "./HiveSheets.tsx";
import { AgentPanel } from './AgentPanel.tsx';
import { Inbox } from "./Inbox.tsx";
import { NeedsYou } from "./NeedsYou.tsx";
import { Supervision } from "./Supervision.tsx";
import { LaunchSheet } from "./LaunchSheet.tsx";
import { channelBack, layoutRedirect, mobileScreen, mobileTab, tabTarget, useMobile } from "./mobile-nav.ts";
import { MobileDms, MobileTabs, projectDms } from "./MobileNav.tsx";
import { inNativeApp, useNativeBridge } from "./native-bridge.ts";
import { attentionTotal, attentionUnread, documentTitle, loadSelectedProject, projectLanding, projectTasks, saveProjectView, saveSelectedProject,
  saveTaskChannel, unreadWaiting, type SwitchItem } from "./nav-model.ts";
import { agentEventChangesTasks } from "./task-views-model.ts";
import { WorkerTemplatesSheet } from "./WorkerTemplates.tsx";
import { AuthorizationRulesSheet } from "./AuthorizationRules.tsx";
import { SupervisionContext, type RulePrefill, type RuleProject, type Supervision as RuleSupervision } from "./RuleShortcuts.tsx";
import { ProjectRail } from "./ProjectRail.tsx";
import { CreateProjectSheet, ProjectSettingsSheet } from "./ProjectSheets.tsx";
import { QuickSwitcher } from "./QuickSwitcher.tsx";
import { RestartRecovery } from "./RestartRecovery.tsx";
import { SearchDesk } from "./SearchDesk.tsx";
import { hashFor, repairSel, type Sel } from "./selection.ts";
import { Sidebar } from "./Sidebar.tsx";
import { TaskViews } from "./TaskViews.tsx";
import { ThreadAside } from "./ThreadAside.tsx";
import { ThreadResizer } from "./ThreadResizer.tsx";
import { TopBar } from "./TopBar.tsx";
import { useChannelPane } from "./use-channel-pane.ts";
import { useConversationLoads } from "./use-conversation-loads.ts";
import { useDmNav } from "./use-dm-nav.ts";
import { useFinishedJobsSeen } from "./use-finished-jobs-seen.ts";
import { useHiveSnapshot } from "./use-hive-snapshot.ts";
import { useInbox } from "./use-inbox.ts";
import { useLayout } from "./use-layout.ts";
import { useRealtime } from "./use-realtime.ts";
import { useSearch } from "./use-search.ts";
import { useChangeSelection, useSelection, useSelectionRepair } from "./use-selection.ts";
import { useSend } from "./use-send.ts";
import { useChannelSheets, useProjectSheets } from "./use-sheets.ts";
import { useTheme } from "./use-theme.ts";
import { useThreadPane } from "./use-thread-pane.ts";
import { useThreadScrollAnchor } from "./use-thread-scroll-anchor.ts";
import { useUnreadJump } from "./use-unread-jump.ts";
import { setUiUsagePolicy, trackUi, useRouteUsage } from "./ui-usage.ts";

/** How long Hivemind.app's page waits for the app's `start` before marking anything read: the app sends it at once. */
const NATIVE_START_GRACE_MS = 1_000;

export function App() {
  // Hook order is effect order: the read queues (useHiveSnapshot) exist before
  // the first snapshot and WebSocket (useRealtime), which start before the
  // channel and thread loads (useConversationLoads).
  const [err, setErr] = useState<string | null>(null);
  const selection = useSelection();
  const { sel, threadId, setThreadId, selRef } = selection;
  const hive = useHiveSnapshot(setErr);
  const { snap, setSnap, refreshSnap } = hive;
  const channelPane = useChannelPane(selRef, selection.unreadLookup);
  const threadState = useThreadPane(selection, setErr);
  const { pane } = channelPane;
  const { threadPane } = threadState;
  const dms = useDmNav(sel);

  const channels = snap?.channels ?? [];
  const projects = snap?.projects ?? [];
  const activeChannel = sel.kind === "channel" ? channels.find((c) => c.id === sel.id) : undefined;
  const storedProject = loadSelectedProject();
  const selectedProject = sel.kind !== "channel" ? sel.project ?? projects.find(p => p.slug === storedProject)?.slug ?? projects[0]?.slug ?? ""
    : (activeChannel?.project ?? projects.find(p => p.slug === storedProject)?.slug ?? projects[0]?.slug ?? "");

  const search = useSearch({ selectedProject, projects, setErr });
  const inbox = useInbox({ sel, selRef, projects, hive, setErr });
  const { changeSelection, go } = useChangeSelection(selection, {
    channelLoad: channelPane.channelLoad, channelJournal: channelPane.channelJournal,
    channelJumpIntent: channelPane.channelJumpIntent, threadJumpIntent: threadState.threadJumpIntent,
    channelRefreshIntent: channelPane.channelRefreshIntent, channelReads: hive.channelReads,
    threadLoad: threadState.threadLoad, setThreadView: threadState.setThreadView, threadReads: hive.threadReads,
    inboxLoad: inbox.inboxLoad,
  });
  // Leaving search for any destination closes its results view.
  const navigate = (next: Parameters<typeof go>[0]) => {
    if (search.query) search.setQuery("");
    go(next);
  };
  const notifications = useDesktopNotifications(channels, navigate);
  const agentsNow = useRef(snap?.agents);
  agentsNow.current = snap?.agents;
  const [taskTick, setTaskTick] = useState(0);
  const taskRefreshTimer = useRef<number | null>(null);
  const requestTaskRefresh = () => {
    if (taskRefreshTimer.current !== null) return;
    taskRefreshTimer.current = window.setTimeout(() => { taskRefreshTimer.current = null; setTaskTick(value => value + 1); }, 80);
  };
  useEffect(() => () => { if (taskRefreshTimer.current !== null) window.clearTimeout(taskRefreshTimer.current); }, []);
  const { live, channelTick, accountsTick, settledTick } = useRealtime({
    selection, hive, channel: channelPane, thread: threadState, inboxLoad: inbox.inboxLoad, changeSelection,
    reopenDm: dms.reopenDm, onActivity: inbox.receive, onMessageUpdate: inbox.update, setErr,
    onLiveEvent: event => {
      notifications.onLiveEvent(event);
      // An agent event that only moves its activity (last active, published periodically) changes no task card.
      const agent = event.type === 'agent' ? event.payload as Agent : null;
      if (event.type === 'task' || event.type === 'job' || event.type === 'launch-requests' || event.type === 'hello' ||
        (agent && agentEventChangesTasks(agentsNow.current?.find(item => item.id === agent.id), agent))) requestTaskRefresh();
    },
  });
  useSelectionRepair(snap, sel, changeSelection);
  // Phones show one screen at a time with bottom tabs (#223); the hash stays the single source of navigation.
  const mobile = useMobile();
  const screen = mobileScreen(sel, search.searching);
  const lastList = useRef<Sel | null>(null);
  useEffect(() => { if (sel.kind !== "channel") lastList.current = sel; }, [sel]);
  useEffect(() => {
    const next = layoutRedirect(mobile, sel, location.hash);
    if (!next) return;
    changeSelection(next);
    history.replaceState(null, "", `#${hashFor(next)}`);
  }, [mobile, sel, changeSelection]);
  // The local UI usage counter (docs/ui-usage.md) counts the route the desk shows: none before the snapshot names the
  // channel types, while the selection waits for its repair or the layout's, or while there is no project to show.
  const routeShown = Boolean(snap && !repairSel(sel, snap, storedProject) && !layoutRedirect(mobile, sel, location.hash)
    && (projects.length > 0 || (sel.kind === "needs-you" && !search.searching)));
  useRouteUsage(routeShown ? { sel, searching: search.searching, channelType: activeChannel?.type } : null);
  useEffect(() => { if (snap?.uiUsage) setUiUsagePolicy(snap.uiUsage); }, [snap?.uiUsage?.enabled, snap?.uiUsage?.revision]);
  const channelSheets = useChannelSheets();
  const projectSheets = useProjectSheets(snap);

  const selectedChannelId = sel.kind === "channel" ? sel.id : null;
  const missingChannel = Boolean(snap && sel.kind === "channel" && !snap.channels.some((c) => c.id === sel.id));
  // Nothing is marked read before the start has settled where it lands (docs/needs-you.md#the-view): a conversation
  // restored at start loads while the hive opens, and a start that lands on Needs you must not have acknowledged it.
  // A browser knows once the snapshot is in; Hivemind.app says `start` right after the page is ready, at its own start.
  const [native] = useState(() => inNativeApp());
  const [startSettled, setStartSettled] = useState(false);
  // The channel whose messages are mounted but hidden behind its Terminal tab: they are not read while hidden.
  const [hiddenMessages, setHiddenMessages] = useState<string | null>(null);
  const onMessagesShown = useCallback((channelId: string, shown: boolean) =>
    setHiddenMessages(current => shown ? (current === channelId ? null : current) : channelId), []);
  useConversationLoads({ selectedChannelId, threadId, missingChannel, searching: search.searching, hive,
    channel: channelPane, thread: threadState, setErr, receipts: startSettled, channelShown: hiddenMessages !== selectedChannelId });
  useFinishedJobsSeen({ finished: snap?.needsYou?.finishedThreads, selectedChannelId, threadId, missingChannel,
    thread: threadState, reconnectTick: hive.reconnectTick, setErr });
  const [theme, setTheme] = useTheme();
  const { layout, setLayout, unified } = useLayout();
  const { stickBottom, threadOpenAnchor } = useThreadScrollAnchor({ channelStream: channelPane.channelStream,
    threadStream: threadState.threadStream, pane, threadPane, selectedChannelId, threadId });
  const { openUnread: jumpToUnread, target: unreadTarget } = useUnreadJump({ selection, channel: channelPane, thread: threadState, go,
    clearSearch: () => search.setQuery(''), refreshSnap, setErr });
  const openUnread = (channelId: string, forYou = false) => { trackUi("action.channel.jump-to-unread"); return jumpToUnread(channelId, forYou); };
  const compose = useSend({ sel, selection, channel: channelPane, thread: threadState, setErr });

  /** The id (never the slug, which a new project may take) of the project whose worker templates are open. */
  const [templatesProject, setTemplatesProject] = useState<string | null>(null);
  /**
   * The open authorization rules: the project's id (never the slug, which a new project may take), with the rule the
   * sheet opens with as a draft (a card's "Approve and add a rule…"), held together so a draft never opens in another
   * project's sheet, and keyed so each opening starts anew. Every opening goes through openRules.
   */
  const [rulesSheet, setRulesSheet] = useState<{ projectId: string; key: number; prefill?: RulePrefill } | null>(null);
  const rulesOpened = useRef(0);
  const openRules = useCallback((project: RuleProject, prefill?: RulePrefill) => {
    setRulesSheet({ projectId: project.id, key: ++rulesOpened.current, ...(prefill ? { prefill } : {}) });
  }, []);
  // A deleted project takes its sheet and its draft with it.
  const rulesGone = rulesSheet !== null && Boolean(snap) && !projects.some((p) => p.id === rulesSheet.projectId);
  useEffect(() => { if (rulesGone) setRulesSheet(null); }, [rulesGone]);
  // Question cards act on their project's authorization rules (rule shortcuts), in threads and in Needs you. One value
  // per channel list, so the cards re-render only when what they read changes.
  const supervision = useMemo<RuleSupervision>(() => ({
    projectOf: channelId => {
      const projectId = channels.find(channel => channel.id === channelId)?.projectId;
      return projects.find(project => project.id === projectId);
    },
    openRules,
  }), [channels, projects, openRules]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [agentPanelId, setAgentPanelId] = useState<string | null>(null);
  const [resumeAgentId, setResumeAgentId] = useState<string | null>(null);
  /** Where a resumed agent's stopped session ran (Needs you): a host id, null for this Mac, undefined when not known. */
  const [resumeHost, setResumeHost] = useState<string | null | undefined>(undefined);
  /** Project preselected in the Launch sheet when it is opened from a project's roster. */
  const [launchProject, setLaunchProject] = useState<string | null>(null);
  const [taskDraft, setTaskDraft] = useState<{ channelId: string; token: string; text: string } | null>(null);
  const openLaunch = (project: string | null = null) => {
    setResumeAgentId(null); setResumeHost(undefined); setLaunchProject(project); setLaunchOpen(true);
  };

  const projectAgents = (snap?.agents ?? []).filter((a) => a.role === "human" || !a.project || a.project === selectedProject);
  const { inboxBox, inboxItems, inboxPage, inboxBusy } = inbox;

  /**
   * A channel the Human just opened, created or invited to, as the server answered it: in the snapshot before the
   * view moves there (its `channel` event may come later), without loading the whole snapshot again.
   */
  const receiveChannel = (channel: Channel) => setSnap((current) => current && { ...current, channels: upsertById(current.channels, channel) });

  const onAgent = async (agent: Agent) => {
    if (agent.id === "human") return;
    try {
      const { channel } = await api.openDm(agent.name);
      dms.reopenDm(channel.id);
      receiveChannel(channel);
      navigate({ kind: "channel", id: channel.id });
    } catch (error) {
      setErr(String((error as Error)?.message || error));
    }
  };
  /** Opens the brain's DM with a link to the task in the draft (Tasks and Needs you); nothing is sent. */
  const messageBrain = async (brainName: string, task: { id: string; channelId: string }) => {
    try {
      const { channel } = await api.openDm(brainName);
      dms.reopenDm(channel.id);
      receiveChannel(channel);
      const thread = `#/c/${encodeURIComponent(task.channelId)}/t/${encodeURIComponent(task.id)}`;
      setTaskDraft({ channelId: channel.id, token: crypto.randomUUID(), text: `[Task ${task.id}](${thread})` });
      navigate({ kind: 'channel', id: channel.id });
    } catch (error) { setErr(String((error as Error)?.message || error)); }
  };
  const messageTaskBrain = (item: TaskOverview) => messageBrain(item.brain.name, item.task);
  const resumeAgent = (agent: Agent, host?: string | null) => {
    setResumeAgentId(agent.id); setResumeHost(host); setLaunchProject(agent.project); setLaunchOpen(true);
  };
  /** Error banner retry: reload the snapshot and whatever conversation or inbox is on screen. */
  const retry = () => {
    setErr(null);
    hive.setReconnectTick((value) => value + 1);
    refreshSnap().catch((error) => { if (error?.name !== "AbortError") setErr(String(error.message || error)); });
  };
  // "Reconnecting" only after the socket was live once, so the first connect does not flash a banner.
  const [wasLive, setWasLive] = useState(false);
  useEffect(() => { if (live) setWasLive(true); }, [live]);

  const selectProject = (slug: string) => {
    if (!snap) return;
    const next = projectLanding(slug, snap);
    // Needs you belongs to no project: the sidebar shows the one just picked, its group first.
    if (next.kind === "needs-you") saveSelectedProject(slug);
    navigate(next);
  };
  // A start lands on Needs you while something waits there (docs/needs-you.md#the-view): Hivemind.app says when it
  // started with a window (`start`), a browser when it opens with no route. Otherwise the start stays where it was.
  const [bareStart] = useState(() => !location.hash.replace(/^#\/?/, ""));
  const landOnNeedsYou = () => {
    if ((snap?.needsYou?.count ?? 0) === 0 || selRef.current.kind === "needs-you") return;
    changeSelection({ kind: "needs-you", project: null });
    window.history.replaceState(null, "", `#${hashFor({ kind: "needs-you", project: null })}`);
  };
  const started = Boolean(snap);
  useEffect(() => {
    if (!started) return;
    if (bareStart && !mobile) landOnNeedsYou();
    if (!native) { setStartSettled(true); return; }
    // A window the app did not just start with (a new one, a reload) gets no `start`: it settles after a moment.
    const timer = window.setTimeout(() => setStartSettled(true), NATIVE_START_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [started]);
  /** The quick switcher, or ("projects") the single-sidebar layout's project picker. */
  const [switcher, setSwitcher] = useState<"all" | "projects" | null>(null);
  const onSwitch = (item: SwitchItem) => {
    trackUi("action.quick-switcher.pick");
    setSwitcher(null);
    if (item.kind === "project") selectProject(item.project.slug);
    else if (item.kind === "agent") void onAgent(item.agent);
    else navigate({ kind: "channel", id: item.channel.id });
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setSwitcher(open => (open ? null : "all"));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // The rail's selection and each project's last view are remembered in this browser.
  const knownProject = projects.some(p => p.slug === selectedProject);
  // Only a settled selection is remembered: not one repairSel is about to move, such as a channel of another project,
  // nor one the start passes through before it settles where it lands (a bare start's #general on its way to Needs you).
  const settled = snap ? repairSel(sel, snap) === null : false;
  useEffect(() => {
    if (!knownProject || !settled || (bareStart && !startSettled) || selRef.current !== sel) return;
    saveSelectedProject(selectedProject);
    // All tasks, Needs you and Supervision span every project: none is a project's last view.
    if ((sel.kind !== 'tasks' || sel.project !== null) && sel.kind !== 'needs-you' && sel.kind !== 'supervision')
      saveProjectView(selectedProject, sel.kind === "channel" ? { kind: "channel", id: sel.id } : sel);
    // A project's Tasks entry opens the channel filter its Tasks view showed last.
    if (sel.kind === 'tasks' && sel.project) saveTaskChannel(sel.project, sel.channel ?? null);
  }, [knownProject, settled, selectedProject, sel, startSettled]);
  // What waits in Needs you counts in the title (Hivemind.app's window title) and the Dock badge, beside the For you
  // messages; an unread question set that waits there is one thing asking for Human, so the alerts leave it to Needs you.
  const waiting = snap?.needsYou?.count ?? 0;
  const attention = snap ? Math.max(0, attentionTotal(snap) - unreadWaiting(snap)) : 0;
  useEffect(() => { document.title = documentTitle(attention, waiting); }, [attention, waiting]);
  // The macOS app's menus and Dock badge; inert in a browser.
  const [settingsRequest, setSettingsRequest] = useState(0);
  const toggleTheme = () => {
    trackUi(theme === "dark" ? "action.settings.theme.light" : "action.settings.theme.dark");
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  };
  // The Dock counts what the title counts, else shows a dot for other unread messages, as the rail does.
  const dockDot = snap ? attentionUnread(snap) : false;
  useNativeBridge({ ready: Boolean(snap), badge: snap ? { count: attention + waiting, unread: dockDot } : null, handlers: {
    // Opens rather than toggles: a ⌘K the page already handled may reach the app's menu too.
    jump: () => setSwitcher("all"),
    forYou: () => { if (selectedProject) navigate({ kind: "inbox", project: selectedProject }); },
    settings: () => setSettingsRequest(n => n + 1),
    toggleTheme,
    navigate,
    start: () => { landOnNeedsYou(); setStartSettled(true); },
  } });

  if (!snap && err) {
    return (
      <div className="boot-fail">
        <p>Hivemind is not responding.</p>
        <p className="muted">Start the server with <code>npm run dev</code>, then open http://127.0.0.1:7420</p>
        <p className="muted">{err}</p>
      </div>
    );
  }

  if (!snap) {
    return (
      <div className="boot-fail">
        <p role="status">Opening the hive…</p>
      </div>
    );
  }

  const settings = {
    theme, onToggleTheme: toggleTheme, notifications, openRequest: settingsRequest, layout,
    onLayout: (next: typeof layout) => { trackUi(`action.settings.layout.${next}`); setLayout(next); },
    onAccounts: () => setAccountsOpen(true),
    onHelp: () => setHelpOpen(true),
    autoArchive: snap.autoArchiveTaskChannels === undefined ? undefined : {
      enabled: snap.autoArchiveTaskChannels,
      // Channels it archives arrive as channel-archive events; only the flag is patched here.
      onToggle: () => api.setAutoArchiveTaskChannels(!snap.autoArchiveTaskChannels)
        .then(({ enabled }) => setSnap(previous => previous ? { ...previous, autoArchiveTaskChannels: enabled } : previous))
        .catch(error => setErr(String(error))),
    },
    uiUsage: snap.uiUsage === undefined ? undefined : {
      enabled: snap.uiUsage.enabled,
      onToggle: () => api.setUiUsage(!snap.uiUsage!.enabled).then(hive.receiveUiUsage).catch(error => setErr(String(error))),
    },
  };
  const railProject = projects.some(p => p.slug === selectedProject) ? selectedProject : projects[0]?.slug ?? "";
  // A mute changes the read state; its answer is one, ordered like any other read state.
  const muteChannel = (channelId: string, muted: boolean) => {
    const ticket = hive.readFence.current.ticket();
    api.setChannelMuted(channelId, muted)
      .then(next => { if (!hive.acceptRead(next, ticket)) hive.readRefresh.current?.request(); })
      .catch(error => setErr(String(error)));
  };
  const threadVisible = Boolean(threadId && threadPane && sel.kind === "channel" &&
    threadPane.channel.id === sel.id && threadPane.threadId === threadId);

  return (
    <SupervisionContext.Provider value={supervision}>
    <div className="shell" data-m={screen}>
      {unified ? (
        <TopBar live={live} projectName={projects.find(p => p.slug === railProject)?.name} onSwitcher={() => setSwitcher("all")}
          onAllTasks={() => navigate({ kind: 'tasks', project: null })} allTasksActive={sel.kind === 'tasks' && sel.project === null}
          settings={settings} />
      ) : (
        <ProjectRail snap={snap} selectedProject={sel.kind === 'tasks' && sel.project === null ? '' : railProject} onSelect={selectProject}
          onAllTasks={() => navigate({ kind: 'tasks', project: null })} allTasksActive={sel.kind === 'tasks' && sel.project === null}
          onNewProject={() => projectSheets.setCreatingProject(true)} settings={settings} live={live} />
      )}
      {/* Settings lives at the foot of the rail or in the top bar, never in the sidebar. */}
      <Sidebar snap={snap} sel={sel} go={navigate} live={live} unified={unified} onUnread={openUnread} onMute={muteChannel}
        resizable={!mobile} threadOpen={threadVisible}
        query={search.query} setQuery={search.setQuery} onSearchNow={search.searchNow} onLaunch={openLaunch}
        selectedProject={selectedProject} onSwitcher={() => setSwitcher("all")} onProjectSwitcher={() => setSwitcher("projects")}
        agentWork={snap.agentWork ?? {}} needsYou={snap.needsYou?.count ?? 0}
        inboxBox={inboxBox} projectSheets={projectSheets}
        dms={dms}
        agentActions={{
          onAgent, onOpenPanel: agent => setAgentPanelId(agent.id),
          onAskRemove: name => setAgentPanelId(snap.agents.find(agent => agent.name === name)?.id ?? null),
        }} />

      <main className="desk">
        {wasLive && !live && <div className="conn-banner" role="status">Reconnecting… Live updates are paused.</div>}
        {sel.kind === "needs-you" && !search.searching ? (
          // Needs you belongs to no project: host problems are listed even before the first project exists.
          <NeedsYou revision={snap.needsYou?.revision} current={selectedProject} agents={snap.agents} projects={projects}
            onOpenThread={(channelId, threadId) => navigate({ kind: "channel", id: channelId, thread: threadId ?? undefined })}
            onMessageBrain={item => void messageBrain(item.brain.name, item.task)}
            onResume={resumeAgent} onOpenAgent={agent => setAgentPanelId(agent.id)}
            onOpenTasks={slug => navigate({ kind: "tasks", project: slug })}
            onRules={openRules} onProjectSettings={project => projectSheets.editProject(project)}
            onSupervision={() => navigate({ kind: "supervision", project: null })} />
        ) : sel.kind === "supervision" && !search.searching ? (
          <Supervision onOpenTemplates={setTemplatesProject} onNeedsYou={() => navigate({ kind: "needs-you", project: null })} />
        ) : projects.length === 0 ? (
          <header className="desk-h">
            <div>
              <h1>No projects</h1>
              <p>Create one from the sidebar. The worktree on disk is never deleted.</p>
            </div>
          </header>
        ) : search.searching ? (
          <SearchDesk
            hiveName={projects.find((p) => p.slug === selectedProject)?.name ?? selectedProject}
            q={search.query.trim()}
            hits={search.hits}
            hasMore={search.hitsMore}
            busy={search.hitsBusy}
            onOpen={(hit) => {
              trackUi("action.search.open-result");
              search.setQuery("");
              go({ kind: "channel", id: hit.channelId, thread: hit.threadId ?? undefined });
            }}
            onOlder={search.loadOlderHits}
            onClear={() => search.setQuery("")}
          />
          // A tasks route repairSel is about to move (an old channel tasks link, a channel of another project) shows nothing.
        ) : sel.kind === "tasks" && !settled ? null : sel.kind === "tasks" ? (
          <TaskViews project={sel.project} projects={projects} agents={snap.agents} traffic={snap.agentTraffic ?? {}}
            channel={sel.channel ?? null} channels={channels.filter(c => c.project === sel.project)} archivedChannelIds={snap.archivedChannelIds}
            onChannel={channel => { if (sel.project) navigate({ kind: 'tasks', project: sel.project, ...(channel ? { channel } : {}) }); }}
            tick={taskTick} onProject={slug => navigate(projectTasks(slug))}
            onBack={() => navigate({ kind: 'home', project: sel.project ?? selectedProject })}
            onAll={() => navigate({ kind: 'tasks', project: null })}
            onOpenThread={item => navigate({ kind: 'channel', id: item.task.channelId, thread: item.task.id })}
            onOpenWorker={item => setAgentPanelId(item.worker.id)}
            onMessageBrain={item => void messageTaskBrain(item)} />
        ) : sel.kind === "inbox" ? (
          <Inbox
            key={`${sel.project}:${inboxBox}`}
            onMarkMessage={inbox.markMessage}
            box={inboxBox}
            items={inboxItems}
            unread={snap.mentionCounts[sel.project] ?? 0}
            filter={inbox.filter}
            onFilter={inbox.setFilter}
            loading={inbox.inboxLoading}
            failed={inbox.inboxFailed}
            hasMore={!inboxBusy && inboxPage?.project === sel.project && inboxItems.length > 0 && Boolean(inboxPage.hasMore)}
            channels={channels}
            agents={snap.agents.filter((a) => a.role === "human" || a.project === sel.project)}
            onBox={(box) => go({ kind: "inbox", project: sel.project, box })}
            onOpen={({ message: m }) =>
              // A reply opens its thread; a message that is not one opens the thread it roots, to read and answer in.
              go({ kind: "channel", id: m.channelId, thread: m.threadId ?? m.id })
            }
            onOlder={inbox.loadOlder}
            onMarkSeen={inbox.markAllSeen}
            onNeedsYou={() => navigate({ kind: "needs-you", project: null })}
          />
        ) : sel.kind === "dms" ? (
          <MobileDms snap={snap} project={sel.project} onOpen={id => go({ kind: "channel", id })} onUnread={openUnread} />
        ) : sel.kind === "home" || sel.kind === "needs-you" || sel.kind === "supervision" ? null : (
          <ChannelDesk channelId={sel.id} activeChannel={activeChannel} archived={snap.archivedChannelIds?.includes(sel.id) ?? false} agents={snap.agents} projectAgents={projectAgents}
            agentWork={snap.agentWork ?? {}}
            unreadTarget={unreadTarget}
            channel={channelPane} threadPaneId={threadPane?.threadId} stickBottom={stickBottom}
            threadOpenAnchor={threadOpenAnchor} go={go} channelTick={channelTick} settledTick={settledTick}
            needsYouRevision={snap.needsYou?.revision} reconnectTick={hive.reconnectTick}
            onReopenThread={threadState.refreshThread}
            onInvite={() => channelSheets.setInviteOpen(true)}
            compose={compose} draftInsert={taskDraft?.channelId === sel.id ? taskDraft : null}
            onDraftInserted={token => setTaskDraft(current => current?.token === token ? null : current)}
            setErr={setErr} onMarkUnread={async (channelId, seq) => {
              const ticket = hive.readFence.current.ticket();
              // The rows marked unread are not acknowledged after all; a receipt in flight lands before the mark.
              await hive.channelReads.current?.markUnread({ channelId, threadId: null }, seq);
              const next = await api.markUnread(channelId, seq);
              if (hive.acceptRead(next, ticket)) return next.firstUnreadSeq;
              // An answer older than the read state already shown places no divider either.
              hive.readRefresh.current?.request();
              return undefined;
            }}
            onBack={() => go(channelBack(activeChannel, lastList.current, selectedProject))} onMessagesShown={onMessagesShown} />
        )}
        {err && (
          <div className="err with-actions" role="alert">
            <span>{err}</span>
            <button type="button" onClick={retry}>Retry</button>
            <button type="button" aria-label="Dismiss error" onClick={() => setErr(null)}>Dismiss</button>
          </div>
        )}
      </main>

      {threadVisible && !mobile && <ThreadResizer />}
      {threadVisible && threadId && threadPane && sel.kind === "channel" && (
        <ThreadAside channelId={sel.id} threadId={threadId} threadPane={threadPane} thread={threadState}
          onClose={() => {
            if (sel.kind === "channel") go({ kind: "channel", id: sel.id });
            else setThreadId(null);
          }}
          projectAgents={projectAgents} compose={compose} />
      )}

      {mobileTab(screen) && (
        <MobileTabs active={mobileTab(screen)} onTab={tab => go(tabTarget(tab, selectedProject, inboxBox))}
          badges={{
            dms: projectDms(snap, selectedProject).withYou.reduce((sum, ch) => sum + (snap.unread[ch.id] ?? 0), 0),
            // Needs you sits under Activity on a phone: its count shows there too.
            activity: Math.max(0, (snap.mentionCounts[selectedProject] ?? 0) - unreadWaiting(snap, selectedProject)) + waiting,
          }} />
      )}

      {/* After a restart, the agents that were running (docs/terminal-broker.md#restart-recovery); the apps only. Before
          the other sheets, so an agent's panel opened from it shows above it. */}
      <RestartRecovery projects={projects} agents={snap.agents} agentWork={snap.agentWork ?? {}}
        onOpenAgent={agent => setAgentPanelId(agent.id)} />

      {channelSheets.inviteOpen && activeChannel && (
        <InviteSheet form={channelSheets} channel={activeChannel} agents={snap.agents}
          onInvited={async (channel) => {
            receiveChannel(channel);
            if (sel.kind === "channel") await channelPane.loadChannel(sel.id);
          }}
          setErr={setErr} />
      )}

      {projectSheets.editingProject && (
        <ProjectSettingsSheet form={projectSheets} project={projectSheets.editingProject} agents={snap?.agents ?? []}
          projectId={projects.find((p) => p.slug === projectSheets.editingProject)?.id ?? projectSheets.editingProject}
          name={projects.find((p) => p.slug === projectSheets.editingProject)?.name ?? projectSheets.editingProject}
          revisit={`${templatesProject ?? ""}|${rulesSheet?.projectId ?? ""}`}
          onWorkerTemplates={() => setTemplatesProject(projects.find((p) => p.slug === projectSheets.editingProject)?.id ?? null)}
          onAuthorizationRules={() => {
            const project = projects.find((p) => p.slug === projectSheets.editingProject);
            if (project) openRules(project);
          }}
          refreshSnap={refreshSnap} setErr={setErr} />
      )}

      {/* A deleted project takes its open sheet and unsaved rules with it, even if a new project takes its slug. */}
      {rulesSheet && !rulesGone && (
        <AuthorizationRulesSheet key={`${rulesSheet.projectId}:${rulesSheet.key}`} project={projects.find((p) => p.id === rulesSheet.projectId)!}
          prefill={rulesSheet.prefill} onClose={() => setRulesSheet(null)} />
      )}

      {templatesProject && projects.some((p) => p.id === templatesProject) && (
        <WorkerTemplatesSheet key={templatesProject} project={projects.find((p) => p.id === templatesProject)!}
          onClose={() => setTemplatesProject(null)} />
      )}

      {projectSheets.creatingProject && (
        <CreateProjectSheet form={projectSheets} refreshSnap={refreshSnap} setErr={setErr}
          onCreated={slug => navigate({ kind: "inbox", project: slug })} />
      )}

      {accountsOpen && <AccountsSheet tick={accountsTick} onClose={() => setAccountsOpen(false)} />}

      {launchOpen && (
        <LaunchSheet
          key={resumeAgentId ?? 'new'}
          projects={projects}
          agents={snap.agents}
          defaultProject={launchProject ?? selectedProject}
          resumeAgentId={resumeAgentId ?? undefined}
          resumeHost={resumeAgentId ? resumeHost : undefined}
          onClose={() => { setLaunchOpen(false); setLaunchProject(null); setResumeAgentId(null); setResumeHost(undefined); }}
          onOpenAgent={id => { setLaunchOpen(false); setLaunchProject(null); setResumeAgentId(null); setResumeHost(undefined); setAgentPanelId(id); }}
        />
      )}

      {agentPanelId && <AgentPanel key={agentPanelId} agentId={agentPanelId} agents={snap.agents} projects={projects} tick={taskTick}
        onClose={() => setAgentPanelId(current => current === agentPanelId ? null : current)} onChanged={refreshSnap}
        onMessage={agent => { setAgentPanelId(null); void onAgent(agent); }}
        onResume={(agent, host) => { setAgentPanelId(null); resumeAgent(agent, host); }}
        onOpenTask={item => { setAgentPanelId(null); navigate({ kind: 'tasks', project: item.project }); }}
        onOpenThread={item => { setAgentPanelId(null); navigate({ kind: 'channel', id: item.task.channelId, thread: item.task.id }); }} />}

      {switcher && <QuickSwitcher key={switcher} snap={snap} currentProject={selectedProject} onPick={onSwitch} scope={switcher}
        onNewProject={() => { setSwitcher(null); projectSheets.setCreatingProject(true); }}
        onClose={() => setSwitcher(null)} />}

      {helpOpen && <HelpSheet onClose={() => setHelpOpen(false)} onLaunch={() => openLaunch()} />}

    </div>
    </SupervisionContext.Provider>
  );
}
