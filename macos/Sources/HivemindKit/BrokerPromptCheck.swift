import Foundation

// Needs you's prompt check (docs/needs-you.md#waiting-at-its-terminal) on the broker's side, and its launch check of a
// session no agent has joined from (docs/needs-you.md#not-joined), which reads the same way. The server names the
// agents that look busy (online, no wait in flight) but have done nothing it saw for a few minutes, each with its
// session; for each one the broker reads the session's active pane once, by the same steps and screen patterns as Wake
// up's readiness check (PaneReader, WakeScreen), and says whether a prompt is on screen, with its words, every key or
// ticket in them written `[key]` (ScreenRedaction.keys). It only reads: nothing is typed. It reads the visible screen,
// of which the patterns look only at the bottom, and checks a session at most once a minute whatever the server asks.

/// The bounds of a prompt check.
public enum PromptCheck {
  /// The most lines, and characters, of a prompt's words (WakeScreen.promptText).
  nonisolated public static let maxLines = 12
  nonisolated public static let maxText = 1000
  /// A session is read at most this often (PromptCheckLedger).
  nonisolated public static let minInterval: TimeInterval = 60
  /// The smallest pane whose idle composer the check reports as such (`clear` with its ready rule), which the server takes
  /// for the end of the agent's turn (docs/needs-you.md#screen-patterns). A smaller one may well hide a running turn's
  /// status: above its top row (a short pane shows the composer and its footer only), or cut at its right edge. Its
  /// idle composer is reported as `pane.small`: no prompt, and nothing said of the turn.
  nonisolated public static let turnMinRows = 16
  nonisolated public static let turnMinColumns = 60
}

/// What one prompt check found. Each case names the rule of the screen patterns (or the step) that decided.
public enum PromptCheckOutcome: Equatable, Sendable {
  /// A prompt is on screen; `text` is its words, plain text, one screen line per line.
  case prompt(text: String, rule: String)
  /// No prompt: the CLI waits at its composer, runs a turn, or exited and left its shell; or a pane too small to tell
  /// an idle composer from a running turn whose status it cuts off (`pane.small`).
  case clear(rule: String)
  /// Cannot tell: a screen the patterns do not know, copy mode, another session under the name, a host or tmux that
  /// could not be asked, or a check of the same session a moment ago.
  case unknown(rule: String)

  /// The state as the server takes it (src/shared/needs-you.ts promptCheckResultsSchema).
  public var state: String {
    switch self {
    case .prompt: "prompt"
    case .clear: "clear"
    case .unknown: "unknown"
    }
  }

  public var rule: String {
    switch self {
    case .prompt(_, let rule), .clear(let rule), .unknown(let rule): rule
    }
  }

  /// The step a pane read was refused at, as an outcome.
  static func refused(_ why: WakeRefusal) -> PromptCheckOutcome {
    switch why {
    case .shell: .clear(rule: "pane.shell")
    case .scrolled: .unknown(rule: "pane.copy-mode")
    case .unreachable, .notListed: .unknown(rule: "host.unreachable")
    default: .unknown(rule: "session.changed")
    }
  }
}

/// What a launch check found on a session no agent has joined from (docs/needs-you.md#not-joined): why its CLI has not
/// joined, as far as the screen says. Each case names the rule of the screen patterns (or the step) that decided.
public enum LaunchCheckOutcome: Equatable, Sendable {
  /// The CLI shows a login problem (a login rule); `text` is its words: the prompt's, when the screen reads as one (a
  /// sign-in menu), else the lines that show the problem.
  case login(text: String, rule: String)
  /// A prompt is on screen, with its words.
  case prompt(text: String, rule: String)
  /// Only a shell runs in the pane, and nothing on screen says why the CLI exited.
  case exited(rule: String)
  /// No reason on screen: the CLI waits at its composer or runs a turn.
  case clear(rule: String)
  /// Cannot tell (see PromptCheckOutcome.unknown).
  case unknown(rule: String)

