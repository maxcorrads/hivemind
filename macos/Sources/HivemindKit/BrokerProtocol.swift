import Foundation

// The terminal broker's wire protocol: newline-delimited JSON objects, one
// per line, each with a "type"; binary terminal data is base64. It is the
// independent of the transport (a Unix socket), so nothing here knows how the
// bytes travel. docs/terminal-broker.md is the
// reference; keep the two in step.
//
// Every value is validated on decode, and a frame with anything off is
// refused as a whole with a BrokerProtocolError whose `code` goes back to the
// peer in an `error` message. Unknown keys are ignored, so a later minor
// addition does not break an older peer; an unknown "type" is an error.

public enum BrokerProtocol {
  /// The version this build speaks. A client sends the highest it speaks in
  /// `hello`; the broker answers with the one both will use.
  public static let version = 1
  /// The oldest version this build still accepts.
  public static let minimumVersion = 1

  /// The version to speak with a client that offered `clientVersion`, or nil
  /// when there is none (the broker then answers unsupported-version).
  public static func negotiate(clientVersion: Int) -> Int? {
    clientVersion >= minimumVersion ? min(clientVersion, version) : nil
  }
}

/// Limits both sides enforce. The broker is the authority; a client checks
/// them first only to give a better message.
public enum BrokerLimits {
  /// One client → broker line, newline excluded.
  public static let maxRequestBytes = 1 << 20
  /// One broker → client line, newline excluded.
  public static let maxEventBytes = 4 << 20
  /// The most agents one conversations.find may name (Find last conversations on a host).
  public static let maxConversationAgents = 1000
  /// The most account homes one conversations.find may name: two paths for each of a driver's eight accounts
  /// (src/shared/cli-conversations.ts, CONVERSATION_HOMES_MAX).
  public static let maxConversationHomes = 32
  /// The most sessions one recovery.dismiss may name (restart recovery; SessionRecord.maxRecoverable).
  public static let maxRecoverySessions = 64
  /// Characters of one line of a clone's progress (`clone.progress`).
  public static let maxCloneProgressCharacters = 300
  /// Launches in one `launch` (the Launch agent sheet's own cap).
  public static let maxLaunches = 24
  public static let maxCommandBytes = 8 * 1024
  public static let maxCwdBytes = 1024
  public static let maxTitleCharacters = 200
  public static let maxAgentCharacters = 64
  public static let maxClientLabelCharacters = 64
  public static let maxRequestIDCharacters = 64
  /// Attached streams one connection may hold at once.
  public static let maxStreamsPerClient = 16
  /// Decoded bytes in one `input` (a paste is split by the client).
  public static let maxInputBytes = 64 * 1024
  /// Decoded bytes in one `output`; a larger batch is sent as several.
  public static let maxOutputBytes = 64 * 1024
  public static let columns = 2...1000
  public static let rows = 1...500
  /// Output read from a PTY is batched for this long before it is sent.
  public static let outputBatchInterval: TimeInterval = 0.016
  /// Stop reading a stream's PTY while the connection's unsent bytes exceed
  /// this; resume once they drop below `resumeOutboundBytes`.
  public static let maxOutboundBytes = 1 << 20
  public static let resumeOutboundBytes = 256 * 1024
  /// How often the broker runs `tmux list-sessions` to push changes.
  public static let sessionsPollInterval: TimeInterval = 2
  /// A remote host's sessions are listed over SSH at most this often by the poll (docs/remote-hosts.md#limits), and
  /// at once after a launch or a kill there.
  public static let remoteSessionsPollInterval: TimeInterval = 5
  /// A connection that has not sent a valid `hello` by then is closed.
  public static let helloTimeout: TimeInterval = 5
  /// Connections the broker serves at once; more are closed on accept.
  public static let maxConnections = 32
}

/// Why a frame was refused. `code` is what goes on the wire.
public enum BrokerErrorCode: String, Codable, Sendable, CaseIterable {
  /// Not JSON, not an object, a missing or mistyped field, or a value out of range.
  case badMessage = "bad-message"
  /// A line longer than the limit; the connection is closed after this.
  case tooLarge = "too-large"
  case unknownType = "unknown-type"
  case unsupportedVersion = "unsupported-version"
  /// No valid `hello` yet, or a wrong token; the connection is closed after this.
  case unauthorized
  /// tmux was not found; `launch`, `attach` and `kill` cannot work.
  case tmuxMissing = "tmux-missing"
  case noSuchSession = "no-such-session"
  case noSuchStream = "no-such-stream"
  case tooManyStreams = "too-many-streams"
  /// A launch's folder does not exist or is not a directory.
  case cwdMissing = "cwd-missing"
  /// tmux ran and failed; the message carries its first stderr line.
  case tmuxFailed = "tmux-failed"
  /// A launch on a remote host whose project folder is missing there while this Mac's copy has an origin: the client
  /// asks Human, then sends `clone` (docs/remote-hosts.md#launch). The failure carries the offer.
  case cloneRequired = "clone-required"
  /// Needs you's Wake up found the agent's terminal not ready for its line (a prompt on screen, a turn running, its CLI
  /// gone…), or the request itself stale or repeated: nothing was typed. The message says why, for the card.
  case notReady = "not-ready"
  case `internal`
}

public struct BrokerProtocolError: Error, Equatable, Sendable, LocalizedError {
  public let code: BrokerErrorCode
  public let message: String

  public init(_ code: BrokerErrorCode, _ message: String) {
    self.code = code
    self.message = message
  }

  static func invalid(_ field: String, _ reason: String) -> BrokerProtocolError {
    BrokerProtocolError(.badMessage, "\(field): \(reason)")
  }

  public var errorDescription: String? { message }

  /// Whether the broker closes the connection after sending this error.
  public var closesConnection: Bool { code == .tooLarge || code == .unauthorized || code == .unsupportedVersion }
}

// MARK: - Values

/// A stream id: which attached session an input, resize, output or exit is
/// about. The broker assigns them per connection, from 1, never reused on it.
public typealias BrokerStreamID = Int

public struct TerminalSize: Equatable, Hashable, Sendable {
  public let columns: Int
  public let rows: Int

  public init?(columns: Int, rows: Int) {
    guard BrokerLimits.columns.contains(columns), BrokerLimits.rows.contains(rows) else { return nil }
    self.columns = columns
    self.rows = rows
  }
}

/// The permission profile a launch's command was built with (docs/worker-templates.md#launch-agent). A label only: the
/// broker records it with the session it creates, so restart recovery resumes it with the same profile; nothing it runs
/// depends on it.
public enum LaunchPermissionProfile: String, Equatable, Sendable, CaseIterable {
  case readOnly = "read-only"
  case development
  case full
  case unmanaged
}

/// One tmux session to start (or find running) for an agent.
public struct BrokerLaunch: Equatable, Sendable {
  /// The project slug, as Hivemind validates it: ^[a-z0-9][a-z0-9-]{0,31}$.
  public let project: String
  /// The agent's name; nil for a new agent the server has not named yet.
  public let agent: String?
  /// Window name in tmux and Terminal.app title, e.g. "Acme - Atlas".
  public let title: String
  /// Absolute folder the session starts in.
  public let cwd: String
  /// Shell text run by `/bin/zsh -lic`, as the Launch agent sheet builds it.
  public let command: String
  /// The session this agent last reported (agent.terminalSession), to reuse
  /// when it is still running: an agent first launched as hm-<p>-new-<n>
  /// keeps that session on "Resume same agents". Only a hint: the broker
  /// never creates a session under a name the client picked.
  public let session: SessionName?
  /// The sheet's Environment variables, passed through a private file and
  /// never argv (LaunchSecretStore; docs/terminal-broker.md#launch-environment).
  /// A launch that reuses a running session starts nothing, so they are ignored.
  public let environment: LaunchEnvironment?
  /// The worker template this launch starts: the broker adds the template's
  /// secrets from its vault to the launch file (docs/terminal-broker.md#template-secrets).
  public let template: TemplateID?
  /// The account the server resolved for this launch (docs/accounts.md), its
  /// paths as stored: a session the broker creates runs under it, and a
  /// reused one keeps the account it started with.
  public let account: LaunchAccount?
  /// The remote host to start the session on (docs/remote-hosts.md#launch), a host id from Server.app's hosts.json;
  /// nil: this Mac, as before hosts. A launch that reuses a running session goes to that session wherever it runs.
  public let host: String?
  /// The permission profile its command was built with (LaunchPermissionProfile), recorded with the session it creates;
  /// nil when the page did not say.
  public let profile: LaunchPermissionProfile?

