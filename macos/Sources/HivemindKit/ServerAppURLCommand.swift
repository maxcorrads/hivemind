import Foundation

/// What Hivemind.app can ask a running Hivemind Server.app to do, as a
/// `hivemind-server://<command>` URL (an Apple Event, so no port, socket or
/// Automation permission). Only exact, known URLs are commands; anything else
/// is ignored. Anyone able to open a URL can send it, so none changes what
/// runs: Start Server, which only starts what is stopped, and showing the
/// Hosts log. Needs you's Retry of a host goes through the terminal broker's
/// authenticated connection instead (host-retry, docs/needs-you.md).
public enum ServerAppURLCommand: String, Equatable, Sendable, CaseIterable {
  /// Start the server if it is stopped or failed; a no-op while it runs.
  case start
  /// Open the Hosts log, as the Hosts menu's Show Hosts Log does (Needs you's host card): it only shows a file.
  case hostsLog = "hosts-log"

  public var url: URL { URL(string: "\(BundleID.serverURLScheme)://\(rawValue)")! }

  public init?(url: URL) {
    guard url.scheme?.lowercased() == BundleID.serverURLScheme,
          let host = url.host?.lowercased(), let command = Self(rawValue: host),
          url.user == nil, url.password == nil, url.port == nil,
          url.path.isEmpty || url.path == "/", url.query == nil, url.fragment == nil
    else { return nil }
    self = command
  }

  public init?(string: String) {
    guard let url = URL(string: string) else { return nil }
    self.init(url: url)
  }
}
