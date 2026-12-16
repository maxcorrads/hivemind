import Foundation
import HivemindKit
import Testing

private let templateID = "11111111-1111-4111-8111-111111111111"
private let commandID = "22222222-2222-4222-8222-222222222222"
private let requestID = "33333333-3333-4333-8333-333333333333"
private let workerSession = SessionName(project: "acme", agent: "forge-task")

private let codexWork = LaunchAccount(id: "a1", driver: .codex, label: "Codex work", homePath: "~/.codex-work")

private func launchCommand(account: LaunchAccount? = nil) -> LauncherCommand {
  LauncherCommand(id: commandID, kind: .launch, requestId: requestID, templateId: templateID,
                  project: "acme", agent: "forge-task", title: "Forge task", session: workerSession.rawValue,
                  cwd: "/tmp/acme", command: "codex task\n", account: account)
}

@MainActor private final class JournalFake: LauncherJournaling {
  var values: [String: LauncherJournalEntry] = [:]
  var writes: [LauncherJournalEntry] = []
  func read(_ id: String) throws -> LauncherJournalEntry? { values[id] }
  func write(_ entry: LauncherJournalEntry, id: String) throws { values[id] = entry; writes.append(entry) }
}

@MainActor private final class BrokerFake: LauncherBrokering {
  var listed: [BrokerSession] = []
  var launches: [BrokerLaunch] = []
  var kills: [SessionName] = []
  var exactKills: [ExactSession] = []
  /// Whether a list made now can tell a session's creation time (a host that cannot be listed cannot).
  var timesKnown = true
  var beforeLaunch: (@MainActor () -> Void)?
  func sessions() async throws -> [BrokerSession] { listed }
  func launch(_ launch: BrokerLaunch) async throws -> SessionName {
    beforeLaunch?()
    launches.append(launch)
    let name = SessionName(project: launch.project, agent: launch.agent!)
    listed.append(BrokerSession(name: name, project: launch.project, agent: launch.agent,
                                alive: true, attached: 0, createdAt: 1, host: launch.host))
    return name
  }
  func kill(_ session: SessionName) async throws {
    kills.append(session)
    listed.removeAll { $0.name == session }
  }
  func killExact(_ session: SessionName, expect: BrokerSessionExpectation) async throws {
    exactKills.append(ExactSession(name: session, expect: expect))
    guard listed.contains(where: { $0.name == session && expect.matches($0) }) else {
      throw BrokerProtocolError(.noSuchSession, "\(session) is no longer the session you confirmed; nothing was stopped")
    }
    listed.removeAll { $0.name == session && expect.matches($0) }
  }
  func createdAt(of session: SessionName, host: String?) async -> Int64? {
    timesKnown ? listed.first { $0.name == session && $0.host == host && !$0.isProvisional }?.createdAt : nil
  }
}

@MainActor private final class PausingBroker: LauncherBrokering {
  var launches = 0
  var releaseLaunch: CheckedContinuation<SessionName, Never>?
  var listed: [BrokerSession] = []
  func sessions() async throws -> [BrokerSession] { listed }
  func launch(_ launch: BrokerLaunch) async throws -> SessionName {
    launches += 1
    return await withCheckedContinuation { releaseLaunch = $0 }
  }
  func kill(_ session: SessionName) async throws { }
  func killExact(_ session: SessionName, expect: BrokerSessionExpectation) async throws { }
  func createdAt(of session: SessionName, host: String?) async -> Int64? { nil }
  func release() {
    listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task",
                            alive: true, attached: 0, createdAt: 1)]
    releaseLaunch?.resume(returning: workerSession)
    releaseLaunch = nil
  }
}

