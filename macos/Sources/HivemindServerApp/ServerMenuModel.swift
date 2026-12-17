import AppKit
import HivemindKit

/// The menu's view model: publishes the controller's changes to SwiftUI and
/// runs the menu actions that need AppKit (dialogs, Finder, other apps).
@MainActor
final class ServerMenuModel: ObservableObject {
  let controller: ServerAppController
  /// The terminal broker: tmux sessions and the PTYs attached to them. It
  /// runs for the life of the app, whether or not the server does.
  let terminals: TerminalBrokerService
  lazy var launcher = LauncherService(
    server: { [weak self] in self?.launcherServer },
    broker: InProcessLauncherBroker(current: { [weak self] in self?.terminals.inProcessBroker }),
    journal: FileLauncherJournal(folder: controller.paths.appSupport.appendingPathComponent("launcher-journal")))
  /// Every account's quota windows, read at start and every 5 minutes for the policy and the Accounts sheet
  /// (docs/accounts.md, "Usage probe").
  lazy var usage = UsageProbeService(
    server: { [weak self] in self?.launcherServer },
    codex: CodexAppServerProbe(),
    tap: ClaudeStatusTap(folder: controller.paths.accounts),
    // A Claude session on a host taps there (docs/remote-hosts.md#usage); with no host this reads nothing.
    remoteTaps: HostTaps(hosts: hosts))
  /// Remote hosts (docs/remote-hosts.md): hosts.json, one SSH master per host for the life of the app, the runtime
  /// on each, and the host catalog the server holds. With no host it does nothing, and the server runs no agent listener.
  lazy var hosts: HostsService = {
    let log = RotatingLog(file: paths.hostsLog)
    return HostsService(
      store: RemoteHostStore(paths: paths), server: { [weak self] in self?.launcherServer },
      dependencies: .live(paths: paths, server: controller.server),
      log: { log.append($0) })
  }()
  /// Needs you (docs/needs-you.md): the broker's sessions go to the server, and what waits for Human comes back as
  /// macOS notifications, one per item.
  let needsYouNotifier = ServerNeedsYouNotifier()
  lazy var needsYou = NeedsYouNotices(
    server: { [weak self] in self?.launcherServer }, presenter: needsYouNotifier,
    log: { [weak self] in self?.needsYouLogLine($0) })
  lazy var sessionReport = SessionReportService(
    server: { [weak self] in self?.launcherServer }, sessions: { [weak self] in self?.terminals.inProcessBroker?.sessions },
    log: { [weak self] in self?.needsYouLogLine($0) })
  /// The daily backup of the data folder (docs/storage-and-backup.md#automatic-backups), logged in the server log.
  lazy var backups: BackupService = {
    let backups = BackupService(
      launcher: FoundationProcessLauncher(), scheduler: MainQueueScheduler(), server: { [weak self] in self?.controller.server },
      dataHome: { [weak self] in self?.controller.dataHome ?? HivemindPaths().defaultDataHome },
      serverRunning: { [weak self] in self?.controller.isRunning ?? false },
      baseEnvironment: ProcessInfo.processInfo.environment, home: controller.paths.home,
      log: { [weak self] in self?.controller.appendLog("[backup] \($0)") })
    backups.onChange = { [weak self] in
      self?.objectWillChange.send()
      // Needs you follows: backups that fail, and when the last one was made.
      self?.backupReport.changed()
    }
    return backups
  }()
  /// Tells the server whether the daily backups fail, which Needs you shows with what to do (docs/needs-you.md#backup).
  lazy var backupReport = BackupReportService(
    server: { [weak self] in self?.launcherServer }, report: { [weak self] in self?.backups.report },
    log: { [weak self] in self?.needsYouLogLine($0) })
  /// Needs you's "Waiting at its terminal": the panes of agents that look busy but went silent, read by the broker
  /// once a minute at most (docs/needs-you.md#waiting-at-its-terminal).
  lazy var promptWatch = PromptWatchService(
    server: { [weak self] in self?.launcherServer },
    check: { [weak self] session, expect in await self?.terminals.inProcessBroker?.checkPrompt(session, expect: expect) },
    checkLaunch: { [weak self] session, expect in await self?.terminals.inProcessBroker?.checkLaunch(session, expect: expect) },
    log: { [weak self] in self?.needsYouLogLine($0) })
  /// Pull request watches (docs/pull-requests.md): every 2 minutes, each watched pull request is read with the user's
  /// own gh and the read goes to the server, which tells the task thread what changed.
  lazy var pullRequests = PullRequestWatchService(
    server: { [weak self] in self?.launcherServer }, log: { [weak self] in self?.pullRequestLog.append($0) })
  private let loginItem: any LoginItemControlling
  private let installer: CommandLineInstaller

