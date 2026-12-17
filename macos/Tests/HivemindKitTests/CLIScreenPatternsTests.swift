import Foundation
import Testing
@testable import HivemindKit

// The CLI screen patterns as data (docs/needs-you.md#screen-patterns): the file in src/shared the build embeds, the
// fixtures in src/shared/cli-screen-fixtures read with it, a prompt's words, and the redacted fixture the Debug menu saves.

private let shared = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  .deletingLastPathComponent().appendingPathComponent("src/shared")

private func fixtures() throws -> [(String, ScreenFixture)] {
  let folder = shared.appendingPathComponent("cli-screen-fixtures")
  return try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(".json") }.sorted().map { name in
    (name, try JSONDecoder().decode(ScreenFixture.self, from: Data(contentsOf: folder.appendingPathComponent(name))))
  }
}

struct CLIScreenPatternsTests {
  @Test func theBuildEmbedsThePatternsFileOfSrcShared() throws {
    let file = try CLIScreenPatterns.decode(Data(contentsOf: shared.appendingPathComponent("cli-screen-patterns.json")))
    #expect(CLIScreenPatterns.current == file, "the embedded patterns are the file's: rebuild after changing it")
    #expect(file.version >= 1 && !file.words.isEmpty)
  }

  @Test func everyRuleTheReadingNamesIsInTheDataFile() {
    let named = ["menu.pointer-number", "menu.above-composer", "prompt.numbered-option", "composer.box", "composer.unrecognized", "composer.none",
                 "pane.shell", "pane.copy-mode", "pane.small", "session.changed", "host.unreachable", "check.rate-limited"]
    let ids = CLIScreenPatterns.current.ruleIDs
    for id in named { #expect(ids.contains(id), "\(id)") }
    #expect(ids.count == CLIScreenPatterns.current.words.count + CLIScreenPatterns.current.structural.count, "every id once")
  }

  @Test func everyFixtureReadsAsItSaysWithTheCurrentPatterns() throws {
    let all = try fixtures()
    #expect(all.count >= 10)
    for (name, fixture) in all {
      #expect(fixture.fixture == ScreenFixture.format, "\(name)")
      #expect(fixture.patterns <= CLIScreenPatterns.current.version, "\(name)")
      #expect(fixture.screen.count <= CLIScreenPatterns.current.bottomLines, "\(name): only the lines the patterns read")
      let decision = WakeScreen.decide(fixture.shown)
      #expect(decision == WakeDecision(WakeReadiness(rawValue: fixture.expect.readiness)!, rule: fixture.expect.rule), "\(name)")
      #expect(WakeScreen.promptText(fixture.shown) == (decision.readiness == .prompt ? fixture.expect.text : nil), "\(name)")
      #expect(WakeScreen.login(fixture.shown) == fixture.expect.login, "\(name): its login problem")
    }
  }

  @Test func loginRulesAreReadApartAndDecideNoReadiness() throws {
    var json = try JSONSerialization.jsonObject(with: Data(contentsOf: shared.appendingPathComponent("cli-screen-patterns.json"))) as! [String: Any]
    json["words"] = (json["words"] as! [[String: Any]]).filter { $0["kind"] as? String != "login" }
    let without = try CLIScreenPatterns.decode(try JSONSerialization.data(withJSONObject: json))
    #expect(CLIScreenPatterns.current.words.contains { $0.kind == .login })
    for (name, fixture) in try fixtures() {
      #expect(WakeScreen.decide(fixture.shown, patterns: without) == WakeScreen.decide(fixture.shown), "\(name): the same readiness")
      #expect(WakeScreen.login(fixture.shown, patterns: without) == nil, "\(name)")
    }
    // An agent at work that quotes such words above its composer is still ready: Wake up and the prompt check never read
    // them. A launch check does.
    let quoted = FakeTmux.codexScreen("").replacingOccurrences(of: "• Ran npm test", with: "• Claude said: Not logged in · Please run /login")
    #expect(WakeScreen.decide(quoted) == WakeDecision(.ready, rule: "footer.context-left"))
    #expect(WakeScreen.login(quoted) == ScreenLogin(rule: "login.not-logged-in", text: "• Claude said: Not logged in · Please run /login"))
  }

  @Test func aLoginProblemsWordsAreTheBottomLinesThatShowItEachOnceAndBounded() {
    #expect(WakeScreen.login(FakeTmux.codexScreen("")) == nil)
    #expect(WakeScreen.login("Last login: Mon Dec 14 09:12:44\nme@mac acme % ") == nil, "a shell's last login is no problem")
    let repeated = (1...30).map { "│ Not logged in · try \($0) │" } + ["Not logged in · try 30", "Please log in again."]
    let login = WakeScreen.login(repeated.joined(separator: "\n"))!
    #expect(login.rule == "login.log-in", "the lowest line's rule")
    #expect(login.text.split(separator: "\n").count == PromptCheck.maxLines && !login.text.contains("try 1\n"),
            "the bottom lines only, borders dropped, each once, at most \(PromptCheck.maxLines)")
  }

