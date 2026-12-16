import Foundation
import Testing
@testable import HivemindKit

// A launch's account (docs/accounts.md): the same path and command rules, variables and conflicts as the page
// (src/shared/account-paths.vectors.json, src/shared/account-environment.vectors.json), validation and the wire shape.
// Pure values only.

private struct AccountVectors: Decodable {
  struct Invalid: Decodable {
    let path: String
    let problem: String
  }

  struct InvalidCommand: Decodable {
    let command: String
    let problem: String
  }

  struct Pair: Decodable, Equatable {
    let name: String
    let value: String
  }

  struct Case: Decodable {
    struct Account: Decodable {
      let driver: LaunchAccount.Driver
      let homePath: String
    }

    let account: Account
    let environment: [Pair]
  }

  let limits: [String: Int]
  let controlledEnv: [String: [String]]
  let validPaths: [String]
  let invalidPaths: [Invalid]
  let validCommands: [String]
  let invalidCommands: [InvalidCommand]
  let environments: [Case]

  static func load() throws -> AccountVectors {
    // macos/Tests/HivemindKitTests/ → the repository's src/shared/.
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("src/shared/account-paths.vectors.json")
    return try JSONDecoder().decode(AccountVectors.self, from: Data(contentsOf: url))
  }
}

private struct ConflictVectors: Decodable {
  struct Case: Decodable {
    struct Account: Decodable {
      let driver: LaunchAccount.Driver
      let label: String
      let homePath: String
    }

    let account: Account
    let environment: [String: String]
    let message: String?
  }

  let cases: [Case]

  static func load() throws -> ConflictVectors {
    // macos/Tests/HivemindKitTests/ → the repository's src/shared/.
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("src/shared/account-environment.vectors.json")
    return try JSONDecoder().decode(ConflictVectors.self, from: Data(contentsOf: url))
  }
}

private func account(_ driver: LaunchAccount.Driver = .codex, id: String = "00000000-0000-4000-8000-000000000001", label: String = "Work",
                     homePath: String = "", command: String = "") -> LaunchAccount {
  LaunchAccount(id: id, driver: driver, label: label, homePath: homePath, command: command)
}

/// validate()'s message, or nil when it passes.
private func problem(_ account: LaunchAccount) -> String? {
  do {
    try account.validate()
    return nil
  } catch {
    #expect(error.code == .badMessage)
    return error.message
  }
}

struct LaunchAccountTests {
  @Test func followsTheSamePathRulesAsThePage() throws {
    let vectors = try AccountVectors.load()
    #expect(vectors.limits["label"] == LaunchAccount.maxLabelLength)
    #expect(vectors.limits["path"] == LaunchAccount.maxPathBytes)
    #expect(vectors.controlledEnv == Dictionary(uniqueKeysWithValues: LaunchAccount.Driver.allCases.map { ($0.rawValue, $0.controlledNames) }))
    #expect(vectors.validPaths.count >= 20 && vectors.invalidPaths.count >= 25)
    for path in vectors.validPaths {
      #expect(LaunchAccount.pathProblem(path) == nil, "\(path.debugDescription)")
      #expect(problem(account(.claude, homePath: path)) == nil, "\(path.debugDescription)")
    }
    for invalid in vectors.invalidPaths {
      #expect(LaunchAccount.pathProblem(invalid.path) == invalid.problem, "\(invalid.path.debugDescription)")
      #expect(problem(account(homePath: invalid.path)) == "account.homePath: \(invalid.problem)")
      #expect(problem(account(.claude, homePath: invalid.path)) == "account.homePath: \(invalid.problem)")
    }
  }

