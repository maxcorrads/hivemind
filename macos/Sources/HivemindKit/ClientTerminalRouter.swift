import Foundation

// One window's terminals: relays the page's terminal messages
// (BridgeMessage, already origin-gated and parsed by the window) to its
// broker client, and the broker's answers and pushes back to the page as
// BridgeTerminalEvents. It owns the streams its page attached: another
// page load in the window detaches them, and closing the window closes the
// connection. Terminal.app windows are opened through the existing .command
// machinery, attached to tmux; nothing here runs an agent's command outside
// tmux any more.
//
// Output reaches the page one terminal-output per stream per frame
// (`outputInterval`), and the page acks what it drew (terminal-ack). While
// more than `TerminalOutputFlow.pauseAboveBytes` is not acked, the client
// stops reading the broker, whose own backpressure then stops reading the
// PTYs; it reads again at `resumeAtBytes`.

/// A window's terminal output the page has not acked yet, per stream, and
/// whether reading from the broker is paused for it
/// (docs/terminal-broker.md#flow-control-to-the-page). Each change returns
/// the new pause state when it flipped, or nil.
public struct TerminalOutputFlow: Equatable, Sendable {
  /// Unacked bytes (decoded) past which the app stops reading the broker.
  public static let pauseAboveBytes = 1 << 20
  /// And at or below which it reads again.
  public static let resumeAtBytes = 256 << 10

  public private(set) var pending: [BrokerStreamID: Int] = [:]
  public private(set) var paused = false

  public init() {}

  public var total: Int { pending.values.reduce(0, +) }

  /// `bytes` of `stream` went to the page (or wait to go this frame).
  public mutating func sent(_ bytes: Int, on stream: BrokerStreamID) -> Bool? {
    pending[stream, default: 0] += bytes
    return update()
  }

  /// The page drew `bytes` of `stream`. An ack never takes a stream below
  /// zero, and one for a stream with nothing pending is ignored.
  public mutating func acked(_ bytes: Int, on stream: BrokerStreamID) -> Bool? {
    guard let waiting = pending[stream] else { return nil }
    pending[stream] = max(0, waiting - bytes)
    return update()
  }

  /// The stream is over, or the page stopped wanting it: nothing more of it
  /// will be acked.
  public mutating func forget(_ stream: BrokerStreamID) -> Bool? {
    guard pending.removeValue(forKey: stream) != nil else { return nil }
    return update()
  }

  public mutating func reset() -> Bool? {
    pending = [:]
    return update()
  }

  private mutating func update() -> Bool? {
    let total = total
    if !paused, total > Self.pauseAboveBytes {
      paused = true
      return true
    }
    if paused, total <= Self.resumeAtBytes {
      paused = false
      return false
    }
    return nil
  }
}

@MainActor
public final class TerminalBridgeRouter {
  public struct Environment {
    /// Stands in for "~" and a missing folder in terminal-launch.
    public var home: String
    /// HivemindPaths.tmuxConfig, for the Terminal.app attach line.
    public var tmuxConfigPath: String
    public var now: @MainActor () -> Date
    /// Dispatches an event to the page.
    public var deliver: @MainActor (BridgeTerminalEvent) -> Void
    /// Opens Terminal.app windows (TerminalLauncher) and reports failures.
    public var openTerminals: @MainActor ([TerminalLaunch]) -> Void
    /// Puts a terminal-copy's text on the clipboard (Hivemind.app: NSPasteboard).
    /// Nil: the copy is dropped.
    public var copy: (@MainActor (String) -> Void)?
    /// Times the output frames.
    public var scheduler: any Scheduling

    @MainActor
    public init(
      home: String, tmuxConfigPath: String, now: @escaping @MainActor () -> Date = Date.init,
      deliver: @escaping @MainActor (BridgeTerminalEvent) -> Void,
      openTerminals: @escaping @MainActor ([TerminalLaunch]) -> Void,
      copy: (@MainActor (String) -> Void)? = nil,
      scheduler: any Scheduling = MainQueueScheduler()
    ) {
      self.home = home
      self.tmuxConfigPath = tmuxConfigPath
      self.now = now
      self.deliver = deliver
      self.openTerminals = openTerminals
      self.copy = copy
      self.scheduler = scheduler
    }
  }

