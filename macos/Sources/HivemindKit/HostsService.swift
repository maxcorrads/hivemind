import Foundation

// Hivemind Server.app's hosts (docs/remote-hosts.md#hosts): hosts.json, one HostConnection per host for the life of
// the app, the agent listener's port while at least one host exists, and the host catalog the server holds. The
// catalog (id, label, online) goes to the server over the signed launcher channel, as the usage probe's snapshots do;
// the SSH destination and the forwards never leave this app. With no host there is no connection, no agent listener
// and no catalog request: the app behaves as it did before hosts.

/// What is wrong with a host, for Needs you (docs/needs-you.md): it cannot be reached, its runtime failed, or the
/// broker cannot list its sessions; with a fixed explanation and since when it lasts (Unix ms). The message leaves this
/// app (the server, the web UI, a notification), so it is chosen from a fixed list by what went wrong, never ssh's or
/// tmux's own words, which can name the destination, the user or a path: those stay in the Hosts log.
public struct HostProblem: Codable, Equatable, Sendable {
  public enum Kind: String, Codable, Sendable { case unreachable, runtime, listing }
  /// The longest message the server takes, in UTF-16 code units as JavaScript counts them
  /// (src/shared/hosts.ts HOST_LIMITS.problem).
  nonisolated public static let maxMessage = 300

  public let kind: Kind
  public let message: String
  public let since: Int64

  /// The fixed explanation for a problem of `kind` whose raw reason (ssh's last line, the runtime's or tmux's error)
  /// is `reason`: only the category of the reason is kept.
  public static func explanation(_ kind: Kind, reason: String) -> String {
    switch kind {
    case .runtime: return "The Hivemind runtime could not be installed or checked on the host."
    case .listing: return "The host's tmux sessions could not be listed."
    case .unreachable:
      let text = reason.lowercased()
      let categories: [(needles: [String], message: String)] = [
        (["permission denied", "too many authentication failures"], "SSH refused the login: check the key login to the host."),
        (["host key verification failed", "remote host identification has changed"], "The host's SSH key could not be verified."),
        (["could not resolve hostname", "nodename nor servname", "name or service not known"], "The host's name could not be resolved."),
        (["connection refused"], "The host refused the SSH connection."),
        (["timed out", "timeout"], "The SSH connection timed out."),
        (["no route to host", "network is unreachable", "host is down"], "The network cannot reach the host."),
        (["connection closed", "connection reset", "broken pipe"], "The host closed the SSH connection."),
      ]
      return categories.first { $0.needles.contains(where: text.contains) }?.message ?? "The SSH connection to the host failed."
    }
  }

  /// The message is made one line of visible text (control characters become spaces) and cut to `maxMessage`.
  public init(kind: Kind, message: String, since: Int64) {
    self.kind = kind
    self.message = visibleLine(message, max: Self.maxMessage, fallback: kind.rawValue)
    self.since = since
  }
}

/// `text` as one line of visible text the server takes: control characters and lone surrogates become spaces, runs of
/// white space one, and a text longer than `max` UTF-16 code units (as JavaScript counts them) is cut on a whole
/// character, with "…". `fallback` when nothing is left.
func visibleLine(_ text: String, max: Int, fallback: String) -> String {
  let line = String(String.UnicodeScalarView(text.unicodeScalars.map {
    CharacterSet.controlCharacters.contains($0) || $0.properties.generalCategory == .surrogate ? " " : $0 }))
    .split(whereSeparator: \.isWhitespace).joined(separator: " ")
  var result = line.isEmpty ? fallback : line
  if result.utf16.count > max {
    // Whole characters only, so a cut never leaves half of a surrogate pair.
    while result.utf16.count > max - 1 { result.removeLast() }
    result += "…"
  }
  return result
}

/// One host as the server's catalog holds it (`PUT /api/launcher/hosts`, src/shared/hosts.ts).
public struct HostCatalogEntry: Codable, Equatable, Sendable {
  public let id: String
  public let label: String
  /// The master answers and the remote runtime is this app's: the host can take launches.
  public let online: Bool
  /// What is wrong with it now; absent on the wire when nothing is.
  public let problem: HostProblem?

