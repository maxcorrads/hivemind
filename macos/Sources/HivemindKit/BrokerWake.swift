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
public enum WakeReadiness: String, Equatable, Sendable {
  /// Its CLI waits at its input composer, and nothing on screen asks anything.
  case ready
  /// A question, menu, approval or permission prompt, or another overlay that keys would answer, is on screen.
  case prompt
  /// A turn is running ("esc to interrupt").
  case busy
  /// Nothing Wake up recognizes as Codex's composer or Claude Code's input box.
  case unknown
}

/// What the screen patterns made of a screen, and the rule that decided: an id of src/shared/cli-screen-patterns.json,
/// which the broker log names (docs/needs-you.md#screen-patterns).
public struct WakeDecision: Equatable, Sendable {
  public let readiness: WakeReadiness
  public let rule: String

  public init(_ readiness: WakeReadiness, rule: String) {
    self.readiness = readiness
    self.rule = rule
  }
}

/// A login problem a CLI shows on screen (docs/needs-you.md#not-joined): the login rule of the lowest line that shows
/// one, and the words of every such line, plain text, one screen line per line.
public struct ScreenLogin: Codable, Equatable, Sendable {
  public let rule: String
  public let text: String

  public init(rule: String, text: String) {
    self.rule = rule
    self.text = text
  }
}

/// Reads a captured pane (`capture-pane -p`, the visible screen) of Codex or Claude Code with the screen patterns
/// (CLIScreenPatterns). Conservative on purpose: what it does not recognize is `unknown`, and a word of a prompt
/// anywhere near the composer is a prompt.
public enum WakeScreen {
  /// How many lines from the bottom it reads: the composer, its footer and whatever took their place. The conversation
  /// above is the agent's own text, which may well ask questions of its own.
  public static var bottomLines: Int { CLIScreenPatterns.current.bottomLines }

  /// The readiness of `screen`, with the rule that decided.
  public static func decide(_ screen: String, patterns: CLIScreenPatterns = .current) -> WakeDecision {
    ScreenReader.reader(for: patterns).decide(screen)
  }

  public static func assess(_ screen: String) -> WakeReadiness { decide(screen).readiness }

  /// The composer's text (its first line after the prompt character, then its continuation lines), or nil when there
  /// is no composer.
  public static func composerText(_ screen: String) -> String? { ScreenReader.standard.composerText(screen) }

  /// Whether the composer holds exactly `line` (letters and digits compared, so a TUI's wrapping, borders and spacing
  /// do not matter), and nothing else: not a draft of Human's with the line after it.
  public static func holds(_ line: String, in screen: String) -> Bool {
    guard let text = composerText(screen) else { return false }
    let key = { (value: String) in String(value.unicodeScalars.filter { $0.isASCII && CharacterSet.alphanumerics.contains($0) }) }
    return !key(line).isEmpty && key(text) == key(line)
  }

  /// The words of the prompt on screen as plain text, one line of the screen per line, or nil when it shows none
  /// (docs/needs-you.md#waiting-at-its-terminal): from the line where a prompt rule matched, with the lines above it
  /// in the same box (or up to three lines of its paragraph), down to the bottom; box borders, blank lines and spaces
  /// around each line dropped. At most PromptCheck.maxLines lines and PromptCheck.maxText characters.
  public static func promptText(_ screen: String, patterns: CLIScreenPatterns = .current) -> String? {
    ScreenReader.reader(for: patterns).promptText(screen)
  }

  /// The login problem the bottom of `screen` shows, by the login rules, anywhere in those lines; nil when none. Read for
  /// a launch no agent has joined from only (docs/needs-you.md#not-joined): the conversation of an agent at work may well
  /// quote such words, so they never decide a readiness.
  public static func login(_ screen: String, patterns: CLIScreenPatterns = .current) -> ScreenLogin? {
    ScreenReader.reader(for: patterns).login(screen)
  }
}