  public init(
    project: String, agent: String?, title: String, cwd: String, command: String, session: SessionName? = nil,
    environment: LaunchEnvironment? = nil, template: TemplateID? = nil, account: LaunchAccount? = nil,
    host: String? = nil, profile: LaunchPermissionProfile? = nil
  ) throws(BrokerProtocolError) {
    try self.init(project: project, agent: agent, title: title, cwd: cwd, command: command, session: session,
                  environment: environment, template: template, account: account, host: host, profile: profile, field: "launch")
  }

  init(
    project: String, agent: String?, title: String, cwd: String, command: String, session: SessionName?,
    environment: LaunchEnvironment? = nil, template: TemplateID? = nil, account: LaunchAccount? = nil,
    host: String? = nil, profile: LaunchPermissionProfile? = nil, field: String
  ) throws(BrokerProtocolError) {
    guard Self.isProjectSlug(project) else {
      throw .invalid("\(field).project", "must be a project slug (lowercase letters, digits and dashes, at most 32)")
    }
    if let agent {
      guard !agent.isEmpty, agent.count <= BrokerLimits.maxAgentCharacters else {
        throw .invalid("\(field).agent", "must be 1–\(BrokerLimits.maxAgentCharacters) characters")
      }
      guard !BrokerText.hasControlCharacters(agent) else { throw .invalid("\(field).agent", "must not contain control characters") }
      guard !agent.trimmingCharacters(in: .whitespaces).isEmpty else { throw .invalid("\(field).agent", "must not be blank") }
    }
    guard title.count <= BrokerLimits.maxTitleCharacters, !title.contains("\0") else {
      throw .invalid("\(field).title", "must be at most \(BrokerLimits.maxTitleCharacters) characters without NUL")
    }
    guard cwd.hasPrefix("/") else { throw .invalid("\(field).cwd", "must be an absolute path") }
    guard cwd.utf8.count <= BrokerLimits.maxCwdBytes else { throw .invalid("\(field).cwd", "must be at most \(BrokerLimits.maxCwdBytes) bytes") }
    guard !cwd.contains("\0") else { throw .invalid("\(field).cwd", "must not contain NUL") }
    guard !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw .invalid("\(field).command", "must not be empty") }
    guard command.utf8.count <= BrokerLimits.maxCommandBytes else {
      throw .invalid("\(field).command", "must be at most \(BrokerLimits.maxCommandBytes) bytes")
    }
    guard !command.contains("\0") else { throw .invalid("\(field).command", "must not contain NUL") }
    try account?.validate(field: "\(field).account")
    if let host, !RemoteHost.isID(host) { throw .invalid("\(field).host", "must be a host id (a lowercase UUID)") }
    self.project = project
    self.agent = agent
    self.title = title
    self.cwd = cwd
    self.command = command
    self.session = session
    self.environment = environment
    self.template = template
    self.account = account
    self.host = host
    self.profile = profile
  }

  /// Whether the session gets a launch file: any variable, or a template whose secrets may be kept.
  public var handsVariables: Bool { environment != nil || template != nil }

  public static func isProjectSlug(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard (1...32).contains(bytes.count), let first = bytes.first, BrokerText.isLowerAlnum(first) else { return false }
    return bytes.allSatisfy { BrokerText.isLowerAlnum($0) || $0 == UInt8(ascii: "-") }
  }

  /// The session each launch goes to, in order. A launch whose `session`
  /// is running reuses it when that session was launched for the same
  /// project and for this agent or a new one (`reusable(_:)`). Otherwise a
  /// named agent always gets hm-<project>-<agent> (reused when it is
  /// running), and a new agent the first hm-<project>-new-<n> that is neither
  /// running nor given to an earlier launch of the same batch. `reserved` names (SessionRecord.reservedNames) are never
  /// given to a new agent, and never reused.
  public static func sessionNames(for launches: [BrokerLaunch], existing: some Sequence<BrokerSession>,
                                  reserved: Set<SessionName> = []) -> [SessionName] {
    let running = Dictionary(existing.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
    var taken = Set(running.keys).union(reserved)
    return launches.map { launch in
      if let session = launch.session, let owner = running[session], launch.reusable(owner) { return session }
      let name = launch.agent.map { SessionName(project: launch.project, agent: $0) }
        ?? SessionName.newAgent(project: launch.project, existing: taken)
      taken.insert(name)
      return name
    }
  }

  /// Whether the `session` hint may name `owner`. The hint comes from the agent's own join (a label any agent can set),
  /// so it only reuses a session launched for the same project, and for no agent yet (hm-<project>-new-<n>) or for
  /// this one: resuming one agent never reports another agent's session, or another project's, as its own.
  func reusable(_ owner: BrokerSession) -> Bool {
    owner.project == project && (owner.agent == nil || owner.agent == agent)
  }
}

/// A session on the Hivemind tmux server, as `sessions` lists it.
public struct BrokerSession: Equatable, Sendable, Codable {
  public let name: SessionName
  /// The project slug and agent name recorded at launch (tmux user options
  /// @hivemind_project / @hivemind_agent); nil for a session the broker did
  /// not start or a new agent. Labels only: the page maps agents to sessions
  /// by the server's agent.terminalSession.
  public let project: String?
  public let agent: String?
  /// False when the session's active pane is dead.
  public let alive: Bool
  /// tmux clients attached (Terminal.app windows and broker streams alike).
  public let attached: Int
  /// Unix time in milliseconds, like every Hivemind timestamp.
  public let createdAt: Int64
  /// The remote host it runs on (docs/remote-hosts.md#sessions-and-terminals), a host id; nil (and absent on the wire)
  /// on this Mac.
  public let host: String?
  /// True (and only then on the wire) for a session the broker just started on a host and has not listed there yet:
  /// `createdAt` is its own estimate, not tmux's, so nothing may act on this session's exact identity until a list has
  /// it. Absent otherwise.
  public let provisional: Bool?

  public init(name: SessionName, project: String?, agent: String?, alive: Bool, attached: Int, createdAt: Int64, host: String? = nil,
              provisional: Bool = false) {
    self.name = name
    self.project = project
    self.agent = agent
    self.alive = alive
    self.attached = attached
    self.createdAt = createdAt
    self.host = host
    self.provisional = provisional ? true : nil
  }

  /// Whether `createdAt` is only the broker's estimate (`provisional`).
  public var isProvisional: Bool { provisional == true }

  /// This session as listed on the host `id`.
  func on(host id: String) -> BrokerSession {
    BrokerSession(name: name, project: project, agent: agent, alive: alive, attached: attached, createdAt: createdAt, host: id,
                  provisional: isProvisional)
  }
}

/// One launch that did not start, by its index in the `launch` message.
public struct BrokerLaunchFailure: Equatable, Sendable, Codable {
  public let index: Int
  public let code: BrokerErrorCode
  public let message: String
  /// With `clone-required`: what a clone would take, for Human to confirm.
  public let clone: BrokerCloneOffer?

  public init(index: Int, code: BrokerErrorCode, message: String, clone: BrokerCloneOffer? = nil) {
    self.index = index
    self.code = code
    self.message = message
    self.clone = clone
  }
}

