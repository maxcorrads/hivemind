import AppKit
import HivemindKit
import UserNotifications

/// Needs you's macOS notifications (docs/needs-you.md#notifications). Server.app stays up without a Hivemind.app
/// window, so it posts them itself: one per item, with the text the server wrote. A click opens Hivemind.app on Needs
/// you through `hivemind://needs-you`, the only URL it opens. macOS asks for permission on the first notice, and a
/// refusal is respected: nothing is posted until it is allowed in System Settings.
@MainActor
final class ServerNeedsYouNotifier: NSObject, NeedsYouPresenting, UNUserNotificationCenterDelegate {
  private static let prefix = "hivemind.needs-you."
  private var authorizing: Task<Bool, Never>?

  /// nil outside an app bundle (`swift run`), where UNUserNotificationCenter traps instead of failing.
  private var center: UNUserNotificationCenter? {
    Bundle.main.bundleIdentifier == nil ? nil : UNUserNotificationCenter.current()
  }

  func install() { center?.delegate = self }

  func present(_ notice: NeedsYouNotice) {
    // Human is in Hivemind.app already: the sidebar's count says it.
    guard let center, NSWorkspace.shared.frontmostApplication?.bundleIdentifier != BundleID.ui else { return }
    Task {
      guard await authorized(center) else { return }
      let content = UNMutableNotificationContent()
      content.title = notice.title
      content.body = notice.body
      content.sound = .default
      content.threadIdentifier = "needs-you"
      try? await center.add(UNNotificationRequest(identifier: Self.prefix + notice.id, content: content, trigger: nil))
    }
  }

  func withdraw(_ ids: [String]) {
    center?.removeDeliveredNotifications(withIdentifiers: ids.map { Self.prefix + $0 })
  }

  /// One permission request at a time; later notices wait for its answer.
  private func authorized(_ center: UNUserNotificationCenter) async -> Bool {
    if let authorizing { return await authorizing.value }
    let task = Task { @MainActor () -> Bool in
      switch await center.notificationSettings().authorizationStatus {
      case .authorized, .provisional: return true
      case .notDetermined: return (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
      default: return false
      }
    }
    authorizing = task
    let granted = await task.value
    authorizing = nil
    return granted
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    DispatchQueue.main.async {
      guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: BundleID.ui) else { return }
      NSWorkspace.shared.open([UIAppURLCommand.needsYou.url], withApplicationAt: app,
                              configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
    }
    completionHandler()
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }
}