private actor HTTPFake: LauncherHTTP {
  let secret: InstanceSecret
  var next: Data
  var requests: [URLRequest] = []
  var validProof = true

  init(secret: InstanceSecret, next: Data = Data("{\"command\":null}".utf8)) {
    self.secret = secret; self.next = next
  }

  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    requests.append(request)
    let url = request.url!
    if url.path == "/api/health/instance" {
      let nonce = InstanceNonce(hex: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first!.value!)!
      let port = ServerPort(url.port!)!
      let proof = validProof ? InstanceProof.proof(secret: secret, nonce: nonce, port: port) : String(repeating: "0", count: 64)
      return (200, Data("{\"proof\":\"\(proof)\"}".utf8))
    }
    if url.path == "/api/launcher/next" { return (200, next) }
    if url.path.hasSuffix("/result") { return (200, Data("{}".utf8)) }
    return (404, Data())
  }

  func recorded() -> [URLRequest] { requests }
  func invalidateProof() { validProof = false }
}

@Suite("Native launcher")
@MainActor struct LauncherServiceTests {
  private func service(_ broker: BrokerFake, _ journal: JournalFake,
                       http: any LauncherHTTP = HTTPFake(secret: InstanceSecret.generate()),
                       secret: InstanceSecret = InstanceSecret.generate()) -> LauncherService {
    LauncherService(server: { .init(endpoint: ServerEndpoint(port: ServerPort(7520)!), secret: secret) },
                    http: http, broker: broker, journal: journal)
  }

