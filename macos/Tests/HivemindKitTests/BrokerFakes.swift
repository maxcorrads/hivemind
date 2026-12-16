import Foundation
@testable import HivemindKit

// Fakes for the terminal broker's seams. Nothing here runs tmux, opens a
// PTY or touches a socket: FakeTmux keeps its sessions in a dictionary,
// FakeTerminal records what the broker asked of it, and FakeTransport
// collects the lines the broker sent.

/// A tmux server in memory, answering the argv TmuxCommand builds.
@MainActor
final class FakeTmux: TmuxRunning {
  struct Session {
    var created: Int
    var attached = 0
    var dead = false
    var project: String?
    var agent: String?
    /// Its active pane's id (`%N`).
    var pane = ""
    /// What runs in front in the pane, and whether it is scrolled back (copy mode).
    var command = "codex"
    var inMode = false
    /// What the pane shows: an idle Codex composer holding what was typed, unless a test says otherwise, before and
    /// after the typing.
    var screen: String?
    var screenAfterTyping: String?
    var typed = ""
    var returns = 0

    var shown: String {
      typed.isEmpty ? screen ?? FakeTmux.codexScreen("") : screenAfterTyping ?? FakeTmux.codexScreen(typed)
    }
  }

  /// Codex waiting at its composer, which holds `composer` (its placeholder when empty).
  nonisolated static func codexScreen(_ composer: String) -> String {
    ["• Ran npm test", "  └ 42 passed", "", "› " + (composer.isEmpty ? "Ask Codex to do anything" : composer), "",
     "  100% context left · ? for shortcuts"].joined(separator: "\n")
  }

  var serverRunning = false
  var sessions: [String: Session] = [:]
  /// Every call's arguments after the common `-u -L hivemind -f <conf>`.
  var calls: [[String]] = []
  var executables: [String] = []
  var environments: [[String: String]] = []
  /// Answers that replace the simulation, by subcommand.
  var scripted: [String: TmuxResult] = [:]
  var clock = 1_700_000_000
  private var nextPane = 0
  /// Suspends every call this many times before answering, as a real child
  /// process would, so requests of two connections can interleave.
  var yields = 0
  /// Runs once after the next display-message is answered: what changes in tmux between two calls of the broker's.
  var afterDisplay: (@MainActor (FakeTmux) -> Void)?

  nonisolated static let baseCount = 5

