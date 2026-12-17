import Foundation
import Testing
@testable import HivemindKit

// Needs you's "Waiting at its terminal" on Server.app's side (docs/needs-you.md#waiting-at-its-terminal): the broker's
// read-only prompt check of an agent's pane, its rate limit, the round that asks the server whom to check and reports
// back, and the Debug menu's fixture of a pane.

private let atlas = SessionName("hm-acme-atlas")!

/// Claude Code asking permission for a command, in its box.
private let permissionScreen = """
  ⏺ I will publish the package now.

  ╭──────────────────────────────────────────────────────────╮
  │ Bash command                                             │
  │                                                          │
  │   npm publish                                            │
  │                                                          │
  │ Do you want to proceed?                                  │
  │ ❯ 1. Yes                                                 │
  │   2. Yes, and don't ask again for npm commands           │
  │   3. No, and tell Claude what to do differently (esc)    │
  ╰──────────────────────────────────────────────────────────╯
  """

@MainActor
struct BrokerPromptCheckTests {
  private func harness() async -> (BrokerHarness, BrokerSessionExpectation) {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    return (h, BrokerSessionExpectation(host: nil, createdAt: Int64(h.tmux.sessions["hm-acme-atlas"]!.created) * 1000))
  }

  /// One check a minute later than the last, so the rate limit lets it through.
  private func check(_ h: BrokerHarness, _ expect: BrokerSessionExpectation) async -> PromptCheckOutcome {
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(PromptCheck.minInterval)
    return await h.broker.checkPrompt(atlas, expect: expect)
  }

