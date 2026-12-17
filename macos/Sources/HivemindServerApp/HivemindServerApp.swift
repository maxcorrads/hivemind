import AppKit
import HivemindKit
import SwiftUI

// Menu-bar only (LSUIElement in Info.plist): supervises the bundled
// `hivemind serve`. The menu is a view over ServerAppController.
@main
struct HivemindServerApp: App {
  @NSApplicationDelegateAdaptor(ServerAppDelegate.self) private var delegate

  var body: some Scene {
    MenuBarExtra {
      ServerMenu(model: delegate.model)
    } label: {
      MenuBarLabel(model: delegate.model)
    }
    .menuBarExtraStyle(.menu)
  }
}

@MainActor
final class ServerAppDelegate: NSObject, NSApplicationDelegate {
  let model = ServerMenuModel()
  private var quitting = false
  private var launched = false

  func applicationWillFinishLaunching(_ notification: Notification) {
    // Before launch finishes: a URL can be what launched us.
    NSAppleEventManager.shared().setEventHandler(
      self, andSelector: #selector(handleURLEvent(_:withReply:)),
      forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    launched = true
    model.controller.launch()
    model.terminals.start()
    model.hosts.start()
    model.launcher.serverChanged()
    model.usage.serverChanged()
    model.needsYouNotifier.install()
    model.needsYou.start()
    model.sessionReport.serverChanged()
    model.backups.start()
    model.backupReport.serverChanged()
    model.promptWatch.start()
    model.pullRequests.serverChanged()
  }

  /// hivemind-server://start from Hivemind.app's connect screen,
  /// hivemind-server://hosts-log from Needs you's host card and
  /// hivemind-server://backups from its backup card. Anything else is ignored
  /// (ServerAppURLCommand).
  @objc private func handleURLEvent(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
    guard let string = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
          let command = ServerAppURLCommand(string: string) else { return }
    switch command {
    case .start:
      // A launch by this URL starts the server in applicationDidFinishLaunching.
      if launched { model.start() }
    case .hostsLog:
      model.showHostsLog()
    case .backups:
      model.showBackups()
    }
  }

  /// Quit waits for the server to exit (SIGTERM, SIGKILL after the timeout)
  /// so no orphan keeps the data folder locked, and for a daily backup in
  /// progress, which it cancels (SIGTERM, SIGKILL after BackupPolicy.stopTimeout).
  /// The terminal broker hangs up its PTY children at once; tmux sessions (and
  /// the agents in them) keep running, on this Mac and on the hosts, whose SSH
  /// masters end at once.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    model.hosts.stop()
    model.launcher.stop()
    model.usage.stop()
    model.needsYou.stop()
    model.sessionReport.stop()
    model.backupReport.stop()
    model.promptWatch.stop()
    model.pullRequests.stop()
    model.terminals.stop()
    let controller = model.controller
    guard controller.hasChild || model.backups.isRunning else {
      model.backups.stop()
      controller.shutdown {}
      return .terminateNow
    }
    guard !quitting else { return .terminateLater }
    quitting = true
    let children = PendingExits(count: 2) { sender.reply(toApplicationShouldTerminate: true) }
    model.backups.stop { children.exited() }
    controller.shutdown { children.exited() }
    return .terminateLater
  }
}

/// Runs `done` once `count` children have exited.
@MainActor
private final class PendingExits {
  private var count: Int
  private let done: @MainActor () -> Void

  init(count: Int, done: @escaping @MainActor () -> Void) {
    self.count = count
    self.done = done
  }

  func exited() {
    count -= 1
    if count == 0 { done() }
  }
}

private struct MenuBarLabel: View {
  @ObservedObject var model: ServerMenuModel

  var body: some View {
    let kind = model.status.kind
    Image(nsImage: MenuBarIcon.image(for: kind))
      .renderingMode(.template)
      .accessibilityLabel(MenuBarIcon.accessibilityLabel(for: kind))
  }
}

private struct ServerMenu: View {
  @ObservedObject var model: ServerMenuModel

