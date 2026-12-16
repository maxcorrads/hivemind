import Foundation

// A named Codex or Claude account a launch runs under (docs/accounts.md;
// web: src/shared/accounts.ts, which checks the same path and command rules
// and builds the same variables; src/shared/account-paths.vectors.json keeps
// the two in step). The Node server resolves the account from its catalog; the broker
// only receives the result and never reads the catalog. HiveMind keeps paths
// only: the login itself stays in the account's directory or the Keychain.

/// The account a launch resolved to. `homePath` is the account's own
/// directory, where its login lives ("" = the CLI's default, `~/.codex` /
/// `~/.claude`); `command` is what the account runs ("" = its driver's own
/// `codex` / `claude`).
public struct LaunchAccount: Codable, Equatable, Sendable {
  public enum Driver: String, Codable, Sendable, CaseIterable {
    case codex, claude

    /// The variable that points the CLI at the account's directory.
    public var variable: String {
      switch self {
      case .codex: "CODEX_HOME"
      case .claude: "CLAUDE_CONFIG_DIR"
      }
    }

    /// Every variable that decides which login the CLI uses. The broker sets
    /// the account's own and unsets the rest: a login shell's `.zshrc` could
    /// export them, and a token variable outranks the directory's login.
    public var controlledNames: [String] {
      switch self {
      case .codex: ["CODEX_HOME", "CODEX_SQLITE_HOME", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]
      case .claude: ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]
      }
    }