  @Test func aPromptOnTheAgentsPaneIsReadWithItsWordsAndNothingIsEverTyped() async {
    let (h, expect) = await harness()
    h.tmux.sessions["hm-acme-atlas"]!.screen = permissionScreen
    #expect(await check(h, expect) == .prompt(text: "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes\n" +
      "2. Yes, and don't ask again for npm commands\n3. No, and tell Claude what to do differently (esc)", rule: "prompt.do-you-want"))
    #expect(h.logs.contains("[broker] prompt check of hm-acme-atlas: prompt (rule prompt.do-you-want, patterns v\(CLIScreenPatterns.current.version))"))
    #expect(!h.logs.contains { $0.contains("npm publish") }, "the log names the rule, never the screen")
    // By name once, then by the pane's id: the same reads as Wake up's.
    let pane = h.tmux.sessions["hm-acme-atlas"]!.pane
    #expect(h.tmux.calls("display-message").map { $0[3] } == ["=hm-acme-atlas:", pane])

    h.tmux.sessions["hm-acme-atlas"]!.screen = nil
    #expect(await check(h, expect) == .clear(rule: "footer.context-left"), "Codex at its composer")
    h.tmux.sessions["hm-acme-atlas"]!.screen = ["• Working (12s • esc to interrupt)", "", "› Ask Codex to do anything", ""].joined(separator: "\n")
    #expect(await check(h, expect) == .clear(rule: "busy.interrupt"), "a turn runs")
    h.tmux.sessions["hm-acme-atlas"]!.screen = "Last login: Mon Dec 14 09:12:44\nme@mac acme % "
    #expect(await check(h, expect) == .unknown(rule: "composer.none"))
    h.tmux.sessions["hm-acme-atlas"]!.command = "-zsh"
    #expect(await check(h, expect) == .clear(rule: "pane.shell"), "the CLI exited: no prompt")
    h.tmux.sessions["hm-acme-atlas"]!.command = "codex"
    h.tmux.sessions["hm-acme-atlas"]!.inMode = true
    #expect(await check(h, expect) == .unknown(rule: "pane.copy-mode"))
    h.tmux.sessions["hm-acme-atlas"]!.inMode = false
    #expect(await check(h, BrokerSessionExpectation(host: nil, createdAt: expect.createdAt - 1000)) == .unknown(rule: "session.changed"),
            "another session made under the name is not the one asked about")
    #expect(await check(h, BrokerSessionExpectation(host: "20000000-0000-4000-8000-000000000001", createdAt: expect.createdAt))
            == .unknown(rule: "host.unreachable"), "a host this broker does not have")
    #expect(h.tmux.calls("set-buffer").isEmpty && h.tmux.calls("if-shell").isEmpty && h.tmux.calls("send-keys").isEmpty, "never typed")
  }

  @Test func anIdleComposerOnAPaneTooSmallToShowARunningTurnIsReportedAsSuch() async {
    let (h, expect) = await harness()
    // Codex runs a turn in a pane four rows tall: its status line is above the top row, and what is left reads as its
    // idle composer. The check says the pane is too small (the server takes that for no turn's end).
    let clipped = ["› Ask Codex to do anything", "", "  98% context left · ? for shortcuts"].joined(separator: "\n")
    #expect(WakeScreen.decide(clipped) == WakeDecision(.ready, rule: "footer.context-left"), "the screen alone cannot tell")
    h.tmux.sessions["hm-acme-atlas"]!.screen = clipped
    h.tmux.sessions["hm-acme-atlas"]!.rows = 4
    #expect(await check(h, expect) == .clear(rule: "pane.small"))
    // Its status cut at the right edge of a narrow pane.
    h.tmux.sessions["hm-acme-atlas"]!.screen = ["• Working (1m 05s • esc to interr", "", "› Ask Codex to do anything", "",
                                                "  98% context left · ? for shortc"].joined(separator: "\n")
    h.tmux.sessions["hm-acme-atlas"]!.rows = 24
    h.tmux.sessions["hm-acme-atlas"]!.columns = PromptCheck.turnMinColumns - 1
    #expect(await check(h, expect) == .clear(rule: "pane.small"))
    // Its status wrapped by the pane's width: a running turn on any pane.
    h.tmux.sessions["hm-acme-atlas"]!.screen = ["• Working (1m 05s • esc to", "  interrupt)", "", "› Ask Codex to do anything", "",
                                                "  98% context left · ? for shortcuts"].joined(separator: "\n")
    #expect(await check(h, expect) == .clear(rule: "busy.interrupt"))
    h.tmux.sessions["hm-acme-atlas"]!.rows = 4
    #expect(await check(h, expect) == .clear(rule: "busy.interrupt"))
    // A prompt is a prompt on any pane.
    h.tmux.sessions["hm-acme-atlas"]!.screen = permissionScreen
    guard case .prompt(_, let rule) = await check(h, expect) else { Issue.record("no prompt"); return }
    #expect(rule == "prompt.do-you-want")
    // From the smallest pane the check trusts, the idle composer is reported as such.
    h.tmux.sessions["hm-acme-atlas"]!.screen = nil
    h.tmux.sessions["hm-acme-atlas"]!.rows = PromptCheck.turnMinRows
    h.tmux.sessions["hm-acme-atlas"]!.columns = PromptCheck.turnMinColumns
    #expect(await check(h, expect) == .clear(rule: "footer.context-left"))
    h.tmux.sessions["hm-acme-atlas"]!.rows = PromptCheck.turnMinRows - 1
    #expect(await check(h, expect) == .clear(rule: "pane.small"))
    // The broker log names that rule, as any other.
    #expect(h.logs.contains("[broker] prompt check of hm-acme-atlas: clear (rule pane.small, patterns v\(CLIScreenPatterns.current.version))"))
  }

  @Test func aSessionIsReadAtMostOnceAMinuteWhateverTheServerAsks() async {
    let (h, expect) = await harness()
    #expect(await h.broker.checkPrompt(atlas, expect: expect) == .clear(rule: "footer.context-left"))
    let reads = h.tmux.calls.count
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(PromptCheck.minInterval - 1)
    #expect(await h.broker.checkPrompt(atlas, expect: expect) == .unknown(rule: "check.rate-limited"))
    #expect(h.tmux.calls.count == reads, "nothing read")
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(1)
    #expect(await h.broker.checkPrompt(atlas, expect: expect) == .clear(rule: "footer.context-left"))
  }

  @Test func theDebugMenuSavesAPaneAsARedactedFixture() async throws {
    let (h, expect) = await harness()
    h.tmux.sessions["hm-acme-atlas"]!.screen = permissionScreen
    let redaction = ScreenRedaction(home: "/Users/me", names: ["me"])
    guard case .success(let fixture) = await h.broker.screenFixture(atlas, expect: expect, redaction: redaction,
                                                                      at: Date(timeIntervalSince1970: 1_765_900_000)) else {
      Issue.record("no fixture"); return
    }
    #expect(fixture.expect.readiness == "prompt" && fixture.expect.rule == "prompt.do-you-want")
    #expect(fixture.shown.contains("Do you want to proceed?") && !fixture.shown.contains("publish"), "the command is masked")
    #expect(h.logs.contains("[broker] saved the screen of hm-acme-atlas as a test fixture"))
    h.tmux.sessions["hm-acme-atlas"]!.inMode = true
    guard case .failure(let error) = await h.broker.screenFixture(atlas, expect: expect, redaction: redaction, at: Date()) else {
      Issue.record("copy mode was saved"); return
    }
    #expect(error.code == .notReady)
  }
}

