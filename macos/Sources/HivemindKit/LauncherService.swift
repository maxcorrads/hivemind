import CryptoKit
import Foundation

/// The launcher channel is available only to the Server.app that owns the
/// current instance secret. No browser cookie or agent identity is used here.
public enum LauncherProof {
  public static func sign(_ request: inout URLRequest, secret: InstanceSecret, now: Date = Date(), nonce: InstanceNonce = .generate()) {
    let method = request.httpMethod ?? "GET"
    let url = request.url!
    let path = url.path + (url.query.map { "?" + $0 } ?? "")
    let timestamp = String(Int(now.timeIntervalSince1970))
    let bodyHash = Hex32.encode(SHA256.hash(data: request.httpBody ?? Data()))
    let message = "hivemind-launcher-v1\n\(method)\n\(path)\n\(timestamp)\n\(nonce.hex)\n\(bodyHash)"
    let signature = Hex32.encode(HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: secret.key))
    request.setValue(timestamp, forHTTPHeaderField: "X-Hivemind-Timestamp")
    request.setValue(nonce.hex, forHTTPHeaderField: "X-Hivemind-Nonce")
    request.setValue(signature, forHTTPHeaderField: "X-Hivemind-Signature")
  }
}

public protocol LauncherHTTP: Sendable {
  func send(_ request: URLRequest) async throws -> (status: Int, body: Data)
}

// The two calls every launcher-channel client makes (LauncherService, UsageProbeService).
extension LauncherHTTP {
  /// Whether the server answers its instance proof with `server`'s secret.
  func verifies(_ server: LauncherService.Server) async -> Bool {
    let nonce = InstanceNonce.generate()
    do {
      var request = URLRequest(url: server.endpoint.instanceURL(nonce: nonce), timeoutInterval: 3)
      request.httpMethod = "GET"
      let (status, data) = try await send(request)
      return InstanceVerifier.interpret(status: status, body: data, secret: server.secret,
                                        nonce: nonce, port: server.endpoint.port) == .verified
    } catch { return false }
  }

  /// A request to `path` (with its leading `/`) of `server`, signed with its secret (LauncherProof).
  func signed(_ server: LauncherService.Server, method: String, path: String, body: Data?, timeout: TimeInterval,
              now: Date) async throws -> (Int, Data) {
    let url = URL(string: String(path.dropFirst()), relativeTo: server.endpoint.baseURL)!.absoluteURL
    var request = URLRequest(url: url, timeoutInterval: timeout)
    request.httpMethod = method
    request.httpBody = body
    if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    LauncherProof.sign(&request, secret: server.secret, now: now)
    let (status, data) = try await send(request)
    return (status, data)
  }
}

/// An ephemeral session never sends Human cookies to the launcher channel.
public struct URLSessionLauncherHTTP: LauncherHTTP {
  private let session: URLSession

  public init() {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    session = URLSession(configuration: config)
  }

  public func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    let (body, response) = try await session.data(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, body)
  }
}

public struct LauncherCommand: Codable, Equatable, Sendable {
  public enum Kind: String, Codable, Sendable { case launch, kill }
  public let id: String
  public let kind: Kind
  public let requestId: String?
  public let templateId: String?
  public let project: String?
  public let agent: String?
  public let title: String?
  public let session: String
  public let cwd: String?
  public let command: String?
  /// The template launch's resolved account (BrokerLaunch.account). Absent
  /// on the wire and in the digest when nil, so a journal entry written
  /// before accounts still matches its command.
  public let account: LaunchAccount?
  /// The remote host the worker runs on (BrokerLaunch.host, docs/remote-hosts.md#launch). Absent when nil, like
  /// `account`, so a journal entry written before hosts still matches its command. On a kill, only with `createdAt`.
  public let host: String?
  /// A kill's: when tmux created the session its launch started (Unix ms, as LauncherResult.createdAt reported it). With
  /// it, only that exact session on `host` (nil: this Mac) is killed, never another that took its name since; without it
  /// (an older launch, or one whose time could not be read), the session of that name. Absent when nil.
  public let createdAt: Int64?
  /// The digest a release before #475 gave this command, when its payload has what that release read and this one
  /// does not: a template's `environment`, or the account's `shadowPath`. The server hands out a command it dispatched
  /// before the upgrade unchanged, so the journal entry that release wrote for it still matches (`execute`). Never
  /// encoded; nil for any command a server of this release builds.
  public private(set) var legacyDigest: String?

