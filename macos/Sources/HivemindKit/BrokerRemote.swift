import Foundation

// The broker's remote hosts (docs/remote-hosts.md#launch): what it does on a host, over the host's master connection,
// that it does here with tmux and the file system. The steps and their order are the local launch's
// (BrokerConnection.launchNow); RemoteHostScripts builds what runs on the host. With no host (`deps.remoteHosts` nil)
// none of this runs.

/// A host's last probe and sessions.
struct RemoteListing {
  var probe: RemoteHostProbe?
  var sessions: [BrokerSession]
  var listedAt: Date
  /// The id of the newest list (listInBackground) that succeeded: `sessions` are as it found them.
  var verifiedBy = 0
}

/// What one launch on a host came to.
struct RemoteLaunchOutcome {
  var started = false
  var created = false
  var failure: BrokerLaunchFailure?
}

/// A host's list running now; `id` tells it from a later one.
struct RemoteProbeTask {
  let id: Int
  let task: Task<Void, Never>
}

/// How current the hosts' sessions must be. A host is due a list once its last one, or its last failed one, is
/// `BrokerLimits.remoteSessionsPollInterval` old; one is listed at most once at a time, and hosts are listed side by side.
enum RemoteListingNeed {
  /// The last lists, at once; hosts due a list are listed in the background, which publishes what changed (the poll).
  case cached
  /// The same, after a first list of each host never asked yet (a launch on this Mac picks its names from these).
  case asked
  /// No list older than the interval (a client's `sessions.list`, the launcher's among them).
  case due
  /// Every ready host listed now (a launch on a host, a kill of a session no list has).
  case fresh
}

extension TerminalBroker {
  // MARK: Sessions

  /// The sessions of every ready host, as current as `need` asks. A host whose list fails keeps its last one.
  func remoteSessions(_ need: RemoteListingNeed) async -> [BrokerSession] {
    guard let remoteHosts = deps.remoteHosts else { return [] }
    let now = deps.scheduler.now()
    var waits: [Task<Void, Never>] = []
    // The record forgets removed hosts, and a host that is not ready lists as a first one when it is back.
    recordConfiguredHosts(remoteHosts.brokerHosts)
    for host in remoteHosts.brokerHosts where !host.ready { recordUnreachable(host.id) }
    for host in remoteHosts.brokerHosts where host.ready {
      let listing = remoteListings[host.id]
      let due = listing.map { now.timeIntervalSince($0.listedAt) >= BrokerLimits.remoteSessionsPollInterval } ?? true
      if need == .fresh {
        waits.append(listInBackground(host, again: true))
      } else if (need == .due && due) || (need == .asked && listing == nil) {
        waits.append(listInBackground(host, again: false))
      } else if due {
        listInBackground(host, again: false)
      }
    }
    for wait in waits { await wait.value }
    return remoteHosts.brokerHosts.filter(\.ready).flatMap { remoteListings[$0.id]?.sessions ?? [] }
  }

  /// Lists `host` in a task of its own and, when its sessions changed, publishes them. The list running now is joined,
  /// or with `again` waited for and followed by a new one, which sees what happened since it began.
  @discardableResult
  func listInBackground(_ host: BrokerRemoteHost, again: Bool) -> Task<Void, Never> {
    let running = remoteProbes[host.id]
    if let running, !again { return running.task }
    nextRemoteProbe += 1
    let id = nextRemoteProbe
    let task = track { [weak self] in
      await running?.task.value
      guard let self else { return }
      let before = self.remoteListings[host.id]?.sessions
      if case .success? = await self.probe(host)?.sessions { self.remoteListings[host.id]?.verifiedBy = id }
      if self.remoteProbes[host.id]?.id == id { self.remoteProbes[host.id] = nil }
      if self.remoteListings[host.id]?.sessions != before { self.refreshSoon() }
    }
    remoteProbes[host.id] = RemoteProbeTask(id: id, task: task)
    return task
  }

  /// The last sessions of hosts that are not ready now: not listed, but their names stay taken.
  var offlineRemoteSessions: [BrokerSession] {
    guard let remoteHosts = deps.remoteHosts else { return [] }
    return remoteHosts.brokerHosts.filter { !$0.ready }.flatMap { remoteListings[$0.id]?.sessions ?? [] }
  }

