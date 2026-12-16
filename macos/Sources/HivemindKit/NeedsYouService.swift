import Foundation

// Needs you (docs/needs-you.md) on Hivemind Server.app's side. Two jobs over the signed launcher channel:
//
// - SessionReportService tells the server which tmux sessions the terminal broker lists (`PUT /api/launcher/sessions`),
//   so the server can list a session still open whose agent left Hivemind long ago. Names, hosts and launch labels
//   only: the server never opens or kills a session.
// - NeedsYouNotices long-polls what waits for Human (`GET /api/launcher/needs-you`) and posts one macOS notification
//   per item, through a presenter (ServerNeedsYouNotifier in the app). Server.app runs as long as the server does,
//   with or without a Hivemind.app window, which is why it is the one that notifies.

/// One session as the server takes it (src/shared/needs-you.ts terminalSessionReportSchema).
public struct ReportedSession: Codable, Equatable, Sendable {
  /// The longest launch label the server takes, in UTF-16 code units as JavaScript counts them.
  nonisolated public static let maxLabel = 100

  public let name: String
  /// The remote host it runs on; absent on the wire on this Mac.
  public let host: String?
  /// The project slug and agent name recorded at launch; null when the broker did not start it or it is too long.
  public let project: String?
  public let agent: String?

  public init(_ session: BrokerSession) {
    name = session.name.rawValue
    host = session.host
    project = Self.label(session.project)
    agent = Self.label(session.agent)
  }

  private static func label(_ value: String?) -> String? {
    guard let value, !value.isEmpty, value.utf16.count <= maxLabel else { return nil }
    return value
  }

  private enum CodingKeys: String, CodingKey { case name, host, project, agent }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(name, forKey: .name)
    try container.encodeIfPresent(host, forKey: .host)
    // Both labels are always present, null when unknown, as the server's schema asks.
    try container.encode(project, forKey: .project)
    try container.encode(agent, forKey: .agent)
  }
}

/// Sends the broker's live sessions to the server whenever the list changes and to every new server. One post at a
/// time; a failed one is retried after 2 s, doubling to a minute, while the server stays the same.
@MainActor
public final class SessionReportService {
  nonisolated public static let path = "/api/launcher/sessions"
  /// The most sessions one report carries (the server's limit).
  nonisolated public static let maxSessions = 512

  private let server: @MainActor () -> LauncherService.Server?
  private let sessions: @MainActor () -> [BrokerSession]?
  private let http: any LauncherHTTP
  private let now: @Sendable () -> Date
  private let log: (@MainActor (String) -> Void)?
  private var postedServer: LauncherService.Server?
  private var postedReport: [ReportedSession]?
  private var posting: Task<Void, Never>?
  private var postAgain = false
  private var stopped = false

  public init(server: @escaping @MainActor () -> LauncherService.Server?, sessions: @escaping @MainActor () -> [BrokerSession]?,
              http: any LauncherHTTP = URLSessionLauncherHTTP(), now: @escaping @Sendable () -> Date = Date.init,
              log: (@MainActor (String) -> Void)? = nil) {
    self.server = server; self.sessions = sessions; self.http = http; self.now = now; self.log = log
  }

  /// What the server should hold: the live sessions, by name. Nil until the broker has listed them once.
  public var report: [ReportedSession]? {
    sessions().map { list in Array(list.filter(\.alive).sorted { $0.name.rawValue < $1.name.rawValue }
      .prefix(Self.maxSessions).map(ReportedSession.init)) }
  }

  /// The broker's sessions may have changed.
  public func changed() { schedulePost() }

  /// A new server holds no list yet; it gets the current one.
  public func serverChanged() { schedulePost() }

  public func stop() {
    stopped = true
    posting?.cancel()
  }

  /// Sends the list when the current server's differs. Exposed for fake HTTP tests; a live run uses the same path.
  public func postOnce() async throws {
    guard let current = server(), let report else { return }
    if postedServer != current { postedServer = current; postedReport = nil }
    guard report != postedReport else { return }
    guard await http.verifies(current), server() == current else { throw BrokerFiles.Failure("sessions server verification failed") }
    struct Body: Encodable { let sessions: [ReportedSession] }
    let (status, _) = try await http.signed(current, method: "PUT", path: Self.path, body: try JSONEncoder().encode(Body(sessions: report)),
                                            timeout: 5, now: now())
    guard status == 200 else { throw BrokerFiles.Failure("sessions report HTTP \(status)") }
    if postedServer == current { postedReport = report }
  }

  /// Waits for the post in flight. For tests.
  public func settle() async {
    while let posting { await posting.value }
  }

  private func schedulePost() {
    guard !stopped else { return }
    guard posting == nil else { postAgain = true; return }
    posting = Task { [weak self] in
      var delay: Duration = .seconds(2)
      while !Task.isCancelled {
        guard let self else { return }
        self.postAgain = false
        guard let current = self.server() else { break }
        do {
          try await self.postOnce()
          if !self.postAgain { break }
        } catch {
          guard self.server() == current else { delay = .seconds(2); continue }
          self.log?("[needs-you] the session list did not reach the server (\(error.localizedDescription)); retrying")
          try? await Task.sleep(for: delay)
          delay = min(delay * 2, .seconds(60))
        }
      }
      self?.posting = nil
    }
  }
}

