import Foundation
import Testing
@testable import HivemindKit

// Needs you's actions through the terminal broker (docs/needs-you.md): a Stop that ends only the exact session Human
// confirmed, a host's Retry, and Wake up, which types one line and Return into exactly the stalled agent's session, on
// the wire, through Hivemind.app's bridge and in the broker.

private let hostID = "20000000-0000-4000-8000-000000000001"
private let atlas = SessionName("hm-acme-atlas")!

/// One host whose lists fail (as an ssh that cannot reach it), recording each list and each reconnect asked.
@MainActor
private final class RetryHosts: BrokerRemoteHosts {
  var ready: Bool
  var lists = 0
  var reconnects: [String] = []

  init(ready: Bool) { self.ready = ready }

  var brokerHosts: [BrokerRemoteHost] {
    [BrokerRemoteHost(id: hostID, label: "Build Mac", ready: ready, runtimeFolder: ".hivemind-runtime")]
  }

  func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    lists += 1
    return SSHResult(status: 255, stderr: "ssh: connect to host mini.local port 22: Operation timed out\n")
  }

  func terminalSpec(onHost id: String, command: String) -> LaunchSpec? { nil }
  func retryConnection(host id: String) { reconnects.append(id) }
}

private func errorCode(_ event: BrokerEvent?) -> BrokerErrorCode? {
  if case .error(let code, _, _) = event { return code }
  return nil
}

private let line = "Hivemind: you have 2 queued messages and no wait in flight. Call the Hivemind wait tool now to read them, then keep waiting for mail."

/// FakeScheduler's clock, in Unix ms: a request the page sent just now.
private let issued: Int64 = 1_000_000_000

private func wake(host: String? = nil, createdAt: Int64, project: String = "acme", agent: String = "Atlas", text: String = line,
                  token: String = "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0", issuedAt: Int64 = issued) throws -> BrokerWake {
  try BrokerWake(expect: BrokerSessionExpectation(host: host, createdAt: createdAt), project: project, agent: agent, text: text,
                 token: token, issuedAt: issuedAt)
}