/// The reading behind WakeScreen, with the patterns' characters and words at hand.
struct ScreenReader: Sendable {
  let patterns: CLIScreenPatterns
  private let promptCharacters: Set<Character>
  private let borderCharacters: Set<Character>
  private let boxCharacters: Set<Character>
  private let ruleCharacters: Set<Character>
  private let menuPointers: Set<Character>
  private let promptWords: [CLIScreenPatterns.Words]
  private let busyWords: [CLIScreenPatterns.Words]
  private let footerWords: [CLIScreenPatterns.Words]
  private let loginWords: [CLIScreenPatterns.Words]

  nonisolated static let standard = ScreenReader(.current)

  static func reader(for patterns: CLIScreenPatterns) -> ScreenReader {
    patterns == standard.patterns ? standard : ScreenReader(patterns)
  }

  init(_ patterns: CLIScreenPatterns) {
    let set = { (values: [String]) in Set(values.compactMap(\.first)) }
    self.patterns = patterns
    promptCharacters = set(patterns.characters.composerPrompts)
    borderCharacters = set(patterns.characters.borders)
    boxCharacters = set(patterns.characters.box)
    ruleCharacters = set(patterns.characters.rule)
    menuPointers = set(patterns.characters.menuPointers)
    promptWords = patterns.words.filter { $0.kind == .prompt }
    busyWords = patterns.words.filter { $0.kind == .busy }
    footerWords = patterns.words.filter { $0.kind == .footer }
    loginWords = patterns.words.filter { $0.kind == .login }
  }

  /// The pane's lines, trailing spaces and trailing blank lines dropped, the last `bottomLines` of them.
  func bottom(_ screen: String) -> [String] {
    var lines = screen.split(separator: "\n", omittingEmptySubsequences: false).map { String($0).trimmingTrailingSpaces }
    while lines.last?.isEmpty == true { lines.removeLast() }
    return Array(lines.suffix(max(0, patterns.bottomLines)))
  }

  func decide(_ screen: String) -> WakeDecision {
    let lines = bottom(screen)
    let composer = composerLine(lines)
    // Below the composer's box (or, without one, anywhere at the bottom): a prompt that took the composer's place shows
    // there, and a menu over it shows next to it.
    let from = composer.map { boxTop(lines, above: $0) } ?? 0
    for line in lines[from...] { if let rule = promptRule(line) { return WakeDecision(.prompt, rule: rule) } }
    let ready = composer.flatMap { readyRule(lines, composer: $0) }
    // A menu's pointer above the composer's box. Above an idle composer (its footer, or its box) it may as well be the
    // conversation's own text, a numbered line of the transcript ("› 1. …", "> 1. …"): no prompt to report, but nothing
    // Wake up may type over either, so it cannot tell.
    if lines[..<from].contains(where: isMenuOption) {
      return ready == nil ? WakeDecision(.prompt, rule: "menu.pointer-number") : WakeDecision(.unknown, rule: "menu.above-composer")
    }
    // A running turn's status, also when the pane's width broke its words onto the next line (a TUI's word wrap, or
    // the terminal's own): a line is read with the next one after it too.
    for (index, line) in lines.enumerated() {
      let lower = line.lowercased()
      let next = index + 1 < lines.count ? lines[index + 1].trimmingCharacters(in: .whitespaces).lowercased() : ""
      let read = next.isEmpty ? [lower] : [lower, lower + " " + next, lower + next]
      if let busy = busyWords.first(where: { words in read.contains(where: words.matches) }) { return WakeDecision(.busy, rule: busy.id) }
    }
    guard composer != nil else { return WakeDecision(.unknown, rule: "composer.none") }
    return ready.map { WakeDecision(.ready, rule: $0) } ?? WakeDecision(.unknown, rule: "composer.unrecognized")
  }

  /// The rule that shows the composer at `composer` idle: a footer word within a few lines below it, or a rule right
  /// above it and another below (Claude Code's input box). Nil when neither.
  private func readyRule(_ lines: [String], composer: Int) -> String? {
    let below = lines[(composer + 1)...].prefix(patterns.footerWithinLines)
    if let footer = below.lazy.compactMap(footerRule).first { return footer }
    return composer > 0 && isRule(lines[composer - 1]) && below.contains(where: isRule) ? "composer.box" : nil
  }