  @Test func thePatternsAreDataTheReadingFollows() throws {
    var json = try JSONSerialization.jsonObject(with: Data(contentsOf: shared.appendingPathComponent("cli-screen-patterns.json"))) as! [String: Any]
    json["words"] = (json["words"] as! [[String: Any]]).filter { $0["id"] as? String != "prompt.yes-no" }
    let without = try CLIScreenPatterns.decode(try JSONSerialization.data(withJSONObject: json))
    #expect(WakeScreen.decide("Overwrite the file? (y/n)").readiness == .prompt)
    #expect(WakeScreen.decide("Overwrite the file? (y/n)", patterns: without) == WakeDecision(.unknown, rule: "composer.none"))
    // No patterns at all (a file that did not decode): nothing reads as ready, so Wake up types nothing.
    #expect(WakeScreen.decide(FakeTmux.codexScreen(""), patterns: CLIScreenPatterns.empty).readiness == .unknown)
  }

  @Test func aPromptsWordsAreBoundedPlainTextAndAScreenWithoutOneHasNone() {
    #expect(WakeScreen.promptText(FakeTmux.codexScreen("")) == nil)
    #expect(WakeScreen.promptText("") == nil)
    let long = (["Do you want to proceed?"] + (1...30).map { "  \($0). Option number \($0)" }).joined(separator: "\n")
    let text = WakeScreen.promptText(long)!
    #expect(text.split(separator: "\n").count <= PromptCheck.maxLines)
    #expect(text.count <= PromptCheck.maxText)
    // Only the bottom lines are read: a prompt scrolled above them is not on screen.
    #expect(WakeScreen.promptText((["Do you want to proceed?"] + Array(repeating: "• output", count: 30)).joined(separator: "\n")) == nil)
  }
}

struct ScreenFixtureTests {
  private let redaction = ScreenRedaction(home: "/Users/jane", names: ["jane", "Build Mac", "work-mini.local"])

  @Test func aFixtureKeepsTheLayoutTheKeyWordsAndTheNumbersButNoName() {
    #expect(redaction.redact("Do you want to proceed?") == "Do you want to proceed?")
    #expect(redaction.redact("│ ❯ 1. Yes, and don't ask again for npm commands │") == "│ ❯ 1. Yes, and don't ask again for xxx commands │")
    #expect(redaction.redact("  cat /Users/jane/acme/secrets.txt") == "  xxx ~/xxxx/xxxxxxx.xxx")
    #expect(redaction.redact("ls /Users/bob/notes") == "xx /Xxxxx/xxxx/xxxxx")
    #expect(redaction.redact("mail jane.doe@example.org now") == "xxxx xxxx@xxxxxxx.xxx now")
    #expect(redaction.redact("open https://git.internal.example/acme/pull/7") == "open xxxxx://xxxxxxx.xxx")
    #expect(redaction.redact("session 0199a213-81c0-7800-8aa1-bbab2a035a53") == "session 00000000-0000-0000-0000-000000000000")
    // "key" is a word of the patterns (Cursor's "press any key to log in"): the mark stays as the checks report it.
    #expect(redaction.redact("token hm_0123456789abcdef0123") == "xxxxx [key]")
    #expect(redaction.redact("commit 3f9a1c2e4b5d6a7f8e9d") == "xxxxxx 0x0x0x0x0x0x0x0x0x0x")
    #expect(redaction.redact("on Build Mac and work-mini.local") == "on Xxxxx Xxx and xxxx-xxxx.xxxxx")
    #expect(redaction.redact("  100% context left · 12345 tokens") == "  100% context left · 00000 tokens")
    let line = "• Ran secret-tool --project Atlas"
    #expect(redaction.redact(line).count == line.count, "masked words keep their length, so the layout stays")
  }