struct NeedsYouWireTests {
  @Test func anExactKillIsAKillExactWithACreationTimeAndARetryNamesAHost() throws {
    let decode = { (json: String) throws(BrokerProtocolError) in try BrokerRequestFrame.decode(Data(json.utf8)) }
    #expect(try decode(#"{"type":"kill.exact","session":"hm-acme-atlas","createdAt":5}"#)
      == .init(.killExact(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: 5))))
    #expect(try decode(#"{"type":"kill.exact","session":"hm-acme-atlas","createdAt":5,"host":"\#(hostID)"}"#)
      == .init(.killExact(session: atlas, expect: BrokerSessionExpectation(host: hostID, createdAt: 5))))
    let request = BrokerRequestFrame(id: "k", .killExact(session: atlas, expect: BrokerSessionExpectation(host: hostID, createdAt: 5)))
    #expect(try decode(String(decoding: try request.line().dropLast(), as: UTF8.self)) == request, "it round-trips")
    // A kill that names a creation time or a host means one exact session: never taken as a kill by name.
    for json in [#"{"type":"kill","session":"hm-acme-atlas","createdAt":5}"#,
                 #"{"type":"kill","session":"hm-acme-atlas","host":"\#(hostID)"}"#] {
      #expect(throws: BrokerProtocolError.invalid("createdAt", "names one exact session: send kill.exact"), "\(json)") { try decode(json) }
    }
    #expect(try decode(#"{"type":"kill","session":"hm-acme-atlas"}"#) == .init(.kill(session: atlas)))
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"kill.exact","session":"hm-acme-atlas","createdAt":"5"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"kill.exact","session":"hm-acme-atlas"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"kill.exact","session":"hm-acme-atlas","createdAt":-1}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"kill.exact","session":"hm-acme-atlas","createdAt":5,"host":"mini.local"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"host.retry","host":"mini.local"}"#)
    }
  }

  @Test func anExactAttachIsAnAttachExactWithACreationTimeNeverAnAttachByName() throws {
    let decode = { (json: String) throws(BrokerProtocolError) in try BrokerRequestFrame.decode(Data(json.utf8)) }
    let size = TerminalSize(columns: 80, rows: 24)!
    #expect(try decode(#"{"type":"attach.exact","session":"hm-acme-atlas","cols":80,"rows":24,"createdAt":5}"#)
      == .init(.attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: nil, createdAt: 5))))
    let request = BrokerRequestFrame(id: "a", .attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: hostID, createdAt: 5)))
    #expect(try decode(String(decoding: try request.line().dropLast(), as: UTF8.self)) == request, "it round-trips")
    for json in [#"{"type":"attach","session":"hm-acme-atlas","cols":80,"rows":24,"createdAt":5}"#,
                 #"{"type":"attach","session":"hm-acme-atlas","cols":80,"rows":24,"host":"\#(hostID)"}"#] {
      #expect(throws: BrokerProtocolError.invalid("createdAt", "names one exact session: send attach.exact"), "\(json)") { try decode(json) }
    }
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"attach.exact","session":"hm-acme-atlas","cols":80,"rows":24}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"attach.exact","session":"hm-acme-atlas","cols":80,"rows":24,"createdAt":5,"host":"mini.local"}"#)
    }
    // The page names the session it saw: Hivemind.app takes exactly host and createdAt, or nothing.
    let attach: [String: Any] = ["type": "terminal-attach", "id": "a", "session": "hm-acme-atlas", "cols": 80, "rows": 24]
    #expect(BridgeMessage(body: attach.merging(["expect": ["host": NSNull(), "createdAt": 5]]) { a, _ in a })
      == .terminalAttach(id: "a", session: atlas, size: size, expect: BrokerSessionExpectation(host: nil, createdAt: 5)))
    #expect(BridgeMessage(body: attach.merging(["expect": ["host": hostID, "createdAt": 5]]) { a, _ in a })
      == .terminalAttach(id: "a", session: atlas, size: size, expect: BrokerSessionExpectation(host: hostID, createdAt: 5)))
    #expect(BridgeMessage(body: attach) == .terminalAttach(id: "a", session: atlas, size: size), "without, by name as before")
    for expect: Any in [["createdAt": 5], ["host": NSNull(), "createdAt": -1], ["host": "mini.local", "createdAt": 5],
                        ["host": NSNull(), "createdAt": 5, "name": "hm-acme-forge"], 5] {
      #expect(BridgeMessage(body: attach.merging(["expect": expect]) { a, _ in a }) == nil, "\(expect)")
    }
  }

  @Test func thePageAsksForAnExactKillAndAHostRetry() {
    let item = { (host: Any, createdAt: Any) -> [String: Any] in ["name": "hm-acme-atlas", "host": host, "createdAt": createdAt] }
    #expect(BridgeMessage(body: ["type": "terminal-kill-exact", "id": "k", "sessions": [item(NSNull(), 1_700_000_001_000)]])
      == .terminalKillExact(id: "k", sessions: [ExactSession(name: atlas, expect: .init(host: nil, createdAt: 1_700_000_001_000))]))
    #expect(BridgeMessage(body: ["type": "terminal-kill-exact", "id": "k", "sessions": [item(hostID, 5), item(hostID, 5), item(NSNull(), 5)]])
      == .terminalKillExact(id: "k", sessions: [ExactSession(name: atlas, expect: .init(host: hostID, createdAt: 5)),
                                                ExactSession(name: atlas, expect: .init(host: nil, createdAt: 5))]), "repeats dropped")
    #expect(BridgeMessage(body: ["type": "host-retry", "id": "r", "host": hostID]) == .hostRetry(id: "r", host: hostID))
    let bad: [[String: Any]] = [
      // A page of a7c02bb's kill with `expect`: dropped, never taken as a kill by name.
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": NSNull(), "createdAt": 5]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": []],
      ["type": "terminal-kill-exact", "id": "k", "sessions": Array(repeating: item(NSNull(), 5), count: BridgeMessage.maxKillSessions + 1)],
      ["type": "terminal-kill-exact", "id": "k", "session": "hm-acme-atlas"],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [["name": "hm-acme-atlas", "createdAt": 5]]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [item(NSNull(), -1)]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [item(NSNull(), 1.5)]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [item("mini.local", 5)]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [item(NSNull(), 5).merging(["extra": 1]) { a, _ in a }]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [item(NSNull(), 5), ["name": "not a session", "host": NSNull(), "createdAt": 5]]],
      ["type": "terminal-kill-exact", "id": "k", "sessions": [5]],
      ["type": "host-retry", "id": "r", "host": "mini.local"],
    ]
    for body in bad { #expect(BridgeMessage(body: body) == nil, "\(body)") }
    #expect(TerminalTrustGate.refusal(.hostRetry(id: "r", host: hostID))
      == .answer(.error(id: "r", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
    #expect(TerminalTrustGate.refusal(.terminalKillExact(id: "k", sessions: [ExactSession(name: atlas, expect: .init(host: nil, createdAt: 5))]))
      == .answer(.error(id: "k", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
    let detail = BridgeTerminalEvent.hostRetried(id: "r", host: hostID).detail
    #expect(detail["type"] as? String == "host-retried" && detail["host"] as? String == hostID && detail["id"] as? String == "r")
  }

  @Test func aSessionJustStartedOnAHostIsProvisionalAndItsEstimateNeverVouchesForAnExactAction() throws {
    let estimate = BrokerSession(name: atlas, project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1_700_000_000_123,
                                 host: hostID, provisional: true)
    #expect(estimate.isProvisional && estimate.on(host: hostID).isProvisional)
    #expect(!BrokerSessionExpectation(host: hostID, createdAt: estimate.createdAt).matches(estimate), "only tmux's time counts")
    let wire = String(decoding: try BrokerEventFrame(.sessions([estimate])).line(), as: UTF8.self)
    #expect(wire.contains(#""provisional":true"#))
    #expect(try BrokerEventFrame.decode(Data(wire.utf8).dropLast()) == BrokerEventFrame(.sessions([estimate])), "it round-trips")
    let listed = BrokerSession(name: atlas, project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1_700_000_000_000, host: hostID)
    #expect(!String(decoding: try BrokerEventFrame(.sessions([listed])).line(), as: UTF8.self).contains("provisional"), "absent otherwise")
    let items = BridgeTerminalEvent.sessions([estimate, listed]).detail["items"] as? [[String: Any]]
    #expect(items?.map { $0["provisional"] as? Bool } == [true, nil], "the page hears it too")
  }

  @Test func aWakeNamesTheExactSessionItsOwnerAndOneLineOfPrintableText() throws {
    let decode = { (json: String) throws(BrokerProtocolError) in try BrokerRequestFrame.decode(Data(json.utf8)) }
    let request = BrokerRequestFrame(id: "w", .wake(session: atlas, try wake(host: hostID, createdAt: 5)))
    #expect(try decode(String(decoding: try request.line().dropLast(), as: UTF8.self)) == request, "it round-trips")
    #expect(try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"project":"acme","agent":"Atlas","text":"Hi","token":"t-0000001","issuedAt":1000000000}"#)
      == .init(.wake(session: atlas, try wake(createdAt: 5, text: "Hi", token: "t-0000001"))))
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"wake","session":"hm-acme-atlas","project":"acme","agent":"Atlas","text":"Hi"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"host":"mini.local","project":"acme","agent":"Atlas","text":"Hi","token":"t-0000001","issuedAt":1}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("token", "must be 8–64 lowercase letters, digits and dashes")) {
      _ = try wake(createdAt: 5, token: "short")
    }
    #expect(throws: BrokerProtocolError.invalid("issuedAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"project":"acme","agent":"Atlas","text":"Hi","token":"t-0000001"}"#)
    }
    let textError = BrokerProtocolError.invalid("text", "must be 1–\(BrokerWake.maxText) printable ASCII characters")
    for text in ["", "line\nbreak", "esc\u{1b}[2J", "tab\there", "caf\u{e9}", String(repeating: "a", count: BrokerWake.maxText + 1)] {
      #expect(throws: textError, "\(text.debugDescription)") { _ = try wake(createdAt: 5, text: text) }
    }
    #expect(throws: BrokerProtocolError.invalid("project", "must be a project slug (lowercase letters, digits and dashes, at most 32)")) {
      _ = try wake(createdAt: 5, project: "Acme Inc")
    }
    #expect(throws: BrokerProtocolError.invalid("agent", "must be 1–\(BrokerLimits.maxAgentCharacters) characters, no control characters")) {
      _ = try wake(createdAt: 5, agent: " ")
    }
    #expect(try wake(createdAt: 5, text: String(repeating: "a", count: BrokerWake.maxText)).text.count == BrokerWake.maxText)
    for outcome in [WakeOutcome.sent, .notSent, .unknown] {
      let woken = BrokerEventFrame(id: "w", .woken(session: atlas, outcome: outcome))
      #expect(try BrokerEventFrame.decode(try woken.line().dropLast()) == woken)
    }
    #expect(try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"project":"acme","agent":"Atlas","text":"Hi","token":"t-0000001","issuedAt":7}"#)
      == .init(.wake(session: atlas, try wake(createdAt: 5, text: "Hi", token: "t-0000001", issuedAt: 7))))
    // A wake is too late past BrokerWake.maxAge, and so is one from a clock gone wrong.
    let sent = try wake(createdAt: 5)
    #expect(!sent.expired(at: Date(timeIntervalSince1970: 1_000_000 + BrokerWake.maxAge)))
    #expect(sent.expired(at: Date(timeIntervalSince1970: 1_000_000 + BrokerWake.maxAge + 1)))
    #expect(sent.expired(at: Date(timeIntervalSince1970: 1_000_000 - BrokerWake.maxAge - 1)))
  }

  @Test func thePageAsksToWakeAnExactSessionAndHearsItWasWoken() throws {
    let body: [String: Any] = ["type": "terminal-wake", "id": "w", "session": "hm-acme-atlas",
                               "expect": ["host": NSNull(), "createdAt": 1_700_000_001_000], "project": "acme", "agent": "Atlas", "text": line,
                               "token": "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0", "issuedAt": issued]
    #expect(BridgeMessage(body: body) == .terminalWake(id: "w", session: atlas, wake: try wake(createdAt: 1_700_000_001_000)))
    var remote = body
    remote["expect"] = ["host": hostID, "createdAt": 5]
    #expect(BridgeMessage(body: remote) == .terminalWake(id: "w", session: atlas, wake: try wake(host: hostID, createdAt: 5)))
    let changes: [(String, Any?)] = [("expect", ["createdAt": 5]), ("expect", ["host": NSNull(), "createdAt": -1]),
      ("expect", ["host": "mini.local", "createdAt": 5]), ("expect", nil), ("text", "two\nlines"), ("text", "\u{1b}[A"), ("text", ""),
      ("text", 5), ("project", "Not a slug"), ("agent", nil), ("session", "atlas"), ("token", nil), ("token", "Not A Token"),
      ("issuedAt", nil), ("issuedAt", -1)]
    for (key, value) in changes {
      var bad = body
      bad[key] = value
      #expect(BridgeMessage(body: bad) == nil, "\(key): \(String(describing: value))")
    }
    #expect(TerminalTrustGate.refusal(.terminalWake(id: "w", session: atlas, wake: try wake(createdAt: 5)))
      == .answer(.error(id: "w", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)),
      "a page of an unverified server types into nothing")
    let detail = BridgeTerminalEvent.woken(id: "w", session: atlas, outcome: .notSent).detail
    #expect(detail["type"] as? String == "terminal-woken" && detail["session"] as? String == "hm-acme-atlas" && detail["id"] as? String == "w"
      && detail["outcome"] as? String == "not-sent")
  }

  @Test @MainActor func theRouterRelaysAWakeWithThePagesIDAtMostOnceASecond() throws {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let request = try wake(createdAt: 5)
    router.handle(.terminalWake(id: "w1", session: atlas, wake: request))
    #expect(client.sent == [.wake(session: atlas, request)])
    client.answer(.woken(session: atlas, outcome: .sent))
    #expect(recorder.delivered.last == .woken(id: "w1", session: atlas, outcome: .sent))
    router.handle(.terminalWake(id: "w2", session: atlas, wake: request))
    #expect(client.sent.count == 1, "a second wake within the second is not sent")
    #expect(recorder.delivered.last == .error(id: "w2", code: .internal, message: TerminalBridgeRouter.throttledMessage, stream: nil))
  }

  @Test @MainActor func theRouterAttachesExactlyTheSessionThePageNamesAndByNameOnlyWhenItNamesNone() {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let size = TerminalSize(columns: 80, rows: 24)!, there = BrokerSessionExpectation(host: hostID, createdAt: 5)
    router.handle(.terminalAttach(id: "a1", session: atlas, size: size, expect: there))
    #expect(client.sent == [.attachExact(session: atlas, size: size, expect: there)])
    client.answer(.error(code: .noSuchSession, message: "hm-acme-atlas is no longer the session you opened; nothing was attached", stream: nil))
    #expect(recorder.delivered.last == .error(id: "a1", code: .noSuchSession,
      message: "hm-acme-atlas is no longer the session you opened; nothing was attached", stream: nil))
    // An older Server.app's broker does not know attach.exact: refused, never sent again as an attach by name.
    router.handle(.terminalAttach(id: "a2", session: atlas, size: size, expect: there))
    client.answer(.error(code: .unknownType, message: "unknown message type \"attach.exact\"", stream: nil))
    #expect(recorder.delivered.last == .error(id: "a2", code: .unknownType, message: TerminalBridgeRouter.exactAttachUnsupported, stream: nil))
    #expect(!client.sent.contains { if case .attach = $0 { true } else { false } })
    router.handle(.terminalAttach(id: "a3", session: atlas, size: size))
    #expect(client.sent.last == .attach(session: atlas, size: size), "a page that names no session's time attaches by name")
  }

  @Test @MainActor func theRouterRelaysEachExactKillAndTheRetryWithThePagesIDs() {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let forge = SessionName("hm-acme-forge")!, nova = SessionName("hm-acme-nova")!
    let there = BrokerSessionExpectation(host: hostID, createdAt: 5), here = BrokerSessionExpectation(host: nil, createdAt: 7)
    router.handle(.terminalKillExact(id: "k", sessions: [ExactSession(name: atlas, expect: there), ExactSession(name: forge, expect: here),
                                                         ExactSession(name: nova, expect: here)]))
    // One after another, each as the page confirmed it; never a kill by name.
    #expect(client.sent == [.killExact(session: atlas, expect: there)])
    client.answer(.killed(session: atlas))
    #expect(client.sent.last == .killExact(session: forge, expect: here))
    client.answer(.error(code: .noSuchSession, message: "hm-acme-forge is no longer the session you confirmed; nothing was stopped", stream: nil))
    // An older Server.app's broker does not know kill.exact: refused, with words that say why.
    #expect(client.sent.last == .killExact(session: nova, expect: here))
    client.answer(.error(code: .unknownType, message: "unknown message type \"kill.exact\"", stream: nil))
    #expect(recorder.delivered.last == .killedMany(id: "k", sessions: [atlas], errors: [
      BridgeKillFailure(session: forge, code: .noSuchSession, message: "hm-acme-forge is no longer the session you confirmed; nothing was stopped"),
      BridgeKillFailure(session: nova, code: .unknownType, message: TerminalBridgeRouter.exactKillUnsupported)]))
    #expect(!client.sent.contains { if case .kill = $0 { true } else { false } })
    router.handle(.hostRetry(id: "r", host: hostID))
    #expect(client.sent.last == .hostRetry(host: hostID))
    client.answer(.hostRetried(host: hostID))
    #expect(recorder.delivered.last == .hostRetried(id: "r", host: hostID))
  }
}

