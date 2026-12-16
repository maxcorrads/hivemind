import Foundation

// Needs you's Wake up (docs/needs-you.md#wake-up) on the broker's side. A stalled agent's CLI is asked to call `wait`
// by typing one line and Return into its own session, and only while that CLI waits at its input composer: with a
// question, menu, approval or permission prompt on screen, the keys would answer it, and Return would pick its
// highlighted choice. So the broker
//
// 1. finds the session's active pane and binds every later step to that pane's id (`%N`), checking at each step, in
//    the same tmux call, that the pane is still that session's (its name and creation time): a pane switch or a
//    session made again under the name is another target, and nothing is typed or pressed there;
// 2. reads the pane (WakeScreen) and types only when its CLI runs (not a bare shell left after it exited), the pane
//    is not scrolled back, no prompt is on screen, no turn runs, and Codex's composer with its footer or Claude Code's
//    input box is there; when unsure, it refuses;
// 3. types the line, waits a moment, reads the pane again, and presses Return only when the composer holds exactly the
//    line and still no prompt is on screen; otherwise the line stays typed and unsent, and the answer says so.
//
// What remains is the moment between the last read and Return (one tmux call, tens of milliseconds here, an SSH round
// trip on a host): a prompt that appears exactly then takes the Return.

/// What a stalled agent's terminal shows, as far as Wake up is concerned.
public enum WakeReadiness: Equatable, Sendable {
  /// Its CLI waits at its input composer, and nothing on screen asks anything.
  case ready
  /// A question, menu, approval or permission prompt, or another overlay that keys would answer, is on screen.
  case prompt
  /// A turn is running ("esc to interrupt").
  case busy
  /// Nothing Wake up recognizes as Codex's composer or Claude Code's input box.
  case unknown
}

/// Reads a captured pane (`capture-pane -p`, the visible screen) of Codex or Claude Code. Conservative on purpose: what
/// it does not recognize is `unknown`, and a word of a prompt anywhere near the composer is a prompt.
public enum WakeScreen {
  /// How many lines from the bottom it reads: the composer, its footer and whatever took their place. The conversation
  /// above is the agent's own text, which may well ask questions of its own.
  nonisolated public static let bottomLines = 24

  /// Words of prompts and overlays of both CLIs (lowercased): approvals and permission dialogs, trust and update
  /// questions, pickers and menus, and their key hints. None of them is in an idle composer's footer or in the line
  /// Wake up types.
  nonisolated static let promptWords = [
    "do you want", "would you like", "do you trust", "allow command", "allow this", "don't ask again", "dont ask again",
    "what to do differently", "press enter", "enter to confirm", "enter to select", "enter to submit", "enter to continue",
    "esc to cancel", "esc to exit", "esc to go back", "esc to close", "esc to dismiss", "to navigate", "to select",
    "(y/n)", "[y/n]", "y/n)", "(yes/no)", "update available", "update now", "select model", "select a model",
  ]
  /// A turn running: both CLIs say how to interrupt it.
  nonisolated static let busyWords = ["esc to interrupt", "to interrupt)"]
  /// An idle composer's footer: Codex's key hints or context left, Claude Code's shortcuts hint or mode line.
  nonisolated static let footerWords = [
    "context left", "for shortcuts", "⏎ send", "newline", "shift+tab to cycle", "accept edits on", "plan mode on",
    "bypass permissions on", "auto-accept",
  ]
  /// The composer's prompt characters: Claude Code's ">", Codex's "›" (older Codex "▌").
  nonisolated static let promptCharacters: Set<Character> = [">", "›", "▌", "❯"]
  /// Box and rule characters around Claude Code's input box.
  nonisolated static let boxCharacters: Set<Character> = ["│", "┃", "╭", "╮", "╰", "╯", "─", "━", "┄", "┈", "╌", "═", "|"]

  /// The pane's lines, trailing spaces and trailing blank lines dropped, the last `bottomLines` of them.
  static func bottom(_ screen: String) -> [String] {
    var lines = screen.split(separator: "\n", omittingEmptySubsequences: false).map { String($0).trimmingTrailingSpaces }
    while lines.last?.isEmpty == true { lines.removeLast() }
    return Array(lines.suffix(bottomLines))
  }

