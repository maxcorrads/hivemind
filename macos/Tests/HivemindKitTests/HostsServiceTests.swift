import Foundation
import Testing
@testable import HivemindKit

// Server.app's hosts (docs/remote-hosts.md#hosts) on fakes: hosts.json in a temp home, connections on a FakeLauncher,
// a FakeScheduler and FakeSSHRunner, and the catalog to a fake server that answers the instance proof and the PUT.

/// The server: its instance proof and `PUT /api/launcher/hosts`.
private actor HostsHTTPFake: LauncherHTTP {
  let secret: InstanceSecret
  var status = 200
  /// Servers whose catalog put is refused with a 500.
  var refusing: Set<Int> = []
  /// While set, a catalog put waits for `release()`.
  var holding = false
  private var held: [CheckedContinuation<Void, Never>] = []
  var requests: [URLRequest] = []

  init(secret: InstanceSecret) { self.secret = secret }

  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    requests.append(request)
    let url = request.url!
    if url.path == "/api/health/instance" {
      let nonce = InstanceNonce(hex: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first!.value!)!
      return (200, Data("{\"proof\":\"\(InstanceProof.proof(secret: secret, nonce: nonce, port: ServerPort(url.port!)!))\"}".utf8))
    }
    if url.path == HostsService.catalogPath {
      if holding { await withCheckedContinuation { held.append($0) } }
      return (refusing.contains(url.port!) ? 500 : status, Data("{\"ok\":true}".utf8))
    }
    return (404, Data())
  }

  func recorded() -> [URLRequest] { requests }
  func failNext(_ status: Int) { self.status = status }
  func refuse(_ port: Int) { refusing.insert(port) }
  func hold() { holding = true }
  func release() {
    holding = false
    for continuation in held { continuation.resume() }
    held = []
  }
  func catalogPorts() -> [Int?] { requests.filter { $0.url?.path == HostsService.catalogPath }.map { $0.url?.port } }

  /// Waits until a catalog put is held.
  func untilHeld() async {
    for _ in 0..<400 where held.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
  }

  /// The hosts of each catalog put, in order, decoded strictly: exactly `id`, `label` and `online`, and `problem` when
  /// the host has one.
  func catalogs() throws -> [[HostCatalogEntry]] {
    try requests.filter { $0.url?.path == HostsService.catalogPath }.map { request in
      let body = request.httpBody ?? Data()
      let json = try JSONSerialization.jsonObject(with: body) as? [String: Any]
      guard json?.keys.sorted() == ["hosts"],
            (json?["hosts"] as? [[String: Any]])?.allSatisfy({ ["id", "label", "online"] == $0.keys.sorted().filter { $0 != "problem" } }) == true
      else { throw BrokerFiles.Failure("unexpected catalog keys") }
      struct Body: Decodable { let hosts: [HostCatalogEntry] }
      return try JSONDecoder().decode(Body.self, from: body).hosts
    }
  }
}

/// The server the service sees, which a test can replace.
@MainActor private final class ServerBox {
  var server: LauncherService.Server?
  init(_ server: LauncherService.Server?) { self.server = server }
}

@Suite("Hosts service")
@MainActor struct HostsServiceTests {
  let secret = InstanceSecret.generate()
  let launcher = FakeLauncher()
  let scheduler = FakeScheduler()
  let runner = FakeSSHRunner()
  let installer = FakeInstaller()
  let home: URL
  private let http: HostsHTTPFake
  var paths: HivemindPaths { HivemindPaths(home: home) }

  init() throws {
    home = try temporaryHome()
    http = HostsHTTPFake(secret: secret)
  }

  private func server(_ port: Int = 7520) -> LauncherService.Server {
    .init(endpoint: ServerEndpoint(port: ServerPort(port)!), secret: secret)
  }