/// One item that waits for Human, as Hivemind Server.app notifies of it. The server writes the text; it is checked
/// again here, since the notification shows it.
public struct NeedsYouNotice: Decodable, Equatable, Sendable {
  public let id: String
  public let title: String
  public let body: String

  public init(id: String, title: String, body: String) {
    self.id = id; self.title = title; self.body = body
  }

  /// An id the server makes (`blocked:<uuid>:<n>`, `host:<uuid>:<kind>:<ms>`…), short text with no control character.
  var isValid: Bool {
    let idCharacters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:._-")
    func visible(_ text: String, _ max: Int) -> Bool {
      !text.isEmpty && text.count <= max && !text.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }
    return !id.isEmpty && id.count <= 200 && id.unicodeScalars.allSatisfy(idCharacters.contains)
      && visible(title, 120) && body.count <= 240 && !body.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
  }
}

/// What shows the notices: macOS notifications in the app, a recorder in the tests.
@MainActor public protocol NeedsYouPresenting: AnyObject {
  /// A new item needs Human.
  func present(_ notice: NeedsYouNotice)
  /// These items no longer do: their delivered notifications can go.
  func withdraw(_ ids: [String])
}

/// Long-polls the server's Needs you notices and presents each item once. The first answer of the app's life only
/// learns what already waits (Human saw it before, or will in the view), so a restart raises no old notice; every item
/// that appears after it is presented once, also across server restarts. An item that leaves is withdrawn.
@MainActor
public final class NeedsYouNotices {
  nonisolated public static let path = "/api/launcher/needs-you"
  /// How long the server holds one poll, and how long the request may take.
  nonisolated public static let pollTimeoutMs = 25_000

  private let server: @MainActor () -> LauncherService.Server?
  private let http: any LauncherHTTP
  private let presenter: any NeedsYouPresenting
  private let now: @Sendable () -> Date
  private let log: (@MainActor (String) -> Void)?
  private var loop: Task<Void, Never>?
  private var running = false
  private var verified: LauncherService.Server?
  /// The revision the current server answered last; a new server starts without one.
  private var revision: (server: LauncherService.Server, value: String)?
  private var seeded = false
  private var seen = NoticeDeduper(capacity: 2048)
  /// The ids listed in the last answer.
  private var listed: Set<String> = []

  public init(server: @escaping @MainActor () -> LauncherService.Server?, http: any LauncherHTTP = URLSessionLauncherHTTP(),
              presenter: any NeedsYouPresenting, now: @escaping @Sendable () -> Date = Date.init,
              log: (@MainActor (String) -> Void)? = nil) {
    self.server = server; self.http = http; self.presenter = presenter; self.now = now; self.log = log
  }

  public func start() {
    running = true
    restart()
  }

  public func stop() {
    running = false
    loop?.cancel()
    loop = nil
  }

  /// The supervisor's server changed: the poll in flight belongs to the old one.
  public func serverChanged() {
    guard running else { return }
    restart()
  }

  /// One poll of `current`: waits (up to `timeoutMs`) for a change when it holds a revision, then presents what is
  /// new and withdraws what left. Exposed for fake HTTP tests; the loop uses the same path.
  public func pollOnce(timeoutMs: Int = NeedsYouNotices.pollTimeoutMs) async throws {
    guard let current = server() else { return }
    if verified != current {
      guard await http.verifies(current), server() == current else { throw BrokerFiles.Failure("needs-you server verification failed") }
      verified = current
    }
    var path = "\(Self.path)?timeoutMs=\(timeoutMs)"
    if let revision, revision.server == current { path += "&after=\(revision.value)" }
    let (status, data) = try await http.signed(current, method: "GET", path: path, body: nil,
                                               timeout: TimeInterval(timeoutMs) / 1000 + 10, now: now())
    try Task.checkCancellation()
    guard server() == current else { return }
    guard status == 200 else {
      verified = nil
      throw BrokerFiles.Failure("needs-you HTTP \(status)")
    }
    struct Answer: Decodable { let revision: String; let notices: [NeedsYouNotice] }
    let answer = try JSONDecoder().decode(Answer.self, from: data)
    guard answer.revision.count <= 64 else { throw BrokerFiles.Failure("needs-you revision is too long") }
    receive(answer.notices.filter(\.isValid))
    revision = (current, answer.revision)
  }

  private func receive(_ notices: [NeedsYouNotice]) {
    if !seeded {
      seeded = true
      for notice in notices { _ = seen.admit(tag: notice.id) }
    } else {
      for notice in notices where seen.admit(tag: notice.id) { presenter.present(notice) }
    }
    let ids = Set(notices.map(\.id))
    let gone = listed.subtracting(ids)
    if !gone.isEmpty { presenter.withdraw(gone.sorted()) }
    listed = ids
  }

  private func restart() {
    loop?.cancel()
    loop = Task { [weak self] in
      var delay: Duration = .seconds(2)
      while !Task.isCancelled {
        guard let self, self.running else { return }
        guard self.server() != nil else { return }
        do {
          try await self.pollOnce()
          delay = .seconds(2)
        } catch is CancellationError {
          return
        } catch {
          if Task.isCancelled { return }
          self.verified = nil
          self.log?("[needs-you] poll failed (\(error.localizedDescription)); retrying")
          try? await Task.sleep(for: delay)
          delay = min(delay * 2, .seconds(60))
        }
      }
    }
  }
}
