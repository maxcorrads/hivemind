import Foundation
import Testing
@testable import HivemindKit

// Restart recovery (docs/terminal-broker.md#restart-recovery): the record of running sessions, what a restart of the
// app, the Mac or a host turns into sessions to resume, its file, and the broker's recovery.list and recovery.dismiss.
// Every record lives in a temp folder; no real tmux or home is touched.

private let atlas = SessionName("hm-acme-atlas")!
private let bea = SessionName("hm-acme-bea")!
private let cy = SessionName("hm-acme-cy")!
private let host = "20000000-0000-4000-8000-000000000001"

private func session(_ name: SessionName, agent: String?, host: String? = nil) -> BrokerSession {
  BrokerSession(name: name, project: "acme", agent: agent, alive: true, attached: 0, createdAt: 1_700_000_000_000, host: host)
}

private func temporaryFolder() throws -> URL {
  let folder = FileManager.default.temporaryDirectory.appendingPathComponent("hm-session-record-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  return folder
}

/// Applies `body` to `record`; whether it changed the record (a mutating call cannot sit in #expect).
private func change(_ record: inout SessionRecord, _ body: (inout SessionRecord) -> Bool) -> Bool { body(&record) }

@Suite struct SessionRecordTests {
  @Test func aHostsFirstListOffersItsGoneSessionsAndALaterListForgetsThem() {
    var record = SessionRecord(running: [
      RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, account: "acc-1", driver: .claude, createdAt: 1),
      RecordedSession(name: bea, project: "acme", agent: "Bea", host: nil, createdAt: 2),
      RecordedSession(name: cy, project: "acme", agent: "Cy", host: host, createdAt: 3),
    ])
    // This Mac restarted: Atlas is gone, Bea still runs (Server.app alone restarted, say). Atlas keeps its account.
    #expect(change(&record) { $0.listed([session(bea, agent: "Bea")], host: nil, now: 50) })
    #expect(record.recoverable == [RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, account: "acc-1",
                                                   driver: .claude, createdAt: 1, lostAt: 50)])
    // Bea ends while the broker watches (her shell exited): forgotten, never offered.
    #expect(change(&record) { $0.listed([], host: nil, now: 60) })
    #expect(record.recoverable.map(\.name) == [atlas])
    #expect(record.running.isEmpty == false && record.running[bea] == nil)
    // The host's session survived its connection's restart: nothing to offer, and an unchanged list changes nothing.
    #expect(change(&record) { $0.listed([session(cy, agent: "Cy", host: host)], host: host, now: 70) } == false)
    #expect(change(&record) { $0.listed([session(cy, agent: "Cy", host: host)], host: host, now: 75) } == false)
    // The host went offline and came back without it: the host restarted.
    record.unreachable(host: host)
    #expect(change(&record) { $0.listed([], host: host, now: 80) })
    #expect(record.recoverable.map(\.name) == [atlas, cy])
    #expect(record.recoverable.last?.host == host)
  }

  @Test func aResumedOrDismissedSessionIsNoLongerOffered() throws {
    var record = SessionRecord(recoverable: [
      RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, createdAt: 1, lostAt: 5),
      RecordedSession(name: bea, project: "acme", agent: "Bea", host: nil, createdAt: 2, lostAt: 5),
      RecordedSession(name: cy, project: "acme", agent: "Cy", host: host, createdAt: 3, lostAt: 5),
    ])
    // Atlas resumed through the broker, whatever its session's name: recorded at once, with its account and the
    // permission profile its command was built with (docs/worker-templates.md#launch-agent).
    let launch = try BrokerLaunch(project: "acme", agent: "atlas", title: "Acme - Atlas", cwd: "/Users/me/acme", command: "claude",
                                  account: LaunchAccount(id: "acc-2", driver: .claude, label: "Work", homePath: "", shadowPath: ""),
                                  profile: .readOnly)
    let resumed = SessionName("hm-acme-new-1")!
    #expect(change(&record) { $0.started(resumed, launch: launch, createdAt: 9) })
    #expect(record.running[resumed]?.account == "acc-2")
    #expect(record.running[resumed]?.profile == "read-only")
    #expect(record.recoverable.map(\.name) == [bea, cy])
    // Bea was started by hand in a session the broker lists: her agent runs again.
    #expect(change(&record) { $0.listed([session(resumed, agent: "atlas"), session(SessionName("hm-acme-bea-2")!, agent: "BEA")],
                                        host: nil, now: 10) })
    #expect(record.recoverable.map(\.name) == [cy])
    // The list of the session the broker just started keeps the account and profile it recorded.
    #expect(record.running[resumed]?.account == "acc-2")
    #expect(record.running[resumed]?.profile == "read-only")
    #expect(change(&record) { $0.dismiss([cy]) })
    #expect(record.recoverable.isEmpty)
    #expect(change(&record) { $0.dismiss([cy]) } == false)
    // A kill through the broker is on purpose: the session is forgotten at once.
    #expect(change(&record) { $0.ended(resumed) })
    #expect(record.running[resumed] == nil)
  }

  @Test func aRemovedHostsSessionsAreForgottenAndTheRecordIsBounded() {
    var record = SessionRecord(
      running: [RecordedSession(name: cy, project: "acme", agent: "Cy", host: host, createdAt: 3)],
      recoverable: [RecordedSession(name: bea, project: "acme", agent: "Bea", host: host, createdAt: 2, lostAt: 4)])
    #expect(change(&record) { $0.forgetHosts(except: [host]) } == false)
    #expect(change(&record) { $0.forgetHosts(except: []) })
    #expect(record.running.isEmpty && record.recoverable.isEmpty)

    let many = (0..<(SessionRecord.maxRecoverable + 10)).map {
      RecordedSession(name: SessionName("hm-acme-a\($0)")!, project: "acme", agent: "A\($0)", host: nil, createdAt: Int64($0), lostAt: 1)
    }
    #expect(SessionRecord(recoverable: many).recoverable.count == SessionRecord.maxRecoverable)
    #expect(SessionRecord(recoverable: many).recoverable.first?.agent == "A10", "the oldest go first")
  }

  @Test func namesNotConfirmedYetAreReservedNotRunning() throws {
    let newOne = SessionName("hm-acme-new-1")!
    var record = SessionRecord(running: [
      RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: host, account: "acc-1", driver: .claude, createdAt: 1),
      RecordedSession(name: bea, project: "acme", agent: "Bea", host: nil, createdAt: 2),
    ], recoverable: [
      RecordedSession(name: newOne, project: "acme", agent: nil, host: nil, createdAt: 3, lostAt: 4),
      RecordedSession(name: cy, project: "acme", agent: "Cy", host: nil, createdAt: 3, lostAt: 4),
    ])
    // Before any list: every recorded session may still run, and the new agent's lost session waits for Human.
    #expect(Set(record.reservedNames.keys) == [atlas, bea, newOne])
    // This Mac listed: Bea is confirmed (or not); the host's Atlas stays reserved until the host is listed.
    _ = change(&record) { $0.listed([session(bea, agent: "Bea")], host: nil, now: 10) }
    #expect(Set(record.reservedNames.keys) == [atlas, newOne])
    _ = change(&record) { $0.listed([session(atlas, agent: "Atlas", host: host)], host: host, now: 11) }
    #expect(Set(record.reservedNames.keys) == [newOne])
    // A host that went unreachable reserves its names again.
    record.unreachable(host: host)
    #expect(Set(record.reservedNames.keys) == [atlas, newOne])
    // A new agent never takes a reserved name, and a named agent's reserved name is not reused as running.
    let names = BrokerLaunch.sessionNames(for: [brokerLaunch(nil), brokerLaunch(nil)], existing: [], reserved: [newOne])
    #expect(names == [SessionName("hm-acme-new-2")!, SessionName("hm-acme-new-3")!])
    // Dismissed: the name is free again.
    _ = change(&record) { $0.dismiss([newOne]) }
    #expect(Set(record.reservedNames.keys) == [atlas])
  }

  @Test func theFileRoundTripsPrivatelyAndAnUnreadableOneStartsANewRecord() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = SessionRecordStore(file: folder.appendingPathComponent("support/sessions.json"))
    #expect(try store.load() == SessionRecord(), "no file: an empty record")
    let record = SessionRecord(
      running: [RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, account: "acc-1", driver: .codex, createdAt: 1)],
      recoverable: [RecordedSession(name: cy, project: "acme", agent: "Cy", host: host, createdAt: 3, lostAt: 4)])
    try store.save(record)
    #expect(try store.load() == record)
    var info = stat()
    #expect(lstat(store.file.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
    #expect(lstat(store.file.deletingLastPathComponent().path, &info) == 0 && info.st_mode & 0o777 == 0o700)
    try Data("not json".utf8).write(to: store.file)
    #expect(throws: BrokerFiles.Failure.self) { try store.load() }
  }

  @Test func aRecordKeepsEachSessionsProfileAndOneFromBeforeProfilesStillLoads() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = SessionRecordStore(file: folder.appendingPathComponent("sessions.json"))
    // A record an app wrote before profiles: no session names one, and none is made up.
    try Data(#"{"running":[{"name":"hm-acme-atlas","project":"acme","agent":"Atlas","createdAt":1}],"recoverable":[{"name":"hm-acme-cy","project":"acme","agent":"Cy","createdAt":3,"lostAt":4}],"version":1}"#.utf8)
      .write(to: store.file)
    let old = try store.load()
    #expect(old.running[atlas]?.profile == nil && old.recoverable.first?.profile == nil)
    // A profile is kept as its name, so one a later app wrote still loads.
    let record = SessionRecord(
      running: [RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, profile: "development", createdAt: 1)],
      recoverable: [RecordedSession(name: cy, project: "acme", agent: "Cy", host: host, profile: "a-later-profile", createdAt: 3, lostAt: 4)])
    try store.save(record)
    #expect(try store.load() == record)
  }
}