  var body: some View {
    let status = model.status
    // Plain Text rows render as disabled menu items: status, not actions.
    Text(status.title)
    if let detail = status.detail { Text(detail) }
    Text(model.terminalsStatus.title)
    if let hosts = model.hosts.summary { Text(hosts) }
    ForEach(model.backupLines, id: \.self) { Text($0) }
    // While the backups fail: run one at once, once the folder is fixed, and the folder itself.
    if model.backupFailing {
      Button("Try Backup Again") { model.retryBackup() }
        .disabled(!model.canRetryBackup)
      Button("Show Backups in Finder") { model.showBackups() }
    }
    Divider()
    Button("Open Hivemind") { model.openHivemind() }
      .keyboardShortcut("o")
    Divider()
    Button("Start Server") { model.start() }
      .disabled(!status.canStart)
    Button("Stop Server") { model.stop() }
      .disabled(!status.canStop)
    Button("Restart Server") { model.restart() }
      .disabled(!status.canRestart)
      .keyboardShortcut("r")
    if let previous = model.previousServer {
      Button("Stop Previous Server (pid \(String(previous.pid)))") { model.stopPreviousServer() }
    }
    Divider()
    Button("Port: \(model.port.description)…") { model.changePort() }
    Menu("Data Folder: \(model.dataFolderLabel)") {
      Button("Choose Folder…") { model.chooseDataFolder() }
      Button("Use Default (~/.hivemind)") { model.useDefaultDataFolder() }
        .disabled(model.usesDefaultDataFolder)
      Divider()
      Button("Show in Finder") { model.showDataFolder() }
      Button("Show Backups in Finder") { model.showBackups() }
    }
    Button("Show Logs") { model.showLogs() }
      .keyboardShortcut("l")
    Toggle(model.launchesAtLogin == .requiresApproval ? "Launch at Login (needs approval)" : "Launch at Login",
           isOn: Binding(get: { model.launchesAtLogin == .enabled }, set: { _ in model.toggleLaunchAtLogin() }))
    Button("Install Command-Line Tool…") { model.installCommandLineTool() }
      .disabled(!model.canInstallCommandLineTool)
    Divider()
    HostsMenu(model: model)
    DebugMenu(model: model)
    Divider()
    Button("About Hivemind Server") { model.showAbout() }
    Button("Quit Hivemind Server") { model.quit() }
      .keyboardShortcut("q")
  }
}

/// Debug: a session's screen saved as a redacted test fixture for the screen patterns (docs/needs-you.md#screen-patterns).
private struct DebugMenu: View {
  @ObservedObject var model: ServerMenuModel

  var body: some View {
    Menu("Debug") {
      Menu("Save Screen as Test Fixture") {
        let sessions = model.fixtureSessions
        if sessions.isEmpty { Text("No running session") }
        ForEach(sessions, id: \.title) { entry in
          Button(entry.title) { model.saveScreenFixture(entry.session) }
        }
      }
    }
  }
}

/// Remote hosts (docs/remote-hosts.md): each one's status, Reconnect and Remove, and Add Host.
private struct HostsMenu: View {
  // Observed like ServerMenu: a plain HostsService reference never changes, so SwiftUI would skip re-rendering
  // this submenu and keep showing the state from launch. HostsService reports changes through the model's objectWillChange.
  @ObservedObject var model: ServerMenuModel

  var body: some View {
    let hosts = model.hosts
    Menu("Hosts (\(hosts.hosts.count))") {
      if let error = hosts.loadError { Text(error) }
      ForEach(hosts.hosts) { host in
        let status = hosts.status(of: host)
        Menu(status?.title ?? host.label) {
          if let detail = status?.detail { Text(detail) }
          Text(host.ssh)
          if !host.forwards.isEmpty { Text("Forwards: \(host.forwards.joined(separator: " "))") }
          Divider()
          Button("Reconnect") { hosts.reconnect(host.id) }
          Button("Remove…") { model.removeHost(host) }
        }
      }
      if !hosts.hosts.isEmpty { Divider() }
      Button("Add Host…") { model.addHost() }
        .disabled(!hosts.canAdd)
      Button("Show Hosts Log") { model.showHostsLog() }
    }
  }
}