  @Test func followsTheSameCommandRulesAsThePage() throws {
    let vectors = try AccountVectors.load()
    #expect(vectors.limits["command"] == LaunchAccount.maxCommandLength)
    #expect(vectors.validCommands.count >= 12 && vectors.invalidCommands.count >= 30)
    let plain = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._+-/")
    for command in vectors.validCommands {
      #expect(LaunchAccount.commandProblem(command) == nil, "\(command.debugDescription)")
      #expect(problem(account(.claude, command: command)) == nil, "\(command.debugDescription)")
      #expect(command.allSatisfy(plain.contains), "safe as shell text exactly as written: \(command.debugDescription)")
    }
    for invalid in vectors.invalidCommands {
      #expect(LaunchAccount.commandProblem(invalid.command) == invalid.problem, "\(invalid.command.debugDescription)")
      #expect(problem(account(command: invalid.command)) == "account.command: \(invalid.problem)", "\(invalid.command.debugDescription)")
    }
    let max = LaunchAccount.maxCommandLength
    #expect(LaunchAccount.commandProblem(String(repeating: "c", count: max)) == nil)
    #expect(LaunchAccount.commandProblem("/" + String(repeating: "c", count: max - 1)) == nil)
    #expect(LaunchAccount.commandProblem(String(repeating: "c", count: max + 1)) == "a command is at most 200 characters")
    // Counted as the page counts: 150 two-byte characters are within the length, so the shape is what is wrong.
    #expect(LaunchAccount.commandProblem(String(repeating: "é", count: 150)) == "a command is one name or path (letters, digits, . _ + - /)")
    // A launch runs in the project's folder and the usage probe in the home folder: a relative path would name another
    // program in each, so only a name or an absolute path is taken.
    #expect(LaunchAccount.commandProblem("tools/codex-work") == "a command is a name or an absolute path, not a relative path")
    #expect(LaunchAccount.commandProblem("/opt/tools/codex-work") == nil)
  }

  @Test func runsTheCommandItNamesElseItsDriversOwn() {
    #expect(account(.codex).executable == "codex")
    #expect(account(.claude).executable == "claude")
    #expect(account(.claude, command: "claude-work").executable == "claude-work")
    #expect(account(.codex, command: "/opt/tools/codex-work").executable == "/opt/tools/codex-work")
    // The driver's own name is no command of its own: the account equals, and travels as, one that names none.
    #expect(account(.codex, command: "codex") == account(.codex))
    #expect(account(.codex, command: "codex").command.isEmpty)
    #expect(account(.claude, command: "codex").command == "codex", "only its own driver's name")
    #expect(account(.claude, command: "claude-work") != account(.claude))
    // A login hint is text Human pastes into a shell: a command that is not one plain word never reaches it.
    #expect(account(.claude, command: "claude-work").loginExecutable == "claude-work")
    #expect(account(.claude, command: "claude; rm -rf ~").loginExecutable == "claude")
    #expect(account(.codex, homePath: "~/.codex-work", command: "codex-work").loginCommand == "CODEX_HOME=~/.codex-work codex-work login")
    #expect(account(.codex, homePath: "~/.codex-work", command: "$(id)").loginCommand == "CODEX_HOME=~/.codex-work codex login")
  }

  @Test func aPathIsAtMost1024Bytes() {
    let max = LaunchAccount.maxPathBytes
    #expect(LaunchAccount.pathProblem("/" + String(repeating: "a", count: max - 1)) == nil)
    #expect(LaunchAccount.pathProblem("~/" + String(repeating: "a", count: max - 2)) == nil)
    #expect(LaunchAccount.pathProblem("/" + String(repeating: "a", count: max)) == "a path is at most 1024 bytes")
    #expect(LaunchAccount.pathProblem("/" + String(repeating: "é", count: 511) + "a") == nil, "1,024 bytes in 513 characters")
    #expect(LaunchAccount.pathProblem("/" + String(repeating: "é", count: 512)) == "a path is at most 1024 bytes", "bytes, not characters")
  }