  private func service(server: Bool = true, box: ServerBox? = nil, log: (@MainActor (String) -> Void)? = nil) -> HostsService {
    let box = box ?? ServerBox(server ? self.server() : nil)
    let deps = HostsService.Dependencies(
      transport: SSHTransport(environment: [:], controlFolder: paths.hostSockets), launcher: launcher, runner: runner,
      scheduler: scheduler, installer: installer, http: http)
    return HostsService(store: RemoteHostStore(paths: paths), server: { box.server }, dependencies: deps, log: log)
  }

  @Test func withNoHostThereIsNoConnectionNoAgentListenerAndNoCatalogRequest() async throws {
    let hosts = service()
    var portChanges = 0
    hosts.onAgentPortChange = { portChanges += 1 }
    hosts.start()
    hosts.serverChanged()
    try await hosts.postCatalogOnce()
    await hosts.settle()
    scheduler.advance(120)
    #expect(hosts.hosts.isEmpty && hosts.agentPort == nil && hosts.summary == nil && hosts.catalog.isEmpty)
    #expect(launcher.specs.isEmpty && runner.calls.isEmpty && installer.ensured.isEmpty)
    #expect(await http.recorded().isEmpty, "the server is never asked anything, as before hosts")
    #expect(portChanges == 0)
    #expect(!FileManager.default.fileExists(atPath: paths.hostsFile.path))
    #expect(!FileManager.default.fileExists(atPath: paths.hostSockets.path))
    var stopped = false
    hosts.stop { stopped = true }
    #expect(stopped)
  }

  @Test func addingTheFirstHostSavesItConnectsItTurnsTheAgentListenerOnAndSendsTheCatalogSigned() async throws {
    let hosts = service()
    var portChanges: [ServerPort?] = []
    hosts.onAgentPortChange = { portChanges.append(hosts.agentPort) }
    hosts.start()
    try hosts.add(fakeHost)
    #expect(portChanges == [HostsService.defaultAgentPort])
    #expect(try RemoteHostStore(paths: paths).load() == [fakeHost])
    await hosts.settle()
    #expect(launcher.specs.count == 1, "the new host connects at once")
    #expect(launcher.specs[0].arguments.contains("127.0.0.1:7422:127.0.0.1:7422"))
    #expect(try await http.catalogs() == [[HostCatalogEntry(id: fakeHost.id, label: "Build Mac", online: false)]])

    scheduler.advance(HostConnection.checkInterval)
    await hosts.settle()
    #expect(hosts.connection(fakeHost.id)?.isReady == true)
    #expect(hosts.summary == "Host Build Mac: online")
    #expect(try await http.catalogs().last == [HostCatalogEntry(id: fakeHost.id, label: "Build Mac", online: true)])
    let requests = await http.recorded()
    for request in requests where request.url?.path == HostsService.catalogPath {
      #expect(request.httpMethod == "PUT")
      #expect(request.value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64)
      let body = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
      #expect(!body.contains("mini.local") && !body.contains("1080"), "the destination and forwards never leave the app")
    }
    #expect(requests.first?.url?.path == "/api/health/instance", "the server is verified before it learns a label")
  }

