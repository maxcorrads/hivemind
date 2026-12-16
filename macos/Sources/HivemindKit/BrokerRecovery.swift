import Foundation

// Restart recovery in the broker (docs/terminal-broker.md#restart-recovery): every list of a host, every launch that
// creates a session and every kill goes to the SessionRecord, which is saved when it changed. The sessions it finds
// lost to a restart are answered to `recovery.list` and pushed to subscribers whenever they change; Hivemind.app offers
// them to Human. Without `deps.sessionRecord` none of this runs.

extension TerminalBroker {
  /// Reads the record at start. A file that cannot be read is logged and replaced by the next save: losing it costs
  /// only the offer to resume.
  func loadRecord() {
    guard record == nil, let store = deps.sessionRecord else { return }
    do { record = try store.load() } catch {
      deps.log("[broker] \(error.message)")
      record = SessionRecord()
    }
    if let record, !record.recoverable.isEmpty {
      deps.log("[broker] \(record.recoverable.count) session(s) lost to a restart wait to be resumed")
    }
  }

  /// Applies `change`; when it changed the record, saves it and, when the lost sessions changed, pushes them to every
  /// subscriber.
  func updateRecord(_ change: (inout SessionRecord) -> Bool) {
    guard var current = record else { return }
    let before = current.recoverable
    let changed = change(&current)
    record = current
    guard changed else { return }
    if let store = deps.sessionRecord {
      do { try store.save(current) } catch { deps.log("[broker] cannot save the session record: \(error.message)") }
    }
    guard current.recoverable != before else { return }
    deps.log("[broker] \(current.recoverable.count) session(s) lost to a restart")
    for connection in connections where connection.isSubscribed { connection.push(recovery: current.recoverable) }
  }

  /// One host's sessions, just listed (nil: this Mac, listed only once its tmux is known).
  func recordListed(_ sessions: [BrokerSession], host: String?) {
    let now = Int64(deps.scheduler.now().timeIntervalSince1970 * 1000)
    updateRecord { $0.listed(sessions, host: host, now: now) }
  }

  /// A host that could not be listed: its next list counts as a first one.
  func recordUnreachable(_ host: String) {
    updateRecord { record in
      record.unreachable(host: host)
      return false
    }
  }

  /// The hosts of hosts.json now: the record forgets the sessions of the others.
  func recordConfiguredHosts(_ hosts: [BrokerRemoteHost]) {
    let ids = Set(hosts.map(\.id))
    updateRecord { $0.forgetHosts(except: ids) }
  }

  /// This broker created `name` for `launch`.
  func recordStarted(_ name: SessionName, launch: BrokerLaunch) {
    let now = Int64(deps.scheduler.now().timeIntervalSince1970 * 1000)
    updateRecord { $0.started(name, launch: launch, createdAt: now) }
  }

  /// `name` was killed through the broker.
  func recordEnded(_ name: SessionName) {
    updateRecord { $0.ended(name) }
  }

  /// Why a launch cannot take `held`'s name now (SessionRecord.reservedNames).
  func reservedReason(_ held: RecordedSession) -> String {
    if held.lostAt != nil {
      return "`\(held.name)` waits to be resumed after a restart; resume or dismiss it in Hivemind.app first"
    }
    let label = held.host.flatMap { id in deps.remoteHosts?.brokerHosts.first { $0.id == id }?.label } ?? "its host"
    return "`\(held.name)` ran on \(label), which Hivemind Server has not listed since it started, so it may still run there. Launch again once \(label) is connected"
  }

  /// Human resumed or dismissed these lost sessions.
  func dismissRecovered(_ names: [SessionName]) {
    updateRecord { $0.dismiss(names) }
  }
}
