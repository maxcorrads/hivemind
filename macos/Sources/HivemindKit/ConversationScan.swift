import Foundation

// The broker's transcript scan (docs/terminal-broker.md#conversation-size): `hivemind conversations`, the server's own
// `lastConversations`, the agents on stdin. A host runs it with its runtime (BrokerRemoteAccounts,
// `conversationsOnHost`); this Mac runs it with the Node.js and the server this app bundles, which is what a host's
// runtime is a copy of. The broker reads no transcript itself: the scan gives each agent's conversation and its file's
// size, and nothing else of a transcript.

/// `hivemind conversations` as Hivemind Server.app runs it on this Mac.
public struct ConversationScan: Equatable, Sendable {
  /// As long as a host's scan may take.
  public static let timeout: TimeInterval = RemoteAccountScripts.identityTimeout

  public let server: BundledServer

  public init(server: BundledServer) {
    self.server = server
  }

  /// The bundled Node.js on the bundled CLI, in `home`, whose CLI homes the scan reads. Of the app's environment it
  /// gets nothing: it asks no server and needs no token.
  public func spec(home: String) -> LaunchSpec {
    LaunchSpec(executable: server.node, arguments: [server.cli.path, "conversations"],
               environment: ["HOME": home, "PATH": "/usr/bin:/bin"], workingDirectory: URL(fileURLWithPath: home, isDirectory: true))
  }

  /// The command's stdin, here or on a host: `{"agents": [{id, name, worktree}], "homes": [{driver, path}],
  /// "accounts": [{id, driver, homePath, shadowPath}], "since": ms}`, a missing worktree written as null and no `homes`,
  /// `accounts` or `since` key when there is none (as before account homes).
  public static func input(_ agents: [ConversationAgent], homes: [ConversationHome] = [], accounts: [ConversationAccount] = [],
                           since: Int64? = nil) -> Data {
    struct Input: Encodable {
      let agents: [ConversationAgent]
      let homes: [ConversationHome]?
      let accounts: [ConversationAccount]?
      let since: Int64?
    }
    return (try? JSONEncoder().encode(Input(agents: agents, homes: homes.isEmpty ? nil : homes,
                                            accounts: accounts.isEmpty ? nil : accounts, since: since))) ?? Data("{}".utf8)
  }

  /// The conversations a run on this Mac found, none carrying a host; or why it failed: the last line the command
  /// printed (its `conversations: …` error, or why it could not run), cut to 200 characters.
  public static func parse(_ ran: SSHResult) -> Result<[String: BrokerConversation], BrokerFiles.Failure> {
    let lines = ran.stdout.split(whereSeparator: \.isNewline).map(String.init)
    guard ran.succeeded else {
      let printed = (lines + ran.stderr.split(whereSeparator: \.isNewline).map(String.init))
        .map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty }
      return .failure(.init(String((printed ?? "the scan failed").prefix(200))))
    }
    guard let found = RemoteAccountScripts.scannedConversations(in: lines, host: nil) else {
      return .failure(.init("the scan could not be read"))
    }
    return .success(found)
  }
}

extension TerminalBroker {
  /// Find last conversations on this Mac: the scan a host runs (`conversationsOnHost`), here, none carrying a host.
  func conversationsHere(agents: [ConversationAgent], homes: [ConversationHome] = [], accounts: [ConversationAccount] = [],
                         since: Int64? = nil) async -> Result<[String: BrokerConversation], BrokerProtocolError> {
    guard let scan = deps.localConversations else {
      return .failure(BrokerProtocolError(.internal, "This Hivemind Server cannot read this Mac's conversations"))
    }
    switch ConversationScan.parse(await scan(ConversationScan.input(agents, homes: homes, accounts: accounts, since: since))) {
    case .failure(let error):
      deps.log("[broker] this Mac: conversations failed: \(error.message)")
      return .failure(BrokerProtocolError(.internal, "This Mac: \(error.message)"))
    case .success(let found):
      deps.log("[broker] this Mac: \(found.count) of \(agents.count) conversations found")
      return .success(found)
    }
  }
}