  func composerText(_ screen: String) -> String? {
    let lines = bottom(screen)
    guard let start = composerLine(lines) else { return nil }
    var parts: [String] = []
    for (offset, line) in lines[start...].enumerated() {
      var text = Substring(line).drop { $0 == " " || boxCharacters.contains($0) }
      if offset == 0 { text = text.dropFirst().drop { $0 == " " } }
      while let last = text.last, last == " " || boxCharacters.contains(last) { text = text.dropLast() }
      if offset > 0 && (text.isEmpty || isRule(line) || footerRule(line) != nil) { break }
      parts.append(String(text))
    }
    return parts.joined(separator: " ")
  }

  func promptText(_ screen: String) -> String? {
    let lines = bottom(screen)
    let composer = composerLine(lines)
    let from = composer.map { boxTop(lines, above: $0) } ?? 0
    // A menu above the composer's box counts only above one that is not idle, as in `decide`.
    let menu = composer.flatMap { readyRule(lines, composer: $0) } == nil ? lines.firstIndex(where: isMenuOption) : nil
    guard let first = lines.indices.first(where: { $0 >= from && promptRule(lines[$0]) != nil }) ?? menu else { return nil }
    var start = first
    if isBoxed(lines[first]) {
      // A dialog in a box: its whole content says what it asks (the command, the file).
      while start > 0, isBoxed(lines[start - 1]) { start -= 1 }
    } else {
      // Otherwise the paragraph right above, a few lines at most; a menu's question may stand one blank line above it.
      var taken = 0
      var blank = promptRule(lines[first]).map { $0 == "menu.pointer-number" || $0 == "prompt.numbered-option" } ?? true ? 1 : 0
      while start > 0, taken < 3, !isRule(lines[start - 1]) {
        if plain(lines[start - 1]).isEmpty {
          guard blank > 0, taken == 0 else { break }
          blank -= 1
        } else {
          taken += 1
        }
        start -= 1
      }
    }
    var kept: [String] = []
    var length = 0
    for line in lines[start...] {
      let text = plain(line).split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
      if text.isEmpty { continue }
      guard kept.count < PromptCheck.maxLines, length + text.count <= PromptCheck.maxText else { break }
      kept.append(text)
      length += text.count + 1
    }
    return kept.isEmpty ? nil : kept.joined(separator: "\n")
  }

  func login(_ screen: String) -> ScreenLogin? {
    var rule: String?
    var kept: [String] = []
    var length = 0
    for line in bottom(screen) {
      let lower = line.lowercased()
      guard let words = loginWords.first(where: { $0.matches(lower) }) else { continue }
      rule = words.id
      // Any run of spaces, a no-break space too (Claude Code draws "⎿" and its error with one between), is one space.
      let text = plain(line).split(whereSeparator: \.isWhitespace).joined(separator: " ")
      guard !text.isEmpty, !kept.contains(text), kept.count < PromptCheck.maxLines, length + text.count <= PromptCheck.maxText else { continue }
      kept.append(text)
      length += text.count + 1
    }
    guard let rule, !kept.isEmpty else { return nil }
    return ScreenLogin(rule: rule, text: kept.joined(separator: "\n"))
  }

  /// The lowest line that starts with a prompt character (after a box border), not a numbered menu option.
  func composerLine(_ lines: [String]) -> Int? {
    lines.indices.last { index in
      let text = lines[index].drop { $0 == " " || borderCharacters.contains($0) }
      guard let first = text.first, promptCharacters.contains(first) else { return false }
      let rest = text.dropFirst()
      return rest.isEmpty || rest.first == " " && !isMenuOption(lines[index])
    }
  }

  /// Where the composer's box starts: the rule or box top right above its line, else the line itself.
  func boxTop(_ lines: [String], above index: Int) -> Int {
    index > 0 && isRule(lines[index - 1]) ? index - 1 : index
  }

