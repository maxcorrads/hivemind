import Foundation

// Needs you's "Waiting at its terminal" (docs/needs-you.md#waiting-at-its-terminal) on Hivemind Server.app's side:
// once a minute it asks the server which agents look busy but have been silent for a while
// (`GET /api/launcher/prompt-checks`), has the broker read each one's pane (TerminalBroker.checkPrompt), and reports
// what it found (`PUT /api/launcher/prompts`). Both requests are signed like the rest of the launcher channel. The
// server decides whom to check, and how often; the broker reads any session at most once a minute whatever it asks.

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
  private let http: any LauncherHTTP
  private let now: @Sendable () -> Date
  private let log: (@MainActor (String) -> Void)?
  private var loop: Task<Void, Never>?
  private var verified: LauncherService.Server?

  public init(server: @escaping @MainActor () -> LauncherService.Server?,
              check: @escaping @MainActor (SessionName, BrokerSessionExpectation) async -> PromptCheckOutcome?,
              http: any LauncherHTTP = URLSessionLauncherHTTP(), now: @escaping @Sendable () -> Date = Date.init,
              log: (@MainActor (String) -> Void)? = nil) {
    self.server = server; self.check = check; self.http = http; self.now = now; self.log = log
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

  /// One round: the server's list, a check of each (one at a time), and the results back. Exposed for fake HTTP tests;
  /// the loop uses the same path.
  public func roundOnce() async throws {
    guard let current = server() else { return }
    if verified != current {
      guard await http.verifies(current), server() == current else { throw BrokerFiles.Failure("prompt checks server verification failed") }
      verified = current
    }
    let (status, data) = try await http.signed(current, method: "GET", path: Self.checksPath, body: nil, timeout: 10, now: now())
    guard status == 200 else { throw BrokerFiles.Failure("prompt checks HTTP \(status)") }
    struct Checks: Decodable { let checks: [PromptCheckTarget] }
    var reports: [PromptCheckReport] = []
    for target in try JSONDecoder().decode(Checks.self, from: data).checks.prefix(Self.maxChecks) {
      try Task.checkCancellation()
      guard let session = SessionName(target.session.name), target.session.createdAt >= 0,
            target.session.host.map(Self.isHostID) ?? true else { continue }
      let began = Int64((now().timeIntervalSince1970 * 1000).rounded(.down))
      guard let outcome = await check(session, BrokerSessionExpectation(host: target.session.host, createdAt: target.session.createdAt))
      else { return }
      if case .unknown("check.rate-limited") = outcome { continue }
      var text: String?
      if case .prompt(let words, _) = outcome { text = words }
      reports.append(PromptCheckReport(agentId: target.agentId, session: target.session, state: outcome.state, rule: outcome.rule,
                                       text: text, at: began))
    }
    guard !reports.isEmpty, server() == current else { return }
    struct Body: Encodable { let results: [PromptCheckReport] }
    let (posted, _) = try await http.signed(current, method: "PUT", path: Self.resultsPath,
                                            body: try JSONEncoder().encode(Body(results: reports)), timeout: 10, now: now())
    guard posted == 200 else { throw BrokerFiles.Failure("prompt results HTTP \(posted)") }
  }

  /// A host id as the server makes them (a UUID).
  static func isHostID(_ id: String) -> Bool { UUID(uuidString: id) != nil }
}
