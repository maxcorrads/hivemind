import Foundation
import Testing
@testable import HivemindKit

// Needs you (docs/needs-you.md) on Server.app's side, on fakes: the broker's sessions reported to a fake server, the
// notices long-polled from it and presented once, and the URLs the two apps exchange.

/// The server: its instance proof, `PUT /api/launcher/sessions` and `GET /api/launcher/needs-you`, which answers the
/// queued bodies in order.
private actor NeedsYouHTTPFake: LauncherHTTP {
  let secret: InstanceSecret
  var requests: [URLRequest] = []
  var answers: [(Int, String)] = []
  var proofs = true

  init(secret: InstanceSecret) { self.secret = secret }

  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    requests.append(request)
    let url = request.url!
    if url.path == "/api/health/instance" {
      guard proofs else { return (404, Data()) }
      let nonce = InstanceNonce(hex: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first!.value!)!
      return (200, Data("{\"proof\":\"\(InstanceProof.proof(secret: secret, nonce: nonce, port: ServerPort(url.port!)!))\"}".utf8))
    }
    if url.path == SessionReportService.path || url.path == BackupReportService.path { return (200, Data("{\"ok\":true}".utf8)) }
    if url.path == NeedsYouNotices.path, !answers.isEmpty {
      let (status, body) = answers.removeFirst()
      return (status, Data(body.utf8))
    }
    return (404, Data())
  }

  func answer(_ status: Int = 200, _ body: String) { answers.append((status, body)) }
  func refuseProofs() { proofs = false }
  func recorded(_ path: String) -> [URLRequest] { requests.filter { $0.url?.path == path } }
}

/// Records what would be posted and withdrawn.
@MainActor private final class Presenter: NeedsYouPresenting {
  var presented: [NeedsYouNotice] = []
  var withdrawn: [[String]] = []
  func present(_ notice: NeedsYouNotice) { presented.append(notice) }
  func withdraw(_ ids: [String]) { withdrawn.append(ids) }
}

@MainActor private final class Box<T> {
  var value: T
  init(_ value: T) { self.value = value }
}

/// One answer of the server: the notices with their text, every active id (the notices' unless `active` says more),
/// and whether the session list, the host catalog and the backup state are known (absent: an answer without the key).
private func notices(_ revision: String, _ items: [(String, String)], active: [String]? = nil, truncated: Bool = false,
                     sessionsKnown: Bool = true, hostsKnown: Bool = true, backupKnown: Bool? = true) -> String {
  let list = items.map { "{\"id\":\"\($0.0)\",\"title\":\"\($0.1)\",\"body\":\"Body of \($0.1)\"}" }.joined(separator: ",")
  let ids = (active ?? items.map(\.0)).map { "\"\($0)\"" }.joined(separator: ",")
  return "{\"revision\":\"\(revision)\",\"notices\":[\(list)],\"active\":[\(ids)],\"truncated\":\(truncated),"
    + "\"sessionsKnown\":\(sessionsKnown),\"hostsKnown\":\(hostsKnown)" + (backupKnown.map { ",\"backupKnown\":\($0)" } ?? "") + "}"
}

/// A notification center that answers the permission request when the test says, and records what is added and removed.
@MainActor private final class FakeCenter: NeedsYouNotificationCenter {
  var added: [String] = []
  var removed: [[String]] = []
  var asked = 0
  private var answer: CheckedContinuation<Bool, Never>?
  private var adding: CheckedContinuation<Void, Never>?
  var holdAdds = false

  func authorize() async -> Bool {
    asked += 1
    return await withCheckedContinuation { answer = $0 }
  }

  func grant(_ granted: Bool = true) {
    answer?.resume(returning: granted)
    answer = nil
  }

  var waitingForAnswer: Bool { answer != nil }
  var waitingToAdd: Bool { adding != nil }

  func add(id: String, title: String, body: String) async {
    if holdAdds { await withCheckedContinuation { adding = $0 } }
    added.append(id)
  }

  func finishAdd() {
    adding?.resume()
    adding = nil
  }

  func remove(ids: [String]) { removed.append(ids) }
}

@MainActor private func until(_ condition: () -> Bool) async {
  for _ in 0..<200 where !condition() { await Task.yield() }
}

