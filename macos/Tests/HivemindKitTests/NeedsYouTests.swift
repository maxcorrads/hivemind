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
    if url.path == SessionReportService.path { return (200, Data("{\"ok\":true}".utf8)) }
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

private func notices(_ revision: String, _ items: [(String, String)]) -> String {
  let list = items.map { "{\"id\":\"\($0.0)\",\"title\":\"\($0.1)\",\"body\":\"Body of \($0.1)\"}" }.joined(separator: ",")
  return "{\"revision\":\"\(revision)\",\"notices\":[\(list)]}"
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
    #expect(ServerAppURLCommand(string: "hivemind-server://reconnect-hosts") == .reconnectHosts)
    #expect(ServerAppURLCommand.reconnectHosts.url.absoluteString == "hivemind-server://reconnect-hosts")
    #expect(ServerAppURLCommand(string: "hivemind-server://reconnect-hosts?id=1") == nil)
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
    #expect(body["sessions"]![1].keys.sorted() == ["agent", "name", "project"], "no host on this Mac")
    #expect(body["sessions"]![1]["project"] is NSNull, "a label longer than the server takes is left out")

    current.value = server(7521)
    try await report.postOnce()
    #expect(await http.recorded(SessionReportService.path).map { $0.url?.port } == [7520, 7521], "a new server gets the list")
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

  @Test func malformedNoticesAreDroppedAndAnUnverifiedServerIsNeverAsked() async throws {
    let http = NeedsYouHTTPFake(secret: secret)
    let presenter = Presenter()
    let sut = NeedsYouNotices(server: { self.server() }, http: http, presenter: presenter)
    await http.answer(200, notices("r1", []))
    try await sut.pollOnce(timeoutMs: 0)
    await http.answer(200, notices("r2", [("bad id", "x"), ("ok:1", "Fine"), ("ok:2", "")]))
    try await sut.pollOnce(timeoutMs: 0)
    #expect(presenter.presented.map(\.id) == ["ok:1"], "an id with a space or an empty title is not shown")
    await http.answer(500, "{}")
    await #expect(throws: (any Error).self) { try await sut.pollOnce(timeoutMs: 0) }

    let other = NeedsYouHTTPFake(secret: secret)
    await other.refuseProofs()
    let unverified = NeedsYouNotices(server: { self.server() }, http: other, presenter: presenter)
    await #expect(throws: (any Error).self) { try await unverified.pollOnce(timeoutMs: 0) }
    #expect(await other.recorded(NeedsYouNotices.path).isEmpty)
  }
}