  /// Lists `host` now: its home, its tmux and its sessions. Nil when the host could not be asked.
  @discardableResult
  func probe(_ host: BrokerRemoteHost) async -> RemoteHostProbe? {
    guard let remoteHosts = deps.remoteHosts, let folder = host.runtimeFolder else { return nil }
    let scripts = RemoteHostScripts(runtimeFolder: folder, tmux: deps.remoteTmux)
    let result = await remoteHosts.run(onHost: host.id, script: scripts.probe, stdin: Data(), timeout: RemoteHostScripts.stepTimeout)
    guard result.succeeded, let probe = RemoteHostScripts.parseProbe(result.stdout, host: host.id) else {
      let reason = result.reason ?? "status \(result.status)"
      deps.log("[broker] \(host.label): list failed: \(reason)")
      recordUnreachable(host.id)
      remoteHosts.listed(host: host.id, failure: "cannot list the sessions: \(reason)")
      // Asked again once the interval has passed, not on every poll; its last sessions stay.
      remoteListings[host.id, default: RemoteListing(probe: nil, sessions: [], listedAt: .distantPast)].listedAt = deps.scheduler.now()
      return nil
    }
    var listing = remoteListings[host.id] ?? RemoteListing(probe: nil, sessions: [], listedAt: .distantPast)
    listing.probe = probe
    listing.listedAt = deps.scheduler.now()
    switch probe.sessions {
    case .success(let sessions):
      listing.sessions = sessions
      recordListed(sessions, host: host.id)
      remoteHosts.listed(host: host.id, failure: nil)
    case .failure(let error):
      deps.log("[broker] \(host.label): list-sessions failed: \(error.message)")
      recordUnreachable(host.id)
      remoteHosts.listed(host: host.id, failure: "list-sessions failed: \(error.message)")
    }
    remoteListings[host.id] = listing
    return probe
  }

  /// Needs you's Retry for host `id` (docs/needs-you.md): a ready host, whose only problem can be a failed list, is
  /// listed again now over the connection it has; any other is reconnected by HostsService, and only when it has a
  /// problem. False when no such host is configured.
  func retryHost(_ id: String) -> Bool {
    guard let remoteHosts = deps.remoteHosts, let host = remoteHosts.brokerHosts.first(where: { $0.id == id }) else { return false }
    if host.ready {
      listInBackground(host, again: true)
    } else {
      remoteHosts.retryConnection(host: id)
    }
    return true
  }

  /// The host `session` was last listed on, from the last lists only.
  func knownRemoteHost(of session: SessionName) -> BrokerRemoteHost? {
    guard let remoteHosts = deps.remoteHosts else { return nil }
    return remoteHosts.brokerHosts.first { host in remoteListings[host.id]?.sessions.contains { $0.name == session } == true }
  }

  /// The ready host `session` runs on, listing the hosts again when the last lists do not have it; nil for this Mac's.
  func remoteHost(of session: SessionName) async -> BrokerRemoteHost? {
    guard deps.remoteHosts != nil else { return nil }
    if let host = knownRemoteHost(of: session) { return host }
    _ = await remoteSessions(.fresh)
    return knownRemoteHost(of: session)
  }

  /// tmux kill-session on `host`, as its result; nil when the host could not be asked.
  func killOnHost(_ session: SessionName, host: BrokerRemoteHost) async -> TmuxResult? {
    guard let remoteHosts = deps.remoteHosts, host.ready, let folder = host.runtimeFolder else { return nil }
    let scripts = RemoteHostScripts(runtimeFolder: folder, tmux: deps.remoteTmux)
    var found = remoteListings[host.id]?.probe
    if found?.tmux == nil { found = await probe(host) }
    guard let probe = found, let tmux = scripts.tmuxCommand(probe) else { return nil }
    let result = await remoteHosts.run(onHost: host.id, script: RemoteHostScripts.kill(session, tmux: tmux), stdin: Data(),
                                       timeout: RemoteHostScripts.stepTimeout)
    remoteListings[host.id]?.listedAt = .distantPast
    guard result.succeeded, let killed = RemoteHostScripts.parseStatus(result.stdout) else { return nil }
    if killed.succeeded {
      deps.log("[broker] \(host.label): killed \(session)")
      remoteListings[host.id]?.sessions.removeAll { $0.name == session }
    }
    return killed
  }