  /// How long output is gathered before it goes to the page: one frame.
  public nonisolated static let outputInterval: TimeInterval = 1.0 / 60
  /// The most output (decoded) one terminal-output carries; more is split,
  /// and a stream that gathers this much goes at once.
  public nonisolated static let maxOutputEventBytes = 256 << 10

  private let client: any BrokerClienting
  private let environment: Environment
  // Each of these can start or end sessions or open windows: at most one a
  // second each per window, as the old direct launch was.
  private var launchThrottle = TerminalLaunchThrottle()
  private var openThrottle = TerminalLaunchThrottle()
  private var killThrottle = TerminalLaunchThrottle()
  private var cloneThrottle = TerminalLaunchThrottle()
  /// Wake up types into an agent's session: at most one a second per window too, besides the page's own pause.
  private var wakeThrottle = TerminalLaunchThrottle()
  /// This page's clones running now: the broker's tag of each, to the page's id (the broker's ids are the client's own).
  private var clones: [String: String] = [:]
  private var nextClone = 0
  /// Bumped on every page load: answers to an earlier page are not delivered.
  private var page = 0
  /// Streams this page attached and has not seen exit.
  public private(set) var streams: Set<BrokerStreamID> = []
  public private(set) var subscribed = false
  /// Whether this page has sent a terminal message (and so hears status).
  private var pageUsesTerminals = false
  private var clientStarted = false
  private var lastStatus: BridgeTerminalEvent?
  /// Streams the page detached and whose exit has not come yet: their output
  /// is dropped, since the page no longer draws (or acks) it.
  private var detaching: Set<BrokerStreamID> = []
  public private(set) var flow = TerminalOutputFlow()
  /// This frame's output, per stream, in the order the streams first spoke.
  private var outputOrder: [BrokerStreamID] = []
  private var outputBuffer: [BrokerStreamID: Data] = [:]
  private var outputJob: (any Cancellable)?

  public init(client: any BrokerClienting, environment: Environment) {
    self.client = client
    self.environment = environment
    client.onStatusChange = { [weak self] status in self?.statusChanged(status) }
    client.onEvent = { [weak self] event in self?.pushed(event) }
  }

  // MARK: Page → broker