  public static func assess(_ screen: String) -> WakeReadiness {
    let lines = bottom(screen)
    let composer = composerLine(lines)
    // Below the composer's box (or, without one, anywhere at the bottom): a prompt that took the composer's place shows
    // there, and a menu over it shows next to it.
    let from = composer.map { boxTop(lines, above: $0) } ?? 0
    let region = Array(lines[from...])
    if region.contains(where: isPromptLine) || lines.contains(where: isMenuOption) { return .prompt }
    if lines.contains(where: { line in busyWords.contains { line.lowercased().contains($0) } }) { return .busy }
    guard let composer, isComposer(lines, at: composer) else { return .unknown }
    return .ready
  }

  /// The composer's text (its first line after the prompt character, then its continuation lines), or nil when there
  /// is no composer.
  public static func composerText(_ screen: String) -> String? {
    let lines = bottom(screen)
    guard let start = composerLine(lines) else { return nil }
    var parts: [String] = []
    for (offset, line) in lines[start...].enumerated() {
      var text = Substring(line).drop { $0 == " " || boxCharacters.contains($0) }
      if offset == 0 { text = text.dropFirst().drop { $0 == " " } }
      while let last = text.last, last == " " || boxCharacters.contains(last) { text = text.dropLast() }
      if offset > 0 && (text.isEmpty || isRule(line) || isFooter(line)) { break }
      parts.append(String(text))
    }
    return parts.joined(separator: " ")
  }

  /// Whether the composer holds exactly `line` (letters and digits compared, so a TUI's wrapping, borders and spacing
  /// do not matter), and nothing else: not a draft of Human's with the line after it.
  public static func holds(_ line: String, in screen: String) -> Bool {
    guard let text = composerText(screen) else { return false }
    let key = { (value: String) in String(value.unicodeScalars.filter { $0.isASCII && CharacterSet.alphanumerics.contains($0) }) }
    return !key(line).isEmpty && key(text) == key(line)
  }

  /// The lowest line that starts with a prompt character (after a box border), not a numbered menu option.
  static func composerLine(_ lines: [String]) -> Int? {
    lines.indices.last { index in
      let text = lines[index].drop { $0 == " " || $0 == "│" || $0 == "┃" }
      guard let first = text.first, promptCharacters.contains(first) else { return false }
      let rest = text.dropFirst()
      return rest.isEmpty || rest.first == " " && !isMenuOption(lines[index])
    }
  }

  /// Where the composer's box starts: the rule or box top right above its line, else the line itself.
  static func boxTop(_ lines: [String], above index: Int) -> Int {
    index > 0 && isRule(lines[index - 1]) ? index - 1 : index
  }

  /// Codex's composer (a "›" or "▌" line with Codex's footer within a few lines below) or Claude Code's input box (a
  /// ">" line between rules or box edges, with its footer below or not).
  static func isComposer(_ lines: [String], at index: Int) -> Bool {
    let below = lines[(index + 1)...].prefix(8)
    if below.contains(where: isFooter) { return true }
    let ruleAbove = index > 0 && isRule(lines[index - 1])
    return ruleAbove && below.contains(where: isRule)
  }

  static func isRule(_ line: String) -> Bool {
    let text = line.trimmingCharacters(in: .whitespaces)
    let dashes = text.filter { $0 == "─" || $0 == "━" || $0 == "═" }.count
    return dashes >= 8 && text.allSatisfy { boxCharacters.contains($0) || $0 == " " }
  }

  static func isFooter(_ line: String) -> Bool {
    let lower = line.lowercased()
    return footerWords.contains { lower.contains($0) }
  }

  static func isPromptLine(_ line: String) -> Bool {
    let lower = line.lowercased()
    return promptWords.contains { lower.contains($0) } || isNumberedOption(line)
  }

