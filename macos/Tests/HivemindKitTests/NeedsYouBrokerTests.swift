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

private func wake(host: String? = nil, createdAt: Int64, project: String = "acme", agent: String = "Atlas", text: String = line) throws -> BrokerWake {
  try BrokerWake(expect: BrokerSessionExpectation(host: host, createdAt: createdAt), project: project, agent: agent, text: text)
}

struct NeedsYouWireTests {
  @Test func aKillNamesItsExpectedSessionOnlyWithACreationTimeAndARetryNamesAHost() throws {
    let decode = { (json: String) throws(BrokerProtocolError) in try BrokerRequestFrame.decode(Data(json.utf8)) }
    #expect(try decode(#"{"type":"kill","session":"hm-acme-atlas","createdAt":5}"#)
      == .init(.kill(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: 5))))
    #expect(throws: BrokerProtocolError.invalid("host", "is only set with createdAt")) {
      try decode(#"{"type":"kill","session":"hm-acme-atlas","host":"\#(hostID)"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"kill","session":"hm-acme-atlas","createdAt":"5"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"kill","session":"hm-acme-atlas","createdAt":5,"host":"mini.local"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"host.retry","host":"mini.local"}"#)
    }
  }

  @Test func thePageAsksForAnExactKillAndAHostRetry() {
    #expect(BridgeMessage(body: ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas",
                                 "expect": ["host": NSNull(), "createdAt": 1_700_000_001_000]])
      == .terminalKill(id: "k", session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: 1_700_000_001_000)))
    #expect(BridgeMessage(body: ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": hostID, "createdAt": 5]])
      == .terminalKill(id: "k", session: atlas, expect: BrokerSessionExpectation(host: hostID, createdAt: 5)))
    #expect(BridgeMessage(body: ["type": "host-retry", "id": "r", "host": hostID]) == .hostRetry(id: "r", host: hostID))
    let bad: [[String: Any]] = [
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["createdAt": 5]],
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": NSNull(), "createdAt": -1]],
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": NSNull(), "createdAt": 1.5]],
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": "mini.local", "createdAt": 5]],
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": ["host": NSNull(), "createdAt": 5, "name": "x"]],
      ["type": "terminal-kill", "id": "k", "session": "hm-acme-atlas", "expect": 5],
      ["type": "host-retry", "id": "r", "host": "mini.local"],
    ]
    for body in bad { #expect(BridgeMessage(body: body) == nil, "\(body)") }
    #expect(TerminalTrustGate.refusal(.hostRetry(id: "r", host: hostID))
      == .answer(.error(id: "r", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
    let detail = BridgeTerminalEvent.hostRetried(id: "r", host: hostID).detail
    #expect(detail["type"] as? String == "host-retried" && detail["host"] as? String == hostID && detail["id"] as? String == "r")
  }

  @Test func aWakeNamesTheExactSessionItsOwnerAndOneLineOfPrintableText() throws {
    let decode = { (json: String) throws(BrokerProtocolError) in try BrokerRequestFrame.decode(Data(json.utf8)) }
    let request = BrokerRequestFrame(id: "w", .wake(session: atlas, try wake(host: hostID, createdAt: 5)))
    #expect(try decode(String(decoding: try request.line().dropLast(), as: UTF8.self)) == request, "it round-trips")
    #expect(try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"project":"acme","agent":"Atlas","text":"Hi"}"#)
      == .init(.wake(session: atlas, try wake(createdAt: 5, text: "Hi"))))
    #expect(throws: BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")) {
      try decode(#"{"type":"wake","session":"hm-acme-atlas","project":"acme","agent":"Atlas","text":"Hi"}"#)
    }
    #expect(throws: BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)")) {
      try decode(#"{"type":"wake","session":"hm-acme-atlas","createdAt":5,"host":"mini.local","project":"acme","agent":"Atlas","text":"Hi"}"#)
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
    let woken = BrokerEventFrame(id: "w", .woken(session: atlas))
    #expect(try BrokerEventFrame.decode(try woken.line().dropLast()) == woken)
  }

  @Test func thePageAsksToWakeAnExactSessionAndHearsItWasWoken() throws {
    let body: [String: Any] = ["type": "terminal-wake", "id": "w", "session": "hm-acme-atlas",
                               "expect": ["host": NSNull(), "createdAt": 1_700_000_001_000], "project": "acme", "agent": "Atlas", "text": line]
    #expect(BridgeMessage(body: body) == .terminalWake(id: "w", session: atlas, wake: try wake(createdAt: 1_700_000_001_000)))
    var remote = body
    remote["expect"] = ["host": hostID, "createdAt": 5]
    #expect(BridgeMessage(body: remote) == .terminalWake(id: "w", session: atlas, wake: try wake(host: hostID, createdAt: 5)))
    let changes: [(String, Any?)] = [("expect", ["createdAt": 5]), ("expect", ["host": NSNull(), "createdAt": -1]),
      ("expect", ["host": "mini.local", "createdAt": 5]), ("expect", nil), ("text", "two\nlines"), ("text", "\u{1b}[A"), ("text", ""),
      ("text", 5), ("project", "Not a slug"), ("agent", nil), ("session", "atlas")]
    for (key, value) in changes {
      var bad = body
      bad[key] = value
      #expect(BridgeMessage(body: bad) == nil, "\(key): \(String(describing: value))")
    }
    #expect(TerminalTrustGate.refusal(.terminalWake(id: "w", session: atlas, wake: try wake(createdAt: 5)))
      == .answer(.error(id: "w", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)),
      "a page of an unverified server types into nothing")
    let detail = BridgeTerminalEvent.woken(id: "w", session: atlas).detail
    #expect(detail["type"] as? String == "terminal-woken" && detail["session"] as? String == "hm-acme-atlas" && detail["id"] as? String == "w")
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
    client.answer(.woken(session: atlas))
    #expect(recorder.delivered.last == .woken(id: "w1", session: atlas))
    router.handle(.terminalWake(id: "w2", session: atlas, wake: request))
    #expect(client.sent.count == 1, "a second wake within the second is not sent")
    #expect(recorder.delivered.last == .error(id: "w2", code: .internal, message: TerminalBridgeRouter.throttledMessage, stream: nil))
  }

  @Test @MainActor func theRouterRelaysTheExpectationAndTheRetryWithThePagesIDs() {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let expect = BrokerSessionExpectation(host: hostID, createdAt: 5)
    router.handle(.terminalKill(id: "k", session: atlas, expect: expect))
    #expect(client.sent == [.kill(session: atlas, expect: expect)])
    client.answer(.killed(session: atlas))
    router.handle(.hostRetry(id: "r", host: hostID))
    #expect(client.sent.last == .hostRetry(host: hostID))
    client.answer(.hostRetried(host: hostID))
    #expect(recorder.delivered.suffix(2) == [.killed(id: "k", session: atlas), .hostRetried(id: "r", host: hostID)])
  }
}

