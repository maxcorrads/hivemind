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
      launcher: launcher, scheduler: scheduler, server: { server }, dataHome: { dataHome },
      serverRunning: { state.running },
      baseEnvironment: ["PATH": "/usr/bin:/bin", "NODE_OPTIONS": "--require evil", "HIVEMIND_HOME": "/elsewhere"],
      home: home, log: { state.log.append($0) })
  }

  /// A complete backup taken at `date`, as `hivemind backup` leaves it.
  @discardableResult
  func makeBackup(at date: Date) throws -> String {
    let name = BackupFolder.name(for: date)
    let folder = backupsFolder.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: folder.appendingPathComponent("backup.json"))
    return name
  }

  /// `hivemind backup --json`'s line for a backup named `name`.
  func okLine(_ name: String) -> String {
    #"{"status":"ok","name":"\#(name)","folder":"\#(backupsFolder.path)/\#(name)","bytes":1048576,"ms":2500,"files":["ui.json"],"removed":["old"]}"#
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
    try makeBackup(at: newer)
    let fm = FileManager.default
    // Newer, but incomplete: no manifest, a run still writing, or not a backup at all.
    try fm.createDirectory(at: backupsFolder.appendingPathComponent(BackupFolder.name(for: newer.addingTimeInterval(60))),
                           withIntermediateDirectories: true)
    try fm.createDirectory(at: backupsFolder.appendingPathComponent(BackupFolder.name(for: newer.addingTimeInterval(120)) + ".42.partial"),
                           withIntermediateDirectories: true)
    try Data().write(to: backupsFolder.appendingPathComponent("notes.txt"))
    #expect(BackupFolder.latest(in: backupsFolder) == newer)
    #expect(BackupFolder.latest(in: home.appendingPathComponent("missing")) == nil)
  }

  // MARK: Schedule

  @Test func theFirstBackupRunsSoonAfterLaunchWaitingForAQuietHive() throws {
    let backups = service()
    backups.start()
    #expect(launcher.specs.isEmpty)
    scheduler.advance(BackupPolicy.firstCheckDelay)
    let spec = try #require(launcher.specs.first)
    #expect(spec.executable == server.node)
    #expect(spec.arguments == [server.cli.path, "backup", "--to", backupsFolder.path, "--keep", "7", "--json", "--quiet", "10"])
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
    #expect(state.log == ["saved \(backupsFolder.path)/\(name) (1.0 MiB, 1 config file, 2.5 s); removed 1 older"])
    #expect(backups.menuLines(format: { _ in "Today at 03:12" }) == ["Last backup: Today at 03:12"])
    // Not again for a day.
    scheduler.advance(BackupPolicy.interval - 60)
    #expect(launcher.specs.count == 1)
  }

  @Test func aBusyHiveIsWaitedForAtMostSixHours() throws {
    let backups = service()
    backups.start()
    scheduler.advance(BackupPolicy.firstCheckDelay)
    var waits = 0
    while scheduler.now().timeIntervalSince(Date(timeIntervalSince1970: 1_000_000)) < BackupPolicy.maxWaitForQuiet {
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
    backups.stop()
    #expect(child.terminated == 1)
    scheduler.advance(BackupPolicy.interval)
    #expect(launcher.specs.count == 1)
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
