import Foundation

// The Accounts sheet's Prepare on this Mac (docs/accounts.md#sheet, account.prepare): whether an account is logged in,
// told from the files its login leaves in its directory, none of them read but Claude's `.claude.json` top-level key.
// FileAccountLogins looks at the files; NoAccountLogins stays for the broker's tests and refuses.

/// What the broker asks when the Accounts sheet's Prepare runs on this Mac.
public protocol AccountLoginChecking {
  /// Whether `account` is logged in; `home` is the Mac's home, which expands a leading `~/`. Never throws: what went
  /// wrong is the answer's `error`.
  func check(_ account: LaunchAccount, home: String) -> AccountPreparation
}

/// What Prepare found (account.prepared): whether the account is logged in,
/// and why it is not ready, naming the fix. Never a token or a file's contents.
public struct AccountPreparation: Equatable, Sendable {
  /// Whether the account's directory holds a login; nothing is read.
  public let loggedIn: Bool
  /// Nil when the account is ready for its login.
  public let error: String?

  public init(loggedIn: Bool, error: String? = nil) {
    self.loggedIn = loggedIn
    self.error = error
  }

  public var ok: Bool { error == nil }
}

/// Tells a login from the files in the account's directory (its `homePath`, or the driver's default).
public struct FileAccountLogins: AccountLoginChecking {
  public init() {}

  public func check(_ account: LaunchAccount, home: String) -> AccountPreparation {
    let directory = URL(fileURLWithPath: expandingHome(account.homePath.isEmpty ? account.driver.defaultHome : account.homePath,
                                                       home: home))
    var loggedIn = Self.isLoggedIn(account.driver, directory: directory)
    // Without CLAUDE_CONFIG_DIR, Claude keeps `.claude.json` in the Mac home, next to `~/.claude`, not inside it.
    if !loggedIn, account.driver == .claude, account.homePath.isEmpty {
      loggedIn = Self.hasClaudeLogin(configFile: URL(fileURLWithPath: expandingHome("~/.claude.json", home: home)))
    }
    return AccountPreparation(loggedIn: loggedIn)
  }

  /// Codex: a regular `auth.json`. Claude: a regular `.credentials.json`, or a `.claude.json` with an `oauthAccount`.
  /// lstat only: a symlinked or missing file is not a login.
  static func isLoggedIn(_ driver: LaunchAccount.Driver, directory: URL) -> Bool {
    func regularFile(_ name: String) -> Bool {
      var info = stat()
      return lstat(directory.appendingPathComponent(name).path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFREG
    }
    switch driver {
    case .codex: return regularFile("auth.json")
    case .claude:
      return regularFile(".credentials.json") || hasClaudeLogin(configFile: directory.appendingPathComponent(".claude.json"))
    }
  }

  /// Whether a Claude `.claude.json` holds a login: a regular file (lstat) whose top-level `oauthAccount` key is
  /// present. Only the key is looked at, never its value.
  static func hasClaudeLogin(configFile: URL) -> Bool {
    var info = stat()
    guard lstat(configFile.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
          let data = FileManager.default.contents(atPath: configFile.path),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    return json["oauthAccount"] != nil
  }
}

/// A broker that cannot tell whether an account is logged in.
public struct NoAccountLogins: AccountLoginChecking {
  public init() {}

  public func check(_ account: LaunchAccount, home: String) -> AccountPreparation {
    AccountPreparation(loggedIn: false, error: "this broker cannot prepare accounts")
  }
}

/// `path` with a leading `~/` replaced by `home`, compared by scalar as LaunchAccount does.
func expandingHome(_ path: String, home: String) -> String {
  guard path.unicodeScalars.starts(with: "~/".unicodeScalars) else { return path }
  return (home.hasSuffix("/") ? String(home.dropLast()) : home) + String(path.unicodeScalars.dropFirst())
}

/// A path as the shell reads it: as written when it has no special characters, else single-quoted.
/// The same plain characters as the page's `shellPath` (src/shared/accounts.ts), so both show one command.
func shellWord(_ path: String) -> String {
  let plain = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./+@,:-")
  guard !path.allSatisfy({ plain.contains($0) }) else { return path }
  return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
}