@MainActor
struct NeedsYouBrokerTests {
  @Test func anExpectedKillEndsOnlyTheSessionWithThatCreationTime() async {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    await h.start()
    let created = Int64(h.tmux.clock) * 1000
    let (transport, connection) = await h.client()
    // Another session took the name since the page saw it.
    await h.send(connection, .kill(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: created - 1000)), id: "k1")
    #expect(errorCode(transport.events().first) == .noSuchSession)
    #expect(h.tmux.calls("kill-session").isEmpty, "nothing is killed")
    await h.send(connection, .kill(session: atlas, expect: BrokerSessionExpectation(host: hostID, createdAt: created)), id: "k2")
    #expect(errorCode(transport.events().first) == .internal, "a host this broker does not have is not this Mac's session")
    #expect(h.tmux.calls("kill-session").isEmpty)
    await h.send(connection, .kill(session: atlas, expect: BrokerSessionExpectation(host: nil, createdAt: created)), id: "k3")
    #expect(transport.take().first == BrokerEventFrame(id: "k3", .killed(session: atlas)))
    #expect(h.tmux.calls("kill-session") == [["kill-session", "-t", "=hm-acme-atlas"]])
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

@MainActor
struct NeedsYouWakeBrokerTests {
  @Test func aWakeTypesItsLineThenReturnIntoExactlyTheAgentsRunningSession() async throws {
    let h = BrokerHarness()
    h.tmux.add("hm-acme-atlas", agent: "Atlas")
    h.tmux.add("hm-acme-new-1", agent: nil)
    h.tmux.add("hm-beta-forge", project: "beta", agent: "Forge")
    await h.start()
    let created = { (name: String) in Int64(h.tmux.sessions[name]!.created) * 1000 }
    let (transport, connection) = await h.client()
    let refused = { (name: String, request: BrokerWake, why: Comment) async in
      await h.send(connection, .wake(session: SessionName(name)!, request), id: "w")
      #expect(errorCode(transport.events().first) == .noSuchSession, why)
      #expect(h.tmux.calls("send-keys").isEmpty, "nothing is typed: \(why)")
    }
    let atlasCreated = created("hm-acme-atlas")
    await refused("hm-acme-atlas", try wake(createdAt: atlasCreated - 1000), "another session took the name since")
    await refused("hm-acme-atlas", try wake(createdAt: atlasCreated, agent: "Forge"), "it is another agent's session")
    await refused("hm-beta-forge", try wake(createdAt: created("hm-beta-forge"), agent: "Forge"), "it is another project's session")
    await refused("hm-acme-gone", try wake(createdAt: atlasCreated), "it ended")
    h.tmux.sessions["hm-acme-atlas"]!.dead = true
    await refused("hm-acme-atlas", try wake(createdAt: atlasCreated), "its pane is dead: the agent's CLI exited")
    h.tmux.sessions["hm-acme-atlas"]!.dead = false
    await h.send(connection, .wake(session: atlas, try wake(host: hostID, createdAt: atlasCreated)), id: "w")
    #expect(errorCode(transport.events().first) == .internal, "a host this broker does not have is not this Mac's session")

    await h.send(connection, .wake(session: atlas, try wake(createdAt: atlasCreated, agent: "ATLAS")), id: "w1")
    #expect(transport.take().first == BrokerEventFrame(id: "w1", .woken(session: atlas)))
    #expect(h.tmux.calls("send-keys") == [["send-keys", "-t", "=hm-acme-atlas:", "-l", "--", line,
                                           ";", "run-shell", "sleep \(TmuxCommand.wakeReturnDelay)", ";", "send-keys", "-t", "=hm-acme-atlas:", "Enter"]])
    #expect(h.logs.contains("[broker] typed a wake-up line into hm-acme-atlas") && !h.logs.contains { $0.contains("queued messages") },
            "the log names the session, never the line")
    // A session launched as a new agent (no agent recorded) that the agent reported: the page vouched for it.
    let newAgent = SessionName("hm-acme-new-1")!
    await h.send(connection, .wake(session: newAgent, try wake(createdAt: created("hm-acme-new-1"))), id: "w2")
    #expect(transport.take().first == BrokerEventFrame(id: "w2", .woken(session: newAgent)))
  }
}
