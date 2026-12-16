import AppKit
import HivemindKit
import UserNotifications

/// Needs you's macOS notifications (docs/needs-you.md#notifications). Server.app stays up without a Hivemind.app
/// window, so it posts them itself, through NeedsYouNotificationPoster: one per item, with the text the server wrote,
/// none while Hivemind.app is in front but for finished jobs, which the sidebar's count leaves out. A click opens
/// Hivemind.app on Needs you through `hivemind://needs-you`, the only URL it opens. macOS asks for permission on the
/// first notice, and a refusal is respected: nothing is posted until it is allowed in System Settings.
@MainActor
final class ServerNeedsYouNotifier: NSObject, NeedsYouPresenting, NeedsYouNotificationCenter, UNUserNotificationCenterDelegate {
  private lazy var poster = NeedsYouNotificationPoster(center: self, suppressed: {
    NSWorkspace.shared.frontmostApplication?.bundleIdentifier == BundleID.ui
  })

  /// nil outside an app bundle (`swift run`), where UNUserNotificationCenter traps instead of failing.
  private var center: UNUserNotificationCenter? {
    Bundle.main.bundleIdentifier == nil ? nil : UNUserNotificationCenter.current()
  }

  func install() { center?.delegate = self }

  // MARK: NeedsYouPresenting

  func present(_ notice: NeedsYouNotice) {
    guard center != nil else { return }
    poster.present(notice)
  }

  func withdraw(_ ids: [String]) { poster.withdraw(ids) }

  // MARK: NeedsYouNotificationCenter

  func authorize() async -> Bool {
    guard let center else { return false }
    switch await center.notificationSettings().authorizationStatus {
    case .authorized, .provisional: return true
    case .notDetermined: return (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
    default: return false
    }
  }

  func add(id: String, title: String, body: String) async {
    guard let center else { return }
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    content.threadIdentifier = "needs-you"
    try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
  }

  func remove(ids: [String]) {
    center?.removePendingNotificationRequests(withIdentifiers: ids)
    center?.removeDeliveredNotifications(withIdentifiers: ids)
  }

  // MARK: UNUserNotificationCenterDelegate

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
