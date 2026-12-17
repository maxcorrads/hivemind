import Foundation
import Testing
@testable import HivemindKit

/// The daily backup's schedule and bookkeeping, in a temporary home: the fake launcher never runs node, so each test
/// plays `hivemind backup`'s part (its output, its exit, the folder it leaves).
@MainActor
struct BackupServiceTests {
  let launcher = FakeLauncher()
  let scheduler = FakeScheduler()
  let home: URL
  let dataHome: URL
  let server = BundledServer(contents: URL(fileURLWithPath: "/Apps/Hivemind Server.app/Contents"))
  final class State {
    var running = true
    var log: [String] = []
    /// Another data folder chosen in the menu; nil: `dataHome`.
    var dataHome: URL?
  }
  let state = State()

  init() throws {
    home = try temporaryHome()
    dataHome = home.appendingPathComponent(".hivemind", isDirectory: true)
    try FileManager.default.createDirectory(at: dataHome, withIntermediateDirectories: true)
  }

  var backupsFolder: URL { home.appendingPathComponent(".hivemind-backups", isDirectory: true) }

  func service() -> BackupService {
    let state = self.state
    let dataHome = self.dataHome
    let server = self.server
    return BackupService(
      launcher: launcher, scheduler: scheduler, server: { server }, dataHome: { state.dataHome ?? dataHome },
      serverRunning: { state.running },
      baseEnvironment: ["PATH": "/usr/bin:/bin", "NODE_OPTIONS": "--require evil", "HIVEMIND_HOME": "/elsewhere"],
      home: home, log: { state.log.append($0) })
  }

  /// A complete backup taken at `date`, as `hivemind backup` leaves it: its manifest, and a database of the size it records.
  @discardableResult
  func makeBackup(at date: Date, manifest: String? = nil, database: Data? = Data(repeating: 1, count: 4096)) throws -> String {
    let name = BackupFolder.name(for: date)
    let folder = backupsFolder.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let text = manifest ?? #"{"format":1,"createdAt":"2026-01-01T00:00:00.000Z","finishedAt":"2026-01-01T00:00:01.000Z","#
      + #""hivemind":"0.11.0","schemaVersion":57,"database":{"file":"hive.db","bytes":4096},"dataFolder":"/x"}"#
    try Data(text.utf8).write(to: folder.appendingPathComponent("backup.json"))
    if let database { try database.write(to: folder.appendingPathComponent("hive.db")) }
    return name
  }

  /// `hivemind backup --json`'s line for a backup named `name`.
  func okLine(_ name: String, notRemoved: [String] = []) -> String {
    let kept = notRemoved.map { "\"\($0)\"" }.joined(separator: ",")
    return #"{"status":"ok","name":"\#(name)","folder":"\#(backupsFolder.path)/\#(name)","bytes":1048576,"ms":2500,"removed":["old"],"#
      + #""notRemoved":[\#(kept)]}"#
  }

  // MARK: Folder