  /// The tmux `host`'s scripts run: its last probe's, probing it when none is known; nil when it cannot tell.
  func tmuxOnHost(_ host: BrokerRemoteHost) async -> TmuxCommand? {
    guard host.ready, let folder = host.runtimeFolder else { return nil }
    let scripts = RemoteHostScripts(runtimeFolder: folder, tmux: deps.remoteTmux)
    var found = remoteListings[host.id]?.probe
    if found?.tmux == nil { found = await probe(host) }
    return found.flatMap(scripts.tmuxCommand)
  }

  /// One tmux call on `host` (`arguments` from a TmuxCommand of tmuxOnHost): its status, with what it printed as stdout
  /// when it succeeded and as stderr when it failed; nil when the host could not be asked, so nothing is known of what
  /// the call did.
  func runOnHost(_ host: BrokerRemoteHost, _ arguments: [String], tmux: TmuxCommand) async -> TmuxResult? {
    guard let remoteHosts = deps.remoteHosts, host.ready else { return nil }
    let result = await remoteHosts.run(onHost: host.id, script: RemoteHostScripts.tmux(arguments, tmux: tmux), stdin: Data(),
                                       timeout: RemoteHostScripts.stepTimeout)
    guard result.succeeded, let ran = RemoteHostScripts.parseStatus(result.stdout) else { return nil }
    return ran.succeeded ? TmuxResult(status: 0, stdout: ran.stderr) : ran
  }

  /// `host`'s sessions as a list made now, after any list already running, succeeded; nil when it failed (the host
  /// could not be asked, or its tmux could not list). Needs you's exact actions (Stop, Resume, Wake up) act on such a
  /// list only, never on the last one a failed list leaves in place.
  func freshSessions(on host: BrokerRemoteHost) async -> [BrokerSession]? {
    let task = listInBackground(host, again: true)
    guard let id = remoteProbes[host.id]?.id else { return nil }
    await task.value
    guard let listing = remoteListings[host.id], listing.verifiedBy >= id else { return nil }
    return listing.sessions
  }

  // MARK: Terminals

  /// What runs a terminal attached to `session` on `host` (docs/remote-hosts.md#sessions-and-terminals): `ssh -tt` over
  /// the host's master to its tmux attach-session, once the host said the session is there, as `tmux has-session` does
  /// here first. A failure is the error the client gets.
  func terminalOnHost(_ session: SessionName, host: BrokerRemoteHost) async -> Result<LaunchSpec, BrokerProtocolError> {
    guard let remoteHosts = deps.remoteHosts, host.ready, let folder = host.runtimeFolder else {
      return .failure(BrokerProtocolError(.internal, "\(session) runs on \(host.label), which is offline; it keeps running there"))
    }
    let unreachable = BrokerProtocolError(.internal, "cannot reach \(host.label) to attach to \(session)")
    let scripts = RemoteHostScripts(runtimeFolder: folder, tmux: deps.remoteTmux)
    var found = remoteListings[host.id]?.probe
    if found?.tmux == nil { found = await probe(host) }
    guard let probe = found else { return .failure(unreachable) }
    guard let tmux = scripts.tmuxCommand(probe) else {
      return .failure(BrokerProtocolError(.tmuxMissing, "\(host.label) has no tmux. \(TmuxLocator.installHint) there"))
    }
    let result = await remoteHosts.run(onHost: host.id, script: RemoteHostScripts.hasSession(session, tmux: tmux), stdin: Data(),
                                       timeout: RemoteHostScripts.stepTimeout)
    guard result.succeeded, let check = RemoteHostScripts.parseStatus(result.stdout) else { return .failure(unreachable) }
    guard check.succeeded else {
      guard BrokerConnection.noSuchSession(check) else { return .failure(BrokerProtocolError(.tmuxFailed, check.firstErrorLine)) }
      // Gone since the last list: the next one is due now.
      remoteListings[host.id]?.sessions.removeAll { $0.name == session }
      remoteListings[host.id]?.listedAt = .distantPast
      return .failure(BrokerProtocolError(.noSuchSession, "no session \(session)"))
    }
    let command = RemoteRuntime.remote(RemoteHostScripts.attach(session, tmux: tmux))
    guard let spec = remoteHosts.terminalSpec(onHost: host.id, command: command) else { return .failure(unreachable) }
    return .success(spec)
  }