  public init(id: String, label: String, online: Bool, problem: HostProblem? = nil) {
    self.id = id
    self.label = label
    self.online = online
    self.problem = problem
  }

  private enum CodingKeys: String, CodingKey { case id, label, online, problem }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(id, forKey: .id)
    try container.encode(label, forKey: .label)
    try container.encode(online, forKey: .online)
    try container.encodeIfPresent(problem, forKey: .problem)
  }
}

/// One host's line in the Hosts menu, and its detail.
public struct HostStatus: Equatable, Sendable {
  public let title: String
  public let detail: String?

  /// What the menu says of `connection`'s host at `now`.
  @MainActor public init(_ connection: HostConnection, now: Date) {
    let label = connection.host.label
    switch connection.state {
    case .stopped:
      title = "\(label) — off"
      detail = nil
    case .connecting:
      title = "\(label) — connecting…"
      detail = connection.lastError.map { "Last error: \($0)" }
    case .waitingToReconnect(_, let at, let reason):
      title = "\(label) — offline"
      let seconds = max(0, Int(at.timeIntervalSince(now).rounded(.up)))
      detail = "\(reason). Retrying in \(seconds) s."
    case .online:
      switch connection.runtime {
      case .unknown, .checking:
        title = "\(label) — online, checking the runtime…"
        detail = nil
      case .installing:
        title = "\(label) — online, installing the runtime…"
        detail = nil
      case .ready:
        title = "\(label) — online"
        detail = nil
      case .failed(let message):
        title = "\(label) — online, runtime failed"
        detail = message
      }
    }
  }
}

@MainActor
public final class HostsService {
  /// The agent listener's port on this Mac, and the forward's on each host (docs/remote-hosts.md#agent-listener).
  nonisolated public static let defaultAgentPort = ServerPort(7422)!
  nonisolated public static let catalogPath = "/api/launcher/hosts"
  /// The most hosts the catalog takes.
  nonisolated public static let maxHosts = 16

  /// The seams tests replace; `live` is what the app runs with.
  public struct Dependencies {
    public var transport: SSHTransport
    public var launcher: any ProcessLaunching
    public var runner: any SSHRunning
    public var scheduler: any Scheduling
    public var installer: any RemoteRuntimeInstalling
    public var http: any LauncherHTTP
    public var backoff: BackoffPolicy
    public var now: @Sendable () -> Date

    public init(transport: SSHTransport, launcher: any ProcessLaunching, runner: any SSHRunning, scheduler: any Scheduling,
                installer: any RemoteRuntimeInstalling, http: any LauncherHTTP, backoff: BackoffPolicy = HostConnection.backoff,
                now: @escaping @Sendable () -> Date = Date.init) {
      self.transport = transport; self.launcher = launcher; self.runner = runner; self.scheduler = scheduler
      self.installer = installer; self.http = http; self.backoff = backoff; self.now = now
    }

    /// `/usr/bin/ssh` with the app's environment (the server's secrets and HIVEMIND_* left out), the control sockets
    /// under `paths`, and the runtime of `server` as the copy each host gets.
    @MainActor public static func live(paths: HivemindPaths, server: BundledServer?) -> Dependencies {
      let environment = ProcessInfo.processInfo.environment.filter { !ServerLaunchSettings.dropped.contains($0.key) }
      let transport = SSHTransport(environment: environment, controlFolder: SSHTransport.controlFolder(paths: paths))
      let runner = SSHProcessRunner()
      return Dependencies(transport: transport, launcher: FoundationProcessLauncher(), runner: runner,
                          scheduler: MainQueueScheduler(),
                          installer: RemoteRuntimeInstaller(runtime: { RemoteRuntime(server: server) }, transport: transport, runner: runner),
                          http: URLSessionLauncherHTTP())
    }
  }

  public private(set) var hosts: [RemoteHost] = []
  /// Why hosts.json could not be read: no host is connected, and none can be added or removed until it is moved away.
  public private(set) var loadError: String?
  public var onChange: (@MainActor () -> Void)?
  /// The agent port went from nil to a port or back: the server must restart with or without its agent listener.
  public var onAgentPortChange: (@MainActor () -> Void)?