/// A project folder missing on a remote host, which `clone` can fill from this Mac's origin (docs/remote-hosts.md#launch).
public struct BrokerCloneOffer: Equatable, Sendable, Codable {
  public let host: String
  /// The folder the clone would create there: the launch's own, the same path as here.
  public let cwd: String
  /// An estimate of what the clone downloads: this Mac's checkout's packed objects (`git count-objects -v`); nil when
  /// git could not tell.
  public let bytes: Int64?

  public init(host: String, cwd: String, bytes: Int64?) {
    self.host = host
    self.cwd = cwd
    self.bytes = bytes
  }
}

// MARK: - Client → broker

public enum BrokerRequest: Equatable, Sendable {
  /// Must be the first message. `version` is the highest the client speaks;
  /// `token` the contents of broker.token; `client` a label for the log.
  case hello(version: Int, token: String, client: String?)
  /// Answered once with `sessions`.
  case sessionsList
  /// `sessions` now and after every change, until unsubscribed or closed.
  case sessionsSubscribe
  case sessionsUnsubscribe
  /// 1–24 launches; answered with `launched`.
  case launch([BrokerLaunch])
  /// Attach a new stream to a running session at this size; answered with
  /// `attached`, then `output` until `exit`.
  case attach(session: SessionName, size: TerminalSize)
  /// Bytes typed or pasted into a stream (1–64 KiB).
  case input(stream: BrokerStreamID, data: Data)
  case resize(stream: BrokerStreamID, size: TerminalSize)
  /// Close a stream; the session keeps running. Answered with `exit`.
  case detach(stream: BrokerStreamID)
  /// Kill a session and everything in it, whichever session holds the name now; answered with `killed`.
  case kill(session: SessionName)
  /// Kill exactly the session the client saw (its host and tmux creation time, as listed): answered with `killed`, or
  /// with no-such-session, killing nothing, when it ended or another session took its name (ExactKillProcedure). A type
  /// of its own, so a broker that does not know it refuses it (unknown-type) instead of killing by name.
  case killExact(session: SessionName, expect: BrokerSessionExpectation)
  /// Needs you's Retry for one remote host (docs/needs-you.md): a ready host whose list failed is listed again over its
  /// connection, which stays up; a host that cannot be reached or whose runtime failed reconnects. Answered with
  /// `host.retried`.
  case hostRetry(host: String)
  /// Needs you's Wake up (docs/needs-you.md#wake-up): types `wake.text` into exactly the session the client saw, then
  /// Return, only while its CLI waits at its input composer (WakeProcedure). The broker lists the session's host (or
  /// this Mac) afresh first, and answers `no-such-session`, typing nothing, when the session of that name has another
  /// creation time, has ended, or is recorded for another project or agent; `not-ready` when the terminal is not ready
  /// for the line or the request is stale or repeated. Answered with `woken` and whether Return was pressed.
  case wake(session: SessionName, BrokerWake)
  /// The shell line that attaches a Terminal.app window to a running session, wherever it runs (docs/remote-hosts.md#sessions-and-terminals);
  /// answered with `attach.command`.
  case attachCommand(session: SessionName)
  /// A worker template's secret names; answered with `secrets`. Values are never sent back.
  case secretsList(template: TemplateID)
  /// Add or replace a template secret in the app's vault; answered with `secrets`.
  case secretsSet(template: TemplateID, name: String, value: TemplateSecretValue)
  /// Delete one template secret, or all of them when `name` is nil; answered with `secrets`.
  case secretsDelete(template: TemplateID, name: String?)
  /// The Accounts sheet's Prepare (docs/accounts.md): build the account's
  /// directory before its login, paths as stored; answered with `account.prepared`.
  /// With `host`, on that remote host (docs/remote-hosts.md#accounts).
  case accountPrepare(account: LaunchAccount, host: String? = nil)
  /// Find last conversations on a remote host (docs/remote-hosts.md#conversations), or with no host on this Mac
  /// (docs/terminal-broker.md#conversation-size); answered with `conversations`. `homes`: account homes the scan reads
  /// besides `~/.claude*` and `~/.codex*`. `accounts`: the catalog's, so each conversation names the ones whose folder
  /// holds it. `since` (Unix ms): how far back to look instead of the scan's default week.
  case conversationsFind(host: String? = nil, agents: [ConversationAgent], homes: [ConversationHome] = [],
    accounts: [ConversationAccount] = [], since: Int64? = nil)
  /// The sessions lost to a restart (docs/terminal-broker.md#restart-recovery); answered with `recovery`.
  case recoveryList
  /// Human resumed or dismissed these lost sessions; answered with `recovery`, what is left.
  case recoveryDismiss(sessions: [SessionName])
  /// Clone the project folder `cwd` on host `host` from this Mac's origin, after Human confirmed it
  /// (docs/remote-hosts.md#launch); answered with `cloned`. Its progress is pushed as `clone.progress` with `tag`.
  case clone(host: String, cwd: String, tag: String)
  /// Stop the clone of this connection with `tag`: the host stops it and removes what it cloned. No answer; the
  /// clone's own answers its error.
  case cloneCancel(tag: String)

  public var type: String {
    switch self {
    case .hello: "hello"
    case .sessionsList: "sessions.list"
    case .sessionsSubscribe: "sessions.subscribe"
    case .sessionsUnsubscribe: "sessions.unsubscribe"
    case .launch: "launch"
    case .attach: "attach"
    case .input: "input"
    case .resize: "resize"
    case .detach: "detach"
    case .kill: "kill"
    case .killExact: "kill.exact"
    case .attachCommand: "attach.command"
    case .secretsList: "secrets.list"
    case .secretsSet: "secrets.set"
    case .secretsDelete: "secrets.delete"
    case .accountPrepare: "account.prepare"
    case .conversationsFind: "conversations.find"
    case .recoveryList: "recovery.list"
    case .recoveryDismiss: "recovery.dismiss"
    case .clone: "clone"
    case .cloneCancel: "clone.cancel"
    case .hostRetry: "host.retry"
    case .wake: "wake"
    }
  }
}

/// A request plus the optional `id` the client picked; the broker echoes it
/// on the reply (or error) so the client can match them.
public struct BrokerRequestFrame: Equatable, Sendable {
  public let id: String?
  public let request: BrokerRequest

  public init(id: String? = nil, _ request: BrokerRequest) {
    self.id = id
    self.request = request
  }

  /// One line, without its newline. Everything the broker receives goes
  /// through here.
  public static func decode(_ line: Data) throws(BrokerProtocolError) -> BrokerRequestFrame {
    guard line.count <= BrokerLimits.maxRequestBytes else {
      throw BrokerProtocolError(.tooLarge, "a message must be at most \(BrokerLimits.maxRequestBytes) bytes")
    }
    return try BrokerCoding.decode(BrokerRequestFrame.self, from: line)
  }

  /// JSON plus the newline, ready to write.
  public func line() throws(BrokerProtocolError) -> Data {
    try BrokerCoding.line(self, limit: BrokerLimits.maxRequestBytes)
  }
}