@MainActor
struct NeedsYouBrokerTests {
  @Test func anExactKillEndsOnlyTheSessionWithThatCreationTimeInOneGuardedTmuxCall() async {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    let created = Int64(h.tmux.clock) * 1000
    let (transport, connection) = await h.client()
    // Another session took the name since the page saw it.
    await h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: created - 1000)), id: "k1")
    #expect(errorCode(transport.events().first) == .noSuchSession)
    #expect(h.tmux.calls("kill-session").isEmpty && h.tmux.calls("if-shell").isEmpty, "nothing is killed")
    await h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: hostID, createdAt: created)), id: "k2")
    #expect(errorCode(transport.events().first) == .internal, "a host this broker does not have is not this Mac's session")
    #expect(h.tmux.calls("if-shell").isEmpty)
    await h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: created)), id: "k3")
    #expect(transport.take().first == BrokerEventFrame(id: "k3", .killed(session: atlas)))
    // Its pane by name once, then the kill only while that pane is still the session's, never a kill-session by name.
    let pane = "%0"
    #expect(h.tmux.calls("display-message").map { $0[3] } == ["=hm-acme-atlas:"])
    #expect(h.tmux.calls("kill-session").isEmpty)
    #expect(h.tmux.calls("if-shell") == [["if-shell", "-F", "-t", pane,
      "#{&&:#{==:#{pane_id},\(pane)},#{&&:#{==:#{session_name},hm-acme-atlas},#{==:#{session_created},\(created / 1000)}}}",
      "kill-session -t \(pane) ; display-message -p hivemind-kill-killed", "display-message -p hivemind-kill-changed"]])
    #expect(h.tmux.sessions["hm-acme-atlas"] == nil)
  }

  @Test func anExactAttachShowsOnlyTheSessionWithThatCreationTimeNeverOneMadeSinceUnderItsName() async throws {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: nil)
    await h.start()
    let created = Int64(h.tmux.clock) * 1000
    let (transport, connection) = await h.client()
    let size = TerminalSize(columns: 100, rows: 30)!
    // The page saw an earlier session of the name: the one running now replaced it, and is not attached in its place.
    await h.send(connection, .attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: nil, createdAt: created - 1000)),
                 id: "a1")
    #expect(transport.take().first == BrokerEventFrame(id: "a1", .error(code: .noSuchSession,
      message: "hm-acme-atlas is no longer the session you opened; nothing was attached", stream: nil)))
    #expect(h.spawner.terminals.isEmpty, "nothing attached")
    await h.send(connection, .attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: hostID, createdAt: created)),
                 id: "a2")
    #expect(errorCode(transport.take().first?.event) == .internal, "a host this broker does not have is not this Mac's session")
    #expect(h.spawner.terminals.isEmpty)
    await h.send(connection, .attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: nil, createdAt: created)), id: "a3")
    #expect(transport.take() == [BrokerEventFrame(id: "a3", .attached(stream: 1, session: atlas))])
    let spec = try #require(h.spawner.terminals.first?.spec)
    #expect(spec.arguments.suffix(3) == ["attach-session", "-t", "=hm-acme-atlas"] && spec.size == size)
    // It ends: nothing to attach to.
    h.tmux.sessions["hm-acme-atlas"] = nil
    await h.send(connection, .attachExact(session: atlas, size: size, expect: BrokerSessionExpectation(host: nil, createdAt: created)), id: "a4")
    #expect(errorCode(transport.take().first?.event) == .noSuchSession)
    #expect(h.spawner.terminals.count == 1)
  }

  @Test func anExactKillKillsNothingWhenTheNameChangesHandsBetweenItsLookupAndItsKill() async {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    let created = Int64(h.tmux.clock) * 1000
    let (transport, connection) = await h.client()
    // The session ends and another takes its name, with the same creation second, after the pane was found: the guard
    // sees another pane.
    let original = h.tmux.sessions["hm-acme-atlas"]!
    var replacement = original
    replacement.pane = "%9"
    h.tmux.afterDisplay = { tmux in tmux.sessions["hm-acme-atlas"] = replacement }
    await h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: created)), id: "k")
    #expect(transport.take().first?.event == .error(code: .noSuchSession,
      message: "hm-acme-atlas is no longer the session you confirmed; nothing was stopped", stream: nil))
    #expect(h.tmux.sessions["hm-acme-atlas"]?.pane == "%9", "the replacement keeps running")
  }

  @Test func aRetryListsAReadyHostAgainAndReconnectsOneThatIsNot() async {
    let hosts = RetryHosts(ready: true)
    let h = BrokerHarness()
    h.remoteHosts = hosts
    await h.start()
    let (transport, connection) = await h.client()
    let listed = hosts.lists
    await h.send(connection, .hostRetry(host: hostID), id: "r1")
    #expect(transport.take().first == BrokerEventFrame(id: "r1", .hostRetried(host: hostID)))
    #expect(hosts.lists == listed + 1, "listed again over the connection it has")
    #expect(hosts.reconnects.isEmpty, "a ready host keeps its connection")
    hosts.ready = false
    await h.send(connection, .hostRetry(host: hostID), id: "r2")
    #expect(transport.take().first == BrokerEventFrame(id: "r2", .hostRetried(host: hostID)))
    #expect(hosts.reconnects == [hostID])
    await h.send(connection, .hostRetry(host: "20000000-0000-4000-8000-00000000ffff"), id: "r3")
    #expect(errorCode(transport.events().first) == .badMessage, "an unknown host is refused")
  }
}