  private enum CodingKeys: String, CodingKey {
    case id, kind, requestId, templateId, project, agent, title, session, cwd, command, account, host, createdAt
  }

  public init(id: String, kind: Kind, requestId: String? = nil, templateId: String? = nil,
              project: String? = nil, agent: String? = nil, title: String? = nil,
              session: String, cwd: String? = nil, command: String? = nil, account: LaunchAccount? = nil, host: String? = nil,
              createdAt: Int64? = nil) {
    self.id = id; self.kind = kind; self.requestId = requestId; self.templateId = templateId
    self.project = project; self.agent = agent; self.title = title; self.session = session
    self.cwd = cwd; self.command = command; self.account = account; self.host = host
    self.createdAt = createdAt
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.init(id: try c.decode(String.self, forKey: .id), kind: try c.decode(Kind.self, forKey: .kind),
              requestId: try c.decodeIfPresent(String.self, forKey: .requestId),
              templateId: try c.decodeIfPresent(String.self, forKey: .templateId),
              project: try c.decodeIfPresent(String.self, forKey: .project), agent: try c.decodeIfPresent(String.self, forKey: .agent),
              title: try c.decodeIfPresent(String.self, forKey: .title), session: try c.decode(String.self, forKey: .session),
              cwd: try c.decodeIfPresent(String.self, forKey: .cwd), command: try c.decodeIfPresent(String.self, forKey: .command),
              account: try c.decodeIfPresent(LaunchAccount.self, forKey: .account), host: try c.decodeIfPresent(String.self, forKey: .host),
              createdAt: try c.decodeIfPresent(Int64.self, forKey: .createdAt))
    let legacy = try LegacyFields(from: decoder)
    if legacy.environment != nil || legacy.account?.shadowPath != nil {
      legacyDigest = Self.digest(of: LegacyShape(command: self, environment: legacy.environment, account: legacy.account))
    }
  }

  public var digest: String { Self.digest(of: self) }

  private static func digest(of value: some Encodable) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return Hex32.encode(SHA256.hash(data: try! encoder.encode(value)))
  }

  /// What a release before #475 read of a command and this one does not, as the payload has it.
  private struct LegacyFields: Decodable {
    struct Account: Decodable {
      let homePath: String
      let shadowPath: String?
    }
    let environment: [String: String]?
    let account: Account?
  }

  /// A command as a release before #475 encoded it for its digest: `environment` when there was one, and the
  /// account with the `homePath` and `shadowPath` it was sent with (a legacy account always had `shadowPath`).
  private struct LegacyShape: Encodable {
    let command: LauncherCommand
    let environment: [String: String]?
    let account: LegacyFields.Account?

    private enum Keys: String, CodingKey {
      case id, kind, requestId, templateId, project, agent, title, session, cwd, command, environment, account, host, createdAt
    }
    private enum AccountKeys: String, CodingKey { case id, driver, label, homePath, shadowPath, command }

    func encode(to encoder: any Encoder) throws {
      var c = encoder.container(keyedBy: Keys.self)
      try c.encode(command.id, forKey: .id)
      try c.encode(command.kind, forKey: .kind)
      try c.encodeIfPresent(command.requestId, forKey: .requestId)
      try c.encodeIfPresent(command.templateId, forKey: .templateId)
      try c.encodeIfPresent(command.project, forKey: .project)
      try c.encodeIfPresent(command.agent, forKey: .agent)
      try c.encodeIfPresent(command.title, forKey: .title)
      try c.encode(command.session, forKey: .session)
      try c.encodeIfPresent(command.cwd, forKey: .cwd)
      try c.encodeIfPresent(command.command, forKey: .command)
      try c.encodeIfPresent(environment, forKey: .environment)
      if let launch = command.account {
        var a = c.nestedContainer(keyedBy: AccountKeys.self, forKey: .account)
        try a.encode(launch.id, forKey: .id)
        try a.encode(launch.driver, forKey: .driver)
        try a.encode(launch.label, forKey: .label)
        try a.encode(account?.homePath ?? launch.homePath, forKey: .homePath)
        try a.encode(account?.shadowPath ?? "", forKey: .shadowPath)
        if !launch.command.isEmpty { try a.encode(launch.command, forKey: .command) }
      }
      try c.encodeIfPresent(command.host, forKey: .host)
      try c.encodeIfPresent(command.createdAt, forKey: .createdAt)
    }
  }
}

