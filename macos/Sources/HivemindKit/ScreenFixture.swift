import Foundation

// A terminal screen as a test fixture (docs/needs-you.md#screen-patterns): the bottom lines the screen patterns read,
// redacted, with what the patterns made of them. Hivemind Server's Debug menu saves one from a live pane; the tests read
// every fixture in src/shared/cli-screen-fixtures with the current patterns. The format is JSON, shared with the
// TypeScript tests (src/shared/cli-screen-patterns.ts).

/// One fixture. `expect` is what the patterns decided when it was saved: check it, and correct it when they were wrong
/// (then the patterns need a change, and the fixture keeps them honest).
public struct ScreenFixture: Codable, Equatable, Sendable {
  /// This format's version.
  nonisolated public static let format = 1

  public struct Expect: Codable, Equatable, Sendable {
    public var readiness: String
    public var rule: String
    /// A prompt's words (WakeScreen.promptText), for a prompt only.
    public var text: String?
    /// The login problem the screen shows (WakeScreen.login), whatever its readiness; nil when none.
    public var login: ScreenLogin?

    public init(readiness: String, rule: String, text: String? = nil, login: ScreenLogin? = nil) {
      self.readiness = readiness
      self.rule = rule
      self.text = text
      self.login = login
    }
  }

  public var fixture: Int
  /// The version of the patterns that decided `expect`.
  public var patterns: Int
  public var note: String
  public var expect: Expect
  public var screen: [String]

  public init(fixture: Int = ScreenFixture.format, patterns: Int, note: String, expect: Expect, screen: [String]) {
    self.fixture = fixture
    self.patterns = patterns
    self.note = note
    self.expect = expect
    self.screen = screen
  }

  /// A fixture of `screen`: its bottom lines, redacted, and what the current patterns make of them.
  public init(screen: String, redaction: ScreenRedaction, at date: Date, patterns: CLIScreenPatterns = .current) {
    let reader = ScreenReader.reader(for: patterns)
    let lines = reader.bottom(screen).map(redaction.redact)
    let shown = lines.joined(separator: "\n")
    let decision = WakeScreen.decide(shown, patterns: patterns)
    let day = ISO8601DateFormatter.string(from: date, timeZone: TimeZone(identifier: "UTC")!, formatOptions: [.withFullDate])
    self.init(patterns: patterns.version,
              note: "Saved from Hivemind Server's Debug menu on \(day). Say what the screen shows, check expect, and check that "
                + "nothing private is left.",
              expect: Expect(readiness: decision.readiness.rawValue, rule: decision.rule,
                             text: decision.readiness == .prompt ? WakeScreen.promptText(shown, patterns: patterns) : nil,
                             login: WakeScreen.login(shown, patterns: patterns)),
              screen: lines)
  }

  /// The joined screen, as the patterns read it.
  public var shown: String { screen.joined(separator: "\n") }

  /// The name of the file a fixture saved at `date` goes to: its time only, so no session's, project's or agent's name
  /// ends up in it, nor in the repository it is meant for.
  public static func fileName(at date: Date) -> String { "screen-\(Int(date.timeIntervalSince1970)).json" }

  /// Pretty JSON with sorted keys, ending with a newline.
  public func encoded() throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(self) + Data("\n".utf8)
  }
}

/// What a fixture must not keep. Paths, addresses, links, network addresses, ids and keys go first; then every word that
/// is neither a word of the patterns nor a common word of the CLIs' dialogs becomes as many `x` (`X` for capitals), so a
/// fixture keeps its layout, its key words and its short numbers but no project, file, command, person or machine.
public struct ScreenRedaction: Sendable {
  /// This Mac's home folder, written `~`.
  public let home: String
  /// The login name, and other names to hide (the Mac's and the hosts' names): words that are masked whatever they are.
  public let names: [String]
  /// Words kept as they are (lowercased).
  public let vocabulary: Set<String>

  public init(home: String, names: [String], patterns: CLIScreenPatterns = .current) {
    self.home = home
    self.names = names.filter { !$0.isEmpty }
    vocabulary = Self.words(patterns.words.flatMap(\.texts).joined(separator: " ")).union(Self.common)
  }