  /// The state as the server takes it (src/shared/needs-you.ts promptCheckResultsSchema, `unjoined`).
  public var state: String {
    switch self {
    case .login: "login"
    case .prompt: "prompt"
    case .exited: "exited"
    case .clear: "clear"
    case .unknown: "unknown"
    }
  }

  public var rule: String {
    switch self {
    case .login(_, let rule), .prompt(_, let rule), .exited(let rule), .clear(let rule), .unknown(let rule): rule
    }
  }

  /// The words a login problem or a prompt shows; nil otherwise.
  public var text: String? {
    switch self {
    case .login(let text, _), .prompt(let text, _): text
    case .exited, .clear, .unknown: nil
    }
  }
}

/// When each session was last checked, so no session is read more than once per PromptCheck.minInterval.
struct PromptCheckLedger {
  static let maxSessions = 1024
  private var checked: [String: Date] = [:]

  /// Admits a check of the session `key` at `now`, or refuses one that comes too soon after the last.
  mutating func admit(_ key: String, at now: Date) -> Bool {
    checked = checked.filter { now.timeIntervalSince($0.value) < PromptCheck.minInterval }
    guard checked[key] == nil else { return false }
    if checked.count >= Self.maxSessions, let oldest = checked.min(by: { $0.value < $1.value }) { checked[oldest.key] = nil }
    checked[key] = now
    return true
  }
}

extension TerminalBroker {
  /// Reads `session`'s active pane, on its host or this Mac, only while it is still the session tmux created at
  /// `expect.createdAt`, and says whether a prompt is on screen, with its words. Read-only. The broker log names the
  /// session, the outcome and the rule that decided, never the screen.
  public func checkPrompt(_ session: SessionName, expect: BrokerSessionExpectation) async -> PromptCheckOutcome {
    let outcome = await promptOutcome(session, expect: expect)
    let host = expect.host.flatMap { id in deps.remoteHosts?.brokerHosts.first { $0.id == id }?.label }
    deps.log("[broker] prompt check of \(session)\(host.map { " on \($0)" } ?? ""): \(outcome.state) (rule \(outcome.rule), " +
             "patterns v\(CLIScreenPatterns.current.version))")
    return outcome
  }

  private func promptOutcome(_ session: SessionName, expect: BrokerSessionExpectation) async -> PromptCheckOutcome {
    guard promptChecks.admit("\(expect.host ?? "")/\(session)", at: deps.scheduler.now()) else {
      return .unknown(rule: "check.rate-limited")
    }
    guard let reader = await paneReader(session, expect: expect) else { return .unknown(rule: "host.unreachable") }
    let target: WakeTarget
    switch await reader.target() {
    case .failure(let why): return .refused(why)
    case .success(let found): target = found
    }
    switch await reader.inspect(target) {
    case .refused(let why): return .refused(why)
    case .screen(let screen, let size):
      let decision = WakeScreen.decide(screen)
      switch decision.readiness {
      case .prompt:
        return .prompt(text: WakeScreen.promptText(screen).map(ScreenRedaction.keys) ?? "A prompt is on screen.", rule: decision.rule)
      case .ready where size.rows < PromptCheck.turnMinRows || size.columns < PromptCheck.turnMinColumns:
        return .clear(rule: "pane.small")
      case .ready, .busy: return .clear(rule: decision.rule)
      case .unknown: return .unknown(rule: decision.rule)
      }
    }
  }

  /// Reads `session`'s active pane as `checkPrompt` does (the same steps, the same once a minute per session), for a
  /// launch no agent has joined from (docs/needs-you.md#not-joined), and says why its CLI has not joined as far as the
  /// screen tells: a login problem (the login rules, read here only, also on what a CLI that exited left on screen), a
  /// prompt, an exit, or none. Read-only; the log names the session, the outcome and the rule, never the screen.
  public func checkLaunch(_ session: SessionName, expect: BrokerSessionExpectation) async -> LaunchCheckOutcome {
    let outcome = await launchOutcome(session, expect: expect)
    let host = expect.host.flatMap { id in deps.remoteHosts?.brokerHosts.first { $0.id == id }?.label }
    deps.log("[broker] launch check of \(session)\(host.map { " on \($0)" } ?? ""): \(outcome.state) (rule \(outcome.rule), " +
             "patterns v\(CLIScreenPatterns.current.version))")
    return outcome
  }

