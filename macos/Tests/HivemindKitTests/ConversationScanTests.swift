import Foundation
import Testing
@testable import HivemindKit

// The agent panel's conversation size on this Mac (docs/terminal-broker.md#conversation-size): `conversations.find`
// with no host runs `hivemind conversations` of the server Hivemind Server.app bundles. The bundle here is a fake
// (FakeBundle) whose `node` is a shell script, run under a temp home: no real transcript, home or Node.js is reached.

private let claudeID = "c1a2b3c4-0000-4000-8000-000000000001"
private let cursorID = "b14326cc-7c9d-455d-8960-ada07cb85589"

/// A bundled `node` that records its arguments and stdin under `$HOME`, warns on stderr as Node.js may, and then
/// answers as `hivemind conversations` does: Atlas's Claude transcript with its size, Cy's Cursor chat with none.
private let fakeNode = """
  #!/bin/sh
  printf '%s\\n' "$*" > "$HOME/.node-args"
  cat > "$HOME/.node-stdin"
  echo "(node) a warning" >&2
  if [ -f "$HOME/.node-fails" ]; then echo "conversations: stdin is not JSON" >&2; exit 1; fi
  if [ -f "$HOME/.node-garbled" ]; then echo "nothing to read"; exit 0; fi
  echo "a line before the answer"
  echo '{"conversations":{"a1":{"cli":"claude","software":"claude2","id":"\(claudeID)","cwd":"/Users/me/acme","at":1700000000000,"size":12345678},"c1":{"cli":"cursor","software":"agent","id":"\(cursorID)","cwd":null,"at":1700000000001},"x1":{"cli":"claude","software":"claude","id":"\(claudeID)","cwd":null,"at":1,"size":-5}}}'

  """

@MainActor
@Suite("Conversations on this Mac")
struct ConversationScanTests {
  /// A temp home with a fake Server.app bundle in it, and a broker whose scan of this Mac runs that bundle's `node`.
  @MainActor private struct Fixture {
    let root: URL
    let bundle: FakeBundle
    let h = BrokerHarness()

    init(scan: Bool = true) throws {
      root = FileManager.default.temporaryDirectory.appendingPathComponent("hm-conversation-scan-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      bundle = try FakeBundle(in: root)
      let node = bundle.server.node
      try Data(fakeNode.utf8).write(to: node)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: node.path)
      h.home = root.path
      if scan {
        let spec = ConversationScan(server: bundle.server).spec(home: root.path)
        h.localConversations = { agents in await SSHProcessRunner().run(spec, stdin: agents, timeout: 20) }
      }
    }

    func read(_ name: String) -> String? { try? String(contentsOf: root.appendingPathComponent(name), encoding: .utf8) }
    func touch(_ name: String) throws { try Data().write(to: root.appendingPathComponent(name)) }
    func remove() { try? FileManager.default.removeItem(at: root) }
  }

  private let agents = [ConversationAgent(id: "a1", name: "Atlas", worktree: "/Users/me/acme"), ConversationAgent(id: "c1", name: "Cy", worktree: nil)]