  func run(executable: String, arguments: [String], environment: [String: String]) async -> TmuxResult {
    for _ in 0..<yields { await Task.yield() }
    let args = Array(arguments.dropFirst(Self.baseCount))
    calls.append(args)
    executables.append(executable)
    environments.append(environment)
    guard let command = args.first else { return TmuxResult(status: 1, stderr: "usage") }
    if let answer = scripted[command] { return answer }
    switch command {
    case "list-sessions":
      guard serverRunning else { return TmuxResult(status: 1, stderr: "no server running on /private/tmp/tmux-501/hivemind\n") }
      let lines = sessions.sorted { $0.key < $1.key }.map { name, s in
        "\(name)|\(s.created)|\(s.attached)|\(s.dead ? 1 : 0)|\(s.project ?? "")|\(s.agent ?? "")"
      }
      return TmuxResult(status: 0, stdout: lines.joined(separator: "\n") + "\n")
    case "has-session":
      guard serverRunning else { return TmuxResult(status: 1, stderr: "no server running on /private/tmp/tmux-501/hivemind\n") }
      return sessions[target(args)] != nil ? TmuxResult(status: 0) : TmuxResult(status: 1, stderr: "can't find session: \(target(args))\n")
    case "new-session":
      let name = args[args.firstIndex(of: "-s")! + 1]
      if sessions[name] != nil { return TmuxResult(status: 1, stderr: "duplicate session: \(name)\n") }
      clock += 1
      serverRunning = true
      sessions[name] = Session(created: clock, project: option(args, "@hivemind_project"), agent: option(args, "@hivemind_agent"),
                               pane: newPane())
      return TmuxResult(status: 0)
    case "kill-session":
      guard serverRunning else { return TmuxResult(status: 1, stderr: "no server running on /private/tmp/tmux-501/hivemind\n") }
      guard sessions.removeValue(forKey: target(args)) != nil else {
        return TmuxResult(status: 1, stderr: "can't find session: \(target(args))\n")
      }
      return TmuxResult(status: 0)
    case "display-message":
      // Wake up's reads: the header of the pane the target names (a session's "=name:" or a pane's "%N"), then, chained,
      // its screen. A pane that is gone reads as tmux reads it: empty fields, and the capture fails.
      let named = args[args.firstIndex(of: "-t")! + 1]
      let found = named.hasPrefix("%") ? sessions.first { $0.value.pane == named } : sessions.first { "=\($0.key):" == named }
      guard let (name, session) = found else {
        return args.contains("capture-pane") ? TmuxResult(status: 1, stdout: "|||||\n", stderr: "can't find pane: \(named)\n")
          : TmuxResult(status: 0, stdout: "|||||\n")
      }
      var out = "\(session.pane)|\(name)|\(session.created)|\(session.dead ? 1 : 0)|\(session.inMode ? 1 : 0)|\(session.command)\n"
      if args.contains("capture-pane") { out += session.shown + "\n" }
      if let change = afterDisplay { afterDisplay = nil; change(self) }
      return TmuxResult(status: 0, stdout: out)
    case "set-buffer":
      // Wake up's line, pasted by the chained if-shell only into the pane its condition names.
      let text = args[args.firstIndex(of: "--")! + 1]
      return conditional(args) { $0.typed += text.hasSuffix("\\;") ? String(text.dropLast(2)) + ";" : text }
        ? TmuxResult(status: 0, stdout: "hivemind-wake-typed\n") : TmuxResult(status: 0, stdout: "hivemind-wake-changed\n")
    case "if-shell":
      // An exact kill: the session of the pane its condition names, only while the pane is still that session's.
      if args.contains(where: { $0.hasPrefix("kill-session -t %") }) {
        guard let name = conditionalSession(args) else { return TmuxResult(status: 0, stdout: "hivemind-kill-changed\n") }
        sessions[name] = nil
        return TmuxResult(status: 0, stdout: "hivemind-kill-killed\n")
      }
      return conditional(args) { $0.returns += 1 }
        ? TmuxResult(status: 0, stdout: "hivemind-wake-entered\n") : TmuxResult(status: 0, stdout: "hivemind-wake-changed\n")
    case "delete-buffer":
      return TmuxResult(status: 0)
    default:
      return TmuxResult(status: 1, stderr: "unknown command: \(command)\n")
    }
  }

  func calls(_ command: String) -> [[String]] { calls.filter { $0.first == command } }

  func add(_ name: String, project: String? = "acme", agent: String? = nil, attached: Int = 0) {
    serverRunning = true
    clock += 1
    sessions[name] = Session(created: clock, attached: attached, project: project, agent: agent, pane: newPane())
  }

  private func newPane() -> String {
    defer { nextPane += 1 }
    return "%\(nextPane)"
  }

  /// An `if-shell -F -t %N <condition>` in `args`: true, after `change` to the session, when the pane, the session's name
  /// and its creation time are all the condition's.
  private func conditional(_ args: [String], _ change: (inout Session) -> Void) -> Bool {
    guard let name = conditionalSession(args) else { return false }
    change(&sessions[name]!)
    return true
  }

  /// The session whose pane, name and creation time are all those of the `if-shell -F -t %N <condition>` in `args`.
  private func conditionalSession(_ args: [String]) -> String? {
    guard let shell = args.firstIndex(of: "if-shell") else { return nil }
    let pane = args[shell + 3], condition = args[shell + 4]
    func value(_ name: String) -> String? {
      guard let range = condition.range(of: "#{==:#{\(name)},") else { return nil }
      return String(condition[range.upperBound...].prefix { $0 != "}" })
    }
    guard let (name, session) = sessions.first(where: { $0.value.pane == pane }), value("pane_id") == pane,
          value("session_name") == name, value("session_created") == String(session.created) else { return nil }
    return name
  }

  private func target(_ args: [String]) -> String {
    String(args[args.firstIndex(of: "-t")! + 1].dropFirst())
  }

  private func option(_ args: [String], _ name: String) -> String? {
    args.firstIndex(of: name).map { args[$0 + 1] }
  }
}

@MainActor
final class FakeTerminal: BrokerTerminal {
  let spec: BrokerTerminalSpec
  let onOutput: @MainActor @Sendable (Data) -> Void
  let onExit: @MainActor @Sendable (Int?) -> Void
  var input: [Data] = []
  var sizes: [TerminalSize] = []
  var reading = true
  var readingChanges: [Bool] = []
  var terminated = 0
  var acceptsInput = true