/// Claude Code that cannot read its login, after the launch prompt (src/shared/cli-screen-fixtures/claude-not-logged-in.json).
private let notLoggedInScreen = """
  ❯ Call the Hivemind join tool now.
    ⎿  Not logged in · Please run /login

                                                                          Not logged in · run /login
  ──────────────────────────────────────────────────────────────────────────────
  ❯ Once fixed, resend your message
  ──────────────────────────────────────────────────────────────────────────────
    ⏵⏵ auto mode on (shift+tab to cycle)
  """

/// Codex with no login: its sign-in menu (src/shared/cli-screen-fixtures/codex-sign-in.json, shortened).
private let signInScreen = """
    Choose how you want to use Codex.

  > 1. Sign in with ChatGPT
    2. Sign in with Device Code
    3. Sign in another way

    Press enter to continue
  """

// The launch check of a session no agent has joined from (docs/needs-you.md#not-joined): the same reads as the prompt
// check, and the login rules too, also on what a CLI that exited left on screen.
@MainActor
struct BrokerLaunchCheckTests {
  private func harness() async -> (BrokerHarness, BrokerSessionExpectation) {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: nil)
    await h.start()
    return (h, BrokerSessionExpectation(host: nil, createdAt: Int64(h.tmux.sessions["hm-acme-atlas"]!.created) * 1000))
  }

  /// One check a minute later than the last, so the rate limit lets it through.
  private func check(_ h: BrokerHarness, _ expect: BrokerSessionExpectation) async -> LaunchCheckOutcome {
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(PromptCheck.minInterval)
    return await h.broker.checkLaunch(atlas, expect: expect)
  }

  @Test func aLaunchThatHasNotJoinedSaysWhyAsFarAsItsScreenTellsAndNothingIsEverTyped() async {
    let (h, expect) = await harness()
    h.tmux.sessions["hm-acme-atlas"]!.command = "claude"
    h.tmux.sessions["hm-acme-atlas"]!.screen = notLoggedInScreen
    #expect(await check(h, expect) == .login(text: "⎿ Not logged in · Please run /login\nNot logged in · run /login", rule: "login.not-logged-in"))
    #expect(h.logs.contains("[broker] launch check of hm-acme-atlas: login (rule login.not-logged-in, patterns v\(CLIScreenPatterns.current.version))"))
    #expect(!h.logs.contains { $0.contains("/login") }, "the log names the rule, never the screen")
    #expect(await h.broker.checkPrompt(atlas, expect: expect) == .unknown(rule: "check.rate-limited"),
            "one read a minute per session, whichever check asks")
    // A sign-in menu: a prompt whose words say it all.
    h.tmux.sessions["hm-acme-atlas"]!.command = "codex"
    h.tmux.sessions["hm-acme-atlas"]!.screen = signInScreen
    #expect(await check(h, expect) == .login(text: "Choose how you want to use Codex.\n> 1. Sign in with ChatGPT\n2. Sign in with Device Code\n" +
      "3. Sign in another way\nPress enter to continue", rule: "login.sign-in"))
    h.tmux.sessions["hm-acme-atlas"]!.screen = permissionScreen
    #expect(await check(h, expect) == .prompt(text: "Bash command\nnpm publish\nDo you want to proceed?\n❯ 1. Yes\n" +
      "2. Yes, and don't ask again for npm commands\n3. No, and tell Claude what to do differently (esc)", rule: "prompt.do-you-want"))
    // The CLI exited: what it said last is still on screen above the shell.
    h.tmux.sessions["hm-acme-atlas"]!.command = "-zsh"
    h.tmux.sessions["hm-acme-atlas"]!.screen = "Log in first with `cursor-agent login`, then retry.\nme@mac acme % "
    #expect(await check(h, expect) == .login(text: "Log in first with `cursor-agent login`, then retry.", rule: "login.log-in"))
    h.tmux.sessions["hm-acme-atlas"]!.screen = "zsh: command not found: claude\nme@mac acme % "
    #expect(await check(h, expect) == .exited(rule: "pane.shell"))
    h.tmux.sessions["hm-acme-atlas"]!.command = "codex"
    h.tmux.sessions["hm-acme-atlas"]!.screen = nil
    #expect(await check(h, expect) == .clear(rule: "footer.context-left"), "at its composer: nothing says why")
    h.tmux.sessions["hm-acme-atlas"]!.inMode = true
    #expect(await check(h, expect) == .unknown(rule: "pane.copy-mode"))
    h.tmux.sessions["hm-acme-atlas"]!.inMode = false
    #expect(await check(h, BrokerSessionExpectation(host: nil, createdAt: expect.createdAt - 1000)) == .unknown(rule: "session.changed"))
    #expect(await check(h, BrokerSessionExpectation(host: "20000000-0000-4000-8000-000000000001", createdAt: expect.createdAt))
            == .unknown(rule: "host.unreachable"))
    #expect(h.tmux.calls("set-buffer").isEmpty && h.tmux.calls("if-shell").isEmpty && h.tmux.calls("send-keys").isEmpty, "never typed")
  }
}