  func isRule(_ line: String) -> Bool {
    let text = line.trimmingCharacters(in: .whitespaces)
    let dashes = text.filter { ruleCharacters.contains($0) }.count
    return dashes >= patterns.ruleMinLength && text.allSatisfy { boxCharacters.contains($0) || $0 == " " }
  }

  func footerRule(_ line: String) -> String? {
    let lower = line.lowercased()
    return footerWords.first { $0.matches(lower) }?.id
  }

  /// The prompt rule a line matches: a prompt word, a menu's pointer and number, or a numbered option.
  func promptRule(_ line: String) -> String? {
    let lower = line.lowercased()
    if let words = promptWords.first(where: { $0.matches(lower) }) { return words.id }
    if isMenuOption(line) { return "menu.pointer-number" }
    if startsWithNumber(line.drop { $0 == " " || borderCharacters.contains($0) }) { return "prompt.numbered-option" }
    return nil
  }

  /// A menu's selected option: a pointer then a number ("❯ 1. Yes", "› 2. Skip", "▶ 1) Allow").
  func isMenuOption(_ line: String) -> Bool {
    let text = line.drop { $0 == " " || borderCharacters.contains($0) }
    guard let first = text.first, menuPointers.contains(first) else { return false }
    return startsWithNumber(text.dropFirst().drop { $0 == " " })
  }

  /// A line inside a box: it starts with a border after its indentation.
  private func isBoxed(_ line: String) -> Bool {
    line.drop { $0 == " " }.first.map(borderCharacters.contains) ?? false
  }

  /// A line without its indentation, its box borders and the spaces around them.
  private func plain(_ line: String) -> String {
    var text = Substring(line).drop { $0 == " " || boxCharacters.contains($0) }
    while let last = text.last, last == " " || boxCharacters.contains(last) { text = text.dropLast() }
    return String(text)
  }