  @Test func theScanIsTheBundledServersOwnCommandInTheUsersHomeWithNothingOfTheAppsEnvironment() throws {
    let server = BundledServer(contents: URL(fileURLWithPath: "/Applications/Hivemind Server.app/Contents"))
    let spec = ConversationScan(server: server).spec(home: "/Users/me")
    #expect(spec == LaunchSpec(
      executable: URL(fileURLWithPath: "/Applications/Hivemind Server.app/Contents/Helpers/node"),
      arguments: ["/Applications/Hivemind Server.app/Contents/Resources/server/bin/hivemind.mjs", "conversations"],
      environment: ["HOME": "/Users/me", "PATH": "/usr/bin:/bin"], workingDirectory: URL(fileURLWithPath: "/Users/me", isDirectory: true)))
    // The agents as the command's schema takes them: every one names its worktree, null when it has none.
    let written = try #require(JSONSerialization.jsonObject(with: ConversationScan.input(agents)) as? [String: [[String: Any]]])
    #expect(written["agents"]?.count == 2)
    #expect(written["agents"]?.first?["worktree"] as? String == "/Users/me/acme")
    #expect(written["agents"]?.last?["worktree"] is NSNull)
    #expect(try JSONDecoder().decode([String: [ConversationAgent]].self, from: ConversationScan.input(agents)) == ["agents": agents])
  }

  @Test func conversationsFindWithNoHostScansThisMacAndCarriesEachTranscriptsSize() async throws {
    let f = try Fixture()
    defer { f.remove() }
    await f.h.start()
    let (transport, connection) = await f.h.client()
    await f.h.send(connection, .conversationsFind(agents: agents), id: "c1")
    #expect(transport.take() == [BrokerEventFrame(id: "c1", .conversations([
      "a1": BrokerConversation(cli: "claude", software: "claude2", id: claudeID, cwd: "/Users/me/acme", at: 1_700_000_000_000, host: nil,
                               size: 12_345_678),
      // A Cursor chat is a database: the scan gives it no size, and the page says unknown.
      "c1": BrokerConversation(cli: "cursor", software: "agent", id: cursorID, cwd: nil, at: 1_700_000_000_001, host: nil),
    ]))], "this Mac's conversations name no host; one that is not valid is left out")
    #expect(f.read(".node-args") == f.bundle.server.cli.path + " conversations\n")
    let sent = try #require(f.read(".node-stdin"))
    #expect(try JSONDecoder().decode([String: [ConversationAgent]].self, from: Data(sent.utf8)) == ["agents": agents])
    #expect(f.h.logs.contains("[broker] this Mac: 2 of 2 conversations found"))
    #expect(!f.h.logs.joined().contains(claudeID), "no conversation is logged")
  }

  @Test func aScanThatFailsOrCannotBeReadIsAnErrorThatSaysWhy() async throws {
    let f = try Fixture()
    defer { f.remove() }
    await f.h.start()
    let (transport, connection) = await f.h.client()
    try f.touch(".node-fails")
    await f.h.send(connection, .conversationsFind(agents: agents), id: "c1")
    #expect(transport.events() == [.error(code: .internal, message: "This Mac: conversations: stdin is not JSON", stream: nil)])
    try FileManager.default.removeItem(at: f.root.appendingPathComponent(".node-fails"))
    try f.touch(".node-garbled")
    await f.h.send(connection, .conversationsFind(agents: agents), id: "c2")
    #expect(transport.events() == [.error(code: .internal, message: "This Mac: the scan could not be read", stream: nil)])
    // No bundled Node.js to run (the bundle moved, say).
    try FileManager.default.removeItem(at: f.bundle.server.node)
    await f.h.send(connection, .conversationsFind(agents: agents), id: "c3")
    let events = transport.events()
    guard case .error(.internal, let message, nil)? = events.first, events.count == 1 else {
      Issue.record("expected one error, got \(events)")
      return
    }
    #expect(message.hasPrefix("This Mac: cannot run \(f.bundle.server.node.path)"))
  }

  @Test func aBrokerWithNoBundledServerSaysItCannotReadThisMacsConversations() async throws {
    // `swift run`, or the tests: no bundle, so no scan. A host's conversations are still found (RemoteHostAccountsTests).
    let f = try Fixture(scan: false)
    defer { f.remove() }
    await f.h.start()
    let (transport, connection) = await f.h.client()
    await f.h.send(connection, .conversationsFind(agents: agents), id: "c1")
    #expect(transport.events() == [.error(code: .internal, message: "This Hivemind Server cannot read this Mac's conversations", stream: nil)])
    #expect(f.read(".node-args") == nil)
  }

  @Test func theAnswerIsTheLastJSONLineAndAnOlderServersHasNoSize() {
    let answer = #"{"conversations":{"a1":{"cli":"codex","software":"codex2","id":"01a13757-5872-7e90-8bde-22d6bdb43926","cwd":null,"at":5}}}"#
    #expect(ConversationScan.parse(SSHResult(status: 0, stdout: "{\"warning\":true}\n" + answer + "\n", stderr: "(node) a warning\n"))
      == .success(["a1": BrokerConversation(cli: "codex", software: "codex2", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: nil, at: 5,
                                            host: nil, size: nil)]))
    #expect(ConversationScan.parse(SSHResult(status: 0, stdout: #"{"conversations":{}}"#)) == .success([:]))
    // A run past its time, as the runner reports it; and one that printed nothing at all.
    #expect(ConversationScan.parse(SSHResult(status: SSHResult.launchFailed, stderr: "\nTimed out after 30 s"))
      == .failure(.init("Timed out after 30 s")))
    #expect(ConversationScan.parse(SSHResult(status: 1)) == .failure(.init("the scan failed")))
    #expect(ConversationScan.parse(SSHResult(status: 0, stdout: "[]\n")) == .failure(.init("the scan could not be read")))
    // The same line on a host places each conversation there, size included.
    let sized = #"{"conversations":{"a1":{"cli":"claude","software":"claude","id":"\#(claudeID)","cwd":null,"at":5,"size":2048}}}"#
    #expect(RemoteAccountScripts.parseConversations("hivemind-conversations 0\n" + sized + "\n", host: fakeHost.id)
      == .success(["a1": BrokerConversation(cli: "claude", software: "claude", id: claudeID, cwd: nil, at: 5, host: fakeHost.id, size: 2048)]))
  }

  @Test func aConversationsSizeIsAWholeNumberOfBytesOrAbsent() throws {
    let base = BrokerConversation(cli: "claude", software: "claude", id: claudeID, cwd: nil, at: 5, host: nil, size: 0)
    #expect(base.isValid, "an empty transcript is a size too")
    #expect(BrokerConversation(cli: "claude", software: "claude", id: claudeID, cwd: nil, at: 5, host: nil, size: -1).isValid == false)
    #expect(base.on(host: fakeHost.id) == BrokerConversation(cli: "claude", software: "claude", id: claudeID, cwd: nil, at: 5,
                                                              host: fakeHost.id, size: 0))
    // On the wire: `size` only when there is one.
    let line = String(decoding: try BrokerEventFrame(id: "c", .conversations(["a1": base.on(host: nil)])).line(), as: UTF8.self)
    #expect(line.contains(#""size":0"#) && !line.contains("host"))
    let bare = BrokerConversation(cli: "cursor", software: "agent", id: cursorID, cwd: nil, at: 5, host: nil)
    #expect(!String(decoding: try BrokerEventFrame(id: "c", .conversations(["c1": bare])).line(), as: UTF8.self).contains("size"))
    // A broker's answer with a size that is no byte count is refused whole.
    let negative = #"{"type":"conversations","id":"c","conversations":{"a1":{"cli":"claude","software":"claude","id":"\#(claudeID)","at":5,"size":-1}}}"#
    #expect(throws: BrokerProtocolError.self) { try BrokerEventFrame.decode(Data(negative.utf8)) }
  }

  @Test func aConversationsFindNamesAHostOnlyAsAHostID() throws {
    let agentsJSON = #"[{"id":"a1","name":"Atlas","worktree":null}]"#
    let atlas = [ConversationAgent(id: "a1", name: "Atlas", worktree: nil)]
    #expect(try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","agents":\#(agentsJSON)}"#.utf8))
      == BrokerRequestFrame(id: "c", .conversationsFind(host: nil, agents: atlas)))
    #expect(try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","host":null,"agents":\#(agentsJSON)}"#.utf8))
      == BrokerRequestFrame(id: "c", .conversationsFind(host: nil, agents: atlas)))
    #expect(try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","host":"\#(fakeHost.id)","agents":\#(agentsJSON)}"#.utf8))
      == BrokerRequestFrame(id: "c", .conversationsFind(host: fakeHost.id, agents: atlas)))
    // With no host the frame has no such key, so an older broker refuses it for the missing host and nothing else.
    let line = String(decoding: try BrokerRequestFrame(id: "c", .conversationsFind(agents: atlas)).line(), as: UTF8.self)
    #expect(!line.contains("host"))
    for bad in [#""Build Mac""#, "5", #""""#] {
      #expect(throws: BrokerProtocolError.self, "\(bad)") {
        try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","host":\#(bad),"agents":\#(agentsJSON)}"#.utf8))
      }
    }
  }

  @Test func aConversationsFindTakesAccountHomesAsTheCatalogStoresThemAndNothingElse() throws {
    let agentsJSON = #"[{"id":"a1","name":"Atlas","worktree":null}]"#
    let atlas = [ConversationAgent(id: "a1", name: "Atlas", worktree: nil)]
    let homes = [ConversationHome(driver: .claude, path: "~/accounts/claude"), ConversationHome(driver: .codex, path: "/Volumes/Work/codex")]
    let frame = BrokerRequestFrame(id: "c", .conversationsFind(agents: atlas, homes: homes))
    #expect(try BrokerRequestFrame.decode(try frame.line()) == frame)
    #expect(try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","agents":\#(agentsJSON),"homes":null}"#.utf8))
      == BrokerRequestFrame(id: "c", .conversationsFind(agents: atlas)))
    // None: no such key on the wire, as before account homes.
    #expect(!String(decoding: try BrokerRequestFrame(id: "c", .conversationsFind(agents: atlas)).line(), as: UTF8.self).contains("homes"))
    let tooMany = "[" + (0...BrokerLimits.maxConversationHomes).map { #"{"driver":"codex","path":"/a/\#($0)"}"# }.joined(separator: ",") + "]"
    for bad in [#"[{"driver":"cursor","path":"/a"}]"#, #"[{"driver":"claude","path":"a"}]"#, #"[{"driver":"claude","path":""}]"#,
                #"[{"driver":"claude","path":"/a/"}]"#, #"[{"driver":"claude"}]"#, #""/a""#, tooMany] {
      #expect(throws: BrokerProtocolError.self, "\(bad)") {
        try BrokerRequestFrame.decode(Data(#"{"type":"conversations.find","id":"c","agents":\#(agentsJSON),"homes":\#(bad)}"#.utf8))
      }
    }
  }

  @Test func theAccountHomesGoOnTheScansStdinHereAndOnAHost() async throws {
    let f = try Fixture()
    defer { f.remove() }
    await f.h.start()
    let (transport, connection) = await f.h.client()
    let homes = [ConversationHome(driver: .claude, path: "~/accounts/claude")]
    await f.h.send(connection, .conversationsFind(agents: agents, homes: homes), id: "c1")
    #expect(transport.events().count == 1)
    let sent = try #require(f.read(".node-stdin"))
    struct Input: Decodable, Equatable { let agents: [ConversationAgent]; let homes: [ConversationHome]? }
    #expect(try JSONDecoder().decode(Input.self, from: Data(sent.utf8)) == Input(agents: agents, homes: homes))
    // With none, the stdin is as before account homes: the command's schema takes both.
    #expect(!String(decoding: ConversationScan.input(agents), as: UTF8.self).contains("homes"))
    #expect(try JSONDecoder().decode(Input.self, from: ConversationScan.input(agents, homes: homes)) == Input(agents: agents, homes: homes))
  }
}