  private func launchOutcome(_ session: SessionName, expect: BrokerSessionExpectation) async -> LaunchCheckOutcome {
    guard promptChecks.admit("\(expect.host ?? "")/\(session)", at: deps.scheduler.now()) else {
      return .unknown(rule: "check.rate-limited")
    }
    guard let reader = await paneReader(session, expect: expect) else { return .unknown(rule: "host.unreachable") }
    let target: WakeTarget
    switch await reader.target() {
    case .failure(let why): return .unknown(rule: PromptCheckOutcome.refused(why).rule)
    case .success(let found): target = found
    }
    switch await reader.read(target) {
    case .failure(let why): return .unknown(rule: PromptCheckOutcome.refused(why).rule)
    case .success(let read):
      let decision = WakeScreen.decide(read.screen)
      // A launch's dialog may show the ticket it joins with, unused yet: no key or ticket leaves the broker.
      let prompt = (!read.shell && decision.readiness == .prompt ? WakeScreen.promptText(read.screen) : nil).map(ScreenRedaction.keys)
      if let login = WakeScreen.login(read.screen) { return .login(text: prompt ?? ScreenRedaction.keys(login.text), rule: login.rule) }
      if read.shell { return .exited(rule: "pane.shell") }
      switch decision.readiness {
      case .prompt: return .prompt(text: prompt ?? "A prompt is on screen.", rule: decision.rule)
      case .ready, .busy: return .clear(rule: decision.rule)
      case .unknown: return .unknown(rule: decision.rule)
      }
    }
  }

  /// The pane reads of `session` where it runs: this Mac's tmux, or its host's while the host is ready. Nil when that
  /// tmux cannot be asked.
  func paneReader(_ session: SessionName, expect: BrokerSessionExpectation) async -> PaneReader? {
    if let hostID = expect.host {
      guard let host = deps.remoteHosts?.brokerHosts.first(where: { $0.id == hostID }), host.ready,
            let found = await tmuxOnHost(host) else { return nil }
      return PaneReader(session: session, createdAt: expect.createdAt, tmux: found, place: host.label,
                        run: { [weak self] arguments in await self?.runOnHost(host, arguments, tmux: found) })
    }
    guard let found = tmux else { return nil }
    return PaneReader(session: session, createdAt: expect.createdAt, tmux: found, place: "this Mac's tmux",
                      run: { [weak self] arguments in await self?.run(found, arguments) })
  }

  /// The debug action of Hivemind Server's menu (docs/needs-you.md#screen-patterns): `session`'s active pane as a
  /// redacted test fixture, with what the patterns make of it. Only the bottom lines the patterns read are kept.
  public func screenFixture(_ session: SessionName, expect: BrokerSessionExpectation, redaction: ScreenRedaction,
                            at date: Date) async -> Result<ScreenFixture, BrokerProtocolError> {
    guard let reader = await paneReader(session, expect: expect) else {
      return .failure(BrokerProtocolError(.internal, "cannot reach the tmux of \(session)"))
    }
    let target: WakeTarget
    switch await reader.target() {
    case .failure(let why): return .failure(why.error(agent: "its agent", session: session))
    case .success(let found): target = found
    }
    switch await reader.inspect(target) {
    case .refused(let why): return .failure(why.error(agent: "its agent", session: session))
    case .screen(let screen, _):
      deps.log("[broker] saved the screen of \(session) as a test fixture")
      return .success(ScreenFixture(screen: screen, redaction: redaction, at: date))
    }
  }
}