  private func startsWithNumber(_ text: Substring) -> Bool {
    let digits = text.prefix { $0.isASCII && $0.isNumber }
    guard !digits.isEmpty, digits.count <= patterns.optionNumberMaxDigits else { return false }
    let rest = text.dropFirst(digits.count)
    return patterns.optionSeparators.contains { rest.hasPrefix($0) }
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
  /// (copy mode), its size (columns, rows), and the command in front of it.
  nonisolated static let wakeHeader =
    "#{pane_id}|#{session_name}|#{session_created}|#{pane_dead}|#{pane_in_mode}|#{pane_width}|#{pane_height}|#{pane_current_command}"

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
public enum WakeRefusal: Error, Equatable, Sendable {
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

/// The reads of one pane, against one tmux (this Mac's or a host's), that Wake up and the prompt check share: `run` makes
/// a tmux call there and gives its result, or nil when it could not be asked (a host that stopped answering).
@MainActor
struct PaneReader {
  /// The processes a pane shows when its CLI is gone and only the session's shell is left.
  nonisolated static let shells: Set<String> = ["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "login"]

  let session: SessionName
  /// When tmux created the session the caller means (Unix ms): another session made under the name is not it.
  let createdAt: Int64
  let tmux: TmuxCommand
  /// Where the tmux runs, for a refusal's words ("this Mac's tmux", a host's label).
  let place: String
  let run: @MainActor ([String]) async -> TmuxResult?

  /// The pane's visible screen, with its size; or why it was not read.
  enum Inspection { case screen(String, PaneSize), refused(WakeRefusal) }

  /// The session's active pane, by name once: every later step names only its id.
  func target() async -> Result<WakeTarget, WakeRefusal> {
    guard let found = await run(tmux.wakePane(session)) else { return .failure(.unreachable(place)) }
    guard found.succeeded, let header = Header(found.stdout), header.session == session.rawValue,
          header.createdSeconds * 1000 == createdAt,
          let target = WakeTarget(pane: header.pane, session: session, createdSeconds: header.createdSeconds) else {
      return .failure(.changed)
    }
    return .success(target)
  }

  /// The pane's state and screen, refused unless it is still the target's, runs a CLI and is not scrolled back.
  func inspect(_ target: WakeTarget) async -> Inspection {
    switch await read(target) {
    case .failure(let why): return .refused(why)
    case .success(let read): return read.shell ? .refused(.shell) : .screen(read.screen, read.size)
    }
  }

  /// The pane's screen and whether only a shell runs in it (its CLI exited), refused unless it is still the target's and
  /// not scrolled back. A launch check reads what a CLI left on screen when it exited (BrokerPromptCheck).
  func read(_ target: WakeTarget) async -> Result<PaneRead, WakeRefusal> {
    guard let read = await run(tmux.wakeInspect(target)) else { return .failure(.unreachable(place)) }
    let lines = read.stdout.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    guard read.succeeded, let first = lines.first, let header = Header(String(first)), header.pane == target.pane,
          header.session == target.session.rawValue, header.createdSeconds == target.createdSeconds, !header.dead else {
      return .failure(.changed)
    }
    if header.inMode { return .failure(.scrolled) }
    return .success(PaneRead(screen: lines.count > 1 ? String(lines[1]) : "",
                             shell: Self.shells.contains(header.command.trimmingCharacters(in: CharacterSet(charactersIn: "-"))),
                             size: PaneSize(columns: header.columns, rows: header.rows)))
  }

  /// A pane's screen, whether only a shell runs in it, and its size.
  struct PaneRead {
    let screen: String
    let shell: Bool
    let size: PaneSize
  }

  /// One line of TmuxCommand.wakeHeader.
  struct Header {
    let pane: String
    let session: String
    let createdSeconds: Int64
    let dead: Bool
    let inMode: Bool
    let columns: Int
    let rows: Int
    let command: String

    init?(_ line: String) {
      let fields = line.split(separator: "|", maxSplits: 7, omittingEmptySubsequences: false).map(String.init)
      guard fields.count == 8, let created = Int64(fields[2]), let columns = Int(fields[5]), let rows = Int(fields[6]) else { return nil }
      pane = fields[0]
      session = fields[1]
      createdSeconds = created
      dead = fields[3] != "0"
      inMode = fields[4] != "0"
      self.columns = columns
      self.rows = rows
      command = fields[7].trimmingCharacters(in: .whitespaces)
    }
  }
}

/// A pane's size as tmux reports it: what it shows of a CLI's screen.
struct PaneSize: Equatable, Sendable {
  let columns: Int
  let rows: Int
}

/// One wake, step by step, against one tmux (this Mac's or a host's).
@MainActor
struct WakeProcedure {
  enum Result: Equatable {
    case woken(WakeOutcome)
    case refused(WakeRefusal)
  }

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
  /// The broker log: what the screen patterns decided, by rule, never the line or the screen.
  let log: @MainActor (String) -> Void

  private var reader: PaneReader { PaneReader(session: session, createdAt: wake.expect.createdAt, tmux: tmux, place: place, run: run) }

  func perform() async -> Result {
    // 1. The pane, by name once, then only by its id.
    let target: WakeTarget
    switch await reader.target() {
    case .failure(let why): return .refused(why)
    case .success(let found): target = found
    }
    // 2. Ready for the line?
    switch await reader.inspect(target) {
    case .refused(let why): return .refused(why)
    case .screen(let screen, _):
      let decision = WakeScreen.decide(screen)
      log("[broker] wake-up of \(session): the screen reads \(decision.readiness.rawValue) (rule \(decision.rule), " +
          "patterns v\(CLIScreenPatterns.current.version))")
      switch decision.readiness {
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
    guard case .screen(let screen, _) = await reader.inspect(target) else { return .woken(.notSent) }
    let decision = WakeScreen.decide(screen)
    guard decision.readiness == .ready, WakeScreen.holds(wake.text, in: screen) else {
      log("[broker] wake-up of \(session): Return held back, the screen reads \(decision.readiness.rawValue) (rule \(decision.rule))" +
          (decision.readiness == .ready ? " but the composer does not hold exactly the line" : ""))
      return .woken(.notSent)
    }
    guard let entered = await run(tmux.wakeEnter(target)) else { return .woken(.unknown) }
    return .woken(entered.stdout.contains(WakeMarker.entered) ? .sent : .notSent)
  }
}