/// Claude Code asking permission for a command: what Wake up must never type into.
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
struct NeedsYouWakeBrokerTests {
  /// A broker whose tmux has Atlas's session hm-acme-atlas (Codex at its composer unless the test says otherwise).
  private func harness() async -> (BrokerHarness, FakeTransport, BrokerConnection, Int64) {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    let (transport, connection) = await h.client()
    return (h, transport, connection, Int64(h.tmux.sessions["hm-acme-atlas"]!.created) * 1000)
  }

  private func token(_ n: Int) -> String { "0f1e2d3c-4b5a-4978-8796-\(String(format: "%012d", n))" }

  @Test func aWakeTypesItsLineThenReturnIntoExactlyTheAgentsPaneWhileItsCLIWaitsAtItsComposer() async throws {
    let (h, transport, connection, created) = await harness()
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, agent: "ATLAS")), id: "w1")
    #expect(transport.take().first == BrokerEventFrame(id: "w1", .woken(session: atlas, outcome: .sent)))
    #expect(h.tmux.sessions["hm-acme-atlas"]!.typed == line)
    #expect(h.tmux.sessions["hm-acme-atlas"]!.returns == 1)
    // By name once, then every step by the pane's id, each write only while the pane is still that session's.
    let pane = h.tmux.sessions["hm-acme-atlas"]!.pane
    #expect(h.tmux.calls("display-message").map { $0[3] } == ["=hm-acme-atlas:", pane, pane])
    #expect(h.tmux.calls("set-buffer").first?.contains(pane) == true && h.tmux.calls("if-shell").first?[3] == pane)
    #expect(h.logs.contains("[broker] wake-up of hm-acme-atlas: sent") && !h.logs.contains { $0.contains("queued messages") },
            "the log names the session and the outcome, never the line")

    // A session launched as a new agent (no agent recorded) that the agent reported: the page vouched for it.
    h.tmux.add("hm-acme-new-1", agent: nil)
    let newAgent = SessionName("hm-acme-new-1")!
    let newCreated = Int64(h.tmux.sessions["hm-acme-new-1"]!.created) * 1000
    await h.send(connection, .wake(session: newAgent, try wake(createdAt: newCreated, token: token(2))), id: "w2")
    #expect(transport.take().first == BrokerEventFrame(id: "w2", .woken(session: newAgent, outcome: .sent)))
  }

  @Test func aWakeTypesNothingIntoAnotherSessionAProjectsOtherAgentOrADeadPane() async throws {
    let (h, transport, connection, created) = await harness()
    h.tmux.add("hm-beta-forge", project: "beta", agent: "Forge")
    let refused = { (name: String, request: BrokerWake, why: Comment) async in
      await h.send(connection, .wake(session: SessionName(name)!, request), id: "w")
      #expect(errorCode(transport.events().first) == .noSuchSession, why)
      #expect(h.tmux.calls("set-buffer").isEmpty && h.tmux.calls("if-shell").isEmpty, "nothing is typed: \(why)")
    }
    await refused("hm-acme-atlas", try wake(createdAt: created - 1000, token: token(1)), "another session took the name since")
    await refused("hm-acme-atlas", try wake(createdAt: created, agent: "Forge", token: token(2)), "it is another agent's session")
    let forge = Int64(h.tmux.sessions["hm-beta-forge"]!.created) * 1000
    await refused("hm-beta-forge", try wake(createdAt: forge, agent: "Forge", token: token(3)), "another project's session")
    await refused("hm-acme-gone", try wake(createdAt: created, token: token(4)), "it ended")
    h.tmux.sessions["hm-acme-atlas"]!.dead = true
    await refused("hm-acme-atlas", try wake(createdAt: created, token: token(5)), "its pane is dead")
    h.tmux.sessions["hm-acme-atlas"]!.dead = false
    await h.send(connection, .wake(session: atlas, try wake(host: hostID, createdAt: created, token: token(99))), id: "w")
    #expect(errorCode(transport.events().first) == .internal, "a host this broker does not have is not this Mac's session")
  }

  @Test func aWakeRefusesAPromptATurnAShellLeftBehindACopyModeOrAScreenItDoesNotKnow() async throws {
    let (h, transport, connection, created) = await harness()
    var n = 0
    let refusal = { (why: Comment) async throws -> String? in
      n += 1
      await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: self.token(n))), id: "w\(n)")
      let event = transport.events().first
      #expect(h.tmux.calls("set-buffer").isEmpty, "nothing is typed: \(why)")
      guard case .error(.notReady, let message, _) = event else { Issue.record("not refused: \(why)"); return nil }
      return message
    }
    h.tmux.sessions["hm-acme-atlas"]!.screen = permissionScreen
    #expect(try await refusal("a permission prompt") == "Atlas is showing a prompt in its terminal: open it to answer")
    h.tmux.sessions["hm-acme-atlas"]!.screen = ["• Working (12s • esc to interrupt)", "", "› Ask Codex to do anything", "",
                                                "  98% context left · ? for shortcuts"].joined(separator: "\n")
    #expect(try await refusal("a turn") == "Atlas is in the middle of a turn in its terminal: open it to see what it is doing")
    h.tmux.sessions["hm-acme-atlas"]!.screen = "Last login: Mon Dec 14 09:12:44\nme@mac acme % "
    #expect(try await refusal("a screen it does not know") ==
      "Hivemind cannot tell whether Atlas is waiting at its prompt: open its terminal to check")
    h.tmux.sessions["hm-acme-atlas"]!.screen = nil
    h.tmux.sessions["hm-acme-atlas"]!.command = "-zsh"
    #expect(try await refusal("a shell left behind") ==
      "Atlas's CLI is no longer running in hm-acme-atlas, only a shell is left there: resume it instead")
    h.tmux.sessions["hm-acme-atlas"]!.command = "codex"
    h.tmux.sessions["hm-acme-atlas"]!.inMode = true
    #expect(try await refusal("copy mode") == "Atlas's terminal is scrolled back (tmux copy mode): open it and leave copy mode first")
  }

  @Test func returnIsPressedOnlyWhenTheComposerHoldsExactlyTheLineAndNothingAsksAnything() async throws {
    let (h, transport, connection, created) = await harness()
    // A permission prompt appears while the line goes in: typed, never sent.
    h.tmux.sessions["hm-acme-atlas"]!.screenAfterTyping = permissionScreen
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(1))), id: "w1")
    #expect(transport.take().first == BrokerEventFrame(id: "w1", .woken(session: atlas, outcome: .notSent)))
    #expect(h.tmux.sessions["hm-acme-atlas"]!.returns == 0)
    // Human's draft was in the composer: the line after it is not the line alone.
    h.tmux.sessions["hm-acme-atlas"]!.typed = ""
    h.tmux.sessions["hm-acme-atlas"]!.screenAfterTyping = FakeTmux.codexScreen("half a sentence of mine " + line)
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(2))), id: "w2")
    #expect(transport.take().first == BrokerEventFrame(id: "w2", .woken(session: atlas, outcome: .notSent)))
    #expect(h.tmux.sessions["hm-acme-atlas"]!.returns == 0)
    // Wrapped over two lines, with a border, it is the same line.
    h.tmux.sessions["hm-acme-atlas"]!.typed = ""
    h.tmux.sessions["hm-acme-atlas"]!.screenAfterTyping = [
      "────────────────────────────────────────", "> Hivemind: you have 2 queued messages and no wait in", "  flight. Call the Hivemind wait tool now to read them,",
      "  then keep waiting for mail.", "────────────────────────────────────────", "  ? for shortcuts"].joined(separator: "\n")
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(3))), id: "w3")
    #expect(transport.take().first == BrokerEventFrame(id: "w3", .woken(session: atlas, outcome: .sent)))
    #expect(h.tmux.sessions["hm-acme-atlas"]!.returns == 1)
  }

  @Test func aPaneSwitchOrASessionMadeAgainBetweenStepsGetsNoKeys() async throws {
    let (h, transport, connection, created) = await harness()
    // The session is made again under its name after it was listed: its pane is another, and its creation time too.
    h.tmux.scripted["display-message"] = TmuxResult(status: 0, stdout: "%9|hm-acme-atlas|\(created / 1000 + 5)|0|0|80|24|codex\n")
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(1))), id: "w1")
    #expect(errorCode(transport.events().first) == .noSuchSession)
    #expect(h.tmux.calls("set-buffer").isEmpty)
    h.tmux.scripted["display-message"] = nil
    // The pane is no longer the session's when the keys would go (another pane took its place): the condition holds
    // the keys back, and the buffer is deleted.
    h.tmux.scripted["set-buffer"] = TmuxResult(status: 0, stdout: "hivemind-wake-changed\n")
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(2))), id: "w2")
    #expect(errorCode(transport.events().first) == .noSuchSession)
    #expect(h.tmux.calls("delete-buffer").count == 1)
    h.tmux.scripted["set-buffer"] = nil
    // And when Return would go: typed, not sent.
    h.tmux.scripted["if-shell"] = TmuxResult(status: 0, stdout: "hivemind-wake-changed\n")
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(3))), id: "w3")
    #expect(transport.take().first == BrokerEventFrame(id: "w3", .woken(session: atlas, outcome: .notSent)))
  }

  @Test func aWakeRunsOncePerRequestAndNotAfterItsTime() async throws {
    let (h, transport, connection, created) = await harness()
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(1))), id: "w1")
    #expect(transport.take().first == BrokerEventFrame(id: "w1", .woken(session: atlas, outcome: .sent)))
    h.tmux.sessions["hm-acme-atlas"]!.typed = ""
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(1))), id: "again")
    guard case .error(.notReady, let message, _) = transport.events().first else { Issue.record("a repeat was not refused"); return }
    #expect(message == "this wake-up was already received; nothing more was typed")
    #expect(h.tmux.sessions["hm-acme-atlas"]!.returns == 1, "the repeat typed nothing")
    // Held up past its time (a queue, a slow host): refused before anything is typed.
    h.scheduler.clock = h.scheduler.clock.addingTimeInterval(BrokerWake.maxAge + 1)
    await h.send(connection, .wake(session: atlas, try wake(createdAt: created, token: token(2))), id: "late")
    guard case .error(.notReady, let late, _) = transport.events().first else { Issue.record("a late wake was not refused"); return }
    #expect(late == "the wake-up waited too long to run, so nothing was typed: try again")
    #expect(h.tmux.calls("set-buffer").count == 1)
  }
}

