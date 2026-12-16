import Foundation

// Daily backups (docs/storage-and-backup.md#automatic-backups). While its server runs, Hivemind Server.app runs
// `hivemind backup` with its bundled Node.js once a day: a consistent copy of hive.db taken with SQLite's backup API,
// into `<data folder>-backups`, keeping the last 7. It prefers a quiet hive (no message for 10 minutes) and waits up to
// 6 hours past the due time for one; the copy is throttled either way. The result goes to the server log, and the menu
// shows when the last backup was made.

public enum BackupPolicy {
  /// A backup is due this long after the newest one; the first one at once.
  public static let interval: TimeInterval = 24 * 60 * 60
  /// How often the app looks whether one is due (a folder listing).
  public static let checkInterval: TimeInterval = 10 * 60
  /// The first look after the server is ready, out of the way of its start.
  public static let firstCheckDelay: TimeInterval = 2 * 60
  /// Quiet: no message for this many minutes (`hivemind backup --quiet`).
  public static let quietMinutes = 10
  /// This long after a backup fell due, it runs on a busy hive too. The time is the newest backup's plus `interval`,
  /// which the backups folder records: quitting and reopening the app does not start the wait over.
  public static let maxWaitForQuiet: TimeInterval = 6 * 60 * 60
  /// Quitting waits this long for a cancelled backup to exit, then kills it, and waits as long again for that.
  public static let stopTimeout: TimeInterval = 5
  /// After a failed run, the next one waits this long.
  public static let retryAfterFailure: TimeInterval = 60 * 60
  public static let keep = 7
  /// `hivemind backup`'s exit status when the hive was busy and nothing was copied (BUSY_EXIT in src/server/backup.ts).
  public static let busyExitStatus: Int32 = 75
}

/// Where backups go and which of them are complete (backupsFolder and readBackup in src/server/backup.ts).
public enum BackupFolder {
  public static let manifest = "backup.json"
  public static let database = "hive.db"
  static let maxManifestBytes = 64 * 1024

  /// `<data folder>-backups`, next to the data folder: `~/.hivemind` → `~/.hivemind-backups`.
  public static func url(dataHome: URL) -> URL {
    var path = dataHome.standardizedFileURL.path
    while path.count > 1, path.hasSuffix("/") { path.removeLast() }
    return URL(fileURLWithPath: path + "-backups", isDirectory: true)
  }

  /// A backup's folder name: its snapshot time in UTC, `2026-01-31T03-12-45Z`.
  public static func name(for date: Date) -> String { formatter().string(from: date) }

  /// The time a backup folder's name stands for, or nil for any other name (`.partial` folders included).
  public static func date(fromName name: String) -> Date? {
    guard name.count == 20, let date = formatter().date(from: name), Self.name(for: date) == name else { return nil }
    return date
  }

  /// When the newest complete backup in `folder` was taken: a folder named by its time that `isComplete`.
  public static func latest(in folder: URL, fileManager: FileManager = .default) -> Date? {
    guard let names = try? fileManager.contentsOfDirectory(atPath: folder.path) else { return nil }
    return names.compactMap { name -> Date? in
      guard let date = date(fromName: name), isComplete(folder.appendingPathComponent(name), fileManager: fileManager) else { return nil }
      return date
    }.max()
  }

  /// What `backup.json` has to say for a backup to count.
  private struct Manifest: Decodable {
    struct Database: Decodable {
      let file: String
      let bytes: Int
    }
    let format: Int
    let createdAt: String
    let schemaVersion: Int
    let database: Database
  }

