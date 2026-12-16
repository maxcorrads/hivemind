import Foundation

// Restart recovery (docs/terminal-broker.md#restart-recovery). The broker records which Hivemind sessions run, on this
// Mac and on each remote host, with the agent and the account each one started under, in a file that outlives the app
// and the Mac. When the broker first lists a host after it started, or after that host was unreachable, the sessions of
// the record that are gone there were lost to a restart of the app, the Mac or the host: they wait in `recoverable`
// until Human resumes or dismisses them from Hivemind.app. A session that ends while the broker watches (a kill, an
// agent's shell that exits) is only forgotten. Nothing here runs anything; the broker feeds it lists and launches.

/// One session the record keeps: what tmux recorded at launch, where it ran and, when this broker started it, its account
/// and permission profile.
public struct RecordedSession: Codable, Equatable, Sendable {
  public let name: SessionName
  /// The project slug and agent name tmux recorded at launch (labels, as in `sessions`); nil when it recorded none.
  public let project: String?
  public let agent: String?
  /// The remote host it ran on; nil on this Mac.
  public let host: String?
  /// The account it started under (docs/accounts.md): its id and driver; nil when it had none, or when the broker that
  /// recorded it did not start it.
  public var account: String?
  public var driver: LaunchAccount.Driver?
  /// The permission profile its launch said its command was built with (BrokerLaunch.profile), as its raw name, so a
  /// record a later app wrote still loads; nil when not known (a record from before profiles, a launch that did not say).
  public var profile: String?
  /// When tmux created it, Unix ms.
  public let createdAt: Int64
  /// When it was found gone after a restart, Unix ms; nil while it runs.
  public var lostAt: Int64?

  public init(name: SessionName, project: String?, agent: String?, host: String?, account: String? = nil,
              driver: LaunchAccount.Driver? = nil, profile: String? = nil, createdAt: Int64, lostAt: Int64? = nil) {
    self.name = name
    self.project = project
    self.agent = agent
    self.host = host
    self.account = account
    self.driver = driver
    self.profile = profile
    self.createdAt = createdAt
    self.lostAt = lostAt
  }

  init(_ session: BrokerSession) {
    self.init(name: session.name, project: session.project, agent: session.agent, host: session.host, createdAt: session.createdAt)
  }

  /// Whether `session` runs the same agent: the same project and agent name (compared without case, as the page maps
  /// a recorded session to its agent).
  func sameAgent(as session: BrokerSession) -> Bool {
    guard let agent, let project, let other = session.agent else { return false }
    return session.project == project && agent.lowercased() == other.lowercased()
  }
}

/// The record's state: the sessions running at their host's last list, and the ones lost to a restart.
public struct SessionRecord: Equatable, Sendable {
  /// The most sessions kept running (a hive runs far fewer; a runaway list is cut) and waiting to be resumed.
  public static let maxRunning = 512
  public static let maxRecoverable = 64

  /// By name, every session of the last list of its host (and each one this broker just started).
  public private(set) var running: [SessionName: RecordedSession]
  /// Lost to a restart and not yet resumed or dismissed, oldest first.
  public private(set) var recoverable: [RecordedSession]
  /// Hosts ("" for this Mac) listed since the broker started, or since they were last unreachable: a session gone
  /// from one of their lists ended while the broker watched.
  private var watched: Set<String> = []

  public init(running: [RecordedSession] = [], recoverable: [RecordedSession] = []) {
    self.running = Dictionary(running.suffix(Self.maxRunning).map { ($0.name, $0) }, uniquingKeysWith: { _, last in last })
    self.recoverable = Array(recoverable.suffix(Self.maxRecoverable))
  }

  private static func key(_ host: String?) -> String { host ?? "" }

  /// One host's sessions, just listed (`host` nil: this Mac). On the host's first list since the broker started or it
  /// came back, its recorded sessions that are gone become recoverable; on a later list they are forgotten. A
  /// recoverable session whose agent runs again (resumed by hand, say) is dropped. True when the record changed.
  public mutating func listed(_ sessions: [BrokerSession], host: String?, now: Int64) -> Bool {
    let key = Self.key(host)
    let names = Set(sessions.map(\.name))
    var changed = false
    // Oldest first, then by name, so a restart offers them in a stable order.
    let gone = running.values.filter { Self.key($0.host) == key && !names.contains($0.name) }
      .sorted { ($0.createdAt, $0.name.rawValue) < ($1.createdAt, $1.name.rawValue) }
    for session in gone {
      running[session.name] = nil
      changed = true
      if !watched.contains(key) {
        var lost = session
        lost.lostAt = now
        recoverable.removeAll { $0.name == lost.name }
        recoverable.append(lost)
      }
    }
    watched.insert(key)
    for session in sessions {
      if let known = running[session.name] {
        // A name reused on another host, or for another agent, is another session: its account is not this one's.
        guard known.host != session.host || known.project != session.project || known.agent != session.agent else { continue }
      }
      running[session.name] = RecordedSession(session)
      changed = true
    }
    let before = recoverable.count
    recoverable.removeAll { lost in sessions.contains { $0.name == lost.name || lost.sameAgent(as: $0) } }
    if recoverable.count != before { changed = true }
    return trim() || changed
  }