@MainActor
@Suite(.serialized)
struct BrokerRecoveryTests {
  /// A broker whose record lives in `folder`, as one start of Server.app.
  private func harness(_ folder: URL) -> BrokerHarness {
    let h = BrokerHarness()
    h.sessionRecord = SessionRecordStore(file: folder.appendingPathComponent("sessions.json"))
    return h
  }

  @Test func afterARestartTheLostSessionsAreListedPushedAndDismissed() async throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let account = LaunchAccount(id: "acc-1", driver: .claude, label: "Work", homePath: "", shadowPath: "")

    // First run: three agents start through the broker, one of them under an account; Bea is killed on purpose.
    let first = harness(folder)
    first.secretStore = LaunchSecretStore(folder: folder.appendingPathComponent("launch-secrets", isDirectory: true))
    await first.start()
    let (_, connection) = await first.client()
    await first.send(connection, .launch([
      try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme", command: "claude", account: account,
                       profile: .full),
      brokerLaunch("Bea"), brokerLaunch("Cy")]))
    await first.send(connection, .kill(session: bea))
    first.broker.stop()

    // The Mac restarted: the tmux server is gone. The next start offers what the restart took, not what Human ended.
    let second = harness(folder)
    await second.start()
    let (transport, client) = await second.client()
    await second.send(client, .recoveryList, id: "r")
    guard case .recovery(let items) = transport.take().first?.event else { Issue.record("no recovery"); return }
    #expect(items.map(\.name) == [atlas, cy])
    #expect(items.first?.account == "acc-1" && items.first?.driver == .claude)
    // The profile Atlas's command was built with outlives the restart; Cy's launch named none.
    #expect(items.map(\.profile) == ["full", nil])
    #expect(items.allSatisfy { $0.lostAt != nil && $0.host == nil })

    // A subscriber hears the change when one is resumed through the broker.
    await second.send(client, .sessionsSubscribe)
    _ = transport.take()
    await second.send(client, .launch([brokerLaunch("Atlas")]))
    let pushed = transport.events().compactMap { event -> [RecordedSession]? in if case .recovery(let items) = event { items } else { nil } }
    #expect(pushed.last?.map(\.name) == [cy])

    // Dismissed: gone, and still gone after another restart.
    await second.send(client, .recoveryDismiss(sessions: [cy]), id: "d")
    #expect(transport.take().contains(BrokerEventFrame(id: "d", .recovery([]))))
    second.broker.stop()
    let third = harness(folder)
    third.tmux.serverRunning = true
    third.tmux.sessions["hm-acme-atlas"] = .init(created: 1_700_000_100, project: "acme", agent: "Atlas")
    await third.start()
    let (answers, last) = await third.client()
    await third.send(last, .recoveryList, id: "r")
    #expect(answers.take().first == BrokerEventFrame(id: "r", .recovery([])), "Atlas still runs: Server.app alone restarted")
  }

  @Test func aConnectionThatSubscribesHearsTheLostSessionsEvenIfItAskedTooEarly() async throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    // The record of a run before a restart: Atlas ran here. Nothing has listed this Mac's tmux yet in this run.
    try SessionRecordStore(file: folder.appendingPathComponent("sessions.json")).save(SessionRecord(running: [
      RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: nil, createdAt: 1)]))
    let h = harness(folder)
    h.broker.start()
    let (transport, connection) = h.connect()
    connection.received(try BrokerRequestFrame(.hello(version: 1, token: h.token.value, client: "test")).line())
    // recovery.list is answered at once: before the first list it may still be empty.
    connection.received(try BrokerRequestFrame(id: "r", .recoveryList).line())
    connection.received(try BrokerRequestFrame(id: "s", .sessionsSubscribe).line())
    await h.broker.settle()
    let events = transport.take()
    let recovery = events.compactMap { frame -> [RecordedSession]? in if case .recovery(let items) = frame.event { items } else { nil } }
    #expect(recovery.last?.map(\.name) == [atlas], "the subscription carries the lost sessions as its first list found them")
    let subscribed = try #require(events.firstIndex { $0.id == "s" })
    #expect(events[subscribed...].contains { if case .recovery = $0.event { $0.id == nil } else { false } }, "pushed after the subscription's answer")
  }

  @Test func aSessionRecordedOnAHostNotListedYetKeepsItsName() async throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    // Atlas ran on Build Mac before Server.app restarted; Build Mac is not connected yet.
    try SessionRecordStore(file: folder.appendingPathComponent("sessions.json")).save(SessionRecord(running: [
      RecordedSession(name: atlas, project: "acme", agent: "Atlas", host: fakeHost.id, account: "acc-1", driver: .claude, createdAt: 1)],
      recoverable: [RecordedSession(name: SessionName("hm-acme-new-1")!, project: "acme", agent: nil, host: nil, createdAt: 2, lostAt: 3)]))
    let r = try RemoteFixture(ready: false)
    defer { r.remove() }
    r.h.sessionRecord = SessionRecordStore(file: folder.appendingPathComponent("sessions.json"))
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([brokerLaunch("Atlas"), brokerLaunch(nil)]))
    guard case .launched(let names, let created, let errors) = transport.events().first else { Issue.record("no answer"); return }
    // Atlas is not started here under its name, and the new agent skips the lost new-1 that waits for Human.
    #expect(names == [nil, SessionName("hm-acme-new-2")!])
    #expect(created == [SessionName("hm-acme-new-2")!])
    #expect(errors == [BrokerLaunchFailure(index: 0, code: .internal, message: "launches[0]: `hm-acme-atlas` ran on Build Mac, which "
      + "Hivemind Server has not listed since it started, so it may still run there. Launch again once Build Mac is connected")])
    #expect(r.h.broker.record?.running[atlas]?.host == fakeHost.id, "its record keeps its host and account")
    #expect(r.h.broker.record?.running[atlas]?.account == "acc-1")
    #expect(r.h.broker.record?.recoverable.map(\.name) == [SessionName("hm-acme-new-1")!])
  }

  @Test func withoutARecordNothingIsKeptOrOffered() async throws {
    let h = BrokerHarness()
    await h.start()
    let (transport, connection) = await h.client()
    await h.send(connection, .launch([brokerLaunch("Atlas")]))
    _ = transport.take()
    await h.send(connection, .recoveryList, id: "r")
    #expect(transport.take() == [BrokerEventFrame(id: "r", .recovery([]))])
    await h.send(connection, .recoveryDismiss(sessions: [atlas]), id: "d")
    #expect(transport.take() == [BrokerEventFrame(id: "d", .recovery([]))])
  }

  @Test func aHostThatRestartedOffersItsSessionsOnceItIsBack() async throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let r = try RemoteFixture()
    defer { r.remove() }
    r.h.sessionRecord = SessionRecordStore(file: folder.appendingPathComponent("sessions.json"))
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas", "hm-acme-bea|1700000000|0|0|acme|Bea"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    _ = transport.take()
    #expect(r.h.broker.record?.running.count == 2)
    // The host goes offline, restarts with only Bea back (started there by hand), and comes back.
    r.hosts.hosts = [BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: false, runtimeFolder: "x")]
    await r.h.send(connection, .sessionsList)
    try r.seed(["hm-acme-bea|1700000100|0|0|acme|Bea"])
    r.hosts.hosts = [BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: true,
                                      runtimeFolder: "Library/Application Support/Hivemind/remote/9.9.9")]
    await r.h.advance(BrokerLimits.remoteSessionsPollInterval)
    await r.h.send(connection, .sessionsList)
    await r.h.send(connection, .recoveryList, id: "r")
    guard case .recovery(let items) = transport.take().last?.event else { Issue.record("no recovery"); return }
    #expect(items.map(\.name) == [atlas])
    #expect(items.first?.host == fakeHost.id)
  }
}