/// Wake up's reading of a pane: screens of Codex and Claude Code as their TUIs draw them (the patterns' known shapes;
/// a version that draws otherwise reads as unknown, and nothing is typed).
struct WakeScreenTests {
  private func screen(_ lines: String...) -> String { lines.joined(separator: "\n") }

  @Test func codexAndClaudeCodeAtTheirComposersAreReady() {
    let ready: [(String, String)] = [
      ("Codex", screen("• Ran npm test", "  └ 42 passed", "", "› Ask Codex to do anything", "", "  100% context left · ? for shortcuts")),
      ("older Codex", screen("codex", "Done.", "", "▌ Ask Codex to do anything", " ⏎ send   ⌃J newline   ⌃T transcript   ⌃C quit")),
      ("Claude Code", screen("⏺ The tests pass.", "", String(repeating: "─", count: 60), "> Try \"write a test for <filepath>\"",
                             String(repeating: "─", count: 60), "  ? for shortcuts")),
      ("Claude Code in a box", screen("⏺ Done.", "", "╭" + String(repeating: "─", count: 58) + "╮", "│ > " + String(repeating: " ", count: 55) + "│",
                                      "╰" + String(repeating: "─", count: 58) + "╯", "  ⏵⏵ accept edits on (shift+tab to cycle)")),
      // The agent's own words above the composer may ask anything; they are not a prompt.
      ("a question in the conversation", screen("⏺ Would you like me to open a pull request? Do you want the tests first?", "  1. Open it",
        "  2. Wait", "", String(repeating: "─", count: 60), ">", String(repeating: "─", count: 60), "  ? for shortcuts")),
    ]
    for (name, shown) in ready { #expect(WakeScreen.assess(shown) == .ready, "\(name)") }
  }

  @Test func promptsMenusAndOverlaysOfBothCLIsAreNeverReady() {
    let prompts: [(String, String)] = [
      ("Codex's approval", screen("Would you like to run the following command?", "", "  $ rm -rf build", "",
        "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for this command (a)", "  3. No, and tell Codex what to do differently (esc)",
        "", "  Press enter to confirm or esc to cancel")),
      ("Codex's trust question", screen("Do you trust the files in this folder?", "", "› 1. Yes, allow Codex to work in this folder",
        "  2. No, quit")),
      ("Codex's update", screen("✨ Update available! 0.80.0 -> 0.81.0", "› 1. Update now", "  2. Skip")),
      ("Claude Code's permission", screen("│ Do you want to proceed?", "│ ❯ 1. Yes", "│   2. Yes, and don't ask again", "│   3. No (esc)")),
      ("Claude Code's question", screen(" ☐ Database", "", "Which database should we use?", "", "❯ 1. PostgreSQL", "  2. SQLite",
        "", "Enter to select · ↑/↓ to navigate · Esc to cancel")),
      ("a menu over the composer", screen(String(repeating: "─", count: 60), "> /mo", String(repeating: "─", count: 60),
        "  /model   choose what model to use", "  Esc to close")),
      ("a yes/no question", screen("Overwrite the file? (y/n)")),
    ]
    for (name, shown) in prompts { #expect(WakeScreen.assess(shown) == .prompt, "\(name)") }
  }

  @Test func aRunningTurnIsBusyAndAnythingElseUnknown() {
    #expect(WakeScreen.assess(screen("• Working (12s • esc to interrupt)", "", "› Ask Codex to do anything", "",
                                     "  98% context left · ? for shortcuts")) == .busy)
    #expect(WakeScreen.assess(screen("✻ Cogitating… (12s · ↑ 1.2k tokens · esc to interrupt)", "", String(repeating: "─", count: 60),
                                     ">", String(repeating: "─", count: 60), "  ? for shortcuts")) == .busy)
    for (name, shown) in [("a shell", screen("Last login: Mon Dec 14 09:12:44", "me@mac acme % ")), ("nothing", ""),
                          ("a prompt character with no footer or box", screen("> ")),
                          ("a transcript's user line only", screen("› fix the build", "", "• Ran npm test"))] {
      #expect(WakeScreen.assess(shown) == .unknown, "\(name)")
    }
  }

  @Test func theComposerHoldsTheLineOnlyWhenItHoldsExactlyIt() {
    let line = "Hivemind: you have 2 queued messages and no wait in flight. Call the Hivemind wait tool now to read them, then keep waiting for mail."
    let rule = String(repeating: "─", count: 60)
    #expect(WakeScreen.holds(line, in: screen("› " + line, "", "  100% context left · ? for shortcuts")))
    #expect(WakeScreen.holds(line, in: screen(rule, "> Hivemind: you have 2 queued messages and no wait in",
      "  flight. Call the Hivemind wait tool now to read them,", "  then keep waiting for mail.", rule, "  ? for shortcuts")),
      "wrapped by the TUI")
    #expect(WakeScreen.holds(line, in: screen("╭" + rule + "╮", "│ > Hivemind: you have 2 queued messages and no wait in flight. │",
      "│   Call the Hivemind wait tool now to read them, then keep waiting for mail. │", "╰" + rule + "╯")), "in a box")
    #expect(!WakeScreen.holds(line, in: screen("› my draft " + line, "", "  ? for shortcuts")), "after a draft of Human's")
    #expect(!WakeScreen.holds(line, in: screen("› Hivemind: you have 2 queued messages", "", "  ? for shortcuts")), "only part of it")
    #expect(!WakeScreen.holds(line, in: screen("› [Pasted Content 132 chars]", "", "  ? for shortcuts")), "a paste placeholder")
    #expect(!WakeScreen.holds(line, in: ""))
  }
}

struct WakeLedgerTests {
  @Test func aTokenIsAdmittedOnceAndASessionWokenOneAtATime() {
    var ledger = WakeLedger()
    let start = Date(timeIntervalSince1970: 1_000_000)
    #expect(ledger.admit(token: "token-0001", key: "/hm-acme-atlas", at: start) == nil)
    #expect(ledger.admit(token: "token-0002", key: "/hm-acme-atlas", at: start) == .running, "one wake of a session at a time")
    #expect(ledger.admit(token: "token-0003", key: "\(hostID)/hm-acme-atlas", at: start) == nil, "the same name on a host is another")
    ledger.finish(key: "/hm-acme-atlas")
    #expect(ledger.admit(token: "token-0001", key: "/hm-acme-atlas", at: start) == .duplicate, "a repeat types nothing")
    #expect(ledger.admit(token: "token-0004", key: "/hm-acme-atlas", at: start) == nil)
    ledger.finish(key: "/hm-acme-atlas")
    #expect(ledger.admit(token: "token-0001", key: "/hm-acme-atlas", at: start.addingTimeInterval(WakeLedger.memory)) == nil,
            "a token is remembered for a while, not forever")
  }
}