/// The fixture of a launch's join dialog (src/shared/cli-screen-fixtures/claude-join-permission.json), its ticket redacted.
private func joinDialog() throws -> ScreenFixture {
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("src/shared/cli-screen-fixtures/claude-join-permission.json")
  return try JSONDecoder().decode(ScreenFixture.self, from: Data(contentsOf: file))
}

// A launch's screen before it joins may show its single-use ticket (a join call's arguments in a permission dialog):
// neither check reports it, nor any other key, also when the dialog wraps it at its edge.
@MainActor
struct ScreenKeyRedactionTests {
  private let ticket = "hmc_" + String(repeating: "0123456789abcdef", count: 3)

  @Test func aTicketOrAKeyOnScreenIsNeverReportedByEitherCheck() async throws {
    let fixture = try joinDialog()
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    let expect = BrokerSessionExpectation(host: nil, createdAt: Int64(h.tmux.sessions["hm-acme-atlas"]!.created) * 1000)
    h.tmux.sessions["hm-acme-atlas"]!.command = "claude"
    h.tmux.sessions["hm-acme-atlas"]!.screen = fixture.shown.replacingOccurrences(of: "[key]", with: ticket)
    let launch = await h.broker.checkLaunch(atlas, expect: expect)
    #expect(launch == .prompt(text: fixture.expect.text!, rule: "prompt.do-you-want"), "the fixture's words, its ticket [key]")
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(PromptCheck.minInterval)
    #expect(await h.broker.checkPrompt(atlas, expect: expect) == .prompt(text: fixture.expect.text!, rule: "prompt.do-you-want"))
    #expect(!h.logs.contains { $0.contains("hmc_") })
  }