  /// The host could not be listed (offline, or its list failed): its next list is a first one again, so a session
  /// that is gone then was lost to its restart.
  public mutating func unreachable(host: String) {
    watched.remove(host)
  }

  /// Forgets the sessions of hosts that are no longer configured: nobody can resume them there.
  public mutating func forgetHosts(except configured: Set<String>) -> Bool {
    let before = (running.count, recoverable.count)
    running = running.filter { $0.value.host.map(configured.contains) ?? true }
    recoverable.removeAll { lost in lost.host.map { !configured.contains($0) } ?? false }
    return before != (running.count, recoverable.count)
  }

  /// Names a launch must not take while they are not confirmed: each session of the record on a host not listed since
  /// the broker started or since it was unreachable, which may still run there (a remote host that is not connected
  /// yet), and each lost session of a new agent (hm-<project>-new-<n>), which waits to be resumed or dismissed. By
  /// name; not running sessions, which the lists confirm.
  public var reservedNames: [SessionName: RecordedSession] {
    var out: [SessionName: RecordedSession] = [:]
    for session in running.values where !watched.contains(Self.key(session.host)) { out[session.name] = session }
    for session in recoverable where session.agent == nil && out[session.name] == nil { out[session.name] = session }
    return out
  }

  /// This broker started `name` for `launch`: recorded at once, with its account and permission profile, so a restart
  /// before the next list still finds it.
  public mutating func started(_ name: SessionName, launch: BrokerLaunch, createdAt: Int64) -> Bool {
    let entry = RecordedSession(name: name, project: launch.project, agent: launch.agent, host: launch.host,
                                account: launch.account?.id, driver: launch.account?.driver, profile: launch.profile?.rawValue,
                                createdAt: createdAt)
    guard running[name] != entry else { return false }
    running[name] = entry
    recoverable.removeAll { $0.name == name || ($0.project == launch.project && $0.agent != nil
      && $0.agent?.lowercased() == launch.agent?.lowercased()) }
    _ = trim()
    return true
  }

  /// `name` was killed through the broker: it ended on purpose.
  public mutating func ended(_ name: SessionName) -> Bool {
    running.removeValue(forKey: name) != nil
  }

  /// Human resumed or dismissed these: they are no longer offered.
  public mutating func dismiss(_ names: [SessionName]) -> Bool {
    let before = recoverable.count
    recoverable.removeAll { names.contains($0.name) }
    return recoverable.count != before
  }

  private mutating func trim() -> Bool {
    var changed = false
    if running.count > Self.maxRunning {
      for session in running.values.sorted(by: { $0.createdAt < $1.createdAt }).prefix(running.count - Self.maxRunning) {
        running[session.name] = nil
      }
      changed = true
    }
    if recoverable.count > Self.maxRecoverable {
      recoverable.removeFirst(recoverable.count - Self.maxRecoverable)
      changed = true
    }
    return changed
  }
}

/// The record's file, `sessions.json` in the app-support folder (0600 through a rename, as hosts.json): the running
/// sessions and the recoverable ones. A missing file is an empty record; one that cannot be read is set aside, logged,
/// and replaced by the next save, since losing it costs only the offer to resume.
public struct SessionRecordStore: Sendable {
  public let file: URL

  public init(file: URL) { self.file = file }
  public init(paths: HivemindPaths) { self.init(file: paths.sessionRecord) }

  private struct Contents: Codable {
    var version = 1
    let running: [RecordedSession]
    let recoverable: [RecordedSession]
  }

  public func load() throws(BrokerFiles.Failure) -> SessionRecord {
    guard FileManager.default.fileExists(atPath: file.path) else { return SessionRecord() }
    do {
      let contents = try JSONDecoder().decode(Contents.self, from: Data(contentsOf: file))
      return SessionRecord(running: contents.running, recoverable: contents.recoverable)
    } catch {
      throw .init("\(file.path) cannot be read; starting a new record")
    }
  }

  public func save(_ record: SessionRecord) throws(BrokerFiles.Failure) {
    try BrokerFiles.preparePrivateFolder(file.deletingLastPathComponent())
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let running = record.running.values.sorted { $0.name.rawValue < $1.name.rawValue }
    let data: Data
    do { data = try encoder.encode(Contents(running: running, recoverable: record.recoverable)) } catch {
      throw .init("Cannot encode the session record")
    }
    try BrokerFiles.writePrivately(data + Data("\n".utf8), to: file)
  }
}

extension HivemindPaths {
  /// The broker's session record (SessionRecordStore).
  public var sessionRecord: URL { appSupport.appendingPathComponent("sessions.json") }
}