  /// Handles a terminal message; any other message is ignored.
  public func handle(_ message: BridgeMessage) {
    switch message {
    case .terminalLaunch(let id, let launches, let openInTerminal):
      guard launchThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      launch(id: id, launches: launches, openInTerminal: openInTerminal)
    case .terminalOpen(let session):
      guard openThrottle.allow(at: environment.now()) else { return throttled(id: nil) }
      begin()
      open(session)
    case .terminalAttach(let id, let session, let size, let expect):
      begin()
      attach(id: id, session: session, size: size, expect: expect)
    case .terminalInput(let stream, let data):
      guard streams.contains(stream) else { return }
      client.send(.input(stream: stream, data: data), reply: nil)
    case .terminalResize(let stream, let size):
      guard streams.contains(stream) else { return }
      client.send(.resize(stream: stream, size: size), reply: nil)
    case .terminalDetach(let stream):
      // The stream stays ours until its exit, which the page gets.
      guard streams.contains(stream) else { return }
      client.send(.detach(stream: stream), reply: nil)
      detaching.insert(stream)
      dropOutput(stream)
      applyFlow(flow.forget(stream))
    case .terminalAck(let stream, let bytes):
      guard streams.contains(stream), !detaching.contains(stream) else { return }
      applyFlow(flow.acked(bytes, on: stream))
    case .terminalKill(let id, let session):
      guard killThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      kill(id: id, session: session)
    case .terminalKillMany(let id, let sessions):
      // Terminate all: one request against the throttle, however many it names.
      guard killThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      killMany(id: id, sessions: sessions[...])
    case .terminalKillExact(let id, let sessions):
      // Stop and Terminate: one request against the throttle, however many it names.
      guard killThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      killExact(id: id, sessions: sessions[...])
    case .sessionsSubscribe:
      begin()
      subscribed = true
      client.setSessionsSubscribed(true)
      // The page (re)opened a terminal view: a good moment not to wait for
      // the next retry, or to look for a newly installed tmux.
      client.retryNow()
      lastStatus = client.status.bridgeEvent
      deliver(client.status.bridgeEvent)
    case .sessionsUnsubscribe:
      guard subscribed else { return }
      subscribed = false
      client.setSessionsSubscribed(false)
    case .accountPrepare(let id, let account, let host):
      begin()
      relay(.accountPrepare(account: account, host: host), id: id)
    case .conversationsFind(let id, let host, let agents, let homes, let accounts, let since):
      begin()
      relay(.conversationsFind(host: host, agents: agents, homes: homes, accounts: accounts, since: since), id: id)
    case .recoveryList(let id):
      begin()
      relay(.recoveryList, id: id)
    case .recoveryDismiss(let id, let sessions):
      begin()
      relay(.recoveryDismiss(sessions: sessions), id: id)
    case .projectClone(let id, let host, let cwd):
      guard cloneThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      clone(id: id, host: host, cwd: cwd)
    case .projectCloneCancel(let id):
      guard let tag = clones.first(where: { $0.value == id })?.key else { return }
      client.send(.cloneCancel(tag: tag), reply: nil)
    case .hostRetry(let id, let host):
      begin()
      relay(.hostRetry(host: host), id: id)
    case .terminalWake(let id, let session, let wake):
      guard wakeThrottle.allow(at: environment.now()) else { return throttled(id: id) }
      begin()
      relay(.wake(session: session, wake), id: id)
    case .terminalCopy(let text):
      // The app's own clipboard: no broker, no answer. The page sends it only
      // for a copy right after the user's own gesture in that terminal view
      // (docs/terminal-broker.md#copying); here it is checked like any
      // terminal message, by the trust gate and BridgeMessage.
      environment.copy?(text)
    default:
      break
    }
  }

  /// A clone on a host (docs/remote-hosts.md#launch): its progress reaches the page with the page's id, and so does its
  /// answer, while the page is the one that asked.
  private func clone(id: String, host: String, cwd: String) {
    nextClone += 1
    let tag = "w\(nextClone)"
    clones[tag] = id
    let page = page
    client.send(.clone(host: host, cwd: cwd, tag: tag)) { [weak self] event in
      guard let self else { return }
      self.clones[tag] = nil
      if self.page == page { self.deliver(BridgeTerminalEvent(BrokerEventFrame(event), id: id)) }
    }
  }

  /// A request whose answer goes to the page as is, unless the page changed meanwhile.
  private func relay(_ request: BrokerRequest, id: String?) {
    let page = page
    client.send(request) { [weak self] event in
      guard let self, self.page == page else { return }
      self.deliver(BridgeTerminalEvent(BrokerEventFrame(event), id: id))
    }
  }

  public nonisolated static let throttledMessage = "Hivemind is still handling the last request. Try again in a moment."

  /// A request over its throttle gets an answer, so the page can say "try
  /// again" instead of waiting for one that never comes.
  private func throttled(id: String?) {
    deliver(.error(id: id, code: .internal, message: Self.throttledMessage, stream: nil))
  }

  private func begin() {
    pageUsesTerminals = true
    guard !clientStarted else { return }
    clientStarted = true
    client.start()
  }