  // MARK: Launch

  /// Starts `launch` as `name` on host `id`: the local launch's checks, in its order, on the host's facts, then one
  /// start there. The session name was chosen against every host's sessions (BrokerConnection.launchNow).
  func launchOnHost(_ id: String, _ launch: BrokerLaunch, name: SessionName, index: Int) async -> RemoteLaunchOutcome {
    func failed(_ code: BrokerErrorCode, _ field: String, _ message: String) -> RemoteLaunchOutcome {
      RemoteLaunchOutcome(failure: BrokerLaunchFailure(index: index, code: code, message: "launches[\(index)].\(field): \(message)"))
    }
    guard let remoteHosts = deps.remoteHosts, let host = remoteHosts.brokerHosts.first(where: { $0.id == id }) else {
      return failed(.internal, "host", "no such host")
    }
    guard host.ready, let folder = host.runtimeFolder else { return failed(.internal, "host", "\(host.label) is offline") }
    // A folder a clone is filling there is not launched in until the clone is done.
    if cloning.contains(Self.cloneKey(host: host.id, cwd: launch.cwd)) {
      return failed(.internal, "cwd", "`\(launch.cwd)` is being cloned on \(host.label); launch again once the clone is done")
    }
    let scripts = RemoteHostScripts(runtimeFolder: folder, tmux: deps.remoteTmux)
    var listed = remoteListings[host.id]?.probe
    if listed == nil { listed = await self.probe(host) }
    guard let probe = listed else { return failed(.internal, "host", "cannot reach \(host.label)") }
    guard let tmux = scripts.tmuxCommand(probe) else {
      return failed(.tmuxMissing, "host", "\(host.label) has no tmux. \(TmuxLocator.installHint) there")
    }
    let home = probe.home

    // The facts every check below reads. A missing project folder is not cloned here: Human confirms a clone first.
    var request = RemoteFactsRequest(cwd: launch.cwd)
    let thread = launch.account != nil ? CodexThreadLock.resumedThread(in: launch.command, account: launch.account) : nil
    if let thread {
      request.codexLock = .init(directory: CodexThreadLock(home: CodexThreadLock.sharedHome(for: launch.account, home: home)).directory,
                                thread: thread)
    }
    if let account = launch.account { noteClaudeAccount(account) }
    let resume = launch.account != nil ? ClaudeLiveSessions.resumed(in: launch.command, account: launch.account) : nil
    let directories = resume != nil ? ClaudeLiveSessions.directories(for: launch.account, known: claudeAccounts, home: home) : []
    if resume != nil { request.claude = .init(directories: directories.map(\.path)) }
    if launch.account?.driver == .claude { request.projectSettings = BrokerConnection.projectSettingsFiles(cwd: launch.cwd) }
    if let account = launch.account, !account.shadowPath.isEmpty {
      request.shadow = .init(home: expandingHome(account.homePath.isEmpty ? account.driver.defaultHome : account.homePath, home: home),
                             shadow: expandingHome(account.shadowPath, home: home), driver: account.driver.rawValue)
    }
    // The account's login there, for the same-account check below (docs/remote-hosts.md#accounts).
    if let account = launch.account { request.login = .init(AccountLogin(account, home: home), driver: account.driver) }
    let preparing = await remoteHosts.run(onHost: host.id, script: RemoteHostScripts.prepare(cwd: launch.cwd),
                                          stdin: RemoteHostScripts.prepareInput(request: request),
                                          timeout: RemoteHostScripts.stepTimeout)
    guard preparing.succeeded else {
      return failed(.internal, "host", "\(host.label): \(preparing.reason ?? "ssh exited with status \(preparing.status)")")
    }
    let facts: RemoteFacts
    switch RemoteHostScripts.parsePrepare(preparing.stdout) {
    case .failed(let reason): return failed(.internal, "host", "\(host.label): \(reason)")
    case .facts(let read): facts = read
    }
    // Nothing at the project's path there: a clone from this Mac's origin can fill it, once Human confirms it with
    // its size (docs/remote-hosts.md#launch). Nothing else runs for this launch until then.
    if facts.cwd.exists == false {
      guard let origin = await deps.originURL(launch.cwd), RemoteHostScripts.cloneOrigin(origin) != nil else {
        return failed(.cwdMissing, "cwd", "not a folder on \(host.label), and this Mac's copy has no origin to clone it from")
      }
      let bytes = await deps.repositorySize(launch.cwd)
      return RemoteLaunchOutcome(failure: BrokerLaunchFailure(
        index: index, code: .cloneRequired,
        message: "launches[\(index)].cwd: `\(launch.cwd)` is missing on \(host.label); clone the project there first",
        clone: BrokerCloneOffer(host: host.id, cwd: launch.cwd, bytes: bytes)))
    }

    // The one-writer checks run on the host that has the conversation (docs/accounts.md, "Live sessions").
    if let thread {
      switch facts.codexLock {
      case "open":
        return failed(.internal, "command",
                      "Codex thread `\(thread)` is already open in another process on \(host.label). Close it there, or start a new session.")
      case let state? where state.hasPrefix("error:"): return failed(.internal, "command", String(state.dropFirst(6)))
      default: break
      }
    }
    if let resume {
      if let error = facts.claude?.error { return failed(.internal, "command", error) }
      if let holder = ClaudeLiveSessions.holder(of: resume, cwd: facts.cwd.real ?? launch.cwd, in: directories,
                                                records: facts.claude?.records ?? []) {
        return failed(.internal, "command",
                      "Claude session `\(holder.sessionID)` is already open in another process on \(host.label) (account `\(holder.label)`).")
      }
    }

    // The account: the same variables and unset names as here, its paths expanded with the host's home.
    var accountVariables: [(name: String, value: String)] = []
    var fileEnvironment = launch.environment
    var unsetNames: [String] = []
    let tap = launch.account?.driver == .claude && deps.claudeTap != nil
      ? ClaudeStatusTap(folder: URL(fileURLWithPath: "\(home)/\(RemoteHostScripts.supportFolder)/accounts", isDirectory: true)) : nil
    if let account = launch.account {
      if let message = account.environmentConflict(in: launch.environment, secretNames: []) {
        return failed(.badMessage, "account", message)
      }
      if let message = BrokerConnection.projectOverride(of: account, settings: facts.projectSettings ?? []) {
        return failed(.badMessage, "account", message)
      }
      accountVariables = account.environment(home: home)
      unsetNames = account.controlledNames.filter { controlled in !accountVariables.contains { $0.name == controlled } }
      if !accountVariables.isEmpty {
        var values = launch.environment?.dictionary ?? [:]
        for variable in accountVariables { values[variable.name] = variable.value }
        do { fileEnvironment = try LaunchEnvironment(values) } catch { return failed(.badMessage, "account", error.message) }
      }
    }
    let environmentFile = launch.handsVariables || !accountVariables.isEmpty || tap != nil
      ? LaunchEnvironmentFile(path: "\(home)/\(RemoteHostScripts.supportFolder)/launch-secrets/\(UUID().uuidString).env") : nil
    let arguments = tmux.newSession(TmuxNewSession(name: name, launch: launch, environmentFile: environmentFile, unsetNames: unsetNames))
    let bytes = TmuxCommand.commandLineBytes(arguments)
    guard bytes <= TmuxCommand.maxCommandLineBytes else {
      return RemoteLaunchOutcome(failure: BrokerLaunchFailure(index: index, code: .badMessage,
                                                              message: BrokerConnection.tooLongForTmux(index: index, bytes: bytes)))
    }
    guard facts.cwd.directory else { return failed(.cwdMissing, "cwd", "not a folder on \(host.label)") }
    // The template's secrets come from this Mac's vault, never from the client.
    var templateSecrets: [String: String] = [:]
    if let template = launch.template, let vault = deps.templateSecrets {
      do { templateSecrets = try vault.values(for: template) } catch {
        deps.log("[broker] \(name): cannot read template \(template)'s secrets: \(error.message)")
        return failed(.internal, "template", error.message)
      }
      if !templateSecrets.isEmpty { deps.log("[broker] \(name): template secrets \(templateSecrets.keys.sorted())") }
    }
    var actions: [SnapshotShadowFiles.Action] = []
    var tapFiles: [RemoteHostScripts.PrivateFile] = []
    var codexConfig: (path: String, block: String)?
    if let account = launch.account {
      if let message = account.environmentConflict(in: nil, secretNames: templateSecrets.keys.sorted()) {
        return failed(.badMessage, "account", message)
      }
      // The shadow is checked and linked by the same steps as here, on the host's files; its writes are made there.
      let files = SnapshotShadowFiles(facts.shadow ?? ShadowFacts(paths: [:]))
      do { try deps.shadowHomes.prepare(account, home: home, files: files) } catch {
        return failed(.internal, "account", error.localizedDescription)
      }
      actions = files.actions
      // Logged in there to the same provider account as here, before anything is written there.
      if let problem = await sameAccountProblem(account, on: host, login: facts.login, home: home, fresh: false) {
        return failed(.internal, "account", problem)
      }
      if account.driver == .codex {
        codexConfig = (expandingHome(Self.homeDirectory(of: account), home: home) + "/config.toml",
                       RemoteAccountScripts.codexMcpBlock(runtimeFolder: folder))
      }
      if let tap, let settings = tap.settings(for: account, home: home), let folder = tap.accountFolder(account.id) {
        let file = folder.appendingPathComponent("settings.json").path
        tapFiles = [.init(path: tap.script.path, contents: ClaudeStatusTap.scriptText),
                    .init(path: file, contents: String(decoding: settings, as: UTF8.self))]
        var values = fileEnvironment?.dictionary ?? [:]
        values[ClaudeStatusTap.variable] = file
        do { fileEnvironment = try LaunchEnvironment(values, field: "account", brokerNames: [ClaudeStatusTap.variable]) } catch {
          tapFiles = []
          deps.log("[broker] \(name): no Claude status-line tap on \(host.label): \(error.message)")
        }
      }
    }
    let contents = environmentFile == nil ? []
      : LaunchSecretStore.contents(environment: fileEnvironment, templateSecrets: templateSecrets)
    let starting = await remoteHosts.run(
      onHost: host.id,
      script: RemoteHostScripts.start(actions: actions, tapFiles: tapFiles, file: environmentFile, tmux: tmux, arguments: arguments, name: name,
                                      codexConfig: codexConfig),
      stdin: Data(contents), timeout: RemoteHostScripts.stepTimeout)
    remoteListings[host.id]?.listedAt = .distantPast
    guard starting.succeeded, let started = RemoteHostScripts.parseStart(starting.stdout) else {
      return failed(.internal, "host", "\(host.label): \(starting.reason ?? "the launch did not answer")")
    }
    if let error = started.error { return failed(.internal, launch.account != nil && !actions.isEmpty ? "account" : "host", error) }
    if started.tap == false { deps.log("[broker] \(name): no Claude status-line tap on \(host.label): its files could not be written") }
    if started.mcpFailed { deps.log("[broker] \(name): the Codex home on \(host.label) kept its MCP block: config.toml could not be written") }
    guard started.started else {
      let message = started.said ?? "tmux exited with status \(started.status)"
      return RemoteLaunchOutcome(failure: BrokerLaunchFailure(index: index, code: .tmuxFailed, message: message))
    }
    if started.status != 0 { deps.log("[broker] \(name) on \(host.label): \(started.said ?? "status \(started.status)")") }
    deps.log("[broker] \(name): started on \(host.label)")
    // In the host's last list until its next one, so a launch on this Mac meanwhile does not take the name. Its creation
    // time is this Mac's estimate, so it is provisional: nothing acts on its exact identity until a list has it.
    if remoteListings[host.id]?.sessions.contains(where: { $0.name == name }) == false {
      remoteListings[host.id]?.sessions.append(BrokerSession(
        name: name, project: launch.project, agent: launch.agent, alive: true, attached: 0,
        createdAt: Int64(deps.scheduler.now().timeIntervalSince1970 * 1000), host: host.id, provisional: true))
    }
    return RemoteLaunchOutcome(started: true, created: !started.duplicate)
  }