  init(spec: BrokerTerminalSpec, onOutput: @escaping @MainActor @Sendable (Data) -> Void,
       onExit: @escaping @MainActor @Sendable (Int?) -> Void) {
    self.spec = spec
    self.onOutput = onOutput
    self.onExit = onExit
  }

  func write(_ data: Data) -> Bool {
    guard acceptsInput else { return false }
    input.append(data)
    return true
  }

  func resize(_ size: TerminalSize) { sizes.append(size) }

  func setReading(_ reading: Bool) {
    self.reading = reading
    readingChanges.append(reading)
  }

  func terminate() { terminated += 1 }

  func print(_ text: String) { onOutput(Data(text.utf8)) }
  func print(_ data: Data) { onOutput(data) }
  func exit(_ status: Int?) { onExit(status) }
}

/// Records every account a launch asked a shadow home to prepare, and fails
/// with `failure` when one is set.
final class FakeShadowHomes: ShadowHomePreparing {
  var prepared: [(account: LaunchAccount, home: String)] = []
  var failure: String?

  func prepare(_ account: LaunchAccount, home: String) throws {
    prepared.append((account, home))
    if let failure { throw BrokerProtocolError(.internal, failure) }
  }

  func prepareForLogin(_ account: LaunchAccount, home: String) -> AccountPreparation {
    prepared.append((account, home))
    return AccountPreparation(loggedIn: false, error: failure)
  }
}

struct SpawnFailure: Error, LocalizedError {
  var errorDescription: String? { "out of ptys" }
}

@MainActor
final class FakeSpawner: BrokerTerminalSpawning {
  var terminals: [FakeTerminal] = []
  var fail = false

  func spawn(
    _ spec: BrokerTerminalSpec,
    onOutput: @escaping @MainActor @Sendable (Data) -> Void,
    onExit: @escaping @MainActor @Sendable (Int?) -> Void
  ) throws -> any BrokerTerminal {
    if fail { throw SpawnFailure() }
    let terminal = FakeTerminal(spec: spec, onOutput: onOutput, onExit: onExit)
    terminals.append(terminal)
    return terminal
  }
}

@MainActor
final class FakeTransport: BrokerTransport {
  var sent = Data()
  var closed = 0
  private var read = 0

  func send(_ data: Data) { sent.append(data) }
  func close() { closed += 1 }

  var isClosed: Bool { closed > 0 }

  /// Every frame sent so far.
  var frames: [BrokerEventFrame] {
    sent.split(separator: UInt8(ascii: "\n")).map { try! BrokerEventFrame.decode(Data($0)) }
  }

  /// The frames sent since the last call.
  func take() -> [BrokerEventFrame] {
    let all = frames
    defer { read = all.count }
    return Array(all[read...])
  }

  func events() -> [BrokerEvent] { take().map(\.event) }
}