  private let store: RemoteHostStore
  private let server: @MainActor () -> LauncherService.Server?
  private let deps: Dependencies
  private let port: ServerPort
  private let log: (@MainActor (String) -> Void)?
  private var connections: [String: HostConnection] = [:]
  private var running = false
  /// Each host's current problem, with since when it lasts (`refreshProblems`).
  private var problems: [String: HostProblem] = [:]
  /// The broker's last failed list of each host, until one succeeds (BrokerRemoteHosts.listed).
  private var listingFailures: [String: String] = [:]
  /// The server the catalog went to last, and what it holds: nil until a catalog reached it.
  private var postedServer: LauncherService.Server?
  private var postedCatalog: [HostCatalogEntry]?
  private var posting: Task<Void, Never>?
  private var postAgain = false
  /// The wait before a retry, and the server it retries: a new server ends it at once.
  private var retryWait: (server: LauncherService.Server, task: Task<Void, Never>)?

  public init(store: RemoteHostStore, server: @escaping @MainActor () -> LauncherService.Server?, dependencies: Dependencies,
              agentPort: ServerPort = HostsService.defaultAgentPort, log: (@MainActor (String) -> Void)? = nil) {
    self.store = store
    self.server = server
    self.deps = dependencies
    self.port = agentPort
    self.log = log
    do {
      hosts = try store.load()
    } catch {
      loadError = error.message
      log?("[hosts] \(error.message)")
    }
    for host in hosts { connections[host.id] = connection(for: host) }
  }

  // MARK: State

  /// The port the server's agent listener binds: only while at least one host is configured.
  public var agentPort: ServerPort? { hosts.isEmpty ? nil : port }

  public var canAdd: Bool { loadError == nil && hosts.count < Self.maxHosts }

  public func status(of host: RemoteHost) -> HostStatus? {
    connections[host.id].map { HostStatus($0, now: deps.scheduler.now()) }
  }

  public func connection(_ id: String) -> HostConnection? { connections[id] }

  /// The menu's summary line, or nil with no host.
  public var summary: String? {
    guard !hosts.isEmpty else { return nil }
    let online = hosts.filter { connections[$0.id]?.isReady == true }.count
    return hosts.count == 1 ? "Host \(hosts[0].label): \(online == 1 ? "online" : "offline")" : "Hosts: \(online) of \(hosts.count) online"
  }

  /// What the server's catalog should hold, in the order of hosts.json.
  public var catalog: [HostCatalogEntry] {
    hosts.map { HostCatalogEntry(id: $0.id, label: $0.label, online: connections[$0.id]?.isReady == true, problem: problems[$0.id]) }
  }

  /// What is wrong with host `id` now, as its connection, its runtime and the broker's last list say: nil while it
  /// is fine, switched off, or connecting for the first time.
  func currentProblem(_ id: String) -> (kind: HostProblem.Kind, message: String)? {
    guard let connection = connections[id] else { return nil }
    switch connection.state {
    case .stopped: return nil
    case .waitingToReconnect(_, _, let reason): return (.unreachable, reason)
    case .connecting: return connection.lastError.map { (.unreachable, $0) }
    case .online:
      if case .failed(let message) = connection.runtime { return (.runtime, message) }
      guard connection.isReady, let failure = listingFailures[id] else { return nil }
      return (.listing, failure)
    }
  }

  /// Brings `problems` up to date: a problem keeps its `since` while its kind stays the same. Its message is the fixed
  /// explanation of the raw reason (HostProblem.explanation); the reason itself stays in this app.
  private func refreshProblems() {
    var next: [String: HostProblem] = [:]
    for host in hosts {
      guard let (kind, reason) = currentProblem(host.id) else { continue }
      let since = problems[host.id].flatMap { $0.kind == kind ? $0.since : nil } ?? Int64(deps.now().timeIntervalSince1970 * 1000)
      next[host.id] = HostProblem(kind: kind, message: HostProblem.explanation(kind, reason: reason), since: since)
    }
    problems = next
  }

  // MARK: Lifecycle

