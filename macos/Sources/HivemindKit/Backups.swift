import Foundation

// Daily backups (docs/storage-and-backup.md#automatic-backups). While its server runs, Hivemind Server.app runs
// `hivemind backup` with its bundled Node.js once a day: a consistent copy of hive.db taken with SQLite's backup API,
// plus the data folder's small config files, into `<data folder>-backups`, keeping the last 7. It prefers a quiet hive
// (no message for 10 minutes) and waits up to 6 hours for one; the copy is throttled either way. The result goes to
// the server log, and the menu shows when the last backup was made.

public enum BackupPolicy {
  /// A backup is due this long after the newest one.
  public static let interval: TimeInterval = 24 * 60 * 60
  /// How often the app looks whether one is due (a folder listing).
  public static let checkInterval: TimeInterval = 10 * 60
  /// The first look after the server is ready, out of the way of its start.
  public static let firstCheckDelay: TimeInterval = 2 * 60
  /// Quiet: no message for this many minutes (`hivemind backup --quiet`).
  public static let quietMinutes = 10
  /// After waiting this long for a quiet hive, the backup runs anyway.
  public static let maxWaitForQuiet: TimeInterval = 6 * 60 * 60
  /// After a failed run, the next one waits this long.
  public static let retryAfterFailure: TimeInterval = 60 * 60
  public static let keep = 7
  /// `hivemind backup`'s exit status when the hive was busy and nothing was copied (BUSY_EXIT in src/server/backup.ts).
  public static let busyExitStatus: Int32 = 75
}

/// Where backups go and which of them are complete (backupsFolder and listBackups in src/server/backup.ts).
public enum BackupFolder {
  public static let manifest = "backup.json"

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

  /// When the newest complete backup in `folder` was taken: a folder named by its time that holds `backup.json`.
  public static func latest(in folder: URL, fileManager: FileManager = .default) -> Date? {
    guard let names = try? fileManager.contentsOfDirectory(atPath: folder.path) else { return nil }
    return names.compactMap { name -> Date? in
      guard let date = date(fromName: name) else { return nil }
      var isFolder: ObjCBool = false
      let manifest = folder.appendingPathComponent(name, isDirectory: true).appendingPathComponent(Self.manifest)
      guard fileManager.fileExists(atPath: manifest.path, isDirectory: &isFolder), !isFolder.boolValue else { return nil }
      return date
    }.max()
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
  let files: [String]?
  let removed: [String]?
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
  public var isRunning: Bool { child != nil }

  private var child: (any SupervisedProcess)?
  /// Why the running backup is being cancelled, for the log.
  private var cancelling: String?
  private var stdout: [String] = []
  private var stderr: [String] = []
  private var timer: (any Cancellable)?
  private var started = false
  /// Since when a backup has been due without one being made: the wait for a quiet hive is measured from here.
  private var dueSince: Date?
  /// After a failure, no run before this.
  private var notBefore: Date?
  private var reportedWaiting = false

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
    refreshLastBackup()
    schedule(after: BackupPolicy.firstCheckDelay)
  }

  /// Quit: no more runs, and a running one is cancelled (it removes what it wrote).
  public func stop() {
    started = false
    timer?.cancel()
    timer = nil
    cancel(because: "the app quit")
  }

  /// The server became ready, stopped or restarted (maybe on another data folder). A backup runs only while it runs:
  /// one in progress is cancelled when it stops, and the next look comes a little after it is ready again.
  public func serverChanged() {
    guard started else { return }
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
    refreshLastBackup()
    if let notBefore, now < notBefore { return }
    if let lastBackup, now.timeIntervalSince(lastBackup) < BackupPolicy.interval {
      dueSince = nil
      return
    }
    let since = dueSince ?? now
    dueSince = since
    launch(server, waitForQuiet: now.timeIntervalSince(since) < BackupPolicy.maxWaitForQuiet)
  }

  /// The menu's lines: when the last backup was made (or that one runs now), and why the last run failed.
  public func menuLines(format: (Date) -> String) -> [String] {
    var lines = [isRunning ? "Backing up…" : "Last backup: \(lastBackup.map(format) ?? "none yet")"]
    if let lastFailure { lines.append("Backup failed: \(lastFailure)") }
    return lines
  }

  // MARK: Running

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

  private func finished(_ exit: ProcessExit) {
    child = nil
    defer { onChange?() }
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
    dueSince = nil
    notBefore = nil
    reportedWaiting = false
    lastFailure = nil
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
    if let files = output.files { parts.append("\(files.count) config file\(files.count == 1 ? "" : "s")") }
    if let ms = output.ms { parts.append(String(format: "%.1f s", Double(ms) / 1000)) }
    var line = "saved \(folder)" + (parts.isEmpty ? "" : " (\(parts.joined(separator: ", ")))")
    if let removed = output.removed, !removed.isEmpty { line += "; removed \(removed.count) older" }
    return line
  }
}