  @Test func backupsGoNextToTheDataFolder() {
    #expect(BackupFolder.url(dataHome: URL(fileURLWithPath: "/Users/me/.hivemind", isDirectory: true)).path
      == "/Users/me/.hivemind-backups")
    #expect(BackupFolder.url(dataHome: URL(fileURLWithPath: "/Volumes/Data/hive/")).path == "/Volumes/Data/hive-backups")
  }

  @Test func namesAreUTCTimesWithoutColons() {
    let date = Date(timeIntervalSince1970: 1_800_000_000)
    #expect(BackupFolder.name(for: date) == "2027-01-15T08-00-00Z")
    #expect(BackupFolder.date(fromName: "2027-01-15T08-00-00Z") == date)
    for other in ["2027-01-15T08-00-00Z.123.partial", "2027-01-15T08:00:00Z", "notes", "2027-13-45T08-00-00Z"] {
      #expect(BackupFolder.date(fromName: other) == nil)
    }
  }

  @Test func theLatestBackupIsTheNewestCompleteOne() throws {
    let older = Date(timeIntervalSince1970: 1_800_000_000)
    let newer = older.addingTimeInterval(86_400)
    try makeBackup(at: older)
    let good = try makeBackup(at: newer)
    let fm = FileManager.default
    // Newer, but incomplete: no manifest, a run still writing, or not a backup at all.
    try fm.createDirectory(at: backupsFolder.appendingPathComponent(BackupFolder.name(for: newer.addingTimeInterval(60))),
                           withIntermediateDirectories: true)
    try fm.createDirectory(at: backupsFolder.appendingPathComponent(BackupFolder.name(for: newer.addingTimeInterval(120)) + ".42.partial"),
                           withIntermediateDirectories: true)
    try Data().write(to: backupsFolder.appendingPathComponent("notes.txt"))
    // Newer, but damaged: an empty or foreign manifest, no database, a database of another size or a link to one.
    try makeBackup(at: newer.addingTimeInterval(180), manifest: "")
    try makeBackup(at: newer.addingTimeInterval(240), manifest: "{}")
    try makeBackup(at: newer.addingTimeInterval(300), manifest: #"{"format":2,"createdAt":"x","schemaVersion":57,"database":{"file":"hive.db","bytes":4096}}"#)
    try makeBackup(at: newer.addingTimeInterval(360), database: nil)
    try makeBackup(at: newer.addingTimeInterval(420), database: Data(repeating: 1, count: 100))
    let linked = try makeBackup(at: newer.addingTimeInterval(480), database: nil)
    try fm.createSymbolicLink(at: backupsFolder.appendingPathComponent(linked).appendingPathComponent("hive.db"),
                              withDestinationURL: backupsFolder.appendingPathComponent(good).appendingPathComponent("hive.db"))
    #expect(BackupFolder.latest(in: backupsFolder) == newer)
    #expect(BackupFolder.latest(in: home.appendingPathComponent("missing")) == nil)
  }

  // MARK: Schedule

  @Test func theFirstBackupRunsSoonAfterLaunchWithoutWaitingForAQuietHive() throws {
    let backups = service()
    backups.start()
    #expect(launcher.specs.isEmpty)
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let spec = try #require(launcher.specs.first)
    #expect(spec.executable == server.node)
    #expect(spec.arguments == [server.cli.path, "backup", "--to", backupsFolder.path, "--keep", "7", "--json"])
    #expect(spec.environment["HIVEMIND_HOME"] == dataHome.path)
    #expect(spec.environment["NODE_OPTIONS"] == nil)
    #expect(spec.environment["PATH"] == "/usr/bin:/bin")
    #expect(spec.workingDirectory == dataHome)
    #expect(backups.isRunning)
    #expect(backups.menuLines(format: { _ in "" }) == ["Backing up…"])
  }

  @Test func nothingRunsWhileTheServerIsNotRunning() {
    state.running = false
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay + 3 * BackupPolicy.checkInterval)
    #expect(launcher.specs.isEmpty)
    state.running = true
    backups.serverChanged()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.count == 1)
  }

  @Test func aBackupYoungerThanADayIsEnough() throws {
    try makeBackup(at: scheduler.now().addingTimeInterval(-3600))
    let backups = service()
    backups.start()
    #expect(backups.lastBackup != nil)
    scheduler.advance(BackupPolicy.firstCheckDelay + 2 * BackupPolicy.checkInterval)
    #expect(launcher.specs.isEmpty)
    // A day after it, the next one is due.
    scheduler.advance(BackupPolicy.interval)
    #expect(launcher.specs.count == 1)
  }

  @Test func aSuccessIsRecordedAndLogged() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let name = try makeBackup(at: scheduler.now())
    let child = try #require(launcher.current)
    child.say(okLine(name), on: .stdout)
    child.crash(status: 0)
    #expect(!backups.isRunning)
    #expect(backups.lastBackup == BackupFolder.date(fromName: name))
    #expect(backups.lastFailure == nil)
    #expect(state.log == ["saved \(backupsFolder.path)/\(name) (1.0 MiB, 2.5 s); removed 1 older"])
    #expect(backups.menuLines(format: { _ in "Today at 03:12" }) == ["Last backup: Today at 03:12"])
    // Not again for a day.
    scheduler.advance(BackupPolicy.interval - 60)
    #expect(launcher.specs.count == 1)
  }

  @Test func aBusyHiveIsWaitedForAtMostSixHoursAfterTheBackupFellDue() throws {
    // The newest backup is a day old, less the first look's delay: the next one falls due at the first look.
    let due = scheduler.now().addingTimeInterval(BackupPolicy.firstCheckDelay)
    try makeBackup(at: due.addingTimeInterval(-BackupPolicy.interval))
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    var waits = 0
    while scheduler.now() < due.addingTimeInterval(BackupPolicy.maxWaitForQuiet) {
      let child = try #require(launcher.current)
      #expect(launcher.specs.last?.arguments.suffix(2) == ["--quiet", "10"])
      child.crash(status: BackupPolicy.busyExitStatus)
      waits += 1
      scheduler.advance(BackupPolicy.checkInterval)
    }
    #expect(waits > 30)
    #expect(backups.lastFailure == nil)
    #expect(state.log.count == 1)
    #expect(state.log.first?.hasPrefix("due; waiting for a quiet hive") == true)
    // Past the wait, the backup runs on a busy hive too.
    #expect(launcher.specs.last?.arguments.contains("--quiet") == false)
  }

  @Test func quittingTheAppDoesNotStartTheWaitOver() throws {
    // Due 5 hours ago, the hive busy: today's session waits, then the app quits.
    let due = scheduler.now().addingTimeInterval(-5 * 3600)
    try makeBackup(at: due.addingTimeInterval(-BackupPolicy.interval))
    let first = service()
    first.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.last?.arguments.suffix(2) == ["--quiet", "10"])
    launcher.current?.crash(status: BackupPolicy.busyExitStatus)
    first.stop()
    // The app opens again an hour later, on a hive as busy: past 6 hours since the backup fell due, it runs anyway.
    scheduler.advance(3600)
    let second = service()
    second.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.count == 2)
    #expect(launcher.specs.last?.arguments.contains("--quiet") == false)
  }

  @Test func aBackupDaysOldRunsAtOnceOnABusyHive() throws {
    try makeBackup(at: scheduler.now().addingTimeInterval(-3 * BackupPolicy.interval))
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.count == 1)
    #expect(launcher.specs.last?.arguments.contains("--quiet") == false)
  }

  @Test func aFailureIsShownAndRetriedAfterAnHour() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let child = try #require(launcher.current)
    child.say("No database at /tmp/x/hive.db", on: .stderr)
    child.say("", on: .stderr)
    child.say("Node.js v24.21.0", on: .stderr)
    child.crash(status: 1)
    #expect(backups.lastFailure == "No database at /tmp/x/hive.db")
    #expect(backups.menuLines(format: { _ in "" }) == ["Last backup: none yet", "Backup failed: No database at /tmp/x/hive.db"])
    #expect(state.log.last?.hasPrefix("failed: No database at /tmp/x/hive.db") == true)
    scheduler.advance(BackupPolicy.retryAfterFailure - 1)
    #expect(launcher.specs.count == 1)
    scheduler.advance(BackupPolicy.checkInterval)
    #expect(launcher.specs.count == 2)
    // The next success clears it.
    let name = try makeBackup(at: scheduler.now())
    launcher.current?.say(okLine(name), on: .stdout)
    launcher.current?.crash(status: 0)
    #expect(backups.lastFailure == nil)
  }

  /// `hivemind backup --json`'s failure: its JSON line on stdout, its error on stderr, exit 1.
  func failRun(_ problem: String, _ error: String) throws {
    let child = try #require(launcher.current)
    child.say(#"{"status":"failed","problem":"\#(problem)","error":"\#(error)"}"#, on: .stdout)
    child.say(error, on: .stderr)
    child.crash(status: 1)
  }

  // MARK: Failures (#533)

  @Test func aBackupsFolderInUseIsSaidWithWhatToDoUntilABackupSucceeds() throws {
    let backups = service()
    var changes = 0
    backups.onChange = { changes += 1 }
    backups.start()
    #expect(backups.report == BackupReport(problem: nil, lastBackupAt: nil), "nothing fails before a backup ran")
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let failedAt = scheduler.now()
    let refusal = "\(backupsFolder.path) holds other files and is not a Hivemind backups folder; choose a new or an empty folder"
    try failRun("folder-in-use", refusal)
    #expect(backups.failure?.kind == .folderInUse && backups.failure?.since == failedAt)
    #expect(backups.lastFailure?.hasPrefix("~/.hivemind-backups holds other files") == true, "the home folder is ~, before the cut")
    #expect(backups.isFailing && backups.canRetry)
    #expect(changes > 0, "the menu and Needs you follow")
    #expect(backups.menuLines(format: { _ in "" }) == ["Last backup: none yet", "Backup failed: ~/.hivemind-backups holds other files",
                                                       "Empty it (move its files elsewhere), then Try Backup Again"])
    // Needs you is told why, with the folder as the menu shows it, and since when.
    let problem = try #require(backups.report.problem)
    #expect(problem.kind == "folder-in-use" && problem.folder == "~/.hivemind-backups")
    #expect(problem.message.hasPrefix("~/.hivemind-backups holds other files"), "the home folder is ~")
    #expect(problem.since == BackupReport.unixMs(failedAt))

    // The next try, an hour later, is refused too: still the same problem, since the first failure.
    scheduler.advance(BackupPolicy.retryAfterFailure + BackupPolicy.checkInterval)
    #expect(launcher.specs.count == 2)
    try failRun("folder-in-use", refusal)
    #expect(backups.failure?.since == failedAt)

    // Human empties the folder and chooses Try Backup Again: a backup at once, on a busy hive too.
    backups.retryNow()
    #expect(launcher.specs.count == 3)
    #expect(launcher.specs.last?.arguments.contains("--quiet") == false)
    #expect(!backups.canRetry, "one at a time")
    backups.retryNow()
    #expect(launcher.specs.count == 3)
    let name = try makeBackup(at: scheduler.now())
    launcher.current?.say(okLine(name), on: .stdout)
    launcher.current?.crash(status: 0)
    #expect(backups.failure == nil && !backups.isFailing)
    #expect(backups.report == BackupReport(problem: nil, lastBackupAt: BackupFolder.date(fromName: name)))
    #expect(backups.menuLines(format: { _ in "today" }) == ["Last backup: today"])
  }

  @Test func aFolderThatCannotHoldBackupsAndAnyOtherFailureSayTheirReason() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    try failRun("folder", "\(backupsFolder.path) is a symbolic link; give the backups folder itself")
    #expect(backups.failure?.kind == .folder)
    #expect(backups.menuLines(format: { _ in "" }) == ["Last backup: none yet",
      "Backup failed: ~/.hivemind-backups is a symbolic link; give the backups folder itself",
      "Replace ~/.hivemind-backups with an empty folder, then Try Backup Again"])
    // Without a JSON line (a crash, an older command), any failure is a failure, with its stderr line as the reason.
    backups.retryNow()
    let child = try #require(launcher.current)
    child.say("ENOSPC: no space left on device, write", on: .stderr)
    child.crash(status: 1)
    #expect(backups.failure?.kind == .failed)
    #expect(backups.report.problem?.kind == "failed" && backups.report.problem?.message == "ENOSPC: no space left on device, write")
    #expect(backups.menuLines(format: { _ in "" }) == ["Last backup: none yet", "Backup failed: ENOSPC: no space left on device, write"])
  }

  @Test func tryBackupAgainRunsNothingWhileTheServerIsStoppedOrNothingFails() throws {
    let backups = service()
    backups.start()
    backups.retryNow()
    #expect(launcher.specs.isEmpty, "not before the first look decided one is due")
    scheduler.advance(BackupPolicy.firstCheckDelay)
    try failRun("folder-in-use", "refused")
    state.running = false
    backups.serverChanged()
    #expect(!backups.canRetry)
    backups.retryNow()
    #expect(launcher.specs.count == 1, "a backup runs only while the server does")
  }

  @Test func theReportIsBoundedOneLineTextWithBothKeysAlwaysSent() throws {
    let problem = BackupReport.Problem(kind: .failed, message: "first\nsecond\u{0}  third" + String(repeating: "😀", count: 300),
                                       folder: "~/.hivemind-backups", since: Date(timeIntervalSince1970: 1.5))
    #expect(problem.message.hasPrefix("first second third"))
    #expect(problem.message.utf16.count <= BackupReport.maxMessage && problem.message.hasSuffix("😀…"))
    #expect(problem.since == 1500)
    let failing = try JSONSerialization.jsonObject(with: JSONEncoder().encode(BackupReport(problem: problem, lastBackupAt: nil))) as! [String: Any]
    #expect(failing.keys.sorted() == ["lastBackupAt", "problem"] && failing["lastBackupAt"] is NSNull)
    #expect((failing["problem"] as? [String: Any])?.keys.sorted() == ["folder", "kind", "message", "since"])
    let fine = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
      BackupReport(problem: nil, lastBackupAt: Date(timeIntervalSince1970: 2)))) as! [String: Any]
    #expect(fine["problem"] is NSNull && fine["lastBackupAt"] as? Int == 2000, "a backup that works is said too")
  }

  @Test func anotherDataFolderStartsWithoutThePreviousOnesFailure() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    try #require(launcher.current).crash(status: 1)
    #expect(backups.lastFailure != nil)
    // Another data folder is chosen; the server restarts on it.
    let other = home.appendingPathComponent("Other Hive", isDirectory: true)
    try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
    state.dataHome = other
    #expect(backups.menuLines(format: { _ in "" }) == ["Last backup: none yet"], "not the previous folder's failure")
    #expect(backups.report.problem == nil && !backups.isFailing, "nor is it in Needs you")
    state.running = false
    backups.serverChanged()
    state.running = true
    backups.serverChanged()
    #expect(backups.lastFailure == nil)
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.count == 2, "its first backup runs at once, not an hour after the previous folder's failure")
    #expect(launcher.specs.last?.environment["HIVEMIND_HOME"] == other.path)
  }

  @Test func aBackupStopsWithTheServerAndRunsAgainOnceItIsBack() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let child = try #require(launcher.current)
    state.running = false
    backups.serverChanged()
    #expect(child.terminated == 1)
    #expect(!backups.isRunning)
    #expect(backups.lastFailure == nil)
    #expect(state.log == ["cancelled: the server stopped; it runs again later"])
    state.running = true
    backups.serverChanged()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(launcher.specs.count == 2)
  }

  @Test func quittingCancelsARunningBackup() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let child = try #require(launcher.current)
    var stopped = false
    backups.stop { stopped = true }
    #expect(child.terminated == 1)
    #expect(stopped)
    scheduler.advance(BackupPolicy.interval)
    #expect(launcher.specs.count == 1)
  }

  @Test func quittingWaitsForTheBackupToExit() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let child = try #require(launcher.current)
    child.exitsOnTerminate = false
    var stopped = 0
    backups.stop { stopped += 1 }
    #expect(child.terminated == 1)
    #expect(stopped == 0)
    // It exits a moment later, cancelled: quitting goes on, and nothing is killed.
    scheduler.advance(1)
    child.onExit(ProcessExit(reason: .exited, status: 1))
    #expect(stopped == 1)
    scheduler.advance(2 * BackupPolicy.stopTimeout)
    #expect(child.killed == 0)
    #expect(stopped == 1)
    #expect(state.log == ["cancelled: the app quit; it runs again later"])
  }

  @Test func aBackupThatDoesNotExitIsKilledAndQuittingIsBounded() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let child = try #require(launcher.current)
    child.exitsOnTerminate = false
    child.exitsOnKill = false
    var stopped = 0
    backups.stop { stopped += 1 }
    scheduler.advance(BackupPolicy.stopTimeout - 1)
    #expect(child.killed == 0)
    scheduler.advance(1)
    #expect(child.killed == 1)
    #expect(stopped == 0)
    // Not even the kill is reported: quitting goes on all the same.
    scheduler.advance(BackupPolicy.stopTimeout)
    #expect(stopped == 1)
  }

  @Test func oldBackupsThatCouldNotBeRemovedAreShownUntilALaterRunRemovesThem() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let name = try makeBackup(at: scheduler.now())
    launcher.current?.say(okLine(name, notRemoved: ["2026-01-01T03-00-00Z"]), on: .stdout)
    launcher.current?.crash(status: 0)
    #expect(backups.notRemoved == ["2026-01-01T03-00-00Z"])
    #expect(backups.menuLines(format: { _ in "today" }) == ["Last backup: today", "Could not remove 1 old backup; see Show Logs"])
    #expect(state.log.last?.contains("could not remove 2026-01-01T03-00-00Z (the next backup tries again)") == true)
    scheduler.advance(BackupPolicy.interval)
    let next = try makeBackup(at: scheduler.now())
    launcher.current?.say(okLine(next), on: .stdout)
    launcher.current?.crash(status: 0)
    #expect(backups.notRemoved.isEmpty)
    #expect(backups.menuLines(format: { _ in "today" }) == ["Last backup: today"])
  }

  @Test func aLaunchFailureCountsAsAFailedRun() {
    launcher.fail = true
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    #expect(backups.lastFailure == "could not start the backup: no such file")
    #expect(!backups.isRunning)
  }
}