  /// A menu's selected option: a pointer then a number ("❯ 1. Yes", "› 2. Skip", "▶ 1) Allow").
  static func isMenuOption(_ line: String) -> Bool {
    let text = line.drop { $0 == " " || $0 == "│" || $0 == "┃" }
    guard let first = text.first, ["❯", "›", "▶", "»", "→", ">"].contains(first) else { return false }
    return startsWithNumber(text.dropFirst().drop { $0 == " " })
  }

  /// Any option of a numbered list near the composer ("  2. Yes, and don't ask again").
  static func isNumberedOption(_ line: String) -> Bool {
    let text = line.drop { $0 == " " || $0 == "│" || $0 == "┃" }
    return startsWithNumber(text) || isMenuOption(line)
  }

  private static func startsWithNumber(_ text: Substring) -> Bool {
    let digits = text.prefix { $0.isASCII && $0.isNumber }
    guard !digits.isEmpty, digits.count <= 2 else { return false }
    let rest = text.dropFirst(digits.count)
    return rest.hasPrefix(". ") || rest.hasPrefix(") ")
  }
}

private extension String {
  var trimmingTrailingSpaces: String {
    var text = Substring(self)
    while let last = text.last, last == " " || last == "\t" { text = text.dropLast() }
    return String(text)
  }
}

/// The pane a wake acts on, by its id, and the session it must still belong to when each step runs.
public struct WakeTarget: Equatable, Sendable {
  /// tmux's pane id (`%N`).
  public let pane: String
  public let session: SessionName
  /// The session's creation time as tmux formats it (Unix seconds).
  public let createdSeconds: Int64

  public init?(pane: String, session: SessionName, createdSeconds: Int64) {
    guard pane.hasPrefix("%"), pane.count > 1, pane.dropFirst().allSatisfy({ $0.isASCII && $0.isNumber }), createdSeconds >= 0 else {
      return nil
    }
    self.pane = pane
    self.session = session
    self.createdSeconds = createdSeconds
  }

  /// True in tmux (`if-shell -F`) only for this pane of this session: a pane id tmux could not find resolves to another
  /// pane, and a session made again under the name has another creation time. Every value is a fixed token.
  public var condition: String {
    "#{&&:#{==:#{pane_id},\(pane)},#{&&:#{==:#{session_name},\(session.rawValue)},#{==:#{session_created},\(createdSeconds)}}}"
  }
}

/// The markers a wake's tmux calls print, so the broker knows which branch ran.
public enum WakeMarker {
  nonisolated public static let typed = "hivemind-wake-typed"
  nonisolated public static let entered = "hivemind-wake-entered"
  nonisolated public static let changed = "hivemind-wake-changed"
}

extension TmuxCommand {
  /// What `pane`'s first line of `wakeInspect` reads: the pane, its session, whether it runs, whether it is scrolled back
  /// (copy mode), and the command in front of it.
  nonisolated static let wakeHeader =
    "#{pane_id}|#{session_name}|#{session_created}|#{pane_dead}|#{pane_in_mode}|#{pane_current_command}"

  /// Wake up's first step: the active pane of the session's current window, with the session it belongs to.
  public func wakePane(_ name: SessionName) -> [String] {
    baseArguments + ["display-message", "-p", "-t", name.windowTarget, Self.wakeHeader]
  }

  /// The pane's state, then its visible screen, by its id only.
  public func wakeInspect(_ target: WakeTarget) -> [String] {
    baseArguments + ["display-message", "-p", "-t", target.pane, Self.wakeHeader, ";", "capture-pane", "-p", "-t", target.pane]
  }

  /// The line, held in a buffer of its own (so no word of it is ever read as a command or a format), pasted into the
  /// pane only while it is still the target's, then the buffer deleted. Prints WakeMarker.typed or .changed.
  public func wakeType(_ target: WakeTarget, text: String, buffer: String) -> [String] {
    baseArguments + [
      "set-buffer", "-b", buffer, "--", Self.argument(text),
      ";", "if-shell", "-F", "-t", target.pane, target.condition,
      "paste-buffer -d -b \(buffer) -t \(target.pane) ; display-message -p \(WakeMarker.typed)",
      "delete-buffer -b \(buffer) ; display-message -p \(WakeMarker.changed)",
    ]
  }

