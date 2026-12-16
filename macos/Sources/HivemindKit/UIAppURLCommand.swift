import Foundation

/// The only URL Hivemind.app opens from outside: `hivemind://needs-you`, which Hivemind Server.app opens when one of its
/// Needs you notifications is clicked (docs/needs-you.md#notifications). Anyone able to open a URL can send it, so it
/// only ever shows the Needs you view: the app never treats URL text as a route or a browser destination.
public enum UIAppURLCommand: String, Equatable, Sendable, CaseIterable {
  case needsYou = "needs-you"

  public var url: URL { URL(string: "\(BundleID.uiURLScheme)://\(rawValue)")! }

  /// The page route it opens.
  public var route: String {
    switch self {
    case .needsYou: "#/needs-you"
    }
  }

  public init?(url: URL) {
    guard url.scheme?.lowercased() == BundleID.uiURLScheme,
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
