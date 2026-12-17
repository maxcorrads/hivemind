import Foundation

// Needs you's "Waiting at its terminal" (docs/needs-you.md#waiting-at-its-terminal) on Hivemind Server.app's side:
// once a minute it asks the server which agents look busy but have been silent for a while
// (`GET /api/launcher/prompt-checks`), has the broker read each one's pane (TerminalBroker.checkPrompt), and reports
// what it found (`PUT /api/launcher/prompts`). Both requests are signed like the rest of the launcher channel. The
// server decides whom to check, and how often; the broker reads any session at most once a minute whatever it asks.
// The same round reads the sessions no agent has joined from that the server names apart (`unjoined`, "Not joined",
// docs/needs-you.md#not-joined) with TerminalBroker.checkLaunch, once the agents' results are posted, for a bounded time,
// and posts them apart; a server that names none (an older one) gets no such post, so every body stays one it takes.

/// One agent the server wants checked, with its session (src/shared/needs-you.ts PromptCheck).
public struct PromptCheckTarget: Codable, Equatable, Sendable {
  public struct Session: Codable, Equatable, Sendable {
    public let name: String
    /// The remote host it runs on; absent on this Mac.
    public let host: String?
    public let createdAt: Int64
  }

  public let agentId: String
  public let session: Session
}

/// One session no agent has joined from, whose pane the server wants read (src/shared/needs-you.ts UnjoinedCheck).
public struct UnjoinedCheckTarget: Codable, Equatable, Sendable {
  public let session: PromptCheckTarget.Session
}

/// One launch check's result as the server takes it (src/shared/needs-you.ts promptCheckResultsSchema, `unjoined`).
struct UnjoinedCheckReport: Encodable, Equatable {
  let session: PromptCheckTarget.Session
  let state: String
  let rule: String
  let text: String?
  /// When the pane's read began, Unix ms.
  let at: Int64
}

/// One check's result as the server takes it (src/shared/needs-you.ts promptCheckResultsSchema).
struct PromptCheckReport: Encodable, Equatable {
  let agentId: String
  let session: PromptCheckTarget.Session
  let state: String
  let rule: String
  let text: String?
  /// When the pane's read began, Unix ms: the screen is at least that recent, and no more can be said of it. A read that
  /// took a while (an SSH round trip) is never dated after something the agent did meanwhile.
  let at: Int64
}

@MainActor
public final class PromptWatchService {
  nonisolated public static let checksPath = "/api/launcher/prompt-checks"
  nonisolated public static let resultsPath = "/api/launcher/prompts"
  /// How often the server is asked.
  nonisolated public static let interval: Duration = .seconds(60)
  /// The most checks one round runs, whatever the server lists.
  nonisolated public static let maxChecks = 16

  private let server: @MainActor () -> LauncherService.Server?
  /// The broker's check; nil while the broker does not run.
  private let check: @MainActor (SessionName, BrokerSessionExpectation) async -> PromptCheckOutcome?
  /// The broker's launch check (TerminalBroker.checkLaunch); nil while the broker does not run. Without one, the
  /// sessions the server names apart are not read.
  private let checkLaunch: (@MainActor (SessionName, BrokerSessionExpectation) async -> LaunchCheckOutcome?)?
  private let http: any LauncherHTTP
  private let now: @Sendable () -> Date
  private let log: (@MainActor (String) -> Void)?
  private var loop: Task<Void, Never>?
  private var verified: LauncherService.Server?

  public init(server: @escaping @MainActor () -> LauncherService.Server?,
              check: @escaping @MainActor (SessionName, BrokerSessionExpectation) async -> PromptCheckOutcome?,
              checkLaunch: (@MainActor (SessionName, BrokerSessionExpectation) async -> LaunchCheckOutcome?)? = nil,
              http: any LauncherHTTP = URLSessionLauncherHTTP(), now: @escaping @Sendable () -> Date = Date.init,
              log: (@MainActor (String) -> Void)? = nil) {
    self.server = server; self.check = check; self.checkLaunch = checkLaunch; self.http = http; self.now = now; self.log = log
  }