  /// Whether `folder` holds a complete backup: a real folder with a valid `backup.json` (format 1, naming `hive.db` and
  /// its size) and a regular `hive.db` of exactly that size. The same test as readBackup in src/server/backup.ts.
  public static func isComplete(_ folder: URL, fileManager: FileManager = .default) -> Bool {
    // attributesOfItem does not follow a symlink: a link is neither a folder nor a regular file.
    func attributes(_ url: URL) -> (type: FileAttributeType?, size: Int?) {
      let found = try? fileManager.attributesOfItem(atPath: url.path)
      return (found?[.type] as? FileAttributeType, (found?[.size] as? NSNumber)?.intValue)
    }
    let manifestFile = folder.appendingPathComponent(manifest)
    let databaseFile = folder.appendingPathComponent(database)
    guard attributes(folder).type == .typeDirectory else { return false }
    let manifestAttributes = attributes(manifestFile)
    guard manifestAttributes.type == .typeRegular, let size = manifestAttributes.size, size <= maxManifestBytes,
          let data = try? Data(contentsOf: manifestFile),
          let decoded = try? JSONDecoder().decode(Manifest.self, from: data),
          decoded.format == 1, decoded.database.file == database, decoded.database.bytes > 0 else { return false }
    let databaseAttributes = attributes(databaseFile)
    return databaseAttributes.type == .typeRegular && databaseAttributes.size == decoded.database.bytes
  }

  private static func formatter() -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyy-MM-dd'T'HH-mm-ss'Z'"
    return formatter
  }
}

/// What `hivemind backup --json` prints: one line.
struct BackupRunOutput: Decodable {
  let status: String
  let name: String?
  let folder: String?
  let bytes: Int?
  let ms: Int?
  let removed: [String]?
  /// Older backups the run could not remove; the next run tries again.
  let notRemoved: [String]?
}

/// Runs the daily backup of the server's data folder, one at a time, only while the server runs.
@MainActor
public final class BackupService {
  private let launcher: any ProcessLaunching
  private let scheduler: any Scheduling
  private let server: @MainActor () -> BundledServer?
  private let dataHome: @MainActor () -> URL
  private let serverRunning: @MainActor () -> Bool
  private let baseEnvironment: [String: String]
  private let home: URL
  private let log: @MainActor (String) -> Void
  public var onChange: (@MainActor () -> Void)?

  /// When the newest complete backup of the current data folder was taken; nil when there is none.
  public private(set) var lastBackup: Date?
  /// Why the last run failed; cleared by the next backup that succeeds.
  public private(set) var lastFailure: String?
  /// Older backups the last backup could not remove (retention); the next one tries again.
  public private(set) var notRemoved: [String] = []
  public var isRunning: Bool { child != nil }

  private var child: (any SupervisedProcess)?
  /// Why the running backup is being cancelled, for the log.
  private var cancelling: String?
  private var stdout: [String] = []
  private var stderr: [String] = []
  private var timer: (any Cancellable)?
  private var started = false
  /// After a failure, no run before this.
  private var notBefore: Date?
  private var reportedWaiting = false
  /// The backups folder the failure, its retry time and the backups not removed belong to: another data folder's are
  /// forgotten (followDataFolder).
  private var stateFolder: String?
  /// Quit is waiting for the running backup to exit; `pendingKill` bounds the wait.
  private var stopWaiters: [@MainActor () -> Void] = []
  private var pendingKill: (any Cancellable)?

  public init(
    launcher: any ProcessLaunching, scheduler: any Scheduling, server: @escaping @MainActor () -> BundledServer?,
    dataHome: @escaping @MainActor () -> URL, serverRunning: @escaping @MainActor () -> Bool,
    baseEnvironment: [String: String], home: URL, log: @escaping @MainActor (String) -> Void
  ) {
    self.launcher = launcher
    self.scheduler = scheduler
    self.server = server
    self.dataHome = dataHome
    self.serverRunning = serverRunning
    self.baseEnvironment = baseEnvironment
    self.home = home
    self.log = log
  }

  /// The backups folder of the current data folder.
  public var folder: URL { BackupFolder.url(dataHome: dataHome()) }

  /// App launch: reads when the last backup was made, then looks every BackupPolicy.checkInterval.
  public func start() {
    started = true
    followDataFolder()
    refreshLastBackup()
    schedule(after: BackupPolicy.firstCheckDelay)
  }

