import Foundation

// The CLI screen patterns (docs/needs-you.md#screen-patterns): the words and characters by which WakeScreen reads a
// pane of Codex or Claude Code, and the login problems a CLI shows before it joins (read for a launch no agent has joined
// from only). They are data, in src/shared/cli-screen-patterns.json, which the build embeds
// (Package.swift, `.embedInCode`): the same file the tests and the fixtures in src/shared/cli-screen-fixtures read. The
// reading itself (where the composer is, what is below it) stays in WakeScreen.

/// One version of the patterns.
public struct CLIScreenPatterns: Decodable, Equatable, Sendable {
  /// A word rule: any of its texts anywhere in a line (lowercased) makes the line a prompt's, a running turn's, an
  /// idle composer's footer, or a login problem's (`login`: read for a launch that has not joined, never for readiness).
  public struct Words: Decodable, Equatable, Sendable {
    public enum Kind: String, Decodable, Sendable { case prompt, busy, footer, login }
    public let id: String
    public let kind: Kind
    public let texts: [String]

    func matches(_ lowercased: String) -> Bool { texts.contains { lowercased.contains($0) } }
  }

  /// A rule decided by the shape of the screen, not by a word: named in the data file so the broker log can name it.
  public struct Structural: Decodable, Equatable, Sendable {
    public let id: String
  }

  public struct Characters: Decodable, Equatable, Sendable {
    public let composerPrompts: [String]
    public let borders: [String]
    public let box: [String]
    public let rule: [String]
    public let menuPointers: [String]
  }

  public let version: Int
  public let bottomLines: Int
  public let characters: Characters
  public let ruleMinLength: Int
  public let footerWithinLines: Int
  public let optionNumberMaxDigits: Int
  public let optionSeparators: [String]
  public let words: [Words]
  public let structural: [Structural]

  /// The patterns this build embeds. A file that does not decode (the tests make sure it does) leaves no rule at all:
  /// every screen then reads as unknown, and nothing is ever typed.
  nonisolated public static let current: CLIScreenPatterns = {
    (try? decode(Data(PackageResources.cli_screen_patterns_json))) ?? .empty
  }()

  public static func decode(_ data: Data) throws -> CLIScreenPatterns {
    try JSONDecoder().decode(CLIScreenPatterns.self, from: data)
  }

  nonisolated static let empty = CLIScreenPatterns(
    version: 0, bottomLines: 0,
    characters: Characters(composerPrompts: [], borders: [], box: [], rule: [], menuPointers: []),
    ruleMinLength: Int.max, footerWithinLines: 0, optionNumberMaxDigits: 0, optionSeparators: [], words: [], structural: [])

  /// Every rule id the data file names, words and structural ones.
  public var ruleIDs: Set<String> { Set(words.map(\.id) + structural.map(\.id)) }
}