  /// Connects every host; added hosts connect at once from now on.
  public func start() {
    running = true
    for host in hosts { connections[host.id]?.start() }
  }

  /// Ends every master. `completion` runs once all are gone.
  public func stop(completion: (@MainActor () -> Void)? = nil) {
    running = false
    posting?.cancel()
    let all = Array(connections.values)
    var left = all.count
    guard left > 0 else { completion?(); return }
    for connection in all {
      connection.stop {
        left -= 1
        if left == 0 { completion?() }
      }
    }
  }

  /// The supervisor's state changed: a new server holds no catalog yet, so it gets the current one.
  public func serverChanged() {
    if let retryWait, retryWait.server != server() { retryWait.task.cancel() }
    schedulePost()
  }

  // MARK: Changes

  /// Saves `host` and connects it. The first host turns the agent listener on.
  public func add(_ host: RemoteHost) throws(BrokerFiles.Failure) {
    if let loadError { throw .init(loadError) }
    try host.validate()
    guard hosts.count < Self.maxHosts else { throw .init("Hivemind takes at most \(Self.maxHosts) hosts") }
    guard !hosts.contains(where: { $0.id == host.id }) else { throw .init("This host is already configured") }
    let wasEmpty = hosts.isEmpty
    try store.save(hosts + [host])
    hosts.append(host)
    log?("[hosts] added \(host.label)")
    let connection = connection(for: host)
    connections[host.id] = connection
    if running { connection.start() }
    if wasEmpty { onAgentPortChange?() }
    changed()
  }

  /// Forgets the host and ends its master. Agents running there keep running in its tmux, and its runtime stays. The
  /// last host turns the agent listener off.
  public func remove(_ id: String) throws(BrokerFiles.Failure) {
    if let loadError { throw .init(loadError) }
    guard let host = hosts.first(where: { $0.id == id }) else { return }
    let remaining = hosts.filter { $0.id != id }
    try store.save(remaining)
    hosts = remaining
    log?("[hosts] removed \(host.label)")
    connections.removeValue(forKey: id)?.stop()
    listingFailures[id] = nil
    if hosts.isEmpty { onAgentPortChange?() }
    changed()
  }

  /// Reconnect in the menu: a new master now, the backoff reset.
  public func reconnect(_ id: String) {
    guard running else { return }
    connections[id]?.reconnect()
  }

  // MARK: Catalog

  /// Sends the catalog when the server's differs: none when there is no host and the server never got one, as before
  /// hosts. Exposed for fake HTTP tests; a live run uses the same path.
  public func postCatalogOnce() async throws {
    guard let current = server() else { return }
    if postedServer != current {
      postedServer = current
      postedCatalog = nil
    }
    let catalog = self.catalog
    guard catalog != postedCatalog, !(catalog.isEmpty && postedCatalog == nil) else { return }
    guard await deps.http.verifies(current), server() == current else { throw BrokerFiles.Failure("hosts server verification failed") }
    struct Body: Encodable { let hosts: [HostCatalogEntry] }
    let body = try JSONEncoder().encode(Body(hosts: catalog))
    let (status, _) = try await deps.http.signed(current, method: "PUT", path: Self.catalogPath, body: body, timeout: 5, now: deps.now())
    guard status == 200 else { throw BrokerFiles.Failure("hosts catalog HTTP \(status)") }
    if postedServer == current { postedCatalog = catalog }
  }

  /// Waits for the catalog post and every connection's steps in flight. For tests.
  public func settle() async {
    repeat {
      for connection in connections.values { await connection.settle() }
      await posting?.value
    } while posting != nil || connections.values.contains { $0.hasPendingWork }
  }