extension BrokerRequestFrame: Codable {
  private enum Key: String, CodingKey {
    case type, id, version, token, client, launches, session, cols, rows, stream, data
    case project, agent, title, cwd, command, environment
    case template, account, name, value, host, agents, homes, accounts, sessions, tag, since, createdAt, text, issuedAt, profile
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: Key.self)
    let type = try BrokerCoding.string(c, .type)
    let id = try BrokerCoding.requestID(c, .id)
    let request: BrokerRequest
    switch type {
    case "hello":
      let version = try BrokerCoding.int(c, .version)
      let token = try BrokerCoding.string(c, .token)
      guard token.utf8.count <= 256 else { throw BrokerProtocolError.invalid("token", "is too long") }
      let client = try BrokerCoding.optionalString(c, .client)
      if let client {
        guard client.count <= BrokerLimits.maxClientLabelCharacters, !BrokerText.hasControlCharacters(client) else {
          throw BrokerProtocolError.invalid("client", "must be at most \(BrokerLimits.maxClientLabelCharacters) characters, no control characters")
        }
      }
      request = .hello(version: version, token: token, client: client)
    case "sessions.list": request = .sessionsList
    case "sessions.subscribe": request = .sessionsSubscribe
    case "sessions.unsubscribe": request = .sessionsUnsubscribe
    case "launch":
      var items: UnkeyedDecodingContainer
      do { items = try c.nestedUnkeyedContainer(forKey: .launches) } catch {
        throw BrokerProtocolError.invalid("launches", "must be an array")
      }
      guard let count = items.count, (1...BrokerLimits.maxLaunches).contains(count) else {
        throw BrokerProtocolError.invalid("launches", "must hold 1–\(BrokerLimits.maxLaunches) launches")
      }
      var launches: [BrokerLaunch] = []
      while !items.isAtEnd {
        let field = "launches[\(launches.count)]"
        let item: KeyedDecodingContainer<Key>
        do { item = try items.nestedContainer(keyedBy: Key.self) } catch {
          throw BrokerProtocolError.invalid(field, "must be an object")
        }
        launches.append(try BrokerLaunch(
          project: BrokerCoding.string(item, .project, field: "\(field).project"),
          agent: BrokerCoding.optionalString(item, .agent, field: "\(field).agent"),
          title: BrokerCoding.string(item, .title, field: "\(field).title"),
          cwd: BrokerCoding.string(item, .cwd, field: "\(field).cwd"),
          command: BrokerCoding.string(item, .command, field: "\(field).command"),
          session: BrokerCoding.optionalSession(item, .session, field: "\(field).session"),
          environment: BrokerCoding.optionalEnvironment(item, .environment, field: "\(field).environment"),
          template: BrokerCoding.optionalTemplate(item, .template, field: "\(field).template"),
          account: BrokerCoding.optionalAccount(item, .account, field: "\(field).account"),
          host: BrokerCoding.optionalString(item, .host, field: "\(field).host"),
          profile: BrokerCoding.optionalProfile(item, .profile, field: "\(field).profile"),
          field: field))
      }
      request = .launch(launches)
    case "attach":
      request = .attach(session: try BrokerCoding.session(c, .session), size: try BrokerCoding.size(c, cols: .cols, rows: .rows))
    case "input":
      let data = try BrokerCoding.data(c, .data)
      guard !data.isEmpty, data.count <= BrokerLimits.maxInputBytes else {
        throw BrokerProtocolError.invalid("data", "must be 1–\(BrokerLimits.maxInputBytes) bytes")
      }
      request = .input(stream: try BrokerCoding.stream(c, .stream), data: data)
    case "resize":
      request = .resize(stream: try BrokerCoding.stream(c, .stream), size: try BrokerCoding.size(c, cols: .cols, rows: .rows))
    case "detach":
      request = .detach(stream: try BrokerCoding.stream(c, .stream))
    case "kill":
      // A kill that names a creation time or a host means one exact session: refused, never taken as a kill by name.
      guard !c.contains(.createdAt), !c.contains(.host) else {
        throw BrokerProtocolError.invalid("createdAt", "names one exact session: send kill.exact")
      }
      request = .kill(session: try BrokerCoding.session(c, .session))
    case "kill.exact":
      let session = try BrokerCoding.session(c, .session)
      let createdAt: Int64
      do { createdAt = try c.decode(Int64.self, forKey: .createdAt) } catch {
        throw BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")
      }
      guard createdAt >= 0 else { throw BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds") }
      let host = try BrokerCoding.optionalString(c, .host)
      if let host, !RemoteHost.isID(host) { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      request = .killExact(session: session, expect: BrokerSessionExpectation(host: host, createdAt: createdAt))
    case "attach.command":
      request = .attachCommand(session: try BrokerCoding.session(c, .session))
    case "secrets.list":
      request = .secretsList(template: try BrokerCoding.template(c, .template))
    case "secrets.set":
      let template = try BrokerCoding.template(c, .template)
      let name = try BrokerCoding.secretName(c, .name)
      guard let value = TemplateSecretValue(try BrokerCoding.string(c, .value)) else {
        throw BrokerProtocolError.invalid("value", TemplateSecrets.valueRule)
      }
      request = .secretsSet(template: template, name: name, value: value)
    case "secrets.delete":
      let template = try BrokerCoding.template(c, .template)
      request = .secretsDelete(template: template, name: try BrokerCoding.optionalSecretName(c, .name))
    case "account.prepare":
      guard let account = try BrokerCoding.optionalAccount(c, .account, field: "account") else {
        throw BrokerProtocolError.invalid("account", "is missing")
      }
      try account.validate()
      let host = try BrokerCoding.optionalString(c, .host, field: "host")
      if let host, !RemoteHost.isID(host) { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      request = .accountPrepare(account: account, host: host)
    case "conversations.find":
      let host = try BrokerCoding.optionalString(c, .host, field: "host")
      if let host, !RemoteHost.isID(host) { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      guard let agents = try? c.decode([ConversationAgent].self, forKey: .agents),
            agents.count <= BrokerLimits.maxConversationAgents, agents.allSatisfy(\.isValid) else {
        throw BrokerProtocolError.invalid("agents", "must be up to \(BrokerLimits.maxConversationAgents) agents of id, name and worktree")
      }
      let homes: [ConversationHome]
      if !c.contains(.homes) || ((try? c.decodeNil(forKey: .homes)) ?? false) {
        homes = []
      } else {
        guard let decoded = try? c.decode([ConversationHome].self, forKey: .homes),
              decoded.count <= BrokerLimits.maxConversationHomes, decoded.allSatisfy(\.isValid) else {
          throw BrokerProtocolError.invalid("homes", "must be up to \(BrokerLimits.maxConversationHomes) account homes of driver and path")
        }
        homes = decoded
      }
      guard let accounts = try? c.decodeIfPresent([ConversationAccount].self, forKey: .accounts) ?? [],
            accounts.count <= ConversationAccount.maxCount, accounts.allSatisfy(\.isValid) else {
        throw BrokerProtocolError.invalid("accounts", "must be up to \(ConversationAccount.maxCount) accounts of id, driver, homePath and shadowPath")
      }
      let since = try? c.decodeIfPresent(Int64.self, forKey: .since)
      guard (since ?? 0) >= 0, since != nil || !c.contains(.since) || (try? c.decodeNil(forKey: .since)) == true else {
        throw BrokerProtocolError.invalid("since", "must be a Unix time in milliseconds")
      }
      request = .conversationsFind(host: host, agents: agents, homes: homes, accounts: accounts, since: since)
    case "recovery.list":
      request = .recoveryList
    case "recovery.dismiss":
      guard let names = try? c.decode([String].self, forKey: .sessions), (1...BrokerLimits.maxRecoverySessions).contains(names.count) else {
        throw BrokerProtocolError.invalid("sessions", "must be 1–\(BrokerLimits.maxRecoverySessions) session names")
      }
      var sessions: [SessionName] = []
      for name in names {
        guard let session = SessionName(name) else { throw BrokerProtocolError.invalid("sessions", "must match \(SessionName.pattern)") }
        sessions.append(session)
      }
      request = .recoveryDismiss(sessions: sessions)
    case "clone":
      let host = try BrokerCoding.string(c, .host)
      guard RemoteHost.isID(host) else { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      let cwd = try BrokerCoding.string(c, .cwd)
      guard cwd.hasPrefix("/"), cwd.count > 1, cwd.utf8.count <= BrokerLimits.maxCwdBytes, !BrokerText.hasControlCharacters(cwd) else {
        throw BrokerProtocolError.invalid("cwd", "must be an absolute folder of at most \(BrokerLimits.maxCwdBytes) bytes")
      }
      request = .clone(host: host, cwd: cwd, tag: try BrokerCoding.tag(c, .tag))
    case "clone.cancel":
      request = .cloneCancel(tag: try BrokerCoding.tag(c, .tag))
    case "host.retry":
      let host = try BrokerCoding.string(c, .host)
      guard RemoteHost.isID(host) else { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      request = .hostRetry(host: host)
    case "wake":
      let session = try BrokerCoding.session(c, .session)
      let createdAt: Int64
      do { createdAt = try c.decode(Int64.self, forKey: .createdAt) } catch {
        throw BrokerProtocolError.invalid("createdAt", "must be a Unix time in milliseconds")
      }
      let issuedAt: Int64
      do { issuedAt = try c.decode(Int64.self, forKey: .issuedAt) } catch {
        throw BrokerProtocolError.invalid("issuedAt", "must be a Unix time in milliseconds")
      }
      request = .wake(session: session, try BrokerWake(
        expect: BrokerSessionExpectation(host: try BrokerCoding.optionalString(c, .host), createdAt: createdAt),
        project: try BrokerCoding.string(c, .project), agent: try BrokerCoding.string(c, .agent), text: try BrokerCoding.string(c, .text),
        token: try BrokerCoding.string(c, .token), issuedAt: issuedAt))
    default:
      throw BrokerProtocolError(.unknownType, "unknown message type \(BrokerText.quoted(type))")
    }
    self.init(id: id, request)
  }

  public func encode(to encoder: any Encoder) throws {
    var c = encoder.container(keyedBy: Key.self)
    try c.encode(request.type, forKey: .type)
    try c.encodeIfPresent(id, forKey: .id)
    switch request {
    case .hello(let version, let token, let client):
      try c.encode(version, forKey: .version)
      try c.encode(token, forKey: .token)
      try c.encodeIfPresent(client, forKey: .client)
    case .sessionsList, .sessionsSubscribe, .sessionsUnsubscribe:
      break
    case .launch(let launches):
      var items = c.nestedUnkeyedContainer(forKey: .launches)
      for launch in launches {
        var item = items.nestedContainer(keyedBy: Key.self)
        try item.encode(launch.project, forKey: .project)
        try item.encodeIfPresent(launch.agent, forKey: .agent)
        try item.encode(launch.title, forKey: .title)
        try item.encode(launch.cwd, forKey: .cwd)
        try item.encode(launch.command, forKey: .command)
        try item.encodeIfPresent(launch.session, forKey: .session)
        try item.encodeIfPresent(launch.environment?.dictionary, forKey: .environment)
        try item.encodeIfPresent(launch.template?.rawValue, forKey: .template)
        try item.encodeIfPresent(launch.account, forKey: .account)
        try item.encodeIfPresent(launch.host, forKey: .host)
        try item.encodeIfPresent(launch.profile?.rawValue, forKey: .profile)
      }
    case .attach(let session, let size):
      try c.encode(session, forKey: .session)
      try c.encode(size.columns, forKey: .cols)
      try c.encode(size.rows, forKey: .rows)
    case .input(let stream, let data):
      try c.encode(stream, forKey: .stream)
      try c.encode(data, forKey: .data)
    case .resize(let stream, let size):
      try c.encode(stream, forKey: .stream)
      try c.encode(size.columns, forKey: .cols)
      try c.encode(size.rows, forKey: .rows)
    case .detach(let stream):
      try c.encode(stream, forKey: .stream)
    case .kill(let session):
      try c.encode(session, forKey: .session)
    case .killExact(let session, let expect):
      try c.encode(session, forKey: .session)
      try c.encode(expect.createdAt, forKey: .createdAt)
      try c.encodeIfPresent(expect.host, forKey: .host)
    case .attachCommand(let session):
      try c.encode(session, forKey: .session)
    case .secretsList(let template):
      try c.encode(template.rawValue, forKey: .template)
    case .secretsSet(let template, let name, let value):
      try c.encode(template.rawValue, forKey: .template)
      try c.encode(name, forKey: .name)
      try c.encode(value.value, forKey: .value)
    case .secretsDelete(let template, let name):
      try c.encode(template.rawValue, forKey: .template)
      try c.encodeIfPresent(name, forKey: .name)
    case .accountPrepare(let account, let host):
      try c.encode(account, forKey: .account)
      try c.encodeIfPresent(host, forKey: .host)
    case .conversationsFind(let host, let agents, let homes, let accounts, let since):
      try c.encodeIfPresent(host, forKey: .host)
      try c.encode(agents, forKey: .agents)
      if !homes.isEmpty { try c.encode(homes, forKey: .homes) }
      if !accounts.isEmpty { try c.encode(accounts, forKey: .accounts) }
      try c.encodeIfPresent(since, forKey: .since)
    case .recoveryList:
      break
    case .recoveryDismiss(let sessions):
      try c.encode(sessions.map(\.rawValue), forKey: .sessions)
    case .clone(let host, let cwd, let tag):
      try c.encode(host, forKey: .host)
      try c.encode(cwd, forKey: .cwd)
      try c.encode(tag, forKey: .tag)
    case .cloneCancel(let tag):
      try c.encode(tag, forKey: .tag)
    case .hostRetry(let host):
      try c.encode(host, forKey: .host)
    case .wake(let session, let wake):
      try c.encode(session, forKey: .session)
      try c.encode(wake.expect.createdAt, forKey: .createdAt)
      try c.encodeIfPresent(wake.expect.host, forKey: .host)
      try c.encode(wake.project, forKey: .project)
      try c.encode(wake.agent, forKey: .agent)
      try c.encode(wake.text, forKey: .text)
      try c.encode(wake.token, forKey: .token)
      try c.encode(wake.issuedAt, forKey: .issuedAt)
    }
  }
}

/// The exact session a kill insists on: the host it runs on (nil for this Mac) and when tmux created it (Unix ms), as
/// the broker listed it. A session of the same name created since is another session.
public struct BrokerSessionExpectation: Equatable, Sendable {
  public let host: String?
  public let createdAt: Int64

  public init(host: String?, createdAt: Int64) {
    self.host = host
    self.createdAt = createdAt
  }

  /// Whether `session` is the expected one: its creation time as tmux listed it, not a launch's estimate.
  public func matches(_ session: BrokerSession) -> Bool {
    session.host == host && session.createdAt == createdAt && !session.isProvisional
  }
}

/// Needs you's Wake up (docs/needs-you.md#wake-up): the line to type into a stalled agent's own session, and whose
/// session that must be. The session is exactly the one the client saw listed (`expect`); its launch recorded `project`
/// and either `agent` (any case) or no agent (a session launched as a new agent, which the agent reported on join); and
/// its pane still runs. The line is printable ASCII only, so it can carry no control key, escape sequence or newline:
/// the broker adds the one Return itself. `token` names this one request (a repeat is refused), and `issuedAt` (Unix
/// ms, when the page sent it) bounds how late it may still type: past `maxAge` nothing is typed.
public struct BrokerWake: Equatable, Sendable {
  /// The longest line, in characters.
  nonisolated public static let maxText = 300
  /// How long after the page sent it a wake may still type its line: a request held up longer (a queue, a slow host)
  /// is refused rather than typed after Human stopped waiting for it.
  nonisolated public static let maxAge: TimeInterval = 10

  public let expect: BrokerSessionExpectation
  public let project: String
  public let agent: String
  public let text: String
  public let token: String
  public let issuedAt: Int64

  public init(expect: BrokerSessionExpectation, project: String, agent: String, text: String, token: String,
              issuedAt: Int64) throws(BrokerProtocolError) {
    guard expect.createdAt >= 0 else { throw .invalid("createdAt", "must be a Unix time in milliseconds") }
    if let host = expect.host, !RemoteHost.isID(host) { throw .invalid("host", "must be a host id (a lowercase UUID)") }
    guard BrokerLaunch.isProjectSlug(project) else {
      throw .invalid("project", "must be a project slug (lowercase letters, digits and dashes, at most 32)")
    }
    guard !agent.isEmpty, agent.count <= BrokerLimits.maxAgentCharacters, !BrokerText.hasControlCharacters(agent),
          !agent.trimmingCharacters(in: .whitespaces).isEmpty else {
      throw .invalid("agent", "must be 1–\(BrokerLimits.maxAgentCharacters) characters, no control characters")
    }
    guard (1...Self.maxText).contains(text.utf8.count), text.utf8.allSatisfy({ (0x20...0x7e).contains($0) }) else {
      throw .invalid("text", "must be 1–\(Self.maxText) printable ASCII characters")
    }
    guard (8...64).contains(token.utf8.count), token.utf8.allSatisfy({ BrokerText.isLowerAlnum($0) || $0 == UInt8(ascii: "-") }) else {
      throw .invalid("token", "must be 8–64 lowercase letters, digits and dashes")
    }
    guard issuedAt >= 0 else { throw .invalid("issuedAt", "must be a Unix time in milliseconds") }
    self.expect = expect
    self.project = project
    self.agent = agent
    self.text = text
    self.token = token
    self.issuedAt = issuedAt
  }

  /// Whether `session` is the one to type into: the expected one, running, and recorded for this agent.
  public func matches(_ session: BrokerSession) -> Bool {
    expect.matches(session) && session.alive && session.project == project
      && (session.agent == nil || session.agent?.lowercased() == agent.lowercased())
  }

  /// Whether it is too late (or, with a clock gone wrong, too early) to type at `now`.
  public func expired(at now: Date) -> Bool {
    let age = now.timeIntervalSince1970 - Double(issuedAt) / 1000
    return age > Self.maxAge || age < -Self.maxAge
  }
}

/// What a wake came to once it typed its line (WakeProcedure).
public enum WakeOutcome: String, Equatable, Sendable, Codable {
  /// The line is in the composer and Return was pressed.
  case sent
  /// The line was typed but Return was not pressed: the composer did not show exactly the line, or a prompt appeared.
  case notSent = "not-sent"
  /// The host stopped answering while the line or its Return went: Hivemind cannot tell what reached the terminal.
  case unknown
}

// MARK: - Broker → client

public enum BrokerEvent: Equatable, Sendable {
  /// The answer to a good `hello`. `tmuxPath` is nil when tmux is not
  /// installed: the client then offers "Install tmux: brew install tmux".
  case welcome(version: Int, tmuxPath: String?)
  /// Every hm-* session, sorted by name. Sent for `sessions.list`, on
  /// `sessions.subscribe` and whenever the list changes while subscribed.
  case sessions([BrokerSession])
  /// One entry per launch, in order: its session, or nil when it failed
  /// (the failure is in `errors`). `created` lists the sessions this launch
  /// started; the others were already running and are reused.
  case launched(names: [SessionName?], created: [SessionName], errors: [BrokerLaunchFailure])
  case attached(stream: BrokerStreamID, session: SessionName)
  /// Bytes the terminal printed, in order, 1–64 KiB each.
  case output(stream: BrokerStreamID, data: Data)
  /// The stream is over: detached, the session ended, or its tmux client
  /// exited. `status` is the attach process's exit status when there was one.
  case exit(stream: BrokerStreamID, status: Int?)
  case killed(session: SessionName)
  /// The answer to `attach.command`: `command` is shell text for a .command file, `exec tmux … attach-session` for
  /// this Mac's session, `exec ssh -tt … tmux … attach-session` for a host's.
  case attachCommand(session: SessionName, command: String)
  /// The template's secret names after a secrets.list, .set or .delete, sorted. Never a value.
  case secrets(template: TemplateID, names: [String])
  /// The answer to `account.prepare`: `ok` (no `error`) and `loggedIn` on the
  /// wire, `error` naming the fix when the account is not ready.
  case accountPrepared(AccountPreparation)
  /// The answer to `conversations.find`: each agent's last conversation on the host or on this Mac, by agent id.
  case conversations([String: BrokerConversation])
  /// The sessions lost to a restart, oldest first: the answer to `recovery.list` and `recovery.dismiss`, and pushed to
  /// subscribers whenever it changes (docs/terminal-broker.md#restart-recovery).
  case recovery([RecordedSession])
  /// The answer to `clone`: the folder is there now.
  case cloned(host: String, cwd: String)
  /// A line of a clone's progress (git's own, one update at a time), pushed with the `tag` of its `clone`.
  case cloneProgress(tag: String, text: String)
  /// The answer to `host.retry`: the host is being listed again or reconnected.
  case hostRetried(host: String)
  /// The answer to `wake` once its line was typed: whether its Return was pressed too.
  case woken(session: SessionName, outcome: WakeOutcome)
  /// `stream` is set when the error is about one stream.
  case error(code: BrokerErrorCode, message: String, stream: BrokerStreamID?)

  public var type: String {
    switch self {
    case .welcome: "welcome"
    case .sessions: "sessions"
    case .launched: "launched"
    case .attached: "attached"
    case .output: "output"
    case .exit: "exit"
    case .killed: "killed"
    case .attachCommand: "attach.command"
    case .secrets: "secrets"
    case .accountPrepared: "account.prepared"
    case .conversations: "conversations"
    case .recovery: "recovery"
    case .cloned: "cloned"
    case .cloneProgress: "clone.progress"
    case .hostRetried: "host.retried"
    case .woken: "woken"
    case .error: "error"
    }
  }

  public static func error(_ error: BrokerProtocolError, stream: BrokerStreamID? = nil) -> BrokerEvent {
    .error(code: error.code, message: error.message, stream: stream)
  }
}

public struct BrokerEventFrame: Equatable, Sendable {
  /// The `id` of the request this answers; nil for a pushed event.
  public let id: String?
  public let event: BrokerEvent

  public init(id: String? = nil, _ event: BrokerEvent) {
    self.id = id
    self.event = event
  }

  /// One line, without its newline. Everything a client receives goes through here.
  public static func decode(_ line: Data) throws(BrokerProtocolError) -> BrokerEventFrame {
    guard line.count <= BrokerLimits.maxEventBytes else {
      throw BrokerProtocolError(.tooLarge, "a message must be at most \(BrokerLimits.maxEventBytes) bytes")
    }
    return try BrokerCoding.decode(BrokerEventFrame.self, from: line)
  }

  public func line() throws(BrokerProtocolError) -> Data {
    try BrokerCoding.line(self, limit: BrokerLimits.maxEventBytes)
  }
}

extension BrokerEventFrame: Codable {
  private enum Key: String, CodingKey {
    case type, id, version, tmuxPath, items, names, created, errors, stream, session, data, status, code, message
    case template, ok, loggedIn, error, command, conversations, host, cwd, tag, text, outcome
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: Key.self)
    let type = try BrokerCoding.string(c, .type)
    let id = try BrokerCoding.requestID(c, .id)
    let event: BrokerEvent
    switch type {
    case "welcome":
      event = .welcome(version: try BrokerCoding.int(c, .version), tmuxPath: try BrokerCoding.optionalString(c, .tmuxPath))
    case "sessions":
      do { event = .sessions(try c.decode([BrokerSession].self, forKey: .items)) } catch {
        throw BrokerProtocolError.invalid("items", "must be a list of sessions")
      }
    case "launched":
      do {
        event = .launched(
          names: try c.decode([SessionName?].self, forKey: .names),
          created: try c.decode([SessionName].self, forKey: .created),
          errors: try c.decode([BrokerLaunchFailure].self, forKey: .errors))
      } catch {
        throw BrokerProtocolError.invalid("launched", "needs names, created and errors")
      }
    case "attached":
      event = .attached(stream: try BrokerCoding.stream(c, .stream), session: try BrokerCoding.session(c, .session))
    case "output":
      let data = try BrokerCoding.data(c, .data)
      guard !data.isEmpty, data.count <= BrokerLimits.maxOutputBytes else {
        throw BrokerProtocolError.invalid("data", "must be 1–\(BrokerLimits.maxOutputBytes) bytes")
      }
      event = .output(stream: try BrokerCoding.stream(c, .stream), data: data)
    case "exit":
      event = .exit(stream: try BrokerCoding.stream(c, .stream), status: try BrokerCoding.optionalInt(c, .status))
    case "killed":
      event = .killed(session: try BrokerCoding.session(c, .session))
    case "attach.command":
      let command = try BrokerCoding.string(c, .command)
      guard !command.isEmpty, command.utf8.count <= TerminalLaunch.maxCommandBytes, !command.contains("\0") else {
        throw BrokerProtocolError.invalid("command", "must be 1–\(TerminalLaunch.maxCommandBytes) bytes, no NUL")
      }
      event = .attachCommand(session: try BrokerCoding.session(c, .session), command: command)
    case "secrets":
      let template = try BrokerCoding.template(c, .template)
      guard let names = try? c.decode([String].self, forKey: .names), names.count <= TemplateSecrets.maxNames,
            names.allSatisfy(TemplateSecrets.isValidName) else {
        throw BrokerProtocolError.invalid("names", "must be up to \(TemplateSecrets.maxNames) secret names")
      }
      event = .secrets(template: template, names: names)
    case "account.prepared":
      let ok: Bool
      let loggedIn: Bool
      do {
        ok = try c.decode(Bool.self, forKey: .ok)
        loggedIn = try c.decode(Bool.self, forKey: .loggedIn)
      } catch {
        throw BrokerProtocolError.invalid("account.prepared", "needs ok and loggedIn booleans")
      }
      let error = try BrokerCoding.optionalString(c, .error).map { String($0.prefix(1000)) }
      guard ok == (error == nil) else { throw BrokerProtocolError.invalid("error", "is set exactly when ok is false") }
      event = .accountPrepared(AccountPreparation(loggedIn: loggedIn, error: error))
    case "conversations":
      guard let found = try? c.decode([String: BrokerConversation].self, forKey: .conversations),
            found.count <= BrokerLimits.maxConversationAgents, found.values.allSatisfy(\.isValid) else {
        throw BrokerProtocolError.invalid("conversations", "must map agent ids to conversations")
      }
      event = .conversations(found)
    case "recovery":
      guard let items = try? c.decode([RecordedSession].self, forKey: .items), items.count <= SessionRecord.maxRecoverable else {
        throw BrokerProtocolError.invalid("items", "must be a list of recorded sessions")
      }
      event = .recovery(items)
    case "cloned":
      event = .cloned(host: try BrokerCoding.string(c, .host), cwd: try BrokerCoding.string(c, .cwd))
    case "clone.progress":
      let text = try BrokerCoding.string(c, .text)
      event = .cloneProgress(tag: try BrokerCoding.tag(c, .tag), text: String(text.prefix(BrokerLimits.maxCloneProgressCharacters)))
    case "host.retried":
      let host = try BrokerCoding.string(c, .host)
      guard RemoteHost.isID(host) else { throw BrokerProtocolError.invalid("host", "must be a host id (a lowercase UUID)") }
      event = .hostRetried(host: host)
    case "woken":
      guard let outcome = try? c.decode(WakeOutcome.self, forKey: .outcome) else {
        throw BrokerProtocolError.invalid("outcome", "must be sent, not-sent or unknown")
      }
      event = .woken(session: try BrokerCoding.session(c, .session), outcome: outcome)
    case "error":
      let code: BrokerErrorCode
      do { code = try c.decode(BrokerErrorCode.self, forKey: .code) } catch {
        // A newer broker's code still reads as an error.
        code = .internal
      }
      let stream = try c.decodeIfPresent(BrokerStreamID.self, forKey: .stream)
      event = .error(code: code, message: String(try BrokerCoding.string(c, .message).prefix(1000)), stream: stream)
    default:
      throw BrokerProtocolError(.unknownType, "unknown message type \(BrokerText.quoted(type))")
    }
    self.init(id: id, event)
  }

  public func encode(to encoder: any Encoder) throws {
    var c = encoder.container(keyedBy: Key.self)
    try c.encode(event.type, forKey: .type)
    try c.encodeIfPresent(id, forKey: .id)
    switch event {
    case .welcome(let version, let tmuxPath):
      try c.encode(version, forKey: .version)
      // Always present, null when missing, so a client can tell "no tmux" from an old broker.
      try c.encode(tmuxPath, forKey: .tmuxPath)
    case .sessions(let items):
      try c.encode(items, forKey: .items)
    case .launched(let names, let created, let errors):
      try c.encode(names, forKey: .names)
      try c.encode(created, forKey: .created)
      try c.encode(errors, forKey: .errors)
    case .attached(let stream, let session):
      try c.encode(stream, forKey: .stream)
      try c.encode(session, forKey: .session)
    case .output(let stream, let data):
      try c.encode(stream, forKey: .stream)
      try c.encode(data, forKey: .data)
    case .exit(let stream, let status):
      try c.encode(stream, forKey: .stream)
      try c.encode(status, forKey: .status)
    case .killed(let session):
      try c.encode(session, forKey: .session)
    case .attachCommand(let session, let command):
      try c.encode(session, forKey: .session)
      try c.encode(command, forKey: .command)
    case .secrets(let template, let names):
      try c.encode(template.rawValue, forKey: .template)
      try c.encode(names, forKey: .names)
    case .accountPrepared(let preparation):
      try c.encode(preparation.ok, forKey: .ok)
      try c.encode(preparation.loggedIn, forKey: .loggedIn)
      try c.encodeIfPresent(preparation.error, forKey: .error)
    case .conversations(let found):
      try c.encode(found, forKey: .conversations)
    case .recovery(let items):
      try c.encode(items, forKey: .items)
    case .cloned(let host, let cwd):
      try c.encode(host, forKey: .host)
      try c.encode(cwd, forKey: .cwd)
    case .cloneProgress(let tag, let text):
      try c.encode(tag, forKey: .tag)
      try c.encode(text, forKey: .text)
    case .hostRetried(let host):
      try c.encode(host, forKey: .host)
    case .woken(let session, let outcome):
      try c.encode(session, forKey: .session)
      try c.encode(outcome, forKey: .outcome)
    case .error(let code, let message, let stream):
      try c.encode(code, forKey: .code)
      try c.encode(message, forKey: .message)
      try c.encodeIfPresent(stream, forKey: .stream)
    }
  }
}

// MARK: - Framing

/// Splits a byte stream into lines, refusing any line over `limit` before it
/// is all buffered. Blank lines are skipped. Transport-agnostic: feed it
/// whatever a socket read returned.
public struct BrokerLineReader: Sendable {
  public let limit: Int
  private var pending: [UInt8] = []

  public init(limit: Int) {
    self.limit = limit
  }

  /// The complete lines in `bytes` (plus what was pending), without their
  /// newlines. Throws too-large once a line cannot fit; the reader is then
  /// unusable and the connection should close.
  public mutating func append(_ bytes: some Sequence<UInt8>) throws(BrokerProtocolError) -> [Data] {
    var lines: [Data] = []
    for byte in bytes {
      if byte == UInt8(ascii: "\n") {
        if !pending.isEmpty { lines.append(Data(pending)) }
        pending.removeAll(keepingCapacity: true)
      } else {
        guard pending.count < limit else {
          pending.removeAll()
          throw BrokerProtocolError(.tooLarge, "a message must be at most \(limit) bytes")
        }
        pending.append(byte)
      }
    }
    return lines
  }

  /// Bytes of a line not yet ended.
  public var pendingCount: Int { pending.count }
}

// MARK: - Helpers

enum BrokerCoding {
  static func decode<T: Decodable>(_ type: T.Type, from line: Data) throws(BrokerProtocolError) -> T {
    do {
      return try JSONDecoder().decode(T.self, from: line)
    } catch let error as BrokerProtocolError {
      throw error
    } catch let DecodingError.keyNotFound(key, context) {
      throw .invalid(path(context.codingPath + [key]), "is missing")
    } catch let DecodingError.typeMismatch(_, context) where !context.codingPath.isEmpty {
      throw .invalid(path(context.codingPath), "has the wrong type")
    } catch let DecodingError.valueNotFound(_, context) {
      throw .invalid(path(context.codingPath), "must not be null")
    } catch let DecodingError.dataCorrupted(context) where !context.codingPath.isEmpty {
      throw .invalid(path(context.codingPath), context.debugDescription)
    } catch {
      throw BrokerProtocolError(.badMessage, "a message must be one JSON object")
    }
  }

  static func line<T: Encodable>(_ value: T, limit: Int) throws(BrokerProtocolError) -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    let data: Data
    do { data = try encoder.encode(value) } catch {
      throw BrokerProtocolError(.internal, "cannot encode: \(error.localizedDescription)")
    }
    guard data.count <= limit else { throw BrokerProtocolError(.tooLarge, "a message must be at most \(limit) bytes") }
    return data + Data([UInt8(ascii: "\n")])
  }

  static func path(_ keys: [any CodingKey]) -> String {
    keys.reduce("") { out, key in
      if let index = key.intValue { return out + "[\(index)]" }
      return out.isEmpty ? key.stringValue : out + "." + key.stringValue
    }
  }

  static func string<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String? = nil) throws(BrokerProtocolError) -> String {
    guard let value = try? c.decodeIfPresent(String.self, forKey: key) else {
      throw c.contains(key) ? .invalid(field ?? key.stringValue, "must be a string") : .invalid(field ?? key.stringValue, "is missing")
    }
    return value
  }

  /// Missing and null both read as nil; any other non-string is an error.
  static func optionalString<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String? = nil) throws(BrokerProtocolError) -> String? {
    do { return try c.decodeIfPresent(String.self, forKey: key) } catch {
      throw .invalid(field ?? key.stringValue, "must be a string or null")
    }
  }

  /// An integer, not a bool or a fraction.
  static func int<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> Int {
    guard c.contains(key) else { throw .invalid(key.stringValue, "is missing") }
    guard let value = try? optionalInt(c, key) else { throw .invalid(key.stringValue, "must be an integer") }
    return value
  }

  static func optionalInt<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> Int? {
    if (try? c.decodeNil(forKey: key)) ?? true { return nil }
    // JSONDecoder reads true as 1 for Int; refuse a bool explicitly.
    if (try? c.decode(Bool.self, forKey: key)) != nil { throw .invalid(key.stringValue, "must be an integer") }
    guard let value = try? c.decode(Int.self, forKey: key) else { throw .invalid(key.stringValue, "must be an integer") }
    return value
  }

  /// A clone's tag: what a request id may be, and required.
  static func tag<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> String {
    let tag = try string(c, key)
    guard (1...BrokerLimits.maxRequestIDCharacters).contains(tag.count), !BrokerText.hasControlCharacters(tag) else {
      throw .invalid(key.stringValue, "must be 1–\(BrokerLimits.maxRequestIDCharacters) characters, no control characters")
    }
    return tag
  }

  static func requestID<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> String? {
    guard let id = try optionalString(c, key) else { return nil }
    guard (1...BrokerLimits.maxRequestIDCharacters).contains(id.count), !BrokerText.hasControlCharacters(id) else {
      throw .invalid("id", "must be 1–\(BrokerLimits.maxRequestIDCharacters) characters, no control characters")
    }
    return id
  }

  static func session<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> SessionName {
    guard let name = SessionName(try string(c, key)) else {
      throw .invalid(key.stringValue, "must match \(SessionName.pattern)")
    }
    return name
  }

  /// Missing or null: nil. Anything else must be a session name.
  static func optionalSession<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String) throws(BrokerProtocolError) -> SessionName? {
    guard let value = try optionalString(c, key, field: field) else { return nil }
    guard let name = SessionName(value) else { throw .invalid(field, "must match \(SessionName.pattern)") }
    return name
  }