@Suite("Needs you")
@MainActor struct NeedsYouTests {
  let secret = InstanceSecret.generate()

  private func server(_ port: Int = 7520) -> LauncherService.Server {
    .init(endpoint: ServerEndpoint(port: ServerPort(port)!), secret: secret)
  }

  private func session(_ name: String, alive: Bool = true, host: String? = nil, project: String? = "acme", agent: String? = "Atlas") -> BrokerSession {
    BrokerSession(name: SessionName(name)!, project: project, agent: agent, alive: alive, attached: 0, createdAt: 1, host: host)
  }

  @Test func onlyTheExactNeedsYouURLOpensHivemind() {
    #expect(UIAppURLCommand.needsYou.url.absoluteString == "hivemind://needs-you")
    #expect(UIAppURLCommand(string: "hivemind://needs-you") == .needsYou)
    #expect(UIAppURLCommand(string: "HIVEMIND://NEEDS-YOU/") == .needsYou)
    #expect(UIAppURLCommand.needsYou.route == "#/needs-you")
    for other in ["hivemind://inbox", "hivemind://needs-you/x", "hivemind://needs-you?project=acme", "hivemind://needs-you#/c/x",
                  "hivemind://u@needs-you", "hivemind://needs-you:80", "hivemind-server://needs-you", "https://needs-you",
                  "hivemind:needs-you", ""] {
      #expect(UIAppURLCommand(string: other) == nil, "\(other)")
    }
    // Server.app's URLs change nothing that runs: the Hosts log only opens a file, the backups folder only shows a
    // folder, and no URL reconnects a host or runs a backup.
    #expect(ServerAppURLCommand(string: "hivemind-server://hosts-log") == .hostsLog)
    #expect(ServerAppURLCommand.hostsLog.url.absoluteString == "hivemind-server://hosts-log")
    #expect(ServerAppURLCommand(string: "hivemind-server://hosts-log?id=1") == nil)
    #expect(ServerAppURLCommand(string: "hivemind-server://reconnect-hosts") == nil)
    #expect(ServerAppURLCommand(string: "hivemind-server://backups") == .backups)
    #expect(ServerAppURLCommand.backups.url.absoluteString == "hivemind-server://backups")
    #expect(ServerAppURLCommand(string: "hivemind-server://backups/2026-01-01T00-00-00Z") == nil)
    #expect(ServerAppURLCommand(string: "hivemind-server://backup-now") == nil)
    #expect(Set(ServerAppURLCommand.allCases) == [.start, .hostsLog, .backups])
  }

  @Test func aHostProblemSaysWhatWentWrongInFixedWordsNeverSSHsOwn() {
    let cases: [(HostProblem.Kind, String, String)] = [
      (.unreachable, "ssh: connect to host mini.local port 22: Operation timed out", "The SSH connection timed out."),
      (.unreachable, "ssh: connect to host mini.local port 22: Connection refused", "The host refused the SSH connection."),
      (.unreachable, "user@mini.local: Permission denied (publickey).", "SSH refused the login: check the key login to the host."),
      (.unreachable, "Host key verification failed.", "The host's SSH key could not be verified."),
      (.unreachable, "ssh: Could not resolve hostname mini.local: nodename nor servname provided", "The host's name could not be resolved."),
      (.unreachable, "ssh: connect to host 10.0.0.2 port 22: No route to host", "The network cannot reach the host."),
      (.unreachable, "Connection closed by 10.0.0.2 port 22", "The host closed the SSH connection."),
      (.unreachable, "ssh exited with status 255", "The SSH connection to the host failed."),
      (.runtime, "cannot write /Users/someone/.hivemind-runtime: Permission denied", "The Hivemind runtime could not be installed or checked on the host."),
      (.listing, "list-sessions failed: /opt/homebrew/bin/tmux: server exited", "The host's tmux sessions could not be listed."),
    ]
    for (kind, reason, expected) in cases {
      let message = HostProblem.explanation(kind, reason: reason)
      #expect(message == expected, "\(reason)")
      for secret in ["mini.local", "10.0.0.2", "user@", "/Users/someone", "/opt/homebrew", "port 22"] {
        #expect(!message.contains(secret), "\(secret) stays in the app")
      }
    }
  }