public struct LauncherResult: Codable, Equatable, Sendable {
  public enum Status: String, Codable, Sendable { case launched, failed, killed }
  public let status: Status
  public let session: String?
  public let error: String?
  /// A launch's: when tmux created its session (Unix ms), read from a list made right after; absent when it could not
  /// be read. The server hands it back on the worker's kill, which then ends only that session (LauncherCommand.createdAt).
  public let createdAt: Int64?

  public init(status: Status, session: String?, error: String?, createdAt: Int64? = nil) {
    self.status = status; self.session = session; self.error = error; self.createdAt = createdAt
  }

  public static func launched(_ session: SessionName, createdAt: Int64? = nil) -> Self {
    .init(status: .launched, session: session.rawValue, error: nil, createdAt: createdAt)
  }
  public static let killed = Self(status: .killed, session: nil, error: nil)
  public static func failed(_ message: String) -> Self { .init(status: .failed, session: nil, error: String(message.prefix(500))) }
}

/// Persisted before a broker side effect. An intent without a result is never
/// executed a second time: it is reconciled against the tmux session first.
public struct LauncherJournalEntry: Codable, Equatable, Sendable {
  public let digest: String
  public let session: String
  public let kind: LauncherCommand.Kind
  public let result: LauncherResult?

  public init(digest: String, session: String, kind: LauncherCommand.Kind, result: LauncherResult? = nil) {
    self.digest = digest; self.session = session; self.kind = kind; self.result = result
  }
}

@MainActor public protocol LauncherJournaling {
  func read(_ id: String) throws -> LauncherJournalEntry?
  func write(_ entry: LauncherJournalEntry, id: String) throws
}

/// One private file per command, so a redelivery after either process
/// restarts still has its original intent/result. Command and environment
/// values are never persisted; only their SHA-256 digest is.
@MainActor public final class FileLauncherJournal: LauncherJournaling {
  public let folder: URL

  public init(folder: URL) { self.folder = folder }

  private func file(_ id: String) throws -> URL {
    guard UUID(uuidString: id) != nil else { throw BrokerFiles.Failure("invalid launcher command id") }
    return folder.appendingPathComponent(id.lowercased() + ".json")
  }

  public func read(_ id: String) throws -> LauncherJournalEntry? {
    let url = try file(id)
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    return try JSONDecoder().decode(LauncherJournalEntry.self, from: Data(contentsOf: url))
  }

  public func write(_ entry: LauncherJournalEntry, id: String) throws {
    let url = try file(id)
    try BrokerFiles.preparePrivateFolder(folder)
    try BrokerFiles.writePrivately(JSONEncoder().encode(entry), to: url)
  }
}

@MainActor public protocol LauncherBrokering {
  func sessions() async throws -> [BrokerSession]
  func launch(_ launch: BrokerLaunch) async throws -> SessionName
  func kill(_ session: SessionName) async throws
  /// Kills exactly the session `expect` names (BrokerRequest.killExact); throws no-such-session when it is gone or
  /// another session holds its name.
  func killExact(_ session: SessionName, expect: BrokerSessionExpectation) async throws
  /// When tmux created `session` on `host` (nil: this Mac), from a list made now; nil when it cannot tell.
  func createdAt(of session: SessionName, host: String?) async -> Int64?
}