/// A broker over the fakes, with helpers to talk to it as a client would.
@MainActor
final class BrokerHarness {
  let scheduler = FakeScheduler()
  let tmux = FakeTmux()
  let spawner = FakeSpawner()
  let token = BrokerToken(String(repeating: "ab", count: 32))!
  var tmuxPath: String? = "/opt/homebrew/bin/tmux"
  var folders: Set<String> = ["/Users/me/acme", "/Users/me/beta"]
  var logs: [String] = []
  var changes = 0
  nonisolated static let config = "/Users/me/Library/Application Support/Hivemind/tmux.conf"
  /// Set before the broker is first used.
  var configPath = BrokerHarness.config
  /// Where launch secrets go (a temporary folder in the tests that use it).
  var secretStore: LaunchSecretStore?
  /// Where template secrets go (FakeTemplateSecretVault in the tests that use it).
  var templateSecrets: (any TemplateSecretVault)?
  /// The Mac's home for `~/` account paths; set before the broker is first used.
  var home = "/Users/me"
  /// Builds shadow directories (NoShadowHomes unless a test says otherwise); set before the broker is first used.
  var shadowHomes: any ShadowHomePreparing = NoShadowHomes()
  /// Where a Claude account's status-line tap goes (none unless a test says otherwise); set before the broker is first used.
  var claudeTap: ClaudeStatusTap?
  /// The start time of a process (none unless a test says otherwise, so no Claude session is live); set before the broker is first used.
  var processStart: (Int32) -> String? = { _ in nil }
  /// The remote hosts (none unless a test says otherwise), their tmux lookup and this Mac's origins; set before the
  /// broker is first used.
  var remoteHosts: (any BrokerRemoteHosts)?
  var remoteTmux = RemoteTmuxLookup(candidates: [], searchPath: false)
  var origins: [String: String] = [:]
  /// This Mac's side of the same-account check on a host, and how a host runs codex for it (none and nothing unless a
  /// test says otherwise); set before the broker is first used.
  var accountIdentity: (any AccountIdentityReading)?
  var remoteCodex = RemoteCodexLookup(shell: ["/bin/sh", "-c"], codex: "/nonexistent/codex")
  /// This Mac's transcript scan (none unless a test says otherwise); set before the broker is first used.
  var localConversations: (@MainActor (Data) async -> SSHResult)?
  /// The session record (none unless a test says otherwise), what this Mac's checkouts weigh and the git a host's clone
  /// runs; set before the broker is first used.
  var sessionRecord: SessionRecordStore?
  var repositorySizes: [String: Int64] = [:]
  var remoteGit = "git"
  nonisolated static let environment = ["PATH": "/usr/bin:/bin", "HOME": "/Users/me", "TMUX": "/private/tmp/tmux-501/default,1,0", "LANG": "it_IT.UTF-8"]

  lazy var broker: TerminalBroker = {
    let broker = TerminalBroker(
      token: token, configPath: configPath,
      dependencies: .init(
        tmux: tmux, terminals: spawner, scheduler: scheduler,
        locateTmux: { [unowned self] in self.tmuxPath },
        isDirectory: { [unowned self] in self.folders.contains($0) },
        environment: Self.environment,
        secrets: secretStore,
        templateSecrets: templateSecrets,
        home: home, shadowHomes: shadowHomes, claudeTap: claudeTap, processStart: processStart,
        remoteHosts: remoteHosts, originURL: { [unowned self] in self.origins[$0] }, remoteTmux: remoteTmux,
        accountIdentity: accountIdentity, remoteCodex: remoteCodex, localConversations: localConversations,
        sessionRecord: sessionRecord, repositorySize: { [unowned self] in self.repositorySizes[$0] }, remoteGit: remoteGit,
        wakePause: 0, log: { [unowned self] in self.logs.append($0) }))
    broker.onChange = { [unowned self] in self.changes += 1 }
    return broker
  }()

  func start() async {
    broker.start()
    await broker.settle()
  }

  func connect() -> (FakeTransport, BrokerConnection) {
    let transport = FakeTransport()
    return (transport, broker.accept(transport)!)
  }

  /// A connection that said hello; its welcome is already taken.
  func client() async -> (FakeTransport, BrokerConnection) {
    let (transport, connection) = connect()
    await send(connection, .hello(version: 1, token: token.value, client: "test"))
    _ = transport.take()
    return (transport, connection)
  }

  func send(_ connection: BrokerConnection, _ request: BrokerRequest, id: String? = nil) async {
    connection.received(try! BrokerRequestFrame(id: id, request).line())
    await broker.settle()
  }

  func sendRaw(_ connection: BrokerConnection, _ text: String) async {
    connection.received(Data(text.utf8))
    await broker.settle()
  }

  func advance(_ seconds: TimeInterval) async {
    scheduler.advance(seconds)
    await broker.settle()
  }

  /// Attaches to `session` and returns the stream id and its terminal.
  func attach(_ connection: BrokerConnection, _ transport: FakeTransport, _ session: String,
              cols: Int = 80, rows: Int = 24) async -> (BrokerStreamID, FakeTerminal)? {
    await send(connection, .attach(session: SessionName(session)!, size: TerminalSize(columns: cols, rows: rows)!))
    for event in transport.events() {
      if case .attached(let stream, _) = event { return (stream, spawner.terminals.last!) }
    }
    return nil
  }
}

func brokerLaunch(_ agent: String?, project: String = "acme", cwd: String = "/Users/me/acme",
            command: String = "claude") -> BrokerLaunch {
  try! BrokerLaunch(project: project, agent: agent, title: "\(project) - \(agent ?? "new")", cwd: cwd, command: command)
}