  /// Missing or null: nil. Anything else must be an object of strings that
  /// LaunchEnvironment takes; no error ever quotes a value.
  static func optionalEnvironment<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String) throws(BrokerProtocolError) -> LaunchEnvironment? {
    let values: [String: String]?
    do { values = try c.decodeIfPresent([String: String].self, forKey: key) } catch {
      throw .invalid(field, "must be an object of strings")
    }
    guard let values else { return nil }
    return try LaunchEnvironment(values, field: field)
  }

  /// Missing or null: nil. Anything else must be an object of the five
  /// fields the page sends, with `command` when the account names one;
  /// BrokerLaunch validates their values.
  static func optionalAccount<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String) throws(BrokerProtocolError) -> LaunchAccount? {
    do { return try c.decodeIfPresent(LaunchAccount.self, forKey: key) } catch {
      throw .invalid(field, "must be an object with id, driver (codex or claude), label, homePath and shadowPath, and command when it names one")
    }
  }

  static func template<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> TemplateID {
    guard let template = TemplateID(try string(c, key)) else { throw .invalid(key.stringValue, "must be a template id (a lowercase UUID)") }
    return template
  }

  /// Missing or null: nil. Anything else must be a template id.
  static func optionalProfile<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String) throws(BrokerProtocolError) -> LaunchPermissionProfile? {
    guard let value = try optionalString(c, key, field: field) else { return nil }
    guard let profile = LaunchPermissionProfile(rawValue: value) else {
      throw .invalid(field, "must be read-only, development, full or unmanaged")
    }
    return profile
  }

  static func optionalTemplate<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K, field: String) throws(BrokerProtocolError) -> TemplateID? {
    guard let value = try optionalString(c, key, field: field) else { return nil }
    guard let template = TemplateID(value) else { throw .invalid(field, "must be a template id (a lowercase UUID)") }
    return template
  }

  static func secretName<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> String {
    let name = try string(c, key)
    guard TemplateSecrets.isValidName(name) else { throw .invalid(key.stringValue, TemplateSecrets.nameRule) }
    return name
  }

  /// Missing or null: nil. Anything else must be a secret name.
  static func optionalSecretName<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> String? {
    guard let name = try optionalString(c, key) else { return nil }
    guard TemplateSecrets.isValidName(name) else { throw .invalid(key.stringValue, TemplateSecrets.nameRule) }
    return name
  }

  static func stream<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> BrokerStreamID {
    let value = try int(c, key)
    guard value >= 1, value <= Int(Int32.max) else { throw .invalid(key.stringValue, "must be a positive stream id") }
    return value
  }

  static func size<K: CodingKey>(_ c: KeyedDecodingContainer<K>, cols: K, rows: K) throws(BrokerProtocolError) -> TerminalSize {
    let columns = try int(c, cols)
    let lines = try int(c, rows)
    guard let size = TerminalSize(columns: columns, rows: lines) else {
      throw .invalid("cols/rows", "must be \(BrokerLimits.columns.lowerBound)–\(BrokerLimits.columns.upperBound) × \(BrokerLimits.rows.lowerBound)–\(BrokerLimits.rows.upperBound)")
    }
    return size
  }

  /// Standard base64 (JSONEncoder's own encoding for Data).
  static func data<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws(BrokerProtocolError) -> Data {
    let text = try string(c, key)
    guard let data = Data(base64Encoded: text) else { throw .invalid(key.stringValue, "must be base64") }
    return data
  }
}

enum BrokerText {
  static func isLowerAlnum(_ byte: UInt8) -> Bool {
    (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte)
  }

  static func hasControlCharacters(_ text: String) -> Bool {
    text.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) }
  }

  /// A peer's value in an error message: quoted, cut, one line.
  static func quoted(_ value: String) -> String {
    let cut = value.count > 40 ? String(value.prefix(40)) + "…" : value
    return "\"" + String(String.UnicodeScalarView(cut.unicodeScalars.map { hasControlCharacters(String($0)) ? "?" : $0 })) + "\""
  }
}