  private func launch(id: String?, launches: [TerminalSessionLaunch], openInTerminal: Bool) {
    var brokerLaunches: [BrokerLaunch] = []
    for (index, launch) in launches.enumerated() {
      guard let brokerLaunch = launch.brokerLaunch(home: environment.home) else {
        return deliver(.error(id: id, code: .badMessage, message: "launches[\(index)].cwd: too long once ~ is expanded", stream: nil))
      }
      brokerLaunches.append(brokerLaunch)
    }
    let titles = launches.map(\.title)
    let onHost = launches.map { $0.host != nil }
    let page = page
    client.send(.launch(brokerLaunches)) { [weak self] event in
      guard let self else { return }
      // Terminal.app opens even if the page moved on: the user asked for it. A launch on a host gets the broker's ssh
      // line for its window (docs/remote-hosts.md#sessions-and-terminals); this Mac's open as before hosts.
      if openInTerminal, case .launched(let names, _, _) = event {
        var here: [(name: SessionName, title: String)] = []
        for (index, name) in names.enumerated() {
          guard let name else { continue }
          if onHost[index] { self.openRemoteTerminal(name, title: titles[index]) } else { here.append((name, titles[index])) }
        }
        self.openTerminals(here)
      }
      if self.page == page { self.deliver(BridgeTerminalEvent(BrokerEventFrame(event), id: id)) }
    }
  }

  private func open(_ session: SessionName) {
    let page = page
    // Only a running session: tmux attach to anything else would just fail
    // in a Terminal window.
    client.send(.sessionsList) { [weak self] event in
      guard let self else { return }
      switch event {
      case .sessions(let items):
        if items.contains(where: { $0.name == session && $0.host != nil }) {
          self.openRemoteTerminal(session, title: session.rawValue)
        } else if items.contains(where: { $0.name == session }) {
          self.openTerminals([(session, session.rawValue)])
        } else if self.page == page {
          self.deliver(.error(id: nil, code: .noSuchSession, message: "\(session.rawValue) is not running", stream: nil))
        }
      default:
        if self.page == page { self.deliver(BridgeTerminalEvent(BrokerEventFrame(event))) }
      }
    }
  }

  /// A Terminal.app window on a host's session. Only Hivemind Server knows the host's destination, master and tmux, so
  /// the broker builds its line (`attach.command`: `exec ssh -tt … tmux … attach-session`); a failure, such as an
  /// offline host, goes to the page as an error.
  private func openRemoteTerminal(_ session: SessionName, title: String) {
    let page = page
    client.send(.attachCommand(session: session)) { [weak self] event in
      guard let self else { return }
      if case .attachCommand(let name, let command) = event, name == session,
         let launch = TerminalLaunch(title: title, cwd: nil, command: command) {
        self.environment.openTerminals([launch])
      } else if self.page == page, let answer = BridgeTerminalEvent(BrokerEventFrame(event)) {
        self.deliver(answer)
      }
    }
  }

  /// An attach by name, or with `expect` of exactly that session (`attach.exact`): never one made since under its name.
  private func attach(id: String?, session: SessionName, size: TerminalSize, expect: BrokerSessionExpectation?) {
    let page = page
    let request: BrokerRequest = expect.map { .attachExact(session: session, size: size, expect: $0) } ?? .attach(session: session, size: size)
    client.send(request) { [weak self] event in
      guard let self else { return }
      if case .attached(let stream, _) = event {
        // Attached for a page that is gone: nobody will ever detach it.
        guard self.page == page else { return self.client.send(.detach(stream: stream), reply: nil) }
        self.streams.insert(stream)
      }
      guard self.page == page else { return }
      // An older Hivemind Server.app's broker does not know attach.exact: refused, with words that say why.
      if expect != nil, case .error(.unknownType, _, _) = event {
        return self.deliver(.error(id: id, code: .unknownType, message: Self.exactAttachUnsupported, stream: nil))
      }
      self.deliver(BridgeTerminalEvent(BrokerEventFrame(event), id: id))
    }
  }

  /// An older Hivemind Server.app's broker refused attach.exact.
  public nonisolated static let exactAttachUnsupported =
    "Hivemind Server.app is too old to show exactly this session: update it, or open the session from the Terminals sheet"

  private func kill(id: String?, session: SessionName) {
    let page = page
    client.send(.kill(session: session)) { [weak self] event in
      guard let self, self.page == page else { return }
      self.deliver(BridgeTerminalEvent(BrokerEventFrame(event), id: id))
    }
  }