  /// One post at a time; a change while one is out sends again after it. A failed post is retried after 2 s,
  /// doubling to a minute, while the server stays the same; a new server ends the retries and gets the catalog at
  /// once, also when it comes up while a post to the old one is still out. A stop ends them too.
  private func schedulePost() {
    guard posting == nil else { postAgain = true; return }
    posting = Task { [weak self] in
      var delay: Duration = .seconds(2)
      while !Task.isCancelled {
        guard let self else { return }
        self.postAgain = false
        guard let current = self.server() else { break }
        do {
          try await self.postCatalogOnce()
          if !self.postAgain { break }
        } catch {
          if self.server() != current {
            guard self.server() != nil else { break }
            delay = .seconds(2)
            continue
          }
          self.log?("[hosts] the catalog did not reach the server (\(error.localizedDescription)); retrying")
          await self.waitToRetry(delay, server: current)
          delay = self.server() == current ? min(delay * 2, .seconds(60)) : .seconds(2)
        }
      }
      self?.posting = nil
    }
  }

  /// Sleeps `delay` before a retry to `server`, cut short by a new server (serverChanged) or a stop.
  private func waitToRetry(_ delay: Duration, server: LauncherService.Server) async {
    let wait = Task<Void, Never> { try? await Task.sleep(for: delay) }
    retryWait = (server, wait)
    await withTaskCancellationHandler { await wait.value } onCancel: { wait.cancel() }
    retryWait = nil
  }

  private func connection(for host: RemoteHost) -> HostConnection {
    let connection = HostConnection(host: host, transport: deps.transport, launcher: deps.launcher, runner: deps.runner,
                                    scheduler: deps.scheduler, installer: deps.installer, agentPort: port, backoff: deps.backoff)
    connection.onChange = { [weak self] in self?.changed() }
    connection.onLog = { [weak self] in self?.log?($0) }
    return connection
  }

  private func changed() {
    refreshProblems()
    schedulePost()
    onChange?()
  }
}

// The broker's hosts (docs/remote-hosts.md#launch): each one ready while its master answers and its runtime is this
// app's, and every script run over that master as a new channel, its stdin from the broker.
extension HostsService: BrokerRemoteHosts {
  public var brokerHosts: [BrokerRemoteHost] {
    hosts.map { host in
      BrokerRemoteHost(id: host.id, label: host.label, ready: connections[host.id]?.isReady == true,
                       runtimeFolder: deps.installer.runtimeFolder)
    }
  }

  public func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    guard let host = hosts.first(where: { $0.id == id }) else {
      return SSHResult(status: SSHResult.launchFailed, stderr: "This host is not configured")
    }
    return await deps.runner.run(deps.transport.commandSpec(host, command: RemoteRuntime.remote(script)), stdin: stdin, timeout: timeout)
  }

  public func terminalSpec(onHost id: String, command: String) -> LaunchSpec? {
    hosts.first { $0.id == id }.map { deps.transport.terminalSpec($0, command: command) }
  }

  public func stream(onHost id: String, script: String, stdin: Data, timeout: TimeInterval,
                     line: @escaping @MainActor (String) -> Void) async -> SSHResult {
    guard let host = hosts.first(where: { $0.id == id }) else {
      return SSHResult(status: SSHResult.launchFailed, stderr: "This host is not configured")
    }
    return await deps.runner.stream(deps.transport.commandSpec(host, command: RemoteRuntime.remote(script)), stdin: stdin,
                                    timeout: timeout, line: line)
  }

  /// Needs you's Retry (through the broker, BrokerRemote.retryHost) of host `id` that is not ready: reconnects it only
  /// when it cannot be reached or its runtime failed, so a host still connecting, or fine, is left alone.
  public func retryConnection(host id: String) {
    guard running, let kind = currentProblem(id)?.kind, kind != .listing else { return }
    connections[id]?.reconnect()
  }

  public func listed(host id: String, failure: String?) {
    guard let host = hosts.first(where: { $0.id == id }), listingFailures[id] != failure else { return }
    listingFailures[id] = failure
    if let failure { log?("[hosts] \(host.label): \(failure)") }
    changed()
  }

  public func run(onHost id: String, script: String, input: LaunchSpec, timeout: TimeInterval) async -> SSHResult {
    guard let host = hosts.first(where: { $0.id == id }) else {
      return SSHResult(status: SSHResult.launchFailed, stderr: "This host is not configured")
    }
    return await deps.runner.run(deps.transport.commandSpec(host, command: RemoteRuntime.remote(script)), input: input, timeout: timeout)
  }
}