  @Test func removingTheLastHostEndsItsMasterClearsTheCatalogAndTurnsTheListenerOff() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let hosts = service()
    #expect(hosts.agentPort == HostsService.defaultAgentPort, "a saved host opens the listener from the first start")
    var portChanges: [ServerPort?] = []
    hosts.onAgentPortChange = { portChanges.append(hosts.agentPort) }
    hosts.start()
    await hosts.settle()
    scheduler.advance(HostConnection.checkInterval)
    await hosts.settle()
    try hosts.remove(fakeHost.id)
    await hosts.settle()
    #expect(launcher.current?.terminated == 1)
    #expect(portChanges == [nil])
    #expect(try RemoteHostStore(paths: paths).load() == [])
    #expect(try await http.catalogs().last == [], "the server forgets the host")
    scheduler.advance(120)
    #expect(launcher.specs.count == 1, "a removed host never reconnects")
  }

  @Test func aNewServerGetsTheCatalogAgainAndAnUnchangedOneIsNotSentTwice() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let box = ServerBox(server())
    let hosts = service(box: box)
    try await hosts.postCatalogOnce()
    try await hosts.postCatalogOnce()
    #expect(try await http.catalogs().count == 1)
    box.server = server(7521)
    hosts.serverChanged()
    await hosts.settle()
    let requests = await http.recorded().filter { $0.url?.path == HostsService.catalogPath }
    #expect(requests.map { $0.url?.port } == [7520, 7521], "a restarted server holds no catalog until it gets one")
    box.server = nil
    hosts.serverChanged()
    await hosts.settle()
    #expect(try await http.catalogs().count == 2, "no server, no post")
  }

  @Test func aServerThatComesUpWhileAFailingPostIsOutGetsTheCatalog() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let box = ServerBox(server())
    let hosts = service(box: box)
    await http.refuse(7520)
    await http.hold()
    hosts.serverChanged()
    await http.untilHeld()
    #expect(await http.catalogPorts() == [7520], "the put to the old server is out")
    box.server = server(7521)
    hosts.serverChanged()
    await http.release()
    await hosts.settle()
    #expect(await http.catalogPorts() == [7520, 7521], "the old server's failure does not drop the new one's catalog")
  }

  @Test func aNewServerEndsTheRetryWaitAtOnce() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let box = ServerBox(server())
    var lines: [String] = []
    let hosts = service(box: box, log: { lines.append($0) })
    await http.refuse(7520)
    hosts.serverChanged()
    #expect(await eventually { lines.contains { $0.contains("retrying") } }, "the post to the old server waits to retry")
    let clock = ContinuousClock()
    let started = clock.now
    box.server = server(7521)
    hosts.serverChanged()
    await hosts.settle()
    #expect(clock.now - started < .seconds(1.5), "the new server does not wait out the old one's 2 s backoff")
    #expect(await http.catalogPorts() == [7520, 7521])
  }

  @Test func aRefusedCatalogIsAnErrorAndTheNextPostSendsItAgain() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let hosts = service()
    await http.failNext(500)
    await #expect(throws: BrokerFiles.Failure("hosts catalog HTTP 500")) { try await hosts.postCatalogOnce() }
    await http.failNext(200)
    try await hosts.postCatalogOnce()
    #expect(try await http.catalogs().count == 2)
  }

  @Test func anUnreadableHostsFileConnectsNothingAndRefusesChanges() async throws {
    try FileManager.default.createDirectory(at: paths.appSupport, withIntermediateDirectories: true)
    try Data("not json".utf8).write(to: paths.hostsFile)
    let hosts = service()
    hosts.start()
    #expect(hosts.loadError?.contains("cannot be read") == true)
    #expect(!hosts.canAdd)
    #expect(throws: BrokerFiles.Failure.self) { try hosts.add(fakeHost) }
    #expect(try Data(contentsOf: paths.hostsFile) == Data("not json".utf8), "the file is never overwritten")
    #expect(launcher.specs.isEmpty)
  }

  @Test func anUnreachableHostCarriesItsProblemSinceItFirstFailedUntilItIsReadyAgain() async throws {
    try RemoteHostStore(paths: paths).save([fakeHost])
    let hosts = service()
    hosts.start()
    await hosts.settle()
    #expect(hosts.catalog[0].problem == nil, "a first connection is no problem")
    launcher.current?.say("ssh: connect to host mini.local port 22: Host is down")
    launcher.current?.crash(status: 255)
    let first = try #require(hosts.catalog[0].problem)
    #expect(first.kind == .unreachable && first.message == "The network cannot reach the host.", "fixed words, never ssh's own")
    scheduler.advance(2)
    await hosts.settle()
    #expect(hosts.catalog[0].problem?.kind == .unreachable, "reconnecting after a failure is still unreachable")
    try await Task.sleep(for: .milliseconds(5))
    launcher.current?.crash(status: 255)
    #expect(hosts.catalog[0].problem?.since == first.since, "the problem lasts from its first failure")
    #expect(hosts.catalog[0].problem?.message == "The SSH connection to the host failed.")
    scheduler.advance(4)
    await hosts.settle()
    scheduler.advance(HostConnection.checkInterval)
    await hosts.settle()
    #expect(hosts.connection(fakeHost.id)?.isReady == true)
    #expect(hosts.catalog[0].problem == nil)
    #expect(try await http.catalogs().contains { $0.first?.problem?.kind == .unreachable }, "the server heard of the problem")
    #expect(try await http.catalogs().last?.first?.problem == nil, "and of its end")
    for request in await http.recorded() where request.url?.path == HostsService.catalogPath {
      let body = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
      #expect(!body.contains("mini.local") && !body.contains("port 22"), "a failed connection's details never leave the app")
    }
  }

  @Test func theBrokersFailedListIsAProblemOfAReadyHostAndRetryReconnectsOnlyAHostThatCannotBeReached() async throws {
    let other = RemoteHost(id: "20000000-0000-4000-8000-000000000002", label: "Test Mac", ssh: "user@test.local", forwards: [])
    try RemoteHostStore(paths: paths).save([fakeHost, other])
    var lines: [String] = []
    let hosts = service(log: { lines.append($0) })
    hosts.start()
    await hosts.settle()
    scheduler.advance(HostConnection.checkInterval)
    await hosts.settle()
    #expect(hosts.catalog.allSatisfy { $0.online && $0.problem == nil })
    hosts.listed(host: fakeHost.id, failure: "list-sessions failed: tmux: server exited unexpectedly")
    #expect(hosts.catalog[0].problem?.kind == .listing)
    #expect(hosts.catalog[0].problem?.message == "The host's tmux sessions could not be listed.")
    #expect(hosts.catalog[1].problem == nil)
    #expect(lines.contains("[hosts] Build Mac: list-sessions failed: tmux: server exited unexpectedly"), "the details stay in the log")
    let masters = launcher.launched.count
    // A failed list is the broker's to ask again (BrokerRemote.retryHost): the healthy connection is left up, and so is a
    // host that is fine.
    hosts.retryConnection(host: fakeHost.id)
    hosts.retryConnection(host: other.id)
    await hosts.settle()
    #expect(launcher.launched.count == masters, "no master is dropped for a failed list or a fine host")
    hosts.listed(host: fakeHost.id, failure: nil)
    #expect(hosts.catalog.allSatisfy { $0.problem == nil })
    hosts.listed(host: "20000000-0000-4000-8000-00000000ffff", failure: "unknown host")
    #expect(hosts.catalog.allSatisfy { $0.problem == nil }, "a host that is not configured is ignored")

    // A host that cannot be reached reconnects at once, alone.
    let master = try #require(launcher.specs.lastIndex { $0.arguments.contains("user@test.local") })
    launcher.launched[master].say("ssh: connect to host test.local port 22: Connection refused")
    launcher.launched[master].crash(status: 255)
    #expect(hosts.catalog[1].problem?.kind == .unreachable)
    let before = launcher.launched.count
    hosts.retryConnection(host: other.id)
    await hosts.settle()
    #expect(launcher.launched.count == before + 1, "only that host gets a new master")
  }

  @Test func atMostSixteenHosts() throws {
    let hosts = service(server: false)
    for index in 0..<HostsService.maxHosts {
      try hosts.add(RemoteHost(label: "Mac \(index)", ssh: "mac\(index)"))
    }
    #expect(!hosts.canAdd)
    #expect(throws: BrokerFiles.Failure("Hivemind takes at most 16 hosts")) { try hosts.add(RemoteHost(label: "One more", ssh: "more")) }
    #expect(hosts.summary == "Hosts: 0 of 16 online")
  }
}