  /// The broker's kills, one after another (it takes one session per kill),
  /// then one answer with what ended and what did not. They go on if the
  /// page moves on, since the user confirmed them; only the answer is dropped.
  private func killMany(
    id: String?, sessions: ArraySlice<SessionName>, page: Int? = nil,
    killed: [SessionName] = [], errors: [BridgeKillFailure] = []
  ) {
    let page = page ?? self.page
    guard let session = sessions.first else {
      if self.page == page { deliver(.killedMany(id: id, sessions: killed, errors: errors)) }
      return
    }
    client.send(.kill(session: session)) { [weak self] event in
      var killed = killed, errors = errors
      switch event {
      case .killed: killed.append(session)
      case .error(let code, let message, _): errors.append(BridgeKillFailure(session: session, code: code, message: message))
      default: errors.append(BridgeKillFailure(session: session, code: .internal, message: "No answer to the kill"))
      }
      self?.killMany(id: id, sessions: sessions.dropFirst(), page: page, killed: killed, errors: errors)
    }
  }

  /// The broker's exact kills, one after another, then one answer with what ended and what did not, as killMany. A
  /// broker that does not know kill.exact (an older Hivemind Server.app) refuses it, and nothing is killed by name.
  private func killExact(
    id: String?, sessions: ArraySlice<ExactSession>, page: Int? = nil,
    killed: [SessionName] = [], errors: [BridgeKillFailure] = []
  ) {
    let page = page ?? self.page
    guard let session = sessions.first else {
      if self.page == page { deliver(.killedMany(id: id, sessions: killed, errors: errors)) }
      return
    }
    client.send(.killExact(session: session.name, expect: session.expect)) { [weak self] event in
      var killed = killed, errors = errors
      switch event {
      case .killed: killed.append(session.name)
      case .error(.unknownType, _, _):
        errors.append(BridgeKillFailure(session: session.name, code: .unknownType, message: Self.exactKillUnsupported))
      case .error(let code, let message, _): errors.append(BridgeKillFailure(session: session.name, code: code, message: message))
      default: errors.append(BridgeKillFailure(session: session.name, code: .internal, message: "No answer to the kill"))
      }
      self?.killExact(id: id, sessions: sessions.dropFirst(), page: page, killed: killed, errors: errors)
    }
  }

  /// An older Hivemind Server.app's broker refused kill.exact.
  public nonisolated static let exactKillUnsupported =
    "Hivemind Server.app is too old to stop exactly this session: update it. Nothing was stopped"

  /// One Terminal.app window per session, each running `exec tmux attach`.
  private func openTerminals(_ sessions: [(name: SessionName, title: String)]) {
    guard !sessions.isEmpty else { return }
    guard let tmux = client.status.tmuxPath else {
      return deliver(.error(id: nil, code: .tmuxMissing, message: TmuxLocator.installHint, stream: nil))
    }
    let command = TmuxCommand(executable: tmux, configPath: environment.tmuxConfigPath)
    let launches = sessions.compactMap { session in
      TerminalLaunch(title: session.title, cwd: nil, command: command.attachShellLine(session.name))
    }
    environment.openTerminals(launches)
  }

  // MARK: Broker → page

  private func pushed(_ event: BrokerEvent) {
    switch event {
    case .sessions:
      guard subscribed else { return }
    case .output(let stream, let data):
      guard streams.contains(stream), !detaching.contains(stream) else { return }
      return gather(data, on: stream)
    case .exit(let stream, _):
      guard streams.remove(stream) != nil else { return }
      detaching.remove(stream)
      // Its last output goes first (deliver flushes the frame).
      deliver(BridgeTerminalEvent(BrokerEventFrame(event)))
      applyFlow(flow.forget(stream))
      return
    case .error(_, _, let stream):
      // Errors about a stream of ours; the rest answered nothing of the page's.
      guard let stream, streams.contains(stream) else { return }
    case .recovery(let items):
      // Lost sessions changed: a page that watches sessions hears it.
      guard subscribed else { return }
      return deliver(.recovery(id: nil, items))
    case .cloneProgress(let tag, let text):
      guard let id = clones[tag] else { return }
      return deliver(.cloneProgress(id: id, text: text))
    case .welcome, .launched, .attached, .killed, .attachCommand, .accountPrepared, .conversations, .cloned, .hostRetried,
         .woken:
      return
    }
    deliver(BridgeTerminalEvent(BrokerEventFrame(event)))
  }