  /// Quit: no more runs, and a running one is cancelled (it removes what it wrote). `completion` runs once no backup
  /// runs: at once, or when the cancelled one has exited. One still running after BackupPolicy.stopTimeout is killed,
  /// and `completion` runs at the latest as long again after that.
  public func stop(completion: @escaping @MainActor () -> Void = {}) {
    started = false
    timer?.cancel()
    timer = nil
    guard child != nil else {
      completion()
      return
    }
    stopWaiters.append(completion)
    // Armed before terminate(): a child may exit inside it.
    if pendingKill == nil {
      pendingKill = scheduler.schedule(after: BackupPolicy.stopTimeout) { [weak self] in
        guard let self, let child = self.child else { return }
        self.log("still running \(Int(BackupPolicy.stopTimeout)) s after it was cancelled; killed")
        self.pendingKill = self.scheduler.schedule(after: BackupPolicy.stopTimeout) { [weak self] in self?.releaseStopWaiters() }
        child.kill()
      }
    }
    cancel(because: "the app quit")
  }

  /// The server became ready, stopped or restarted (maybe on another data folder). A backup runs only while it runs:
  /// one in progress is cancelled when it stops, and the next look comes a little after it is ready again.
  public func serverChanged() {
    guard started else { return }
    followDataFolder()
    refreshLastBackup()
    if serverRunning() {
      if child == nil { schedule(after: BackupPolicy.firstCheckDelay) }
    } else {
      cancel(because: "the server stopped")
    }
  }

  /// One look: runs a backup when one is due. Exposed for tests; the timer calls it.
  public func check() {
    schedule(after: BackupPolicy.checkInterval)
    guard child == nil, serverRunning(), let server = server() else { return }
    let now = scheduler.now()
    followDataFolder()
    refreshLastBackup()
    if let notBefore, now < notBefore { return }
    // The first backup runs at once, on a busy hive too: there is none to fall back on.
    guard let lastBackup else { return launch(server, waitForQuiet: false) }
    let due = lastBackup.addingTimeInterval(BackupPolicy.interval)
    guard now >= due else {
      reportedWaiting = false
      return
    }
    launch(server, waitForQuiet: now < due.addingTimeInterval(BackupPolicy.maxWaitForQuiet))
  }

  /// The menu's lines: when the last backup was made (or that one runs now), why the last run failed, and older
  /// backups it could not remove.
  public func menuLines(format: (Date) -> String) -> [String] {
    var lines = [isRunning ? "Backing up…" : "Last backup: \(lastBackup.map(format) ?? "none yet")"]
    // Until the server restarts on a data folder chosen meanwhile, the previous folder's failure is not this one's.
    let current = stateFolder == nil || stateFolder == folder.path
    if current, let lastFailure { lines.append("Backup failed: \(lastFailure)") }
    if current, !notRemoved.isEmpty {
      lines.append("Could not remove \(notRemoved.count) old backup\(notRemoved.count == 1 ? "" : "s"); see Show Logs")
    }
    return lines
  }

  // MARK: Running

  /// The data folder changed (the server restarts on it): the previous folder's failure, its retry time, the backups it
  /// could not remove and its wait for a quiet hive are that folder's, so its first backup is not held back by them.
  private func followDataFolder() {
    let current = folder.path
    guard current != stateFolder else { return }
    if stateFolder != nil {
      notBefore = nil
      lastFailure = nil
      notRemoved = []
      reportedWaiting = false
      onChange?()
    }
    stateFolder = current
  }

  private func schedule(after delay: TimeInterval) {
    timer?.cancel()
    timer = scheduler.schedule(after: delay) { [weak self] in self?.check() }
  }

  private func refreshLastBackup() {
    let latest = BackupFolder.latest(in: folder)
    guard latest != lastBackup else { return }
    lastBackup = latest
    onChange?()
  }