  // MARK: Clone

  /// What `cloning` holds for a clone of `cwd` on host `host`.
  static func cloneKey(host: String, cwd: String) -> String { host + "\u{0}" + cwd }

  /// Clones the project folder `cwd` on host `id` from this Mac's origin, after Human confirmed it
  /// (docs/remote-hosts.md#launch). Each line of git's progress goes to `progress` as it comes. Cancelling the task
  /// closes the script's stdin, and ends ssh if the host does not answer: the host then stops the clone's process
  /// group and removes what it cloned (`RemoteHostScripts.clone`). One clone at a time per folder.
  func cloneOnHost(_ id: String, cwd: String, progress: @escaping @MainActor (String) -> Void) async -> Result<Void, BrokerProtocolError> {
    guard let remoteHosts = deps.remoteHosts, let host = remoteHosts.brokerHosts.first(where: { $0.id == id }) else {
      return .failure(BrokerProtocolError(.internal, "That host is not configured in Hivemind Server"))
    }
    guard host.ready else { return .failure(BrokerProtocolError(.internal, "\(host.label) is offline")) }
    let key = Self.cloneKey(host: id, cwd: cwd)
    // Taken before anything waits, so a second request for the same folder never gets past here meanwhile.
    guard cloning.insert(key).inserted else {
      return .failure(BrokerProtocolError(.internal, "`\(cwd)` is already being cloned on \(host.label)"))
    }
    defer { cloning.remove(key) }
    guard let raw = await deps.originURL(cwd), let origin = RemoteHostScripts.cloneOrigin(raw) else {
      return .failure(BrokerProtocolError(.cwdMissing, "this Mac's copy of `\(cwd)` has no origin to clone it from"))
    }
    // Credentials in this Mac's origin stay here: the host clones with its own (docs/remote-hosts.md#launch).
    let stripped = origin != raw.trimmingCharacters(in: .whitespaces)
    deps.log("[broker] \(host.label): cloning \(cwd)\(stripped ? " (the origin's credentials stay on this Mac)" : "")")
    // The origin goes on stdin, never into the script.
    let ran = await remoteHosts.stream(onHost: id, script: RemoteHostScripts.clone(cwd: cwd, git: deps.remoteGit),
                                       stdin: Data((origin + "\n").utf8), timeout: RemoteHostScripts.cloneTimeout) { line in
      if let text = RemoteHostScripts.cloneProgress(line) { progress(text) }
    }
    remoteListings[id]?.listedAt = .distantPast
    switch RemoteHostScripts.parseClone(ran.stdout) {
    case .cloned?, .exists?:
      deps.log("[broker] \(host.label): cloned \(cwd)")
      return .success(())
    case .cancelled?:
      deps.log("[broker] \(host.label): clone of \(cwd) cancelled")
      return .failure(BrokerProtocolError(.internal, "The clone was cancelled; \(host.label) removed what it had cloned"))
    case .failed(let reason)?:
      deps.log("[broker] \(host.label): clone of \(cwd) failed")
      return .failure(BrokerProtocolError(.internal, "cannot clone the project into `\(cwd)` on \(host.label): \(reason)"))
    case nil:
      if Task.isCancelled { return .failure(BrokerProtocolError(.internal, "The clone was cancelled")) }
      return .failure(BrokerProtocolError(.internal, "\(host.label): \(RemoteHostScripts.redactingCredentials(ran.reason ?? "the clone did not answer"))"))
    }
  }
}