  @Test func aHostProblemIsOneLineOfBoundedTextAndAbsentFromTheWireWhenThereIsNone() throws {
    let problem = HostProblem(kind: .unreachable, message: "ssh: connect\nto host\u{0}  port 22", since: 5)
    #expect(problem.message == "ssh: connect to host port 22")
    #expect(HostProblem(kind: .listing, message: String(repeating: "x", count: 400), since: 1).message.count == HostProblem.maxMessage)
    #expect(HostProblem(kind: .runtime, message: " \n ", since: 1).message == "runtime")
    let emoji = HostProblem(kind: .listing, message: String(repeating: "😀", count: 200), since: 1).message
    #expect(emoji.utf16.count <= HostProblem.maxMessage && emoji.hasSuffix("😀…"), "the server counts UTF-16 units; no pair is split")
    let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(HostCatalogEntry(id: "h", label: "Mac", online: true))) as! [String: Any]
    #expect(plain.keys.sorted() == ["id", "label", "online"], "a fine host is sent as before")
    let troubled = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
      HostCatalogEntry(id: "h", label: "Mac", online: false, problem: problem))) as! [String: Any]
    #expect(troubled["problem"] as? [String: AnyHashable] == ["kind": "unreachable", "message": "ssh: connect to host port 22", "since": 5])
  }

  @Test func theSessionReportCarriesLiveSessionsOnlyWithTheirLabelsAndIsSentOncePerServer() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let sessions = Box<[BrokerSession]?>(nil)
    let report = SessionReportService(server: { current.value }, sessions: { sessions.value }, http: http)
    try await report.postOnce()
    #expect(await http.recorded(SessionReportService.path).isEmpty, "nothing before the broker's first list")

    sessions.value = [session("hm-acme-zed", project: String(repeating: "p", count: 101)), session("hm-acme-dead", alive: false),
                      session("hm-acme-atlas", host: "20000000-0000-4000-8000-000000000001", agent: nil)]
    try await report.postOnce()
    try await report.postOnce()
    let posts = await http.recorded(SessionReportService.path)
    #expect(posts.count == 1, "an unchanged list is not sent twice")
    #expect(posts[0].httpMethod == "PUT" && posts[0].value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64)
    let body = try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: [[String: Any]]]
    #expect(body["sessions"]!.map { $0["name"] as? String } == ["hm-acme-atlas", "hm-acme-zed"], "live sessions, by name")
    #expect(body["sessions"]![0]["host"] as? String == "20000000-0000-4000-8000-000000000001")
    #expect(body["sessions"]![0]["agent"] is NSNull, "an unknown label is null, not absent")
    #expect(body["sessions"]![1].keys.sorted() == ["agent", "createdAt", "name", "project"], "no host on this Mac")
    #expect(body["sessions"]![1]["createdAt"] as? Int == 1)
    #expect(body["sessions"]![1]["project"] is NSNull, "a label longer than the server takes is left out")

    current.value = server(7521)
    try await report.postOnce()
    #expect(await http.recorded(SessionReportService.path).map { $0.url?.port } == [7520, 7521], "a new server gets the list")

    // A remote host back online lists a session of the same name as one of this Mac's: both go, each with its host.
    let host = "20000000-0000-4000-8000-000000000001"
    sessions.value = [session("hm-acme-atlas", host: host), session("hm-acme-atlas"), session("hm-acme-atlas", host: host)]
    #expect(report.report?.map { [$0.name, $0.host ?? "here"] } == [["hm-acme-atlas", "here"], ["hm-acme-atlas", host]],
            "one per host and name, this Mac first")
  }

  @Test func theFirstAnswerOnlyLearnsWhatWaitsThenEachNewItemIsPresentedOnceAndLeavingOnesAreWithdrawn() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    await http.answer(200, notices("s1.1", [("blocked:t:4", "Forge is blocked · Alpha")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.isEmpty, "what already waited when the app started is not notified again")

    await http.answer(200, notices("s1.2", [("blocked:t:4", "Forge is blocked · Alpha"), ("question:q", "Atlas asks · Beta")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["question:q"])
    #expect(presenter.presented[0].body == "Body of Atlas asks · Beta")

    await http.answer(200, notices("s1.3", [("question:q", "Atlas asks · Beta")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["question:q"], "an item is presented once")
    #expect(presenter.withdrawn == [["blocked:t:4"]], "a resolved item's notification goes")
    let polls = await http.recorded(NeedsYouNotices.path)
    #expect(polls.map { URLComponents(url: $0.url!, resolvingAgainstBaseURL: false)!.queryItems!.first { $0.name == "after" }?.value }
      == [nil, "s1.1", "s1.2"], "each poll names the revision it holds")
    #expect(polls.allSatisfy { $0.value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64 })

    // A restarted server starts a new series: no revision is sent to it, and what was already presented stays so.
    current.value = server(7521)
    await http.answer(200, notices("s2.1", [("question:q", "Atlas asks · Beta"), ("host:h:unreachable:1", "Build Mac is unreachable")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["question:q", "host:h:unreachable:1"])
    let last = await http.recorded(NeedsYouNotices.path).last!
    #expect(last.url?.port == 7521 && !(last.url?.query ?? "").contains("after="))
  }

  @Test func anAgentNotListeningIsNotifiedOncePerStallAndWithdrawnWhenItListensAgain() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    // The server knows stalls from its own state: what already waited at start is learned, also before the session list.
    await http.answer(200, notices("s1.1", [("stalled:a:100", "Atlas is not listening · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(NeedsYouNotice.kind(of: "stalled:a:100") == .stalled)
    await http.answer(200, notices("s1.2", [("stalled:a:100", "Atlas is not listening · Alpha"),
                                            ("stalled:b:200", "Forge is not listening · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["stalled:b:200"], "a new stall is notified, the one that waited at start is not")
    // Listening again, the agent's item leaves and its notification goes, though the session list is still unknown.
    await http.answer(200, notices("s1.3", [("stalled:b:200", "Forge is not listening · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["stalled:a:100"]])
    // It stops listening again: a new stall, a new item, notified once more.
    await http.answer(200, notices("s1.4", [("stalled:b:200", "Forge"), ("stalled:a:900", "Atlas is not listening · Alpha")],
                                   sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("s1.5", [("stalled:b:200", "Forge"), ("stalled:a:900", "Atlas")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["stalled:b:200", "stalled:a:900"], "each stall once")
  }

  @Test func anAgentWaitingAtItsTerminalIsNotifiedOncePerPromptAndWithdrawnWhenItGoesOn() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    // The server knows prompts from its own state (the hook, the broker's reads): known from the first answer.
    #expect(NeedsYouNotice.kind(of: "prompt:a:100") == .prompt)
    await http.answer(200, notices("p1.1", [], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("p1.2", [("prompt:a:100", "Atlas is waiting at its terminal · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["prompt:a:100"])
    await http.answer(200, notices("p1.3", [], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["prompt:a:100"]], "answered: its notification goes")
  }

  @Test func aLaunchNoAgentJoinedFromIsLearnedAtStartNotifiedOncePerLaunchAndWithdrawnOnceItJoins() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: presenter)
    // Its id names the session exactly: its host (none on this Mac), its name and its creation time.
    let here = "unjoined:/hm-alpha-new-1@1800000000000"
    let remote = "unjoined:4f1c2b8e-1d2a-4c3b-9e8f-0a1b2c3d4e5f/hm-alpha-forge@1800000060000"
    #expect(NeedsYouNotice.isValidID(here) && NeedsYouNotice.isValidID(remote))
    #expect(NeedsYouNotice.kind(of: here) == .unjoined && NeedsYouNotice.kind(of: remote) == .unjoined)
    // The server knows it from this app's session list only: until it has one, its silence proves nothing; what waits
    // once it has is learned, not notified.
    await http.answer(200, notices("u1.1", [], sessionsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("u1.2", [(here, "A new agent has not joined · Alpha")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.isEmpty, "a launch that had not joined when the list arrived is not new")
    await http.answer(200, notices("u1.3", [(here, "A new agent has not joined · Alpha"), (remote, "Forge has not joined · Alpha")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == [remote])
    // The broker reads why, and the text changes: the same launch, no second notification.
    await http.answer(200, notices("u1.4", [(here, "A new agent has not joined · Alpha"), (remote, "Forge has not joined · Alpha, login")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == [remote], "once per launch")
    // It joins: its notification goes.
    await http.answer(200, notices("u1.5", [(here, "A new agent has not joined · Alpha")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [[remote]])
  }

  @Test func aFinishedJobIsNotifiedOncePerFinishAndWithdrawnWhenSeenOrClosed() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    // The server knows finished jobs from its own state: one that finished before the app started is learned at once.
    await http.answer(200, notices("s1.1", [("done:j1:4", "Job Release 2.0 finished · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(NeedsYouNotice.kind(of: "done:j1:4") == .done)
    #expect(presenter.presented.isEmpty)
    await http.answer(200, notices("s1.2", [("done:j1:4", "Job Release 2.0 finished · Alpha"),
                                            ("done:j2:7", "Job Refresh the docs finished · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["done:j2:7"], "a new finish is notified, though the session list is unknown")
    // Seen or closed, it leaves and its notification goes; finished again after more work, it is a new item.
    await http.answer(200, notices("s1.3", [("done:j2:7", "Job Refresh the docs finished · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["done:j1:4"]])
    await http.answer(200, notices("s1.4", [("done:j2:7", "Job Refresh the docs finished · Alpha"),
                                            ("done:j1:9", "Job Release 2.0 finished · Alpha")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("s1.5", [("done:j2:7", "Job"), ("done:j1:9", "Job")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["done:j2:7", "done:j1:9"], "each finish once")
  }

  @Test func whatWaitedBeforeTheSessionListAndHostCatalogArrivedIsLearnedNotNotifiedAndNotWithdrawnMeanwhile() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    // The first poll wins the race with the session report: no disconnected session can be listed yet.
    await http.answer(200, notices("s1.1", [("blocked:t:4", "Forge is blocked")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("s1.2", [("disconnected:a:1", "Quill is disconnected"), ("blocked:t:4", "Forge is blocked")],
                                   hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.isEmpty, "a session that was already disconnected is not new once the list arrives")
    await http.answer(200, notices("s1.3", [("disconnected:a:1", "Quill"), ("blocked:t:4", "Forge"), ("host:h:unreachable:1", "Build Mac")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.isEmpty, "nor is a host problem once the catalog arrives")
    await http.answer(200, notices("s1.4", [("disconnected:a:1", "Quill"), ("blocked:t:4", "Forge"), ("host:h:unreachable:1", "Build Mac"),
                                            ("disconnected:b:2", "Atlas is disconnected")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["disconnected:b:2"], "one that leaves afterwards is")

    // The server restarts alone: until Server.app reports again, its silence about sessions and hosts withdraws nothing.
    current.value = server(7521)
    await http.answer(200, notices("s2.1", [("blocked:t:4", "Forge")], sessionsKnown: false, hostsKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn.isEmpty)
    await http.answer(200, notices("s2.2", [("blocked:t:4", "Forge"), ("disconnected:b:2", "Atlas")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["disconnected:b:2"], "nothing is notified twice")
    #expect(presenter.withdrawn == [["disconnected:a:1", "host:h:unreachable:1"]], "what is gone once both are known is withdrawn")
  }

  @Test func aFailingBackupIsNotifiedOnceWhileItFailsAndNotWithdrawnBeforeANewServerKnowsTheBackups() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { current.value }, http: http, presenter: presenter)
    #expect(NeedsYouNotice.kind(of: "backup:1700000000000") == .backup)
    await http.answer(200, notices("s1.1", [("blocked:t:4", "Forge is blocked")]))
    try await sut.pollOnce(timeoutMs: 0)
    // The first run of the day is refused: notified once, however often it is tried again.
    await http.answer(200, notices("s1.2", [("blocked:t:4", "Forge"), ("backup:1700000000000", "No backup: ~/.hivemind-backups holds other files")]))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("s1.3", [("blocked:t:4", "Forge"), ("backup:1700000000000", "The daily backup failed")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["backup:1700000000000"])
    // The server restarts: until this app reports its backups to it, their absence withdraws nothing.
    current.value = server(7521)
    await http.answer(200, notices("s2.1", [("blocked:t:4", "Forge")], backupKnown: false))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn.isEmpty)
    await http.answer(200, notices("s2.2", [("blocked:t:4", "Forge"), ("backup:1700000000000", "The daily backup failed")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.count == 1, "nothing is notified twice")
    // A backup succeeds: its notification goes. One that fails again later is a new problem.
    await http.answer(200, notices("s2.3", [("blocked:t:4", "Forge")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["backup:1700000000000"]])
    await http.answer(200, notices("s2.4", [("blocked:t:4", "Forge"), ("backup:1700090000000", "The daily backup failed")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["backup:1700000000000", "backup:1700090000000"])
    // An answer without the key still decodes: a failing backup is then never known, so never withdrawn either.
    await http.answer(200, notices("s2.5", [("blocked:t:4", "Forge")], backupKnown: nil))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["backup:1700000000000"]])
  }

  @Test func theBackupReportGoesToEveryNewServerAndAgainOnlyWhenItChanges() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let current = Box<LauncherService.Server?>(server())
    let report = Box<BackupReport?>(BackupReport(problem: nil, lastBackupAt: nil))
    let sut = BackupReportService(server: { current.value }, report: { report.value }, http: http)
    try await sut.postOnce()
    try await sut.postOnce()
    let posts = await http.recorded(BackupReportService.path)
    #expect(posts.count == 1, "backups that work are said once, so that the server knows")
    #expect(posts[0].httpMethod == "PUT" && posts[0].value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64)
    let fine = try JSONSerialization.jsonObject(with: posts[0].httpBody!) as! [String: Any]
    #expect(fine["problem"] is NSNull && fine["lastBackupAt"] is NSNull)

    report.value = BackupReport(problem: .init(kind: .folderInUse, message: "~/.hivemind-backups holds other files",
                                               folder: "~/.hivemind-backups", since: Date(timeIntervalSince1970: 1_700_000_000)),
                                lastBackupAt: nil)
    try await sut.postOnce()
    let failing = try JSONSerialization.jsonObject(with: await http.recorded(BackupReportService.path).last!.httpBody!) as! [String: Any]
    #expect(failing["problem"] as? [String: AnyHashable] == ["kind": "folder-in-use", "message": "~/.hivemind-backups holds other files",
                                                            "folder": "~/.hivemind-backups", "since": 1_700_000_000_000])
    current.value = server(7521)
    try await sut.postOnce()
    #expect(await http.recorded(BackupReportService.path).map { $0.url?.port } == [7520, 7520, 7521], "a new server gets it")
    current.value = nil
    try await sut.postOnce()
    #expect(await http.recorded(BackupReportService.path).count == 3, "no server, nothing to tell")
  }

  @Test func whenTheSessionListArrivesBeforeTheFirstPollWhatAlreadyWaitedIsLearnedToo() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: presenter)
    await http.answer(200, notices("s1.1", [("disconnected:a:1", "Quill is disconnected"), ("host:h:listing:1", "Build Mac")]))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("s1.2", [("disconnected:a:1", "Quill"), ("host:h:listing:1", "Build Mac"),
                                            ("disconnected:b:2", "Atlas is disconnected")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["disconnected:b:2"])
  }

  @Test func anItemWithoutItsTextStillCountsAsWaitingAndACutListWithdrawsNothing() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: presenter)
    await http.answer(200, notices("r1", [("question:old", "Old")]))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("r2", [("question:new", "New")], active: ["question:old", "question:new"]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["question:new"])
    #expect(presenter.withdrawn.isEmpty, "the old set is still active, only past the notices' text")
    await http.answer(200, notices("r3", [("question:newest", "Newest")], active: ["question:newest"], truncated: true))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn.isEmpty, "a cut list proves nothing about what it left out")
    await http.answer(200, notices("r4", [("question:newest", "Newest")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.withdrawn == [["question:new", "question:old"]])
  }

  @Test func aNoticeWithdrawnWhilePermissionIsAskedIsNeverPostedAndOneWithdrawnWhileAddedIsRemovedAgain() async {
    let center = FakeCenter()
    let poster = NeedsYouNotificationPoster(center: center)
    poster.present(NeedsYouNotice(id: "question:q", title: "Atlas asks", body: "Ship it?"))
    await until { center.waitingForAnswer }
    poster.withdraw(["question:q"])
    center.grant()
    await poster.settle()
    #expect(center.added.isEmpty, "resolved during the permission prompt: nothing is posted")
    #expect(center.removed == [["hivemind.needs-you.question:q"]], "pending and delivered ones are removed")

    center.holdAdds = true
    poster.present(NeedsYouNotice(id: "blocked:t:4", title: "Forge is blocked", body: "Needs a key"))
    await until { center.waitingForAnswer }
    center.grant()
    await until { center.waitingToAdd }
    poster.withdraw(["blocked:t:4"])
    center.finishAdd()
    await poster.settle()
    #expect(center.added == ["hivemind.needs-you.blocked:t:4"])
    #expect(center.removed.last == ["hivemind.needs-you.blocked:t:4"], "removed again once it was in")
    #expect(center.removed.count == 3)

    center.holdAdds = false
    poster.present(NeedsYouNotice(id: "host:h:runtime:1", title: "Build Mac", body: "Runtime"))
    await until { center.waitingForAnswer }
    center.grant(false)
    await poster.settle()
    #expect(center.added.count == 1, "a refusal is respected")

    let hidden = NeedsYouNotificationPoster(center: center, suppressed: { true })
    hidden.present(NeedsYouNotice(id: "question:x", title: "x", body: "x"))
    await hidden.settle()
    #expect(center.asked == 3, "nothing is asked or posted while Hivemind.app is in front")
  }

  @Test func aFinishedJobIsPostedAlsoWhileHivemindIsInFrontWhereTheCountLeavesItOut() async throws {
    let center = FakeCenter()
    let poster = NeedsYouNotificationPoster(center: center, suppressed: { true })
    let http = NeedsYouHTTPFake(secret: secret)
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: poster)
    await http.answer(200, notices("r1", []))
    try await sut.pollOnce(timeoutMs: 0)
    // Hivemind.app is in front: what waits is in the sidebar's count, so it is not posted; a finished job is not counted.
    await http.answer(200, notices("r2", [("blocked:t:4", "Forge is blocked · Alpha"), ("stalled:a:1", "Atlas is not listening · Alpha"),
                                          ("done:j1:7", "Job Release 2.0 finished · Alpha"), ("question:q", "Atlas asks · Alpha")]))
    try await sut.pollOnce(timeoutMs: 0)
    await until { center.waitingForAnswer }
    center.grant()
    await poster.settle()
    #expect(center.asked == 1, "only the finished job asks for permission")
    #expect(center.added == ["hivemind.needs-you.done:j1:7"])
    // Each item is still presented once: a later answer posts nothing again.
    await http.answer(200, notices("r3", [("blocked:t:4", "Forge"), ("done:j1:7", "Job"), ("question:q", "Atlas")]))
    try await sut.pollOnce(timeoutMs: 0)
    await poster.settle()
    #expect(center.added == ["hivemind.needs-you.done:j1:7"])
  }

  @Test func malformedNoticesAreDroppedAndAnUnverifiedServerIsNeverAsked() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: presenter)
    await http.answer(200, notices("r1", []))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("r2", [("bad id", "x"), ("ok:1", "Fine"), ("ok:2", "")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.isEmpty, "an id of no kind the server makes is not shown")
    await http.answer(200, notices("r3", [("bad id", "x"), ("blocked:1", "Fine"), ("question:2", "")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["blocked:1"], "an id with a space or an empty title is not shown")
    await http.answer(500, "{}")
    await #expect(throws: (any Error).self) { try await sut.pollOnce(timeoutMs: 0) }

    let other = NeedsYouHTTPFake(secret: secret)
    await other.refuseProofs()
    let unverified = NeedsYouNotices(server: { self.server() }, http: other, presenter: presenter)
    await #expect(throws: (any Error).self) { try await unverified.pollOnce(timeoutMs: 0) }
    #expect(await other.recorded(NeedsYouNotices.path).isEmpty)
  }
}