/// Performs exactly one queue command at a time, then acknowledges its saved
/// result. A failed acknowledgement is retried by the server's durable queue.
@MainActor public final class LauncherService {
  public struct Server: Equatable, Sendable {
    public let endpoint: ServerEndpoint
    public let secret: InstanceSecret
    public init(endpoint: ServerEndpoint, secret: InstanceSecret) { self.endpoint = endpoint; self.secret = secret }
  }

  private struct Next: Decodable { let command: LauncherCommand? }
  private let server: @MainActor () -> Server?
  private let http: any LauncherHTTP
  private let broker: any LauncherBrokering
  private let journal: any LauncherJournaling
  private let now: @Sendable () -> Date
  private var loop: Task<Void, Never>?
  /// A replacement loop waits for the old one to finish any in-flight
  /// broker effect before it may reconcile the same durable command.
  private var draining: Task<Void, Never>?

  public init(server: @escaping @MainActor () -> Server?, http: any LauncherHTTP = URLSessionLauncherHTTP(),
              broker: any LauncherBrokering, journal: any LauncherJournaling,
              now: @escaping @Sendable () -> Date = Date.init) {
    self.server = server; self.http = http; self.broker = broker; self.journal = journal
    self.now = now
  }

  public func start() {
    guard loop == nil, server() != nil else { return }
    let previous = draining
    loop = Task { [weak self] in
      await previous?.value
      guard !Task.isCancelled else { return }
      await self?.run()
    }
  }
  public func stop() {
    loop?.cancel()
    if let loop { draining = loop }
    loop = nil
  }
  public func serverChanged() { stop(); if server() != nil { start() } }

  private func run() async {
    while !Task.isCancelled {
      do {
        try await pollOnce()
      } catch {
        // Network, proof and journal failures are transient. Never log a
        // command or an environment value in a generic error description.
        try? await Task.sleep(for: .seconds(2))
      }
    }
  }

  /// Exposed for fake HTTP/broker tests; a live run uses the same path.
  public func pollOnce() async throws {
    guard let current = server() else { return }
    guard await verify(current) else { throw BrokerFiles.Failure("launcher server verification failed") }
    try Task.checkCancellation()
    let path = "/api/launcher/next?timeoutMs=25000"
    let (status, data) = try await signed(current, method: "GET", path: path, body: nil, timeout: 30)
    guard status == 200 else { throw BrokerFiles.Failure("launcher poll HTTP \(status)") }
    guard let command = try JSONDecoder().decode(Next.self, from: data).command else { return }
    guard UUID(uuidString: command.id) != nil else { throw BrokerFiles.Failure("invalid launcher command id") }
    try Task.checkCancellation()
    guard server() == current, await verify(current) else { throw BrokerFiles.Failure("launcher server changed") }
    try Task.checkCancellation()
    let result = try await execute(command)
    guard server() == current, await verify(current) else { throw BrokerFiles.Failure("launcher server changed") }
    let body = try JSONEncoder().encode(result)
    let resultPath = "/api/launcher/\(command.id)/result"
    let (posted, _) = try await signed(current, method: "POST", path: resultPath, body: body, timeout: 5)
    guard posted == 200 else { throw BrokerFiles.Failure("launcher result HTTP \(posted)") }
  }

  private func verify(_ current: Server) async -> Bool {
    await http.verifies(current) && server() == current
  }

  private func signed(_ current: Server, method: String, path: String, body: Data?, timeout: TimeInterval) async throws -> (Int, Data) {
    try await http.signed(current, method: method, path: path, body: body, timeout: timeout, now: now())
  }