  private func statusChanged(_ status: BrokerClientStatus) {
    let event = status.bridgeEvent
    guard event != lastStatus else { return }
    lastStatus = event
    if pageUsesTerminals { deliver(event) }
  }

  /// Every event but output goes through here, after this frame's output,
  /// so the page sees everything in the order the broker sent it.
  private func deliver(_ event: BridgeTerminalEvent?) {
    guard let event else { return }
    flushOutput()
    environment.deliver(event)
  }

  // MARK: Output and flow control

  private func gather(_ data: Data, on stream: BrokerStreamID) {
    guard !data.isEmpty else { return }
    if outputBuffer[stream] == nil {
      outputOrder.append(stream)
      outputBuffer[stream] = data
    } else {
      outputBuffer[stream]!.append(data)
    }
    applyFlow(flow.sent(data.count, on: stream))
    if outputBuffer[stream]!.count >= Self.maxOutputEventBytes {
      flushOutput()
    } else if outputJob == nil {
      outputJob = environment.scheduler.schedule(after: Self.outputInterval) { [weak self] in
        self?.outputJob = nil
        self?.flushOutput()
      }
    }
  }

  /// This frame's output: one terminal-output per stream (split past
  /// `maxOutputEventBytes`).
  private func flushOutput() {
    outputJob?.cancel()
    outputJob = nil
    guard !outputOrder.isEmpty else { return }
    let order = outputOrder
    let buffer = outputBuffer
    outputOrder = []
    outputBuffer = [:]
    for stream in order {
      guard let data = buffer[stream] else { continue }
      var start = data.startIndex
      while start < data.endIndex {
        let end = data.index(start, offsetBy: Self.maxOutputEventBytes, limitedBy: data.endIndex) ?? data.endIndex
        environment.deliver(.output(stream: stream, data: data.subdata(in: start..<end)))
        start = end
      }
    }
  }

  private func dropOutput(_ stream: BrokerStreamID) {
    guard outputBuffer.removeValue(forKey: stream) != nil else { return }
    outputOrder.removeAll { $0 == stream }
  }

  private func dropAllOutput() {
    outputJob?.cancel()
    outputJob = nil
    outputOrder = []
    outputBuffer = [:]
    detaching = []
    applyFlow(flow.reset())
  }

  private func applyFlow(_ paused: Bool?) {
    if let paused { client.setReading(!paused) }
  }

  // MARK: Window

  /// A new document in the window (reload, navigation, the connect screen):
  /// the old page's streams are detached and its subscription ends. The
  /// connection stays for the next page.
  public func pageDidChange() {
    page += 1
    // The page that asked for these clones is gone, and with it the launches they were for.
    for tag in clones.keys.sorted() { client.send(.cloneCancel(tag: tag), reply: nil) }
    clones = [:]
    for stream in streams.sorted() { client.send(.detach(stream: stream), reply: nil) }
    streams = []
    dropAllOutput()
    if subscribed {
      subscribed = false
      client.setSessionsSubscribed(false)
    }
    pageUsesTerminals = false
  }

  /// The window closed: closing the connection detaches everything on it.
  public func close() {
    page += 1
    clones = [:]
    streams = []
    dropAllOutput()
    subscribed = false
    pageUsesTerminals = false
    client.onStatusChange = nil
    client.onEvent = nil
    client.stop()
    clientStarted = false
  }

  /// The app became active or asked Hivemind Server to start.
  public func retry() {
    guard clientStarted else { return }
    client.retryNow()
  }
}