  @Test func buildsTheSameVariablesAsThePageWithTheHomeExpanded() throws {
    let vectors = try AccountVectors.load()
    #expect(vectors.environments.count >= 6)
    for item in vectors.environments {
      let launch = account(item.account.driver, homePath: item.account.homePath)
      let expected = item.environment.map { pair in
        AccountVectors.Pair(name: pair.name, value: pair.value.hasPrefix("~/") ? "/Users/test" + pair.value.dropFirst() : pair.value)
      }
      for home in ["/Users/test", "/Users/test/"] {
        let pairs = launch.environment(home: home).map { AccountVectors.Pair(name: $0.name, value: $0.value) }
        #expect(pairs == expected, "\(item.account.driver) \(item.account.homePath.debugDescription)")
      }
      for pair in launch.environment(home: "/Users/test") { #expect(launch.controlledNames.contains(pair.name)) }
    }
    // Only a leading "~/" is expanded, scalar by scalar.
    #expect(account(.claude, homePath: "/a/~/b").environment(home: "/h").map { $0.value } == ["/a/~/b"])
    #expect(account(.claude, homePath: "~/\u{301}x").environment(home: "/h").map { $0.value } == ["/h/\u{301}x"])
  }

  @Test func checksTheIdAndTheLabel() {
    #expect(problem(account()) == nil)
    #expect(problem(account(id: "")) == "account.id: must be 1–64 bytes")
    #expect(problem(account(id: String(repeating: "a", count: 65))) == "account.id: must be 1–64 bytes")
    #expect(problem(account(label: String(repeating: "x", count: 80))) == nil)
    #expect(problem(account(label: String(repeating: "😀", count: 40))) == nil, "80 UTF-16 code units, as the page counts")
    for label in ["", "   ", String(repeating: "x", count: 81), String(repeating: "😀", count: 41)] {
      #expect(problem(account(label: label)) == "account.label: must be 1–80 characters", "\(label.debugDescription)")
    }
    #expect(problem(account(.claude, homePath: "~/.claude")) == nil, "an account may name the default tree")
    #expect(problem(account(.codex, homePath: "~/.codex_personal")) == nil)
  }

  @Test func controlsItsDriversVariables() {
    for driver in LaunchAccount.Driver.allCases {
      #expect(account(driver).controlledNames == driver.controlledNames)
      #expect(driver.controlledNames.first == driver.variable)
    }
    #expect(LaunchAccount.Driver.codex.controlledNames == ["CODEX_HOME", "CODEX_SQLITE_HOME", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"])
    #expect(LaunchAccount.Driver.claude.controlledNames
      == ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"])
  }

  @Test func namesTheSameConflictsAsThePage() throws {
    let vectors = try ConflictVectors.load()
    #expect(vectors.cases.count >= 20)
    for driver in LaunchAccount.Driver.allCases {
      for name in driver.controlledNames {
        #expect(vectors.cases.contains(where: { item in
          item.account.driver == driver && item.environment[name] != nil
        }), "\(name)")
      }
    }
    for item in vectors.cases {
      let launch = account(item.account.driver, label: item.account.label, homePath: item.account.homePath)
      let environment = item.environment.isEmpty ? nil : try LaunchEnvironment(item.environment)
      #expect(launch.environmentConflict(in: environment) == item.message, "\(item.account.driver) \(item.environment)")
    }
  }

  @Test func travelsAsThePageSendsIt() throws {
    let json = #"{"driver":"claude","homePath":"~/.claude-work","id":"a1","label":"Claude work"}"#
    let decoded = try JSONDecoder().decode(LaunchAccount.self, from: Data(json.utf8))
    #expect(decoded == account(.claude, id: "a1", label: "Claude work", homePath: "~/.claude-work"))
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    #expect(String(decoding: try encoder.encode(decoded), as: UTF8.self) == json)
    // A sender before #475 adds a shadow path: empty, the account is its home's; naming a folder, that folder is the
    // account's home, as migration 73 made the catalog's (a launch queued before the upgrade still carries it).
    let older = #"{"driver":"claude","homePath":"~/.claude-work","id":"a1","label":"Claude work","shadowPath":""}"#
    #expect(try JSONDecoder().decode(LaunchAccount.self, from: Data(older.utf8)) == decoded)
    let shadow = #"{"driver":"claude","homePath":"","id":"a1","label":"Claude work","shadowPath":"~/.claude-work"}"#
    let moved = try JSONDecoder().decode(LaunchAccount.self, from: Data(shadow.utf8))
    #expect(moved == decoded)
    #expect(moved.environment(home: "/Users/me").map(\.value) == ["/Users/me/.claude-work"], "not the default login")
    #expect(String(decoding: try encoder.encode(moved), as: UTF8.self) == json)
    let codexShadow = #"{"driver":"codex","homePath":"~/.codex","id":"a1","label":"x","shadowPath":"/Users/me/codex work"}"#
    #expect(try JSONDecoder().decode(LaunchAccount.self, from: Data(codexShadow.utf8)).homePath == "/Users/me/codex work")
    // Its folder is checked as any home path.
    let relative = #"{"driver":"claude","homePath":"","id":"a1","label":"x","shadowPath":"claude-work"}"#
    #expect(problem(try JSONDecoder().decode(LaunchAccount.self, from: Data(relative.utf8)))?.hasPrefix("account.homePath:") == true)
    for bad in [
      #"{"driver":"claude","homePath":"","id":"a1","label":"x","shadowPath":7}"#,
      #"{"driver":"claude","homePath":"","id":"a1","label":"x","shadowPath":null}"#,
      #"{"driver":"cursor","homePath":"","id":"a1","label":"x"}"#,
      #"{"driver":"codex","id":"a1","label":"x"}"#,
      #"{"driver":"codex","homePath":null,"id":"a1","label":"x"}"#,
      #"{"command":null,"driver":"codex","homePath":"","id":"a1","label":"x"}"#,
      #"{"command":7,"driver":"codex","homePath":"","id":"a1","label":"x"}"#,
    ] {
      #expect(throws: DecodingError.self, "\(bad)") { try JSONDecoder().decode(LaunchAccount.self, from: Data(bad.utf8)) }
    }
  }

  @Test func carriesItsCommandOnlyWhenItNamesOne() throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let named = #"{"command":"/opt/tools/claude-work","driver":"claude","homePath":"~/.claude-work","id":"a1","label":"Claude work"}"#
    let decoded = try JSONDecoder().decode(LaunchAccount.self, from: Data(named.utf8))
    #expect(decoded == account(.claude, id: "a1", label: "Claude work", homePath: "~/.claude-work", command: "/opt/tools/claude-work"))
    #expect(String(decoding: try encoder.encode(decoded), as: UTF8.self) == named)
    // An empty command, or the driver's own name, is the driver's own: it is not on the wire, so an account from
    // before the field and its launcher journal digest are unchanged.
    let plain = #"{"driver":"claude","homePath":"~/.claude-work","id":"a1","label":"Claude work"}"#
    for command in ["", "claude"] {
      let wire = #"{"command":"\#(command)","driver":"claude","homePath":"~/.claude-work","id":"a1","label":"Claude work"}"#
      let account = try JSONDecoder().decode(LaunchAccount.self, from: Data(wire.utf8))
      #expect(account == (try JSONDecoder().decode(LaunchAccount.self, from: Data(plain.utf8))))
      #expect(String(decoding: try encoder.encode(account), as: UTF8.self) == plain)
    }
    // Decoding checks only the shape; validate() refuses what is not one plain word.
    let unsafe = #"{"command":"claude; rm -rf ~","driver":"claude","homePath":"","id":"a1","label":"x"}"#
    let risky = try JSONDecoder().decode(LaunchAccount.self, from: Data(unsafe.utf8))
    #expect(problem(risky) == "account.command: a command is one name or path (letters, digits, . _ + - /)")
  }
}