  /// Words the CLIs' dialogs, composers and footers use.
  nonisolated static let common: Set<String> = words("""
    a an and are as at back be by can cancel claude code codex command commands confirm context continue create ctrl
    differently directory do done edit edits effort enter esc exit file files folder following for go has have help
    i in is it its left like make me mode model new no not now of off ok on once open or plan press proceed project quit
    read reject run running select send session shift shortcuts skip tab tell the these this to tool tokens trust try
    update use want what will with work working would write yes you your allow always ask again approve permission
    permissions bypass auto accept interrupt thinking newline transcript anything test tests passed failed
    """)

  public func redact(_ line: String) -> String {
    var text = line
    if !home.isEmpty { text = text.replacingOccurrences(of: home, with: "~") }
    for (pattern, replacement) in Self.replacements {
      text = pattern.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: replacement)
    }
    return mask(text)
  }

  /// Paths of other users, addresses, links, network addresses (IPv4, then IPv6 with `::` or four groups and more), ids and
  /// keys, in that order: an address's parts are short numbers, which `mask` would keep. Other ids and hashes are words
  /// outside the vocabulary: masked like any other (`mask`).
  nonisolated(unsafe) static let replacements: [(NSRegularExpression, String)] = [
    (#"(/(?:Users|home))/[^/\s]+"#, "$1/user"),
    (#"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, "user@example.com"),
    (#"\b[a-z][a-z0-9+.-]*://[^\s│┃]+"#, "https://example.com"),
    (#"(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9])"#, "192.0.2.1"),
    (#"(?<![0-9A-Za-z:])(?=[0-9A-Fa-f:]*::|(?:[0-9A-Fa-f]{1,4}:){3})(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z:])"#,
     "::1"),
    (#"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"#, "00000000-0000-0000-0000-000000000000"),
    (#"\b(?:hmc?_|sk-|ghp_|gho_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9_-]{6,}"#, "[key]"),
  ].map { (try! NSRegularExpression(pattern: $0.0), $0.1) }

  /// A key or ticket a screen may show: Hivemind's session keys (`hm_`) and launch tickets (`hmc_`), and the common API
  /// keys and tokens. One a dialog wrapped at the screen's edge goes on at the start of the next line: that part, when it
  /// holds a digit, goes too. The server redacts the same (src/shared/needs-you.ts redactKeys).
  nonisolated static let key = try! NSRegularExpression(
    pattern: #"\b(?:hmc?_|sk-|ghp_|gho_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9_-]{6,}(?:\n(?=[A-Za-z_-]*[0-9])[A-Za-z0-9_-]+)?"#)

  /// `text` with every key or ticket it shows written `[key]`: what a prompt or launch check reports of a screen
  /// (BrokerPromptCheck), where a launch's dialog may show the ticket it joins with before it is used.
  nonisolated public static func keys(_ text: String) -> String {
    key.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "[key]")
  }

  /// Every run of letters and digits that is a name to hide, or a word outside the vocabulary, masked; numbers of
  /// up to 3 digits (an option, a percentage) kept, longer ones zeroed.
  func mask(_ text: String) -> String {
    let hidden = Self.words(names.joined(separator: " "))
    var result = ""
    var word = ""
    func flush() {
      guard !word.isEmpty else { return }
      let lower = word.lowercased()
      let digitsOnly = word.allSatisfy { $0.isASCII && $0.isNumber }
      if digitsOnly {
        result += word.count <= 3 ? word : String(repeating: "0", count: word.count)
      } else if !hidden.contains(lower) && vocabulary.contains(lower) {
        result += word
      } else {
        result += String(word.map { $0.isNumber ? "0" : $0.isUppercase ? "X" : "x" })
      }
      word = ""
    }
    for character in text {
      if character.isLetter || character.isNumber { word.append(character) } else { flush(); result.append(character) }
    }
    flush()
    return result
  }

  static func words(_ text: String) -> Set<String> {
    Set(text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init))
  }
}