    /// The directory when `homePath` is empty.
    public var defaultHome: String {
      switch self {
      case .codex: "~/.codex"
      case .claude: "~/.claude"
      }
    }
  }

  /// UTF-16 code units, as the page counts them.
  public static let maxLabelLength = 80
  /// UTF-8 bytes of one path (macOS PATH_MAX).
  public static let maxPathBytes = 1024
  /// UTF-8 bytes of an id.
  public static let maxIDBytes = 64
  /// UTF-16 code units of a command, as the page counts them.
  public static let maxCommandLength = 200

  public let id: String
  public let driver: Driver
  public let label: String
  public let homePath: String
  /// The command the account names (docs/accounts.md, "Command"): a CLI
  /// wrapper or an alias that a launch under it runs in place of its
  /// driver's own. "" is the driver's own; the driver's name is kept as "",
  /// so an account that names no command equals, and travels as, one from
  /// before the field.
  public let command: String

  public init(id: String, driver: Driver, label: String, homePath: String, command: String = "") {
    self.id = id
    self.driver = driver
    self.label = label
    self.homePath = homePath
    self.command = command == driver.rawValue ? "" : command
  }

  private enum Keys: String, CodingKey { case id, driver, label, homePath, command }
  private enum LegacyKeys: String, CodingKey { case shadowPath }

  /// The four fields are required strings; `command` may be absent, and is
  /// a string when it is there. `shadowPath` is what a release before #475
  /// sent: a string when it is there, and when it names a folder that folder
  /// is the account's home, as migration 60 made it in the catalog
  /// (`legacyHome`). A launch the server queued before the upgrade still
  /// carries it.
  public init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: Keys.self)
    let legacy = try decoder.container(keyedBy: LegacyKeys.self)
    let homePath = try container.decode(String.self, forKey: .homePath)
    let shadowPath = legacy.contains(.shadowPath) ? try legacy.decode(String.self, forKey: .shadowPath) : nil
    self.init(
      id: try container.decode(String.self, forKey: .id), driver: try container.decode(Driver.self, forKey: .driver),
      label: try container.decode(String.self, forKey: .label), homePath: Self.legacyHome(homePath, shadowPath: shadowPath),
      command: container.contains(.command) ? try container.decode(String.self, forKey: .command) : "")
  }

  /// The home of an account a release before #475 sent with a `shadowPath`: the shadow's folder when it names one,
  /// since that is the folder its CLI read and where its login is; else `homePath`. validate() then checks it as any
  /// home path.
  static func legacyHome(_ homePath: String, shadowPath: String?) -> String {
    guard let shadowPath, !shadowPath.isEmpty else { return homePath }
    return shadowPath
  }

  /// `command` only when the account names one: an account on its driver's
  /// own command encodes as it did before the field, so a launcher journal
  /// entry written then still matches its command's digest.
  public func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: Keys.self)
    try container.encode(id, forKey: .id)
    try container.encode(driver, forKey: .driver)
    try container.encode(label, forKey: .label)
    try container.encode(homePath, forKey: .homePath)
    if !command.isEmpty { try container.encode(command, forKey: .command) }
  }

  /// The word that runs the account's CLI: the command it names, else its
  /// driver's own.
  public var executable: String { command.isEmpty ? driver.rawValue : command }

  /// Why `command` cannot be the command an account runs, or nil; the
  /// page's accountCommandProblem, message for message. "" is the driver's
  /// own. Otherwise one command as Software is: names of ASCII letters,
  /// digits and `. _ + -` joined by `/`, never starting with `-` and with no
  /// `.` or `..` part, at most 200 characters. It is one name or an absolute
  /// path, never a relative one: a launch runs in the project's folder and
  /// the usage probe in the home folder, so a relative path would name
  /// another program in each. It goes into shell text as written (the
  /// launch's command, the usage probe's script, the login hint), so nothing
  /// else may be in it. A command named for OpenCode is refused unless it is
  /// a Claude or Codex alias, as Software refuses it.
  public static func commandProblem(_ command: String) -> String? {
    guard !command.isEmpty else { return nil }
    guard command.utf16.count <= maxCommandLength else { return "a command is at most \(maxCommandLength) characters" }
    let shape = "a command is one name or path (letters, digits, . _ + - /)"
    let bytes = Array(command.utf8)
    let slash = UInt8(ascii: "/"), dot = UInt8(ascii: ".")
    guard bytes[0] != UInt8(ascii: "-") else { return shape }
    let plain = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-".utf8)
    let names = bytes[0] == slash ? bytes.dropFirst() : bytes[...]
    let parts = names.split(separator: slash, omittingEmptySubsequences: false)
    guard !parts.contains(where: { part in
      part.isEmpty || !part.allSatisfy(plain.contains) || part.elementsEqual([dot]) || part.elementsEqual([dot, dot])
    }) else { return shape }
    if bytes[0] != slash, parts.count > 1 { return "a command is a name or an absolute path, not a relative path" }
    let lowered = command.lowercased()
    if lowered.contains("opencode"), !lowered.contains("claude"), !lowered.contains("codex") { return "OpenCode is no longer supported" }
    return nil
  }

  /// Why `path` cannot be a home path, or nil; the page's
  /// accountPathProblem, message for message. "" is the default. Otherwise
  /// absolute or `~/…`, at most 1024 bytes, no control characters, no
  /// trailing `/`, no `//` and no `.` or `..` segment: Claude keys its
  /// keychain login to the exact string, so it is exported as written.
  /// Compared byte by byte, so a combining mark never hides a `/`.
  public static func pathProblem(_ path: String) -> String? {
    let bytes = Array(path.utf8)
    guard !bytes.isEmpty else { return nil }
    let slash = UInt8(ascii: "/"), dot = UInt8(ascii: ".")
    guard bytes[0] == slash || (bytes.count >= 2 && bytes[0] == UInt8(ascii: "~") && bytes[1] == slash) else {
      return "a path starts with / or ~/"
    }
    guard bytes.count <= maxPathBytes else { return "a path is at most \(maxPathBytes) bytes" }
    guard !path.unicodeScalars.contains(where: { $0.value < 0x20 || (0x7F...0x9F).contains($0.value) }) else {
      return "a path cannot hold control characters"
    }
    guard bytes.last != slash else { return "a path cannot end with /" }
    guard !zip(bytes, bytes.dropFirst()).contains(where: { $0 == slash && $1 == slash }) else { return "a path cannot hold //" }
    let segments = bytes.split(separator: slash, omittingEmptySubsequences: false)
    guard !segments.contains(where: { $0.elementsEqual([dot]) || $0.elementsEqual([dot, dot]) }) else {
      return "a path cannot hold a . or .. segment"
    }
    return nil
  }

  /// Throws bad-message naming the field when the id, the label, the path or
  /// the command breaks the page's rules.
  public func validate() throws(BrokerProtocolError) {
    try validate(field: "account")
  }

  /// validate(), naming the field as a launch carries it (`launches[0].account`).
  func validate(field: String) throws(BrokerProtocolError) {
    guard (1...Self.maxIDBytes).contains(id.utf8.count) else { throw .invalid("\(field).id", "must be 1–\(Self.maxIDBytes) bytes") }
    guard !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, label.utf16.count <= Self.maxLabelLength else {
      throw .invalid("\(field).label", "must be 1–\(Self.maxLabelLength) characters")
    }
    if let problem = Self.pathProblem(homePath) { throw .invalid("\(field).homePath", problem) }
    if let problem = Self.commandProblem(command) { throw .invalid("\(field).command", problem) }
  }

  /// The driver's controlled variables, for the launch script's `unset`.
  public var controlledNames: [String] { driver.controlledNames }

  /// Why a launch's variables cannot go with this account, or nil: any of
  /// the controlled names, compared without case, even for an account that
  /// sets no variable (nil = a launch with no variables). Names the variable
  /// as it was written, never a value; the page's accountEnvironmentConflict,
  /// message for message. The variables come in name order, the page's in
  /// insertion order: with two conflicts the two sides may name different
  /// ones (src/shared/account-environment.vectors.json).
  public func environmentConflict(in environment: LaunchEnvironment?) -> String? {
    let controlled = Set(controlledNames)
    guard let name = environment?.names.first(where: { controlled.contains($0.uppercased()) }) else { return nil }
    return "\(name) is managed by the account \(label); remove it."
  }

  /// The variable for the launch file, with a leading `~/` expanded with
  /// `home`; the page's accountEnvironment, pair for pair: `CODEX_HOME` or
  /// `CLAUDE_CONFIG_DIR` set to `homePath` when it is set. An empty
  /// `homePath` sets nothing, since an explicit `CLAUDE_CONFIG_DIR=~/.claude`
  /// is another login than the default.
  public func environment(home: String) -> [(name: String, value: String)] {
    homePath.isEmpty ? [] : [(driver.variable, expandingHome(homePath, home: home))]
  }

  /// Whether the variable needs the Mac's home: a path written `~/…`. With
  /// "~" standing in for the home, what the broker would expand still starts
  /// with `~/`.
  public var usesHome: Bool {
    environment(home: "~").contains { $0.value.unicodeScalars.starts(with: "~/".unicodeScalars) }
  }
}