  @Test func aFixtureKeepsNoNetworkAddressAndNoNameOfTheSessionItCameFrom() throws {
    let names = ScreenRedaction(home: "/Users/jane", names: ["jane", "admin@10.0.4.17", "alpha", "Atlas"])
    #expect(names.redact("ssh admin@10.0.4.17 -p 2222") == "xxx xxxxx@192.0.2.1 -x 0000", "a host's address, given as a name or not")
    #expect(names.redact("on 172.16.254.3 and fe80::1ce:4ff:fe2a:9b1 and 2001:db8:85a3::8a2e:370:7334") == "on 192.0.2.1 and ::1 and ::1")
    #expect(names.redact("at 12:30:45 · 100% · v1.2.3").hasSuffix("12:30:45 · 100% · x0.2.3"), "a time and a short version stay")
    let screen = ["Bash command", "  ssh admin@10.0.4.17 'tail /Users/jane/alpha/log' # hm-alpha-atlas", "",
                  "Do you want to proceed?", "❯ 1. Yes", "  2. No"].joined(separator: "\n")
    let fixture = ScreenFixture(screen: screen, redaction: names, at: Date(timeIntervalSince1970: 1_765_900_000))
    #expect(fixture.expect.readiness == "prompt" && fixture.expect.text != nil)
    let saved = String(decoding: try fixture.encoded(), as: UTF8.self).lowercased()
    for secret in ["10.0.4.17", "jane", "alpha", "atlas", "hm-"] { #expect(!saved.contains(secret), "\(secret)") }
    // Its file is named by its time only: no session, project or agent.
    #expect(ScreenFixture.fileName(at: Date(timeIntervalSince1970: 1_765_900_000)) == "screen-1765900000.json")
  }

  @Test func aFixtureSavesTheBottomLinesRedactedWithWhatThePatternsMadeOfThem() throws {
    let screen = (Array(repeating: "• Earlier output of jane", count: 40) + [
      "", "Would you like to run the following command?", "", "  $ rm -rf /Users/jane/acme/build", "",
      "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)",
    ]).joined(separator: "\n")
    let fixture = ScreenFixture(screen: screen, redaction: redaction, at: Date(timeIntervalSince1970: 1_765_900_000))
    #expect(fixture.screen.count == CLIScreenPatterns.current.bottomLines)
    #expect(!fixture.shown.contains("jane") && !fixture.shown.contains("acme"))
    #expect(fixture.expect == ScreenFixture.Expect(readiness: "prompt", rule: "prompt.would-you-like",
      text: "Would you like to run the following command?\n$ xx -xx ~/xxxx/xxxxx\n› 1. Yes, proceed (y)\n2. No, and tell Codex what to do differently (esc)"))
    #expect(fixture.patterns == CLIScreenPatterns.current.version && fixture.note.contains("2025-12-16"))
    let decoded = try JSONDecoder().decode(ScreenFixture.self, from: try fixture.encoded())
    #expect(decoded == fixture)
    #expect(String(decoding: try fixture.encoded(), as: UTF8.self).hasSuffix("}\n"))
  }
}