  private func launch(_ server: BundledServer, waitForQuiet: Bool) {
    let dataHome = dataHome()
    var arguments = [server.cli.path, "backup", "--to", BackupFolder.url(dataHome: dataHome).path,
                     "--keep", String(BackupPolicy.keep), "--json"]
    if waitForQuiet { arguments += ["--quiet", String(BackupPolicy.quietMinutes)] }
    // The same environment rules as the server's own start (no NODE_OPTIONS, no other HIVEMIND_HOME).
    var environment = baseEnvironment.filter { !ServerLaunchSettings.dropped.contains($0.key) }
    environment["HIVEMIND_HOME"] = dataHome.path
    environment["HOME"] = environment["HOME"] ?? home.path
    let spec = LaunchSpec(executable: server.node, arguments: arguments, environment: environment, workingDirectory: dataHome)
    stdout = []
    stderr = []
    do {
      child = try launcher.launch(spec, onOutput: { [weak self] channel, line in self?.collect(channel, line) },
                                  onExit: { [weak self] exit in self?.finished(exit) })
    } catch {
      fail("could not start the backup: \(error.localizedDescription)")
    }
    onChange?()
  }

  private func collect(_ channel: OutputChannel, _ line: String) {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return }
    if channel == .stdout { stdout = Array((stdout + [trimmed]).suffix(8)) } else { stderr = Array((stderr + [trimmed]).suffix(8)) }
  }

  private func cancel(because reason: String) {
    guard let child, cancelling == nil else { return }
    cancelling = reason
    child.terminate()
  }

  private func releaseStopWaiters() {
    pendingKill?.cancel()
    pendingKill = nil
    let waiters = stopWaiters
    stopWaiters = []
    for waiter in waiters { waiter() }
  }

  private func finished(_ exit: ProcessExit) {
    child = nil
    defer {
      onChange?()
      releaseStopWaiters()
    }
    if let reason = cancelling {
      cancelling = nil
      log("cancelled: \(reason); it runs again later")
      return
    }
    if exit.reason == .exited, exit.status == BackupPolicy.busyExitStatus {
      if !reportedWaiting {
        reportedWaiting = true
        log("due; waiting for a quiet hive (no message for \(BackupPolicy.quietMinutes) minutes), "
          + "at most \(Int(BackupPolicy.maxWaitForQuiet / 3600)) hours")
      }
      return
    }
    guard exit.reason == .exited, exit.status == 0 else {
      // The command prints its error as one line; a crash's stack frames and Node's version footer are not the reason.
      let reason = stderr.last(where: ServerOutput.isError).map { String($0.prefix(200)) }
      fail(reason ?? "hivemind backup \(exit)")
      return
    }
    let output = stdout.last.flatMap { try? JSONDecoder().decode(BackupRunOutput.self, from: Data($0.utf8)) }
    notBefore = nil
    reportedWaiting = false
    lastFailure = nil
    notRemoved = output?.notRemoved ?? []
    lastBackup = output?.name.flatMap(BackupFolder.date(fromName:)) ?? BackupFolder.latest(in: folder) ?? scheduler.now()
    log(Self.summary(output))
  }

  private func fail(_ message: String) {
    lastFailure = message
    notBefore = scheduler.now().addingTimeInterval(BackupPolicy.retryAfterFailure)
    log("failed: \(message); next try in \(Int(BackupPolicy.retryAfterFailure / 60)) minutes")
  }

  static func summary(_ output: BackupRunOutput?) -> String {
    guard let output, let folder = output.folder else { return "saved" }
    var parts: [String] = []
    if let bytes = output.bytes { parts.append(String(format: "%.1f MiB", Double(bytes) / 1_048_576)) }
    if let ms = output.ms { parts.append(String(format: "%.1f s", Double(ms) / 1000)) }
    var line = "saved \(folder)" + (parts.isEmpty ? "" : " (\(parts.joined(separator: ", ")))")
    if let removed = output.removed, !removed.isEmpty { line += "; removed \(removed.count) older" }
    if let kept = output.notRemoved, !kept.isEmpty {
      line += "; could not remove \(kept.joined(separator: ", ")) (the next backup tries again)"
    }
    return line
  }
}