  @Test func launchesOnceAndReplaysSavedResult() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let sut = service(broker, journal)
    let first = try await sut.execute(launchCommand())
    let second = try await sut.execute(launchCommand())
    #expect(first == .launched(workerSession, createdAt: 1), "with its session's creation time, read after the launch")
    #expect(second == first)
    #expect(broker.launches.count == 1)
    #expect(journal.writes.count == 2)
    #expect(journal.writes.first?.result == nil)
  }

  @Test func aLaunchWithNoEnvironmentLaunchesAfterDurableIntentAndReplaysResult() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    // Node sends no environment: a template has none. Decode its wire shape, rather than passing a native-only value
    // directly to execute.
    let command = LauncherCommand(id: commandID, kind: .launch, requestId: requestID, templateId: templateID,
                                  project: "acme", agent: "forge-task", title: "Forge task",
                                  session: workerSession.rawValue, cwd: "/tmp/acme", command: "codex task\n")
    let wire = try JSONEncoder().encode(command)
    #expect(!String(decoding: wire, as: UTF8.self).contains("\"environment\""))
    let decoded = try JSONDecoder().decode(LauncherCommand.self, from: wire)
    broker.beforeLaunch = {
      #expect(journal.values[commandID]?.kind == .launch)
      #expect(journal.values[commandID]?.result == nil, "intent must be durable before the broker effect")
    }

    let sut = service(broker, journal)
    let first = try await sut.execute(decoded)
    #expect(first == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.count == 1)
    #expect(broker.launches[0].environment == nil)
    #expect(journal.writes.count == 2)
    #expect(journal.writes[0].result == nil)
    #expect(journal.writes[1].result == first)
    #expect(try await sut.execute(decoded) == first)
    #expect(broker.launches.count == 1, "saved result must not launch again")
    #expect(journal.writes.count == 2)
  }

  @Test func theAccountGoesToTheBrokerAndIntoTheDigestOnlyWhenSet() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let command = launchCommand(account: codexWork)
    let wire = try JSONEncoder().encode(command)
    #expect(try JSONDecoder().decode(LauncherCommand.self, from: wire) == command)
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.map(\.account) == [codexWork])
    #expect(command.digest != launchCommand().digest)

    // A command from before accounts: no key on the wire, and the digest its journal entry was written with.
    let old = #"{"agent":"forge-task","command":"codex task\n","cwd":"/tmp/acme","id":"\#(commandID)","#
      + #""kind":"launch","project":"acme","requestId":"\#(requestID)","session":"hm-acme-forge-task","templateId":"\#(templateID)","#
      + #""title":"Forge task"}"#
    let decoded = try JSONDecoder().decode(LauncherCommand.self, from: Data(old.utf8))
    #expect(decoded == launchCommand())
    #expect(!String(decoding: try JSONEncoder().encode(decoded), as: UTF8.self).contains("account"))
    #expect(decoded.digest == "df0325a8e2057dc605027ccbc0fff98ca2c3e708f8651e60024ab0ceafe442c3")
    let fresh = BrokerFake(), saved = JournalFake()
    let entry = #"{"digest":"df0325a8e2057dc605027ccbc0fff98ca2c3e708f8651e60024ab0ceafe442c3","session":"hm-acme-forge-task","#
      + #""kind":"launch","result":{"status":"launched","session":"hm-acme-forge-task"}}"#
    saved.values[commandID] = try JSONDecoder().decode(LauncherJournalEntry.self, from: Data(entry.utf8))
    #expect(try await service(fresh, saved).execute(decoded) == .launched(workerSession))
    #expect(fresh.launches.isEmpty, "the saved result replays, never a second launch")
  }

  /// A command as a server before #475 dispatched it, with what that release read and this one does not: the
  /// template's environment and the account's shadowPath. Each journal entry below is as that release wrote it.
  private func dispatchedBeforeTheUpgrade(environment: Bool, account: String?) -> String {
    #"{"# + (account.map { #""account":\#($0),"# } ?? "") + #""agent":"forge-task","command":"codex task\n","cwd":"/tmp/acme","#
      + (environment ? #""environment":{"MODE":"test"},"# : "")
      + #""id":"\#(commandID)","kind":"launch","project":"acme","requestId":"\#(requestID)","session":"hm-acme-forge-task","#
      + #""templateId":"\#(templateID)","title":"Forge task"}"#
  }

  private func journalEntry(_ digest: String, result: Bool) throws -> LauncherJournalEntry {
    let text = #"{"digest":"\#(digest)","session":"hm-acme-forge-task","kind":"launch""#
      + (result ? #","result":{"status":"launched","session":"hm-acme-forge-task"}}"# : "}")
    return try JSONDecoder().decode(LauncherJournalEntry.self, from: Data(text.utf8))
  }

  @Test func aCommandDispatchedBeforeTheUpgradeStillMatchesItsJournalEntry() async throws {
    let codexAccount = #"{"driver":"codex","homePath":"~/.codex-work","id":"a1","label":"Codex work","shadowPath":""}"#
    let claudeShadow = #"{"driver":"claude","homePath":"","id":"a2","label":"Claude work","shadowPath":"~/.claude-work"}"#
    // The digests the release before #475 computed for these payloads (the first is the fixture that release tested).
    let cases: [(environment: Bool, account: String?, digest: String)] = [
      (true, nil, "6aa761a0dccd83e1c77ebf79cdf080abb0117773f6ca127944bf8be7e2c4f455"),
      (true, codexAccount, "8899d7d302f0f14ff43ddebc34bb06daf83fe72f7dfa9a7156bdb769e7672309"),
      (false, codexAccount, "15df85fccfe67aae18f4f2d4c09a15a03010f473ba94ad5e7697fbf35fd342cc"),
      (false, claudeShadow, "ed22bdac5dc3fc70c718aa3bf2eca7ac87b22f45bfe49f5678d821b32db48461"),
    ]
    for item in cases {
      let wire = dispatchedBeforeTheUpgrade(environment: item.environment, account: item.account)
      let command = try JSONDecoder().decode(LauncherCommand.self, from: Data(wire.utf8))
      #expect(command.legacyDigest == item.digest, "\(wire)")
      #expect(command.digest != item.digest)
      let encoded = String(decoding: try JSONEncoder().encode(command), as: UTF8.self)
      #expect(!encoded.contains("environment") && !encoded.contains("shadowPath") && !encoded.contains("legacy"))

      // Launched, and its acknowledgement lost: the saved result replays, and nothing is launched or killed.
      let done = BrokerFake(), completed = JournalFake()
      completed.values[commandID] = try journalEntry(item.digest, result: true)
      #expect(try await service(done, completed).execute(command) == .launched(workerSession), "\(wire)")
      #expect(done.launches.isEmpty && done.kills.isEmpty)

      // Interrupted before its result: reconciled against the session, never launched again.
      let running = BrokerFake(), interrupted = JournalFake()
      running.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task", alive: true, attached: 0, createdAt: 1)]
      interrupted.values[commandID] = try journalEntry(item.digest, result: false)
      #expect(try await service(running, interrupted).execute(command) == .launched(workerSession, createdAt: 1), "\(wire)")
      #expect(running.launches.isEmpty && running.kills.isEmpty)
      #expect(interrupted.values[commandID] == LauncherJournalEntry(digest: item.digest, session: workerSession.rawValue, kind: .launch,
                                                                    result: .launched(workerSession, createdAt: 1)),
              "the entry keeps its digest")
      let gone = BrokerFake(), uncertain = JournalFake()
      uncertain.values[commandID] = try journalEntry(item.digest, result: false)
      #expect(try await service(gone, uncertain).execute(command) == .failed("launch outcome uncertain after restart"))
      #expect(gone.launches.isEmpty)

      // Another entry under the same id is still another command.
      let other = JournalFake()
      other.values[commandID] = try journalEntry(String(repeating: "0", count: 64), result: true)
      #expect(try await service(BrokerFake(), other).execute(command) == .failed("launcher command id was reused with different content"))
    }
  }

  @Test func aCommandDispatchedBeforeTheUpgradeLaunchesUnderTheShadowsFolderWithoutTheEnvironment() async throws {
    let wire = dispatchedBeforeTheUpgrade(environment: true,
      account: #"{"driver":"claude","homePath":"","id":"a2","label":"Claude work","shadowPath":"~/.claude-work"}"#)
    let command = try JSONDecoder().decode(LauncherCommand.self, from: Data(wire.utf8))
    // The folder its CLI read, and where its login is, as migration 73 made the catalog's account.
    #expect(command.account == LaunchAccount(id: "a2", driver: .claude, label: "Claude work", homePath: "~/.claude-work"))
    let broker = BrokerFake(), journal = JournalFake()
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.map(\.account?.homePath) == ["~/.claude-work"])
    #expect(broker.launches.map(\.environment) == [nil], "a template has no environment any more")
    #expect(journal.writes.map(\.digest) == [command.digest, command.digest], "a new entry takes this release's digest")
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.count == 1)
  }

  @Test func anAccountsCommandGoesToTheBrokerAndIntoTheDigestOnlyWhenItNamesOne() async throws {
    // An account that runs its driver's own command, however it was written, is the account from before the field:
    // the same wire and the same digest, so a journal entry written then still matches.
    let plain = launchCommand(account: codexWork)
    let sameAsPlain = LaunchAccount(id: codexWork.id, driver: codexWork.driver, label: codexWork.label, homePath: codexWork.homePath,
                                    command: "codex")
    #expect(launchCommand(account: sameAsPlain).digest == plain.digest)
    #expect(!String(decoding: try JSONEncoder().encode(plain), as: UTF8.self).contains("\"command\":\"codex\""))

    let wrapped = LaunchAccount(id: codexWork.id, driver: codexWork.driver, label: codexWork.label, homePath: codexWork.homePath,
                                command: "codex-work")
    let command = launchCommand(account: wrapped)
    #expect(command.digest != plain.digest)
    #expect(try JSONDecoder().decode(LauncherCommand.self, from: JSONEncoder().encode(command)) == command)
    let broker = BrokerFake(), journal = JournalFake()
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.map(\.account?.command) == ["codex-work"])
    // As the server sends it.
    let account = #"{"command":"codex-work","driver":"codex","homePath":"\#(codexWork.homePath)","id":"\#(codexWork.id)","#
      + #""label":"\#(codexWork.label)"}"#
    let wire = #"{"account":"# + account + #","agent":"forge-task","command":"codex task\n","cwd":"/tmp/acme","#
      + #""id":"\#(commandID)","kind":"launch","project":"acme","requestId":"\#(requestID)","session":"hm-acme-forge-task","#
      + #""templateId":"\#(templateID)","title":"Forge task"}"#
    #expect(try JSONDecoder().decode(LauncherCommand.self, from: Data(wire.utf8)) == command)

    // A command that is not one plain word launches nothing.
    let bad = LaunchAccount(id: "a1", driver: .codex, label: "Codex work", homePath: "", command: "codex; rm -rf ~")
    let refused = BrokerFake(), untouched = JournalFake()
    #expect(try await service(refused, untouched).execute(launchCommand(account: bad)) == .failed("invalid launcher launch fields"))
    #expect(refused.launches.isEmpty)
    #expect(untouched.writes.isEmpty)
  }

  @Test func theHostGoesToTheBrokerAndIntoTheDigestOnlyWhenSet() async throws {
    let host = "20000000-0000-4000-8000-000000000001"
    let base = launchCommand()
    let command = LauncherCommand(id: base.id, kind: .launch, requestId: base.requestId, templateId: base.templateId,
                                  project: base.project, agent: base.agent, title: base.title, session: base.session, cwd: base.cwd,
                                  command: base.command, host: host)
    #expect(try JSONDecoder().decode(LauncherCommand.self, from: JSONEncoder().encode(command)) == command)
    #expect(command.digest != base.digest)
    #expect(!String(decoding: try JSONEncoder().encode(base), as: UTF8.self).contains("host"), "no host, no key: the digest is as before")
    let broker = BrokerFake(), journal = JournalFake()
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.map(\.host) == [host])
    // The worker's session running on this Mac is not the host's launch.
    let local = BrokerFake()
    local.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task", alive: true, attached: 0, createdAt: 1)]
    #expect(try await service(local, JournalFake()).execute(command) == .failed("session exists but does not belong to this worker"))
  }

  @Test func anAccountTheBrokerWouldRefuseLaunchesNothing() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let bad = LaunchAccount(id: "a1", driver: .codex, label: "Codex work", homePath: "codex-work")
    #expect(try await service(broker, journal).execute(launchCommand(account: bad)) == .failed("invalid launcher launch fields"))
    #expect(broker.launches.isEmpty)
    #expect(journal.writes.isEmpty)
  }

  @Test func reconcilesIntentOnlyWithOwnedSessionAndNeverRelaunches() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let command = launchCommand()
    journal.values[command.id] = .init(digest: command.digest, session: command.session, kind: .launch)
    broker.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task",
                                   alive: true, attached: 0, createdAt: 1)]
    #expect(try await service(broker, journal).execute(command) == .launched(workerSession, createdAt: 1))
    #expect(broker.launches.isEmpty)
  }

  @Test func uncertainOrForeignSessionNeverRelaunches() async throws {
    for owner in [nil, "other-agent"] {
      let broker = BrokerFake(), journal = JournalFake(), command = launchCommand()
      journal.values[command.id] = .init(digest: command.digest, session: command.session, kind: .launch)
      if let owner {
        broker.listed = [BrokerSession(name: workerSession, project: "acme", agent: owner,
                                       alive: true, attached: 0, createdAt: 1)]
      }
      let result = try await service(broker, journal).execute(command)
      #expect(result.status == .failed)
      #expect(broker.launches.isEmpty)
    }
  }

  @Test func killIsIdempotentAfterResultAndAfterRestart() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let command = LauncherCommand(id: commandID, kind: .kill, session: workerSession.rawValue)
    broker.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task",
                                   alive: true, attached: 0, createdAt: 1)]
    let sut = service(broker, journal)
    #expect(try await sut.execute(command) == .killed)
    #expect(try await sut.execute(command) == .killed)
    #expect(broker.kills == [workerSession])
    journal.values[command.id] = .init(digest: command.digest, session: command.session, kind: .kill)
    #expect(try await sut.execute(command) == .killed)
    #expect(broker.kills == [workerSession])
  }

  @Test func aLaunchReportsItsSessionsCreationTimeOnlyWhenAListMadeNowHasIt() async throws {
    let broker = BrokerFake(), journal = JournalFake()
    let result = try await service(broker, journal).execute(launchCommand())
    #expect(String(decoding: try JSONEncoder().encode(result), as: UTF8.self).contains(#""createdAt":1"#))
    let unknown = BrokerFake()
    unknown.timesKnown = false
    let other = LauncherCommand(id: "22222222-2222-4222-8222-222222222223", kind: .launch, requestId: requestID, templateId: templateID,
                                project: "acme", agent: "forge-task", title: "Forge task", session: workerSession.rawValue,
                                cwd: "/tmp/acme", command: "codex task\n")
    let untimed = try await service(unknown, JournalFake()).execute(other)
    #expect(untimed == .launched(workerSession))
    #expect(!String(decoding: try JSONEncoder().encode(untimed), as: UTF8.self).contains("createdAt"), "absent, not a made-up time")
  }

  @Test func aKillWithItsLaunchsCreationTimeEndsOnlyThatSessionAndCountsAReplacementAsClosed() async throws {
    let exact = LauncherCommand(id: commandID, kind: .kill, session: workerSession.rawValue, createdAt: 5_000)
    let replacement = BrokerSession(name: workerSession, project: "acme", agent: "forge-task", alive: true, attached: 0, createdAt: 9_000)
    // The launch's own session ended and a relaunch took the name: the relaunch keeps running.
    let broker = BrokerFake(), journal = JournalFake()
    broker.listed = [replacement]
    #expect(try await service(broker, journal).execute(exact) == .killed)
    #expect(broker.kills.isEmpty && broker.exactKills == [ExactSession(name: workerSession, expect: .init(host: nil, createdAt: 5_000))])
    #expect(broker.listed == [replacement])
    // Still running, it is the one killed; on a host, there.
    let host = "20000000-0000-4000-8000-000000000001"
    let remote = LauncherCommand(id: "22222222-2222-4222-8222-222222222224", kind: .kill, session: workerSession.rawValue, host: host,
                                 createdAt: 5_000)
    let running = BrokerFake()
    running.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task", alive: true, attached: 0, createdAt: 5_000,
                                    host: host)]
    #expect(try await service(running, JournalFake()).execute(remote) == .killed)
    #expect(running.listed.isEmpty && running.kills.isEmpty)
    // A kill without a creation time names no field more than before, so its digest is unchanged.
    let legacy = String(decoding: try JSONEncoder().encode(LauncherCommand(id: commandID, kind: .kill, session: workerSession.rawValue)),
                        as: UTF8.self)
    #expect(!legacy.contains("createdAt") && !legacy.contains("host"))
  }

  @Test func anExactKillInterruptedByARestartIsUncertainOnlyWhileItsOwnSessionRuns() async throws {
    let command = LauncherCommand(id: commandID, kind: .kill, session: workerSession.rawValue, createdAt: 5_000)
    for (created, expected) in [(Int64(5_000), LauncherResult.Status.failed), (9_000, .killed)] {
      let broker = BrokerFake(), journal = JournalFake()
      journal.values[command.id] = .init(digest: command.digest, session: command.session, kind: .kill)
      broker.listed = [BrokerSession(name: workerSession, project: "acme", agent: "forge-task", alive: true, attached: 0, createdAt: created)]
      #expect(try await service(broker, journal).execute(command).status == expected, "listed with \(created)")
      #expect(broker.exactKills.isEmpty && broker.kills.isEmpty, "never killed again after a restart")
    }
  }

  @Test func verifiesServerAndSignsPollAndResultWithoutCookies() async throws {
    let secret = InstanceSecret.generate(), broker = BrokerFake(), journal = JournalFake()
    let payload = try JSONEncoder().encode(["command": launchCommand()])
    let http = HTTPFake(secret: secret, next: payload)
    try await service(broker, journal, http: http, secret: secret).pollOnce()
    let requests = await http.recorded()
    #expect(broker.launches.count == 1)
    #expect(requests.filter { $0.url!.path == "/api/health/instance" }.count == 3)
    let signed = requests.filter { $0.url!.path.hasPrefix("/api/launcher/") }
    #expect(signed.count == 2)
    #expect(signed.allSatisfy { $0.value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64 })
    #expect(signed.allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == nil })
  }

  @Test func refusesCommandsFromAServerWithoutInstanceProof() async throws {
    let secret = InstanceSecret.generate(), broker = BrokerFake(), journal = JournalFake()
    let payload = try JSONEncoder().encode(["command": launchCommand()])
    let http = HTTPFake(secret: secret, next: payload)
    await http.invalidateProof()
    do { try await service(broker, journal, http: http, secret: secret).pollOnce(); Issue.record("accepted bad proof") }
    catch { }
    #expect(broker.launches.isEmpty)
    #expect((await http.recorded()).count == 1)
  }

  @Test func hmacMatchesTheNodeCanonicalVector() {
    let endpoint = ServerEndpoint(port: ServerPort(7520)!)
    let url = URL(string: "api/launcher/\(requestID)/result", relativeTo: endpoint.baseURL)!.absoluteURL
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.httpBody = Data("{}".utf8)
    LauncherProof.sign(&request, secret: InstanceSecret(hex: String(repeating: "11", count: 32))!,
                       now: Date(timeIntervalSince1970: 1_780_000_000),
                       nonce: InstanceNonce(hex: String(repeating: "22", count: 32))!)
    #expect(request.value(forHTTPHeaderField: "X-Hivemind-Signature") ==
            "37a2dd31ae42632fcbdc59321131e9615043e8432c05724d2515ba13fcbc14ba")
  }

  @Test func fileJournalSurvivesNewInstanceWithoutPersistingCommandValues() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let entry = LauncherJournalEntry(digest: launchCommand().digest, session: workerSession.rawValue, kind: .launch)
    try FileLauncherJournal(folder: folder).write(entry, id: commandID)
    #expect(try FileLauncherJournal(folder: folder).read(commandID) == entry)
    let raw = try String(contentsOf: folder.appendingPathComponent(commandID + ".json"), encoding: .utf8)
    #expect(!raw.contains("codex task"))
    #expect(!raw.contains("MODE"))
  }

  @Test func inProcessAdapterUsesTheBrokerRequestPath() async throws {
    let harness = BrokerHarness()
    await harness.start()
    let adapter = InProcessLauncherBroker(current: { harness.broker })
    #expect(try await adapter.sessions().isEmpty)
    let launch = try BrokerLaunch(project: "acme", agent: "forge-task", title: "Forge task",
                                  cwd: "/Users/me/acme", command: "codex task")
    #expect(try await adapter.launch(launch) == workerSession)
    #expect(try await adapter.sessions().map(\.name) == [workerSession])
    try await adapter.kill(workerSession)
    #expect(try await adapter.sessions().isEmpty)
    #expect(harness.tmux.calls("new-session").count == 1)
    #expect(harness.tmux.calls("kill-session").count == 1)
    // An exact kill: the creation time read from this Mac's tmux, and only that session ended.
    #expect(try await adapter.launch(launch) == workerSession)
    let created = Int64(harness.tmux.sessions[workerSession.rawValue]!.created) * 1000
    #expect(await adapter.createdAt(of: workerSession, host: nil) == created)
    #expect(await adapter.createdAt(of: workerSession, host: "20000000-0000-4000-8000-000000000001") == nil, "no such host")
    await #expect(throws: BrokerProtocolError.self) {
      try await adapter.killExact(workerSession, expect: .init(host: nil, createdAt: created - 1000))
    }
    #expect(try await adapter.sessions().map(\.name) == [workerSession], "another session of the name is not killed")
    try await adapter.killExact(workerSession, expect: .init(host: nil, createdAt: created))
    #expect(try await adapter.sessions().isEmpty)
  }

  @Test func serverChangeDrainsOldEffectBeforeReplayingQueue() async throws {
    let secret = InstanceSecret.generate(), broker = PausingBroker(), journal = JournalFake()
    let payload = try JSONEncoder().encode(["command": launchCommand()])
    let http = HTTPFake(secret: secret, next: payload)
    let sut = LauncherService(server: { .init(endpoint: ServerEndpoint(port: ServerPort(7520)!), secret: secret) },
                              http: http, broker: broker, journal: journal)
    sut.start()
    for _ in 0..<10_000 where broker.releaseLaunch == nil { await Task.yield() }
    #expect(broker.releaseLaunch != nil)
    sut.serverChanged()
    try await Task.sleep(for: .milliseconds(20))
    let before = await http.recorded().filter { $0.url!.path == "/api/launcher/next" }.count
    #expect(before == 1, "replacement must await the old broker effect")
    broker.release()
    for _ in 0..<10_000 {
      if await http.recorded().filter({ $0.url!.path == "/api/launcher/next" }).count >= 2 { break }
      await Task.yield()
    }
    sut.stop()
    #expect(broker.launches == 1)
  }
}