  /// Return, into the pane only while it is still the target's. Prints WakeMarker.entered or .changed.
  public func wakeEnter(_ target: WakeTarget) -> [String] {
    baseArguments + [
      "if-shell", "-F", "-t", target.pane, target.condition,
      "send-keys -t \(target.pane) Enter ; display-message -p \(WakeMarker.entered)",
      "display-message -p \(WakeMarker.changed)",
    ]
  }

  /// A wake's buffer, deleted after a type that did not reach the paste.
  public func deleteBuffer(_ buffer: String) -> [String] {
    baseArguments + ["delete-buffer", "-b", buffer]
  }
}

/// Why a wake typed nothing, in the words the card shows.
public enum WakeRefusal: Equatable, Sendable {
  /// The session or its pane is not the one the card names any more.
  case changed
  /// The host or tmux could not be asked.
  case unreachable(String)
  /// The host's sessions could not be listed just now.
  case notListed(host: String)
  case prompt
  case busy
  case unknown
  /// Only a shell runs in the pane: the CLI exited.
  case shell
  /// The pane is in copy mode: keys would scroll it, not reach the CLI.
  case scrolled
  /// The request waited longer than BrokerWake.maxAge to run.
  case expired
  /// The same request (its token) came again.
  case duplicate
  /// Another wake of this session runs now.
  case running

  public func error(agent: String, session: SessionName) -> BrokerProtocolError {
    switch self {
    case .changed: BrokerProtocolError(.noSuchSession, "\(session) is no longer \(agent)'s session you saw; nothing was typed")
    case .unreachable(let what): BrokerProtocolError(.internal, "cannot reach \(what) to type into \(session); nothing was typed")
    case .notListed(let host):
      BrokerProtocolError(.internal, "the sessions of \(host) could not be listed just now, so nothing was typed into \(session)")
    case .prompt: BrokerProtocolError(.notReady, "\(agent) is showing a prompt in its terminal: open it to answer")
    case .busy: BrokerProtocolError(.notReady, "\(agent) is in the middle of a turn in its terminal: open it to see what it is doing")
    case .unknown:
      BrokerProtocolError(.notReady, "Hivemind cannot tell whether \(agent) is waiting at its prompt: open its terminal to check")
    case .shell:
      BrokerProtocolError(.notReady, "\(agent)'s CLI is no longer running in \(session), only a shell is left there: resume it instead")
    case .scrolled:
      BrokerProtocolError(.notReady, "\(agent)'s terminal is scrolled back (tmux copy mode): open it and leave copy mode first")
    case .expired: BrokerProtocolError(.notReady, "the wake-up waited too long to run, so nothing was typed: try again")
    case .duplicate: BrokerProtocolError(.notReady, "this wake-up was already received; nothing more was typed")
    case .running: BrokerProtocolError(.notReady, "a wake-up of \(session) is already under way")
    }
  }
}

/// The wakes a broker has seen: each request's token for a while, so a repeat types nothing, and the sessions being
/// woken now, so two wakes of one session never interleave.
struct WakeLedger {
  /// How long a token is remembered, and the most remembered.
  static let memory: TimeInterval = 600
  static let maxTokens = 512
  private var tokens: [String: Date] = [:]
  private var running: Set<String> = []

  /// Admits `token` for the session `key` at `now`, or says why not.
  mutating func admit(token: String, key: String, at now: Date) -> WakeRefusal? {
    tokens = tokens.filter { now.timeIntervalSince($0.value) < Self.memory }
    if tokens[token] != nil { return .duplicate }
    if running.contains(key) { return .running }
    if tokens.count >= Self.maxTokens, let oldest = tokens.min(by: { $0.value < $1.value }) { tokens[oldest.key] = nil }
    tokens[token] = now
    running.insert(key)
    return nil
  }

  mutating func finish(key: String) { running.remove(key) }
}