  init() {
    let paths = HivemindPaths()
    let server = BundledServer(bundle: .main)
    let version = server?.version()
      ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    controller = ServerAppController(
      paths: paths, server: server, version: version, store: ServerAppSettingsStore(),
      log: RotatingLog(file: paths.serverLog), dependencies: .live())
    loginItem = MainAppLoginItem()
    installer = CommandLineInstaller(paths: paths)
    let terminals = TerminalBrokerService(paths: paths, server: server)
    self.terminals = terminals
    // The moment the supervisor sees the server exit or become ready.
    controller.onStateChange = { [weak self] _ in
      self?.launcher.serverChanged()
      self?.usage.serverChanged()
      self?.hosts.serverChanged()
      self?.needsYou.serverChanged()
      self?.sessionReport.serverChanged()
      self?.backups.serverChanged()
      self?.backupReport.serverChanged()
      self?.promptWatch.serverChanged()
      self?.pullRequests.serverChanged()
    }
    controller.onChange = { [weak self] in self?.objectWillChange.send() }
    terminals.onChange = { [weak self] in
      self?.objectWillChange.send()
      // The broker's session list may have changed: the server's copy follows.
      self?.sessionReport.changed()
    }
    hosts.onChange = { [weak self] in self?.objectWillChange.send() }
    // Launches on a host, and its sessions, go over its connection (docs/remote-hosts.md#launch).
    terminals.remoteHosts = hosts
    // The first host turns the agent listener on, and the last one off; the server restarts for it.
    hosts.onAgentPortChange = { [weak self] in
      guard let self else { return }
      self.controller.setAgentPort(self.hosts.agentPort)
    }
    controller.setAgentPort(hosts.agentPort)
  }

  private var paths: HivemindPaths { controller.paths }

  /// What the Needs you services could not send or fetch, retried meanwhile.
  private lazy var needsYouLog = RotatingLog(file: paths.logsDirectory.appendingPathComponent("needs-you.log"))
  private func needsYouLogLine(_ line: String) { needsYouLog.append(line) }
  /// What the pull request reads could not do, retried at the next round.
  private lazy var pullRequestLog = RotatingLog(file: paths.logsDirectory.appendingPathComponent("pull-requests.log"))

  /// The launcher channel's server: only the one this app runs, while it is up, with its secret.
  private var launcherServer: LauncherService.Server? {
    guard controller.state.pid != nil, case .running = controller.state, let secret = controller.instanceSecret else { return nil }
    return .init(endpoint: controller.endpoint, secret: secret)
  }

  var status: ServerAppStatus { controller.status }
  var terminalsStatus: BrokerStatus { terminals.status }
  var port: ServerPort { controller.settings.port }
  var dataFolderLabel: String { paths.abbreviated(controller.dataHome) }
  var usesDefaultDataFolder: Bool { controller.settings.dataHome == nil }
  var previousServer: ServerDiscovery? { controller.previousServer }
  var launchesAtLogin: LoginItemStatus { loginItem.status }
  var canInstallCommandLineTool: Bool { controller.server != nil }
  /// The backups of the current data folder fail: the menu offers Try Backup Again and Show Backups in Finder.
  var backupFailing: Bool { backups.isFailing }
  var canRetryBackup: Bool { backups.canRetry }
  /// "Last backup: Today at 03:12", and why the backups fail and what to do when they do.
  var backupLines: [String] {
    let formatter = DateFormatter()
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    formatter.doesRelativeDateFormatting = true
    return backups.menuLines(format: formatter.string(from:))
  }

  // MARK: Server

  func start() { controller.start() }
  func stop() { controller.stop() }
  func restart() { controller.restart() }
  func stopPreviousServer() { controller.stopPreviousServer() }