  public func execute(_ command: LauncherCommand) async throws -> LauncherResult {
    guard UUID(uuidString: command.id) != nil, let session = SessionName(command.session) else {
      return .failed("invalid launcher command id or session")
    }
    var digest = command.digest
    if let saved = try journal.read(command.id) {
      // A command dispatched before #475 matches the entry that release wrote under its own digest.
      guard saved.digest == digest || saved.digest == command.legacyDigest, saved.session == session.rawValue,
            saved.kind == command.kind else {
        return .failed("launcher command id was reused with different content")
      }
      if let result = saved.result { return result }
      digest = saved.digest
      let sessions = try await broker.sessions()
      let owner = sessions.first { $0.name == session }
      let exists = owner?.alive == true
      let result: LauncherResult
      switch command.kind {
      case .launch:
        result = exists && owner?.project == command.project && owner?.agent == command.agent && owner?.host == command.host
          ? await launched(session, host: command.host) : .failed("launch outcome uncertain after restart")
      case .kill:
        // An exact kill's session is the one with its creation time; another that took the name since is not.
        let open = command.createdAt.map { createdAt in
          sessions.contains { $0.name == session && $0.alive && BrokerSessionExpectation(host: command.host, createdAt: createdAt).matches($0) }
        } ?? exists
        result = open ? .failed("kill outcome uncertain after restart") : .killed
      }
      try journal.write(.init(digest: digest, session: session.rawValue, kind: command.kind, result: result), id: command.id)
      return result
    }
    let sessions = try await broker.sessions()
    let existing = sessions.first { $0.name == session }
    let result: LauncherResult
    if command.kind == .launch {
      guard let project = command.project, let agent = command.agent, let title = command.title,
            let cwd = command.cwd, let text = command.command,
            BrokerLaunch.isProjectSlug(project), SessionName(project: project, agent: agent) == session else {
        return .failed("invalid launcher launch fields")
      }
      if let existing {
        result = existing.alive && existing.project == project && existing.agent == agent && existing.host == command.host
          ? await launched(session, host: command.host) : .failed("session exists but does not belong to this worker")
      } else {
        let launch: BrokerLaunch
        do {
          launch = try BrokerLaunch(project: project, agent: agent, title: title, cwd: cwd, command: text,
                                    session: session, account: command.account, host: command.host)
        } catch { return .failed("invalid launcher launch fields") }
        try Task.checkCancellation()
        try journal.write(.init(digest: digest, session: session.rawValue, kind: .launch), id: command.id)
        try Task.checkCancellation()
        do {
          let started = try await broker.launch(launch)
          result = started == session ? await launched(session, host: command.host) : .failed("broker returned a different session")
        } catch { result = .failed("broker launch failed") }
      }
    } else if let createdAt = command.createdAt {
      // Only the session its launch started (#481): one that took the name since is another worker's or a later launch's.
      try Task.checkCancellation()
      try journal.write(.init(digest: digest, session: session.rawValue, kind: .kill), id: command.id)
      try Task.checkCancellation()
      do {
        try await broker.killExact(session, expect: BrokerSessionExpectation(host: command.host, createdAt: createdAt))
        result = .killed
      } catch let error as BrokerProtocolError where error.code == .noSuchSession {
        result = .killed
      } catch { result = .failed("broker kill failed") }
    } else if existing == nil {
      result = .killed
    } else {
      try Task.checkCancellation()
      try journal.write(.init(digest: digest, session: session.rawValue, kind: .kill), id: command.id)
      try Task.checkCancellation()
      do { try await broker.kill(session); result = .killed }
      catch { result = .failed("broker kill failed") }
    }
    try journal.write(.init(digest: digest, session: session.rawValue, kind: command.kind, result: result), id: command.id)
    return result
  }

  /// A launched result, with when tmux created the session when a list made now says (LauncherResult.createdAt).
  private func launched(_ session: SessionName, host: String?) async -> LauncherResult {
    .launched(session, createdAt: await broker.createdAt(of: session, host: host))
  }
}