  public func start() {
    guard loop == nil else { return }
    loop = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        do {
          try await self.roundOnce()
        } catch is CancellationError {
          return
        } catch {
          self.verified = nil
          self.log?("[needs-you] prompt checks failed (\(error.localizedDescription)); trying again in a minute")
        }
        try? await Task.sleep(for: Self.interval)
      }
    }
  }

  public func stop() {
    loop?.cancel()
    loop = nil
  }

  /// A new server: it is verified again before it is asked anything.
  public func serverChanged() { verified = nil }

  /// One round: the server's list, a check of each agent (one at a time) and its results back, then a check of each
  /// session no agent has joined from, for at most `maxLaunchSeconds`, and their results back apart: a slow host's
  /// launches never hold the agents' results back, and one post that fails loses only its own. Each post stays under
  /// `maxBody` encoded bytes, split as it needs. Exposed for fake HTTP tests; the loop uses the same path.
  public func roundOnce() async throws {
    guard let current = server() else { return }
    if verified != current {
      guard await http.verifies(current), server() == current else { throw BrokerFiles.Failure("prompt checks server verification failed") }
      verified = current
    }
    let (status, data) = try await http.signed(current, method: "GET", path: Self.checksPath, body: nil, timeout: 10, now: now())
    guard status == 200 else { throw BrokerFiles.Failure("prompt checks HTTP \(status)") }
    struct Checks: Decodable { let checks: [PromptCheckTarget]; let unjoined: [UnjoinedCheckTarget]? }
    let asked = try JSONDecoder().decode(Checks.self, from: data)
    var reports: [PromptCheckReport] = []
    for target in asked.checks.prefix(Self.maxChecks) {
      try Task.checkCancellation()
      guard let session = Self.session(target.session) else { continue }
      let began = Int64((now().timeIntervalSince1970 * 1000).rounded(.down))
      guard let outcome = await check(session, BrokerSessionExpectation(host: target.session.host, createdAt: target.session.createdAt))
      else { return }
      if case .unknown("check.rate-limited") = outcome { continue }
      var text: String?
      if case .prompt(let words, _) = outcome { text = words }
      reports.append(PromptCheckReport(agentId: target.agentId, session: target.session, state: outcome.state, rule: outcome.rule,
                                       text: text.map(Self.bounded), at: began))
    }
    struct Results: Encodable { let results: [PromptCheckReport] }
    try await post(Self.batches(reports) { Results(results: $0) }, to: current)
    // The sessions no agent has joined from: only when the server names them (it takes their results then), and only with
    // the broker's launch check. A server that names none (an older one) gets no such post.
    guard let checkLaunch else { return }
    var launches: [UnjoinedCheckReport] = []
    let started = now()
    for target in (asked.unjoined ?? []).prefix(Self.maxChecks) {
      try Task.checkCancellation()
      // The rest wait for the next round: the server asks for the never read, then the least recently read, first.
      guard now().timeIntervalSince(started) < Self.maxLaunchSeconds else { break }
      guard let session = Self.session(target.session) else { continue }
      let began = Int64((now().timeIntervalSince1970 * 1000).rounded(.down))
      guard let outcome = await checkLaunch(session, BrokerSessionExpectation(host: target.session.host, createdAt: target.session.createdAt))
      else { break }
      if case .unknown("check.rate-limited") = outcome { continue }
      launches.append(UnjoinedCheckReport(session: target.session, state: outcome.state, rule: outcome.rule,
                                          text: outcome.text.map(Self.bounded), at: began))
    }
    struct Launches: Encodable { let results: [PromptCheckReport]; let unjoined: [UnjoinedCheckReport] }
    try await post(Self.batches(launches) { Launches(results: [], unjoined: $0) }, to: current)
  }

  /// The most encoded bytes one post of results carries: under the server's 128 KiB (src/server/launcher-channel.ts).
  nonisolated public static let maxBody = 120 * 1024
  /// How long one round reads sessions no agent has joined from, at most: a host that answers slowly holds no round long.
  nonisolated public static let maxLaunchSeconds: TimeInterval = 45

  /// The most UTF-16 code units of a report's words the server takes (src/shared/needs-you.ts, 8 × PROMPT_TEXT_MAX): the
  /// broker bounds them in characters, which may each be several.
  nonisolated static let maxTextUnits = 8 * PromptCheck.maxText

  /// `text`, cut to what the server takes.
  nonisolated static func bounded(_ text: String) -> String {
    guard text.utf16.count > maxTextUnits else { return text }
    var kept = ""
    var units = 0
    for character in text {
      let size = String(character).utf16.count
      guard units + size <= maxTextUnits else { break }
      kept.append(character)
      units += size
    }
    return kept
  }

  /// `items` as the encoded bodies of posts, in order, each under `maxBody` bytes: as many items to a body as fit.
  nonisolated static func batches<Item: Encodable, Body: Encodable>(_ items: [Item], body: ([Item]) -> Body) throws -> [Data] {
    guard !items.isEmpty else { return [] }
    let encoder = JSONEncoder()
    let overhead = try encoder.encode(body([])).count
    var bodies: [Data] = []
    var batch: [Item] = []
    var size = overhead
    for item in items {
      let length = try encoder.encode(item).count + 1
      if !batch.isEmpty, size + length > maxBody {
        bodies.append(try encoder.encode(body(batch)))
        batch = []
        size = overhead
      }
      batch.append(item)
      size += length
    }
    bodies.append(try encoder.encode(body(batch)))
    return bodies
  }

  /// Posts each body to the server that asked, while it is still the current one.
  private func post(_ bodies: [Data], to current: LauncherService.Server) async throws {
    for body in bodies {
      guard server() == current else { return }
      let (posted, _) = try await http.signed(current, method: "PUT", path: Self.resultsPath, body: body, timeout: 10, now: now())
      guard posted == 200 else { throw BrokerFiles.Failure("prompt results HTTP \(posted)") }
    }
  }

  /// A session the server named, when its name and host are well formed.
  private static func session(_ session: PromptCheckTarget.Session) -> SessionName? {
    guard let name = SessionName(session.name), session.createdAt >= 0, session.host.map(isHostID) ?? true else { return nil }
    return name
  }

  /// A host id as the server makes them (a UUID).
  static func isHostID(_ id: String) -> Bool { UUID(uuidString: id) != nil }
}
