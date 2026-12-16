import Foundation
import Testing
@testable import HivemindKit

// Needs you's actions through the terminal broker (docs/needs-you.md): a Stop that ends only the exact session Human
// confirmed, and a host's Retry, on the wire, through Hivemind.app's bridge and in the broker.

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