  /// Hivemind.app finds the server itself (and shows its own connect screen
  /// while it starts); a browser needs the server up first.
  func openHivemind() {
    if controller.state == .stopped { controller.start() }
    let uiApp = NSWorkspace.shared.urlForApplication(withBundleIdentifier: BundleID.ui)
    switch OpenHivemindAction.decide(uiApp: uiApp, endpoint: controller.endpoint) {
    case .launchApp(let app):
      NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration()) { _, error in
        guard let error else { return }
        Task { @MainActor in Dialogs.error("Could not open Hivemind", error.localizedDescription) }
      }
    case .openInBrowser:
      controller.whenReady { NSWorkspace.shared.open($0.baseURL) }
    }
  }

  // MARK: Settings

  func changePort() {
    var problem: String?
    while true {
      let info = "Hivemind Server listens on this port at 127.0.0.1. The default is \(ServerPort.default)."
      guard let answer = Dialogs.askPort(current: port, info: problem.map { "\($0)\n\n\(info)" } ?? info) else { return }
      guard let chosen = ServerPort(answer) else {
        problem = "“\(answer)” is not a port. Enter a number from 1 to 65535."
        continue
      }
      var settings = controller.settings
      settings.port = chosen
      controller.update(settings)
      return
    }
  }

  func chooseDataFolder() {
    guard let folder = Dialogs.chooseFolder(
      starting: controller.dataHome,
      message: "Choose where the server keeps its data (HIVEMIND_HOME). A new folder starts an empty hive; the server restarts on it."
    ) else { return }
    var settings = controller.settings
    settings.dataHome = folder
    controller.update(settings)
  }

  func useDefaultDataFolder() {
    var settings = controller.settings
    settings.dataHome = nil
    controller.update(settings)
  }

  func showDataFolder() {
    let folder = controller.dataHome
    if FileManager.default.fileExists(atPath: folder.path) {
      NSWorkspace.shared.activateFileViewerSelecting([folder])
    } else {
      Dialogs.error("The data folder does not exist yet", "The server creates \(folder.path) when it starts.")
    }
  }

  /// Try Backup Again: a backup now, once Human emptied or replaced the backups folder.
  func retryBackup() { backups.retryNow() }

  func showBackups() {
    let folder = backups.folder
    if FileManager.default.fileExists(atPath: folder.path) {
      NSWorkspace.shared.activateFileViewerSelecting([folder])
    } else {
      Dialogs.error("No backup yet", "Hivemind Server backs up the data folder into \(paths.abbreviated(folder)) once a day while the server runs.")
    }
  }

  func showLogs() {
    let log = paths.serverLog
    let fm = FileManager.default
    if !fm.fileExists(atPath: log.path) {
      try? fm.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
      fm.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    // .log opens in Console, which follows the file as it grows.
    NSWorkspace.shared.open(log)
  }

  func toggleLaunchAtLogin() {
    if case .failed(let message) = LoginItemToggle.toggle(loginItem) {
      Dialogs.error("Could not change Launch at Login", message)
    }
    objectWillChange.send()
  }

  // MARK: Hosts

  func addHost() {
    var entered = (label: "", ssh: "", forwards: "")
    var problem: String?
    while true {
      var info = """
        A Mac on your network that Hivemind reaches with SSH, to run brains and workers there. It needs SSH key login \
        without a password and a known host key in ~/.ssh/known_hosts. A host can run anything as you, and so can \
        whoever controls it: add only Macs you own.
        """
      if hosts.hosts.isEmpty { info += "\n\nThe server restarts once to open its agent listener for hosts." }
      guard let answer = Dialogs.askHost(label: entered.label, ssh: entered.ssh, forwards: entered.forwards,
                                         info: problem.map { "\($0)\n\n\(info)" } ?? info) else { return }
      entered = answer
      do {
        try hosts.add(RemoteHost.entered(label: answer.label, ssh: answer.ssh, forwards: answer.forwards))
        return
      } catch {
        problem = error.message
      }
    }
  }

  func removeHost(_ host: RemoteHost) {
    let last = hosts.hosts.count == 1 ? " It is the last host: the server restarts to close its agent listener." : ""
    guard Dialogs.confirm(
      "Remove \(host.label)?",
      "Hivemind closes its connection to \(host.ssh). Agents running there keep running in its tmux, and the runtime stays installed there.\(last)",
      action: "Remove") else { return }
    do { try hosts.remove(host.id) } catch { Dialogs.error("Could not remove \(host.label)", error.message) }
  }

  func showHostsLog() {
    let log = paths.hostsLog
    let fm = FileManager.default
    if !fm.fileExists(atPath: log.path) {
      try? fm.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
      fm.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    NSWorkspace.shared.open(log)
  }

  // MARK: Debug

  /// The live sessions the Debug menu offers, with where they run.
  var fixtureSessions: [(session: BrokerSession, title: String)] {
    let labels = Dictionary(hosts.hosts.map { ($0.id, $0.label) }, uniquingKeysWith: { first, _ in first })
    return (terminals.inProcessBroker?.sessions ?? []).filter(\.alive).map { session in
      (session, session.host.map { "\(session.name) on \(labels[$0] ?? "a remote host")" } ?? session.name.rawValue)
    }
  }

  /// Saves a session's screen as a redacted test fixture (docs/needs-you.md#screen-patterns), under
  /// ~/Library/Application Support/Hivemind/screen-fixtures, and shows it in Finder.
  func saveScreenFixture(_ session: BrokerSession) {
    guard let broker = terminals.inProcessBroker else { return Dialogs.error("The terminal broker is not running", "") }
    // The session's own project and agent are masked too, even when they are words a dialog uses.
    let names = [NSUserName(), Host.current().localizedName ?? "", ProcessInfo.processInfo.hostName, session.project ?? "",
                 session.agent ?? ""] + hosts.hosts.flatMap { [$0.label, $0.ssh] }
    let redaction = ScreenRedaction(home: NSHomeDirectory(), names: names)
    Task { @MainActor in
      let now = Date()
      switch await broker.screenFixture(session.name, expect: BrokerSessionExpectation(host: session.host, createdAt: session.createdAt),
                                         redaction: redaction, at: now) {
      case .failure(let error):
        Dialogs.error("Could not read \(session.name)", error.message)
      case .success(let fixture):
        let folder = paths.appSupport.appendingPathComponent("screen-fixtures", isDirectory: true)
        let file = folder.appendingPathComponent(ScreenFixture.fileName(at: now))
        do {
          try BrokerFiles.preparePrivateFolder(folder)
          try BrokerFiles.writePrivately(try fixture.encoded(), to: file)
          NSWorkspace.shared.activateFileViewerSelecting([file])
        } catch {
          Dialogs.error("Could not save the fixture", error.localizedDescription)
        }
      }
    }
  }

  // MARK: Command-line tool

  func installCommandLineTool() {
    guard let server = controller.server else { return }
    let system = paths.systemCommandLineTool
    let user = paths.userCommandLineTool
    guard let destination = Dialogs.chooseCommandLineDestination(
      system: system, user: user, userLabel: paths.abbreviated(user)) else { return }
    let plan = installer.plan(for: destination)
    if case .other(let what) = plan.existing,
       !Dialogs.confirm("Replace \(destination.path)?", "It is currently \(what). The new script runs this app’s bundled hivemind instead.",
                        action: "Replace") {
      return
    }
    let script = CommandLineTool.script(server: server, discoveryFile: paths.discoveryFile)
    do {
      if plan.needsAdmin {
        switch AdminScript.run(installer.adminAppleScript(script: script, destination: destination)) {
        case .done: break
        case .cancelled: return
        case .failed(let message): throw InstallError(message: message)
        }
      } else {
        try installer.installDirectly(script, at: destination)
      }
    } catch {
      Dialogs.error("Could not install the command-line tool", error.localizedDescription)
      return
    }
    var info = "Run “hivemind --help” in a new Terminal window."
    if destination == user { info += " \(paths.abbreviated(user.deletingLastPathComponent())) must be on your PATH." }
    info += " If you move this app, install the tool again."
    Dialogs.info("Installed \(paths.abbreviated(destination))", info)
  }

  private struct InstallError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  // MARK: App

  func showAbout() {
    Dialogs.activate()
    NSApp.orderFrontStandardAboutPanel(options: [
      .applicationName: "Hivemind Server",
      .credits: NSAttributedString(string: "Runs hivemind serve \(controller.version) with its own Node.js."),
    ])
  }

  func quit() { NSApp.terminate(nil) }
}