/// One wake, step by step, against one tmux (this Mac's or a host's): `run` makes a tmux call there and gives its result,
/// or nil when it could not be asked (a host that stopped answering: nothing is known of what the call did).
@MainActor
struct WakeProcedure {
  enum Result: Equatable {
    case woken(WakeOutcome)
    case refused(WakeRefusal)
  }

  /// The processes a pane shows when its CLI is gone and only the session's shell is left.
  nonisolated static let shells: Set<String> = ["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "login"]

  let session: SessionName
  let wake: BrokerWake
  let tmux: TmuxCommand
  /// Where the tmux runs, for a refusal's words ("this Mac's tmux", a host's label).
  let place: String
  let run: @MainActor ([String]) async -> TmuxResult?
  /// The moment between the line and the second read, which lets the CLI take the line in.
  let pause: @MainActor () async -> Void
  let now: @MainActor () -> Date
  /// The buffer the line goes through: unique to this wake.
  let buffer: String

  func perform() async -> Result {
    // 1. The pane, by name once, then only by its id.
    guard let found = await run(tmux.wakePane(session)) else { return .refused(.unreachable(place)) }
    guard found.succeeded, let header = Header(found.stdout), header.session == session.rawValue,
          header.createdSeconds * 1000 == wake.expect.createdAt,
          let target = WakeTarget(pane: header.pane, session: session, createdSeconds: header.createdSeconds) else {
      return .refused(.changed)
    }
    // 2. Ready for the line?
    switch await inspect(target) {
    case .refused(let why): return .refused(why)
    case .screen(let screen):
      switch WakeScreen.assess(screen) {
      case .ready: break
      case .prompt: return .refused(.prompt)
      case .busy: return .refused(.busy)
      case .unknown: return .refused(.unknown)
      }
    }
    // 3. Not after Human stopped waiting for it.
    guard !wake.expired(at: now()) else { return .refused(.expired) }
    guard let typed = await run(tmux.wakeType(target, text: wake.text, buffer: buffer)) else { return .woken(.unknown) }
    guard typed.stdout.contains(WakeMarker.typed) else {
      _ = await run(tmux.deleteBuffer(buffer))
      return .refused(.changed)
    }
    // 4. The composer holds the line, and nothing asks anything: only then Return.
    await pause()
    guard case .screen(let screen) = await inspect(target), WakeScreen.assess(screen) == .ready,
          WakeScreen.holds(wake.text, in: screen) else { return .woken(.notSent) }
    guard let entered = await run(tmux.wakeEnter(target)) else { return .woken(.unknown) }
    return .woken(entered.stdout.contains(WakeMarker.entered) ? .sent : .notSent)
  }

  private enum Inspection { case screen(String), refused(WakeRefusal) }

  /// The pane's state and screen, refused unless it is still the target's, runs a CLI and is not scrolled back.
  private func inspect(_ target: WakeTarget) async -> Inspection {
    guard let read = await run(tmux.wakeInspect(target)) else { return .refused(.unreachable(place)) }
    let lines = read.stdout.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    guard read.succeeded, let first = lines.first, let header = Header(String(first)), header.pane == target.pane,
          header.session == target.session.rawValue, header.createdSeconds == target.createdSeconds, !header.dead else {
      return .refused(.changed)
    }
    if header.inMode { return .refused(.scrolled) }
    if Self.shells.contains(header.command.trimmingCharacters(in: CharacterSet(charactersIn: "-"))) { return .refused(.shell) }
    return .screen(lines.count > 1 ? String(lines[1]) : "")
  }

  /// One line of TmuxCommand.wakeHeader.
  struct Header {
    let pane: String
    let session: String
    let createdSeconds: Int64
    let dead: Bool
    let inMode: Bool
    let command: String

    init?(_ line: String) {
      let fields = line.split(separator: "|", maxSplits: 5, omittingEmptySubsequences: false).map(String.init)
      guard fields.count == 6, let created = Int64(fields[2]) else { return nil }
      pane = fields[0]
      session = fields[1]
      createdSeconds = created
      dead = fields[3] != "0"
      inMode = fields[4] != "0"
      command = fields[5].trimmingCharacters(in: .whitespaces)
    }
  }
}