  @Test func aKeyWrappedAtTheScreensEdgeGoesWholeAndWordsAroundItStay() {
    #expect(ScreenRedaction.keys("claim: \"\(ticket)\"") == "claim: \"[key]\"")
    #expect(ScreenRedaction.keys("claim: \"\(ticket.prefix(30))\n\(ticket.dropFirst(30))\", terminalSession:")
            == "claim: \"[key]\", terminalSession:", "its rest at the start of the next line goes too")
    #expect(ScreenRedaction.keys("token hm_\(String(repeating: "a1", count: 24))\nDo you want to proceed?")
            == "token [key]\nDo you want to proceed?", "a word that follows on the next line stays")
    #expect(ScreenRedaction.keys("export KEY=sk-ant-api03-abcdef123456 ghp_abcdef123456 AKIAABCDEF123456")
            == "export KEY=[key] [key] [key]")
    #expect(ScreenRedaction.keys("disk-usage task-list hm_ab") == "disk-usage task-list hm_ab", "no key")
  }
}

/// The server's side of the round: its instance proof, the checks it answers, and the results it takes.
private actor PromptHTTPFake: LauncherHTTP {
  let secret: InstanceSecret
  var requests: [URLRequest] = []
  var checks = #"{"checks":[]}"#
  var status = 200

  init(secret: InstanceSecret) { self.secret = secret }

  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    requests.append(request)
    let url = request.url!
    if url.path == "/api/health/instance" {
      let nonce = InstanceNonce(hex: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first!.value!)!
      return (200, Data("{\"proof\":\"\(InstanceProof.proof(secret: secret, nonce: nonce, port: ServerPort(url.port!)!))\"}".utf8))
    }
    if url.path == PromptWatchService.checksPath { return (status, Data(checks.utf8)) }
    if url.path == PromptWatchService.resultsPath { return (200, Data(#"{"ok":true}"#.utf8)) }
    return (404, Data())
  }

  func answer(_ checks: String, status: Int = 200) { self.checks = checks; self.status = status }
  func recorded(_ path: String) -> [URLRequest] { requests.filter { $0.url?.path == path } }
}

/// What a fake broker was asked.
@MainActor private final class Asked {
  var checks: [String] = []
}

/// A clock a slow fake read moves on.
private final class SteppingClock: @unchecked Sendable {
  private let lock = NSLock()
  private var seconds: TimeInterval
  init(_ seconds: TimeInterval) { self.seconds = seconds }
  func now() -> Date { lock.withLock { Date(timeIntervalSince1970: seconds) } }
  func advance(_ by: TimeInterval) { lock.withLock { seconds += by } }
}

@MainActor
struct PromptWatchServiceTests {
  let secret = InstanceSecret.generate()
  private var server: LauncherService.Server { .init(endpoint: ServerEndpoint(port: ServerPort(7520)!), secret: secret) }

  @Test func aRoundChecksTheAgentsTheServerNamesOneAtATimeAndReportsWhatTheBrokerFound() async throws {
    let http = PromptHTTPFake(secret: secret)
    let host = "20000000-0000-4000-8000-000000000001"
    await http.answer(#"""
      {"checks":[
        {"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1700000000000}},
        {"agentId":"a2","session":{"name":"hm-acme-forge","host":"\#(host)","createdAt":1700000001000}},
        {"agentId":"a3","session":{"name":"not a session","createdAt":5}},
        {"agentId":"a4","session":{"name":"hm-acme-quill","host":"../etc","createdAt":5}},
        {"agentId":"a5","session":{"name":"hm-acme-quill","createdAt":6}}
      ]}
      """#)
    let asked = Asked()
    let current = server
    let watch = PromptWatchService(server: { current }, check: { session, expect in
      asked.checks.append("\(expect.host ?? "here")/\(session)@\(expect.createdAt)")
      switch session.rawValue {
      case "hm-acme-atlas": return .prompt(text: "Do you want to proceed?\n❯ 1. Yes", rule: "prompt.do-you-want")
      case "hm-acme-forge": return .clear(rule: "busy.interrupt")
      default: return .unknown(rule: "check.rate-limited")
      }
    }, http: http, now: { Date(timeIntervalSince1970: 1_700_000_100) })
    try await watch.roundOnce()
    #expect(asked.checks == ["here/hm-acme-atlas@1700000000000", "\(host)/hm-acme-forge@1700000001000", "here/hm-acme-quill@6"],
            "malformed names and hosts are never read")
    let posts = await http.recorded(PromptWatchService.resultsPath)
    #expect(posts.count == 1 && posts[0].httpMethod == "PUT" && posts[0].value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64)
    let body = try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: [[String: Any]]]
    let results = body["results"]!
    #expect(results.map { $0["agentId"] as? String } == ["a1", "a2"], "a check the broker held back is not reported")
    #expect(results[0]["state"] as? String == "prompt" && results[0]["text"] as? String == "Do you want to proceed?\n❯ 1. Yes")
    #expect(results[0]["rule"] as? String == "prompt.do-you-want" && results[0]["at"] as? Int == 1_700_000_100_000)
    #expect((results[1]["session"] as? [String: Any])?["host"] as? String == host)
    #expect(results[1]["state"] as? String == "clear" && results[1]["text"] == nil)
  }

  @Test func aRoundReadsTheSessionsNoAgentJoinedFromApartAndReportsThemApart() async throws {
    let http = PromptHTTPFake(secret: secret)
    await http.answer(#"""
      {"checks":[{"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1700000000000}}],
       "unjoined":[{"session":{"name":"hm-acme-new-1","createdAt":1700000002000}},
                   {"session":{"name":"hm-acme-new-2","host":"../etc","createdAt":5}},
                   {"session":{"name":"hm-acme-new-3","createdAt":6}}]}
      """#)
    let asked = Asked()
    let current = server
    let watch = PromptWatchService(server: { current }, check: { _, _ in .clear(rule: "composer.box") }, checkLaunch: { session, expect in
      asked.checks.append("\(session)@\(expect.createdAt)")
      return session.rawValue == "hm-acme-new-1" ? .login(text: "Not logged in · run /login", rule: "login.not-logged-in")
        : .unknown(rule: "check.rate-limited")
    }, http: http, now: { Date(timeIntervalSince1970: 1_700_000_300) })
    try await watch.roundOnce()
    #expect(asked.checks == ["hm-acme-new-1@1700000002000", "hm-acme-new-3@6"], "a malformed host is never read")
    let posts = await http.recorded(PromptWatchService.resultsPath)
    #expect(posts.count == 2, "the agents' results, then the launches' apart")
    let first = try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: [[String: Any]]]
    #expect(first["results"]!.map { $0["agentId"] as? String } == ["a1"] && first["unjoined"] == nil)
    let body = try JSONSerialization.jsonObject(with: posts[1].httpBody!) as! [String: [[String: Any]]]
    #expect(body["results"]!.isEmpty)
    let unjoined = body["unjoined"]!
    #expect(unjoined.count == 1 && (unjoined[0]["session"] as? [String: Any])?["name"] as? String == "hm-acme-new-1")
    #expect(unjoined[0]["state"] as? String == "login" && unjoined[0]["rule"] as? String == "login.not-logged-in")
    #expect(unjoined[0]["text"] as? String == "Not logged in · run /login" && unjoined[0]["at"] as? Int == 1_700_000_300_000)

    // A server that names none (an older one), or a round without the broker's launch check: no `unjoined` in the body.
    await http.answer(#"{"checks":[{"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1}}]}"#)
    try await watch.roundOnce()
    await http.answer(#"{"checks":[],"unjoined":[{"session":{"name":"hm-acme-new-1","createdAt":1}}]}"#)
    let older = PromptWatchService(server: { current }, check: { _, _ in .clear(rule: "composer.box") }, http: http)
    try await older.roundOnce()
    let all = await http.recorded(PromptWatchService.resultsPath)
    #expect(all.count == 3, "nothing read, nothing reported")
    let second = try JSONSerialization.jsonObject(with: all[2].httpBody!) as! [String: Any]
    #expect(second["unjoined"] == nil && (second["results"] as? [[String: Any]])?.count == 1)
  }

  @Test func theAgentsResultsArePostedBeforeAnyLaunchIsReadAndASlowHostHoldsNoRoundLong() async throws {
    let http = PromptHTTPFake(secret: secret)
    let host = "20000000-0000-4000-8000-000000000001"
    let launches = (1...16).map { #"{"session":{"name":"hm-acme-new-\#($0)","host":"\#(host)","createdAt":\#($0)}}"# }
    await http.answer(#"{"checks":[{"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1}}],"unjoined":[\#(launches.joined(separator: ","))]}"#)
    let clock = SteppingClock(1_700_000_000)
    let asked = Asked()
    let current = server
    let watch = PromptWatchService(server: { current }, check: { _, _ in .prompt(text: "Do you want to proceed?", rule: "prompt.do-you-want") },
      checkLaunch: { session, _ in
        asked.checks.append("\(session) after \(await http.recorded(PromptWatchService.resultsPath).count) post")
        clock.advance(30) // a host that does not answer: each read takes until its timeout
        return .unknown(rule: "host.unreachable")
      }, http: http, now: { clock.now() })
    try await watch.roundOnce()
    #expect(asked.checks == ["hm-acme-new-1 after 1 post", "hm-acme-new-2 after 1 post"],
            "the agents' results went first; no read starts \(PromptWatchService.maxLaunchSeconds) s on")
    let posts = await http.recorded(PromptWatchService.resultsPath)
    #expect(posts.count == 2)
    let agents = try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: [[String: Any]]]
    #expect(agents["results"]!.map { $0["agentId"] as? String } == ["a1"] && agents["unjoined"] == nil)
    let read = try JSONSerialization.jsonObject(with: posts[1].httpBody!) as! [String: [[String: Any]]]
    #expect(read["results"]!.isEmpty && read["unjoined"]!.map { ($0["session"] as? [String: Any])?["name"] as? String }
      == ["hm-acme-new-1", "hm-acme-new-2"], "the rest wait for the next round")
  }

  @Test func theMostResultsOfBothKindsWithTheLongestWordsGoInPostsTheServerTakes() async throws {
    let http = PromptHTTPFake(secret: secret)
    let agents = (1...PromptWatchService.maxChecks).map { #"{"agentId":"a\#($0)","session":{"name":"hm-acme-a\#($0)","createdAt":\#($0)}}"# }
    let launches = (1...PromptWatchService.maxChecks).map { #"{"session":{"name":"hm-acme-new-\#($0)","createdAt":\#($0)}}"# }
    await http.answer(#"{"checks":[\#(agents.joined(separator: ","))],"unjoined":[\#(launches.joined(separator: ","))]}"#)
    // Each character 8 bytes of UTF-8 and 4 UTF-16 code units: words the broker allows, which no one post can carry all of.
    let words = String(repeating: "👍🏽", count: PromptCheck.maxText)
    let current = server
    let watch = PromptWatchService(server: { current }, check: { _, _ in .prompt(text: words, rule: "prompt.do-you-want") },
      checkLaunch: { _, _ in .login(text: words, rule: "login.not-logged-in") }, http: http, now: { Date(timeIntervalSince1970: 1_700_000_000) })
    try await watch.roundOnce()
    let posts = await http.recorded(PromptWatchService.resultsPath)
    #expect(posts.count == 4, "each kind in two posts")
    var reported = (agents: 0, launches: 0)
    for post in posts {
      #expect(post.httpBody!.count <= PromptWatchService.maxBody, "under the server's limit")
      let body = try JSONSerialization.jsonObject(with: post.httpBody!) as! [String: [[String: Any]]]
      #expect(body["results"]!.isEmpty || body["unjoined"] == nil, "never both kinds in one post")
      reported.agents += body["results"]!.count
      reported.launches += body["unjoined"]?.count ?? 0
      for item in body["results"]! + (body["unjoined"] ?? []) { #expect((item["text"] as? String)?.utf16.count ?? 0 <= 8 * PromptCheck.maxText) }
    }
    #expect(reported.agents == PromptWatchService.maxChecks && reported.launches == PromptWatchService.maxChecks)
    // Words of more code units than the server takes are cut to what it takes, whole characters only.
    let family = String(repeating: "👨‍👩‍👧‍👦", count: PromptCheck.maxText)
    let cut = PromptWatchService.bounded(family)
    #expect(cut.utf16.count <= 8 * PromptCheck.maxText && cut.utf16.count > 8 * PromptCheck.maxText - 11 && family.hasPrefix(cut))
  }

  @Test func aResultIsDatedWhenItsReadBeganNotWhenItEnded() async throws {
    let http = PromptHTTPFake(secret: secret)
    await http.answer(#"""
      {"checks":[{"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1}},
                 {"agentId":"a2","session":{"name":"hm-acme-forge","createdAt":2}}]}
      """#)
    let clock = SteppingClock(1_700_000_000)
    let current = server
    // Each read takes 5 seconds (a slow host): what it shows is the screen of its start, at the latest.
    let watch = PromptWatchService(server: { current }, check: { _, _ in clock.advance(5); return .prompt(text: "Do you want to proceed?", rule: "prompt.do-you-want") },
                                   http: http, now: { clock.now() })
    try await watch.roundOnce()
    let posts = await http.recorded(PromptWatchService.resultsPath)
    let results = (try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: [[String: Any]]])["results"]!
    #expect(results.map { $0["at"] as? Int } == [1_700_000_000_000, 1_700_000_005_000])
  }

  @Test func nothingIsReportedWhenNothingWasReadAndAFailedListIsAnError() async throws {
    let http = PromptHTTPFake(secret: secret)
    let current = server
    let asked = Asked()
    let watch = PromptWatchService(server: { current }, check: { session, _ in asked.checks.append(session.rawValue); return .clear(rule: "composer.box") },
                                   http: http)
    try await watch.roundOnce()
    let reported = await http.recorded(PromptWatchService.resultsPath)
    #expect(asked.checks.isEmpty && reported.isEmpty)
    await http.answer("{}", status: 500)
    await #expect(throws: (any Error).self) { try await watch.roundOnce() }
    // Without a broker the round stops: nothing is reported for what was not read.
    await http.answer(#"{"checks":[{"agentId":"a1","session":{"name":"hm-acme-atlas","createdAt":1}}]}"#)
    let idle = PromptWatchService(server: { current }, check: { _, _ in nil }, http: http)
    try await idle.roundOnce()
    let unreported = await http.recorded(PromptWatchService.resultsPath)
    #expect(unreported.isEmpty)
    // No server, no request.
    let none = PromptWatchService(server: { nil }, check: { _, _ in .clear(rule: "composer.box") }, http: http)
    let before = await http.requests.count
    try await none.roundOnce()
    let after = await http.requests.count
    #expect(after == before)
  }
}
