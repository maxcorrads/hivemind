import Foundation
import Testing
@testable import HivemindKit

// The page ↔ app terminal messages (web/native-bridge.ts on the other side).

private let atlas = SessionName("hm-acme-atlas")!

private func launchItem(_ extra: [String: Any] = [:]) -> [String: Any] {
  ["project": "acme", "agent": "Atlas", "title": "Acme - Atlas", "cwd": "~/acme", "command": "claude\n"].merging(extra) { $1 }
}

private func accountFields(_ extra: [String: Any] = [:]) -> [String: Any] {
  ["id": "a1", "driver": "codex", "label": "Codex personal", "homePath": "~/.codex_personal"].merging(extra) { $1 }
}
private let codexPersonal = LaunchAccount(id: "a1", driver: .codex, label: "Codex personal", homePath: "~/.codex_personal")

private func launchMessage(_ launches: Any, open: Any = true, id: Any? = "r1") -> BridgeMessage? {
  var body: [String: Any] = ["type": "terminal-launch", "launches": launches, "openInTerminal": open]
  if let id { body["id"] = id }
  return BridgeMessage(body: body)
}

struct BridgeTerminalMessageTests {
  @Test func parsesTerminalLaunch() {
    let parsed = launchMessage([launchItem(), launchItem(["agent": NSNull(), "cwd": NSNull()])], open: false)
    #expect(parsed == .terminalLaunch(id: "r1", launches: [
      TerminalSessionLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "~/acme", command: "claude\n")!,
      TerminalSessionLaunch(project: "acme", agent: nil, title: "Acme - Atlas", cwd: nil, command: "claude\n")!,
    ], openInTerminal: false))
    #expect(launchMessage([launchItem()], id: nil) != nil)
    let resumed = launchMessage([launchItem(["session": "hm-acme-new-1"])])
    #expect(resumed == .terminalLaunch(id: "r1", launches: [
      TerminalSessionLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "~/acme", command: "claude\n",
                            session: SessionName("hm-acme-new-1"))!,
    ], openInTerminal: true))
    guard case .terminalLaunch(_, let launches, _) = resumed else { return }
    #expect(launches[0].brokerLaunch(home: "/Users/me")?.session == SessionName("hm-acme-new-1"))
  }

  @Test func passesThePermissionProfileOnForTheBrokerToRecord() {
    // docs/worker-templates.md#launch-agent: a label of the launch, recorded with the session the broker creates.
    let parsed = launchMessage([launchItem(["profile": "read-only"]), launchItem(["profile": NSNull()]), launchItem()])
    guard case .terminalLaunch(_, let launches, _) = parsed else { Issue.record("dropped"); return }
    #expect(launches.map(\.profile) == [.readOnly, nil, nil])
    #expect(launches[0].brokerLaunch(home: "/Users/me")?.profile == .readOnly)
    // Anything else is refused with the message, as any other field that is off.
    #expect(launchMessage([launchItem(["profile": "everything"])]) == nil)
    #expect(launchMessage([launchItem(["profile": 1])]) == nil)
  }

  @Test func passesTheAccountOnAsThePageSentIt() {
    let parsed = launchMessage([launchItem(["account": accountFields()]), launchItem(["account": NSNull()]), launchItem()])
    guard case .terminalLaunch(_, let launches, _) = parsed else { Issue.record("dropped"); return }
    #expect(launches.map(\.account) == [codexPersonal, nil, nil])
    let broker = launches[0].brokerLaunch(home: "/Users/me")
    #expect(broker?.cwd == "/Users/me/acme")
    #expect(broker?.account == codexPersonal, "the broker, not the app, expands the account's ~/")
    #expect(launches[1].brokerLaunch(home: "/Users/me")?.account == nil)
    // The command the account names goes on with it; the driver's own name is the same as none.
    let named = launchMessage([launchItem(["account": accountFields(["command": "codex-work"])]),
                               launchItem(["account": accountFields(["command": "codex"])]),
                               launchItem(["account": accountFields(["command": ""])])])
    guard case .terminalLaunch(_, let wrapped, _) = named else { Issue.record("dropped"); return }
    let work = LaunchAccount(id: "a1", driver: .codex, label: "Codex personal", homePath: "~/.codex_personal", command: "codex-work")
    #expect(wrapped.map(\.account) == [work, codexPersonal, codexPersonal])
    #expect(wrapped[0].brokerLaunch(home: "/Users/me")?.account?.command == "codex-work")
    #expect(BridgeMessage(body: ["type": "account-prepare", "id": "p1", "account": accountFields(["command": "codex-work"])])
      == .accountPrepare(id: "p1", account: work))
  }

  @Test func anOlderPagesShadowIsTheAccountsHome() {
    // A page before #475 sends shadowPath: empty, the account is as sent; naming a folder, that folder is its home, as
    // migration 73 made the catalog's, never the default login.
    let shadow = accountFields(["homePath": "", "shadowPath": "~/.codex_personal"])
    let parsed = launchMessage([launchItem(["account": accountFields(["shadowPath": ""])]), launchItem(["account": shadow])])
    guard case .terminalLaunch(_, let launches, _) = parsed else { Issue.record("dropped"); return }
    #expect(launches.map(\.account) == [codexPersonal, codexPersonal])
    #expect(launches[1].brokerLaunch(home: "/Users/me")?.account?.environment(home: "/Users/me").map(\.value) == ["/Users/me/.codex_personal"])
    #expect(BridgeMessage(body: ["type": "account-prepare", "id": "p1", "account": shadow]) == .accountPrepare(id: "p1", account: codexPersonal))
    let accounts: [[String: Any]] = [["id": "acc-1", "driver": "claude", "homePath": "", "shadowPath": "~/.claude-work"]]
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [], "accounts": accounts])
      == .conversationsFind(id: "c1", host: fakeHost.id, agents: [],
                            accounts: [ConversationAccount(id: "acc-1", driver: .claude, homePath: "~/.claude-work")]))
    // Checked as any home: a shadow that is not a path, or not a string, drops the message.
    #expect(launchMessage([launchItem(["account": accountFields(["homePath": "", "shadowPath": "codex_personal"])])]) == nil)
    #expect(launchMessage([launchItem(["account": accountFields(["shadowPath": 7])])]) == nil)
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [],
                                 "accounts": [["id": "acc-1", "driver": "claude", "homePath": "", "shadowPath": "rel"]]]) == nil)
  }

  @Test func passesTheHostOnAndDropsALaunchWhoseHostIsNotAHostID() {
    let host = "20000000-0000-4000-8000-000000000001"
    let parsed = launchMessage([launchItem(["host": host]), launchItem(["host": NSNull()]), launchItem()])
    guard case .terminalLaunch(_, let launches, _) = parsed else { Issue.record("dropped"); return }
    #expect(launches.map(\.host) == [host, nil, nil])
    #expect(launches[0].brokerLaunch(home: "/Users/me")?.host == host)
    for bad: Any in ["Build Mac", "20000000-0000-4000-8000-00000000000A", 1] {
      #expect(launchMessage([launchItem(["host": bad])]) == nil, "\(bad)")
    }
    // The page sees a host only on a host's session.
    let local = BrokerSession(name: atlas, project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1)
    let items = BridgeTerminalEvent.sessions([local, local.on(host: host)]).detail["items"] as? [[String: Any]]
    #expect(items?[0].keys.contains("host") == false)
    #expect(items?[1]["host"] as? String == host)
  }

  @Test func dropsTheWholeLaunchWhenAnythingIsOff() {
    let bad: [[String: Any]] = [
      launchItem(["project": "Acme"]),
      launchItem(["project": NSNull()]),
      launchItem(["agent": ""]),
      launchItem(["agent": 1]),
      launchItem(["cwd": "relative"]),
      launchItem(["cwd": "~bob/x"]),
      launchItem(["cwd": 3]),
      launchItem(["command": " "]),
      launchItem(["command": "a\0b"]),
      launchItem(["command": String(repeating: "x", count: BrokerLimits.maxCommandBytes + 1)]),
      launchItem(["title": String(repeating: "t", count: BrokerLimits.maxTitleCharacters + 1)]),
      launchItem(["session": "acme-atlas"]),
      launchItem(["session": 1]),
      launchItem(["account": "a1"]),
      launchItem(["account": [String: Any]()]),
      launchItem(["account": accountFields(["driver": "cursor"])]),
      launchItem(["account": accountFields(["homePath": NSNull()])]),
      launchItem(["account": accountFields(["label": 1])]),
      launchItem(["account": accountFields(["id": ""])]),
      launchItem(["account": accountFields(["label": String(repeating: "x", count: LaunchAccount.maxLabelLength + 1)])]),
      launchItem(["account": accountFields(["homePath": ".codex_personal"])]),
      launchItem(["account": accountFields(["homePath": "~/.codex_personal/"])]),
      launchItem(["account": accountFields(["command": 7])]),
      launchItem(["account": accountFields(["command": NSNull()])]),
      launchItem(["account": accountFields(["command": "codex --yolo"])]),
      launchItem(["account": accountFields(["command": "codex;rm -rf ~"])]),
      launchItem(["account": accountFields(["command": "~/bin/codex"])]),
      launchItem(["account": accountFields(["command": String(repeating: "c", count: LaunchAccount.maxCommandLength + 1)])]),
    ]
    for item in bad {
      #expect(launchMessage([launchItem(), item]) == nil, "\(item)")
    }
    #expect(launchMessage([Any]()) == nil)
    #expect(launchMessage(Array(repeating: launchItem(), count: BrokerLimits.maxLaunches + 1)) == nil)
    #expect(launchMessage([launchItem()], open: 1) == nil, "openInTerminal must be a boolean")
    #expect(launchMessage([launchItem()], open: NSNull()) == nil)
    #expect(launchMessage([launchItem()], id: 5) == nil)
    #expect(launchMessage([launchItem()], id: "") == nil)
    #expect(BridgeMessage(body: ["type": "terminal-launch", "launches": [launchItem()]]) == nil)
  }

  @Test func resolvesTheFolderForTheBroker() throws {
    let home = "/Users/me"
    func folder(_ cwd: String?) -> String? {
      TerminalSessionLaunch(project: "acme", agent: nil, title: "", cwd: cwd, command: "claude")?.brokerLaunch(home: home)?.cwd
    }
    #expect(folder("~/src/a b") == "/Users/me/src/a b")
    #expect(folder("~") == "/Users/me")
    #expect(folder(nil) == "/Users/me")
    #expect(folder("/opt/x") == "/opt/x")
    let launch = TerminalSessionLaunch(project: "acme", agent: "Atlas", title: "t", cwd: "~/x", command: "c")!
    #expect(launch.brokerLaunch(home: "/Users/me/") == (try BrokerLaunch(project: "acme", agent: "Atlas", title: "t", cwd: "/Users/me/x", command: "c")))
    // A home that pushes the folder past the broker's limit.
    let long = TerminalSessionLaunch(project: "acme", agent: nil, title: "", cwd: "~/" + String(repeating: "x", count: 1000), command: "c")!
    #expect(long.brokerLaunch(home: "/" + String(repeating: "h", count: 100)) == nil)
  }

  @Test func parsesTheStreamMessages() {
    #expect(BridgeMessage(body: ["type": "terminal-attach", "id": "a", "session": "hm-acme-atlas", "cols": 80, "rows": 24])
      == .terminalAttach(id: "a", session: atlas, size: TerminalSize(columns: 80, rows: 24)!))
    #expect(BridgeMessage(body: ["type": "terminal-input", "stream": 2, "data": "aGk="]) == .terminalInput(stream: 2, data: Data("hi".utf8)))
    #expect(BridgeMessage(body: ["type": "terminal-resize", "stream": 2, "cols": 100, "rows": 30])
      == .terminalResize(stream: 2, size: TerminalSize(columns: 100, rows: 30)!))
    #expect(BridgeMessage(body: ["type": "terminal-detach", "stream": 2]) == .terminalDetach(stream: 2))
    #expect(BridgeMessage(body: ["type": "terminal-ack", "stream": 2, "bytes": 4096]) == .terminalAck(stream: 2, bytes: 4096))
    #expect(BridgeMessage(body: ["type": "terminal-kill", "session": "hm-acme-atlas"]) == .terminalKill(id: nil, session: atlas))
    #expect(BridgeMessage(body: ["type": "terminal-open", "session": "hm-acme-atlas"]) == .terminalOpen(session: atlas))
    #expect(BridgeMessage(body: ["type": "sessions-subscribe"]) == .sessionsSubscribe)
    #expect(BridgeMessage(body: ["type": "sessions-unsubscribe"]) == .sessionsUnsubscribe)
  }

  @Test func parsesABatchKill() {
    let bea = SessionName("hm-acme-bea")!
    #expect(BridgeMessage(body: ["type": "terminal-kill", "id": "all", "sessions": ["hm-acme-atlas", "hm-acme-bea", "hm-acme-atlas"]])
      == .terminalKillMany(id: "all", sessions: [atlas, bea]), "repeats are dropped, in order")
    let most = (1...BridgeMessage.maxKillSessions).map { "hm-acme-a\($0)" }
    if case .terminalKillMany(_, let sessions) = BridgeMessage(body: ["type": "terminal-kill", "sessions": most]) {
      #expect(sessions.count == BridgeMessage.maxKillSessions)
    } else {
      Issue.record("\(BridgeMessage.maxKillSessions) sessions are one batch")
    }
    let bad: [[String: Any]] = [
      ["type": "terminal-kill", "sessions": []],
      ["type": "terminal-kill", "sessions": most + ["hm-acme-more"]],
      ["type": "terminal-kill", "sessions": ["hm-acme-atlas", "acme"]],
      ["type": "terminal-kill", "sessions": ["hm-acme-atlas", 7]],
      ["type": "terminal-kill", "sessions": "hm-acme-atlas"],
      ["type": "terminal-kill", "sessions": NSNull()],
      ["type": "terminal-kill", "session": "hm-acme-atlas", "sessions": ["hm-acme-bea"]],
      ["type": "terminal-kill", "id": 5, "sessions": ["hm-acme-atlas"]],
    ]
    for body in bad {
      #expect(BridgeMessage(body: body) == nil, "\(body)")
    }
  }

  @Test func parsesAnAccountPrepareAndLeavesItsPathsToTheBroker() {
    #expect(BridgeMessage(body: ["type": "account-prepare", "id": "p1", "account": accountFields()])
      == .accountPrepare(id: "p1", account: codexPersonal))
    #expect(BridgeMessage(body: ["type": "account-prepare", "account": accountFields(["homePath": "/Volumes/x/.codex"])])
      == .accountPrepare(id: nil, account: LaunchAccount(id: "a1", driver: .codex, label: "Codex personal", homePath: "/Volumes/x/.codex")))
    let bad: [[String: Any]] = [
      ["type": "account-prepare", "id": "p1"],
      ["type": "account-prepare", "id": "p1", "account": NSNull()],
      ["type": "account-prepare", "id": "p1", "account": "a1"],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["driver": "cursor"])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["homePath": NSNull()])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["id": ""])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["label": " "])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["homePath": ".codex_personal"])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["homePath": "~/.codex_personal/"])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["command": "codex work"])],
      ["type": "account-prepare", "id": "p1", "account": accountFields(["command": 1])],
      ["type": "account-prepare", "id": 5, "account": accountFields()],
      ["type": "account-prepare", "id": "", "account": accountFields()],
    ]
    for body in bad {
      #expect(BridgeMessage(body: body) == nil, "\(body)")
    }
  }

  @Test func anAccountPrepareAndConversationsFindMayNameAHostAndElseMeanThisMac() {
    // docs/remote-hosts.md#accounts and #conversations; docs/terminal-broker.md#conversation-size.
    #expect(BridgeMessage(body: ["type": "account-prepare", "id": "p1", "account": accountFields(), "host": fakeHost.id])
      == .accountPrepare(id: "p1", account: codexPersonal, host: fakeHost.id))
    #expect(BridgeMessage(body: ["type": "account-prepare", "id": "p1", "account": accountFields(), "host": NSNull()])
      == .accountPrepare(id: "p1", account: codexPersonal))
    let agents: [[String: Any]] = [["id": "a1", "name": "Atlas", "worktree": "/Users/me/acme"], ["id": "b1", "name": "Bea", "worktree": NSNull()]]
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": agents])
      == .conversationsFind(id: "c1", host: fakeHost.id, agents: [ConversationAgent(id: "a1", name: "Atlas", worktree: "/Users/me/acme"),
                                                                   ConversationAgent(id: "b1", name: "Bea", worktree: nil)]))
    // No host, or null: this Mac's conversations, which the agent panel asks for.
    let atlas = [ConversationAgent(id: "a1", name: "Atlas", worktree: "/Users/me/acme")]
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "agents": [agents[0]]]) == .conversationsFind(id: "c1", host: nil, agents: atlas))
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": NSNull(), "agents": [agents[0]]])
      == .conversationsFind(id: "c1", host: nil, agents: atlas))
    let bad: [[String: Any]] = [
      ["type": "account-prepare", "id": "p1", "account": accountFields(), "host": "Build Mac"],
      ["type": "account-prepare", "id": "p1", "account": accountFields(), "host": "20000000-0000-4000-8000-00000000000A"],
      ["type": "account-prepare", "id": "p1", "account": accountFields(), "host": 5],
      ["type": "conversations-find", "id": "c1", "host": "x", "agents": agents],
      ["type": "conversations-find", "id": "c1", "host": 5, "agents": agents],
      ["type": "conversations-find", "id": "c1", "host": fakeHost.id],
      ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [["id": "a1", "name": "Atlas", "worktree": 5]]],
      ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [["id": "", "name": "Atlas", "worktree": NSNull()]]],
      ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [["id": "a1", "name": "At\nlas", "worktree": NSNull()]]],
    ]
    for body in bad { #expect(BridgeMessage(body: body) == nil, "\(body)") }
  }

  @Test func conversationsFindMayNameAccountHomesAsTheCatalogStoresThem() {
    // docs/terminal-broker.md#conversation-size: the scan reads them besides ~/.claude* and ~/.codex*.
    let agents: [[String: Any]] = [["id": "a1", "name": "Atlas", "worktree": NSNull()]]
    let atlas = [ConversationAgent(id: "a1", name: "Atlas", worktree: nil)]
    let homes: [[String: Any]] = [["driver": "claude", "path": "~/accounts/claude"], ["driver": "codex", "path": "/Volumes/Work/codex"]]
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "agents": agents, "homes": homes])
      == .conversationsFind(id: "c1", host: nil, agents: atlas, homes: [ConversationHome(driver: .claude, path: "~/accounts/claude"),
                                                                        ConversationHome(driver: .codex, path: "/Volumes/Work/codex")]))
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "agents": agents, "homes": NSNull()])
      == .conversationsFind(id: "c1", host: nil, agents: atlas))
    let tooMany = (0...BrokerLimits.maxConversationHomes).map { ["driver": "codex", "path": "/a/\($0)"] }
    for bad: Any in [[["driver": "cursor", "path": "/a"]], [["driver": "claude", "path": "accounts/claude"]], [["driver": "claude", "path": ""]],
                     [["driver": "claude", "path": "/a/../b"]], [["driver": "claude"]], [["driver": "claude", "path": "/a\u{7}"]], tooMany, "/a", 5] {
      #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "agents": agents, "homes": bad]) == nil, "\(bad)")
    }
  }

  @Test @MainActor func aHostsPrepareAndItsConversationsGoToTheBrokerAndTheirAnswersToThePage() throws {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    router.handle(.accountPrepare(id: "p1", account: codexPersonal, host: fakeHost.id))
    #expect(client.sent == [.accountPrepare(account: codexPersonal, host: fakeHost.id)])
    client.answer(.accountPrepared(AccountPreparation(loggedIn: false)))
    let agents = [ConversationAgent(id: "a1", name: "Atlas", worktree: nil)]
    router.handle(.conversationsFind(id: "c1", host: fakeHost.id, agents: agents))
    #expect(client.sent.last == .conversationsFind(host: fakeHost.id, agents: agents))
    let found = BrokerConversation(cli: "codex", software: "codex2", id: "01a13757-5872-7e90-8bde-22d6bdb43926", cwd: nil, at: 1, host: fakeHost.id)
    client.answer(.conversations(["a1": found]))
    #expect(recorder.delivered == [.accountPrepared(id: "p1", AccountPreparation(loggedIn: false)), .conversationsFound(id: "c1", ["a1": found])])
    let detail = BridgeTerminalEvent.conversationsFound(id: "c1", ["a1": found]).detail
    #expect(detail["type"] as? String == "conversations-found")
    let item = try #require((detail["conversations"] as? [String: [String: Any]])?["a1"])
    #expect(item["host"] as? String == fakeHost.id && item["software"] as? String == "codex2" && item["cwd"] is NSNull)
    #expect(item["size"] == nil, "a conversation with no size has no such key")
    #expect(TerminalTrustGate.refusal(.conversationsFind(id: "c1", host: fakeHost.id, agents: agents))
      == .answer(.error(id: "c1", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
  }

  @Test func recoveryAndCloneMessagesAreParsedWhole() {
    // docs/terminal-broker.md#restart-recovery and docs/remote-hosts.md#launch.
    #expect(BridgeMessage(body: ["type": "recovery-list", "id": "r1"]) == .recoveryList(id: "r1"))
    #expect(BridgeMessage(body: ["type": "recovery-dismiss", "id": "r2", "sessions": ["hm-acme-atlas", "hm-acme-atlas"]])
      == .recoveryDismiss(id: "r2", sessions: [SessionName("hm-acme-atlas")!]))
    #expect(BridgeMessage(body: ["type": "project-clone", "id": "c1", "host": fakeHost.id, "cwd": "/Users/me/acme"])
      == .projectClone(id: "c1", host: fakeHost.id, cwd: "/Users/me/acme"))
    #expect(BridgeMessage(body: ["type": "project-clone-cancel", "id": "c1"]) == .projectCloneCancel(id: "c1"))
    let accounts: [[String: Any]] = [["id": "acc-1", "driver": "claude", "homePath": "~/.claude-work"]]
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [], "accounts": accounts])
      == .conversationsFind(id: "c1", host: fakeHost.id, agents: [],
                            accounts: [ConversationAccount(id: "acc-1", driver: .claude, homePath: "~/.claude-work")]))
    // Restart recovery looks back as far as the lost sessions ran (docs/terminal-broker.md#restart-recovery).
    #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [], "since": 1_700_000_000_000])
      == .conversationsFind(id: "c1", host: fakeHost.id, agents: [], since: 1_700_000_000_000))
    for since: Any in [-1, 1.5, "1700000000000", true] {
      #expect(BridgeMessage(body: ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [], "since": since]) == nil, "\(since)")
    }
    let bad: [[String: Any]] = [
      ["type": "recovery-dismiss", "id": "r2", "sessions": []],
      ["type": "recovery-dismiss", "id": "r2", "sessions": ["nope"]],
      ["type": "project-clone", "host": fakeHost.id, "cwd": "/Users/me/acme"],
      ["type": "project-clone", "id": "c1", "host": fakeHost.id, "cwd": "~/acme"],
      ["type": "project-clone", "id": "c1", "host": "Build Mac", "cwd": "/Users/me/acme"],
      ["type": "project-clone-cancel"],
      ["type": "conversations-find", "id": "c1", "host": fakeHost.id, "agents": [],
       "accounts": [["id": "acc-1", "driver": "cursor", "homePath": ""]]],
    ]
    for body in bad { #expect(BridgeMessage(body: body) == nil, "\(body)") }
  }

  @Test @MainActor func lostSessionsAndClonesGoThroughTheRouterToTheirPage() throws {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let lost = RecordedSession(name: SessionName("hm-acme-atlas")!, project: "acme", agent: "Atlas", host: fakeHost.id, account: "acc-1",
                               driver: .claude, profile: "development", createdAt: 1, lostAt: 2)
    router.handle(.recoveryList(id: "r1"))
    #expect(client.sent == [.recoveryList])
    client.answer(.recovery([lost]))
    router.handle(.recoveryDismiss(id: "r2", sessions: [lost.name]))
    #expect(client.sent.last == .recoveryDismiss(sessions: [lost.name]))
    client.answer(.recovery([]))
    #expect(recorder.delivered == [.recovery(id: "r1", [lost]), .recovery(id: "r2", [])])
    let item = try #require((BridgeTerminalEvent.recovery(id: "r1", [lost]).detail["items"] as? [[String: Any]])?.first)
    #expect(item["name"] as? String == "hm-acme-atlas" && item["host"] as? String == fakeHost.id && item["account"] as? String == "acc-1"
      && item["driver"] as? String == "claude" && item["profile"] as? String == "development" && item["lostAt"] as? Int64 == 2)
    // A push reaches a page that watches sessions only.
    client.push(.recovery([lost]))
    #expect(recorder.delivered.count == 2)
    router.handle(.sessionsSubscribe)
    recorder.delivered = []
    client.push(.recovery([lost]))
    #expect(recorder.delivered == [.recovery(id: nil, [lost])])

    // A clone: its tag is the router's, its progress and answer the page's id.
    recorder.delivered = []
    router.handle(.projectClone(id: "c1", host: fakeHost.id, cwd: "/Users/me/acme"))
    let cloneReply = try #require(client.replies.last ?? nil)
    guard case .clone(let host, let cwd, let tag) = client.sent.last else { Issue.record("no clone"); return }
    #expect(host == fakeHost.id && cwd == "/Users/me/acme")
    client.push(.cloneProgress(tag: tag, text: "Receiving objects:  45%"))
    client.push(.cloneProgress(tag: "other", text: "not ours"))
    router.handle(.projectCloneCancel(id: "c1"))
    #expect(client.sent.last == .cloneCancel(tag: tag))
    cloneReply(.error(code: .internal, message: "The clone was cancelled", stream: nil))
    #expect(recorder.delivered == [.cloneProgress(id: "c1", text: "Receiving objects:  45%"),
                                   .error(id: "c1", code: .internal, message: "The clone was cancelled", stream: nil)])
    // A clone of a page that is gone is stopped.
    recorder.clock += 2
    router.handle(.projectClone(id: "c2", host: fakeHost.id, cwd: "/Users/me/acme"))
    guard case .clone(_, _, let second) = client.sent.last else { Issue.record("no clone"); return }
    router.pageDidChange()
    #expect(client.sent.last == .cloneCancel(tag: second))
    #expect(TerminalTrustGate.refusal(.projectClone(id: "c3", host: fakeHost.id, cwd: "/x"))
      == .answer(.error(id: "c3", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
    // A clone-required failure carries its offer to the page.
    let failure = BrokerLaunchFailure(index: 0, code: .cloneRequired, message: "missing",
                                      clone: BrokerCloneOffer(host: fakeHost.id, cwd: "/Users/me/acme", bytes: nil))
    let errors = BridgeTerminalEvent.launched(id: "l", names: [nil], created: [], errors: [failure]).detail["errors"] as? [[String: Any]]
    let offer = try #require(errors?.first?["clone"] as? [String: Any])
    #expect(offer["host"] as? String == fakeHost.id && offer["cwd"] as? String == "/Users/me/acme" && offer["bytes"] is NSNull)
  }

  @Test @MainActor func thisMacsConversationsGoToTheBrokerWithNoHostAndReachThePageWithTheirSize() throws {
    // The agent panel's conversation size (docs/terminal-broker.md#conversation-size).
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    let agents = [ConversationAgent(id: "a1", name: "Atlas", worktree: "/Users/me/acme")]
    let homes = [ConversationHome(driver: .claude, path: "~/accounts/claude")]
    router.handle(.conversationsFind(id: "c1", host: nil, agents: agents, homes: homes))
    #expect(client.sent == [.conversationsFind(host: nil, agents: agents, homes: homes)], "the account homes go along")
    let found = BrokerConversation(cli: "claude", software: "claude2", id: "c1a2b3c4-0000-4000-8000-000000000001", cwd: "/Users/me/acme",
                                   at: 1_700_000_000_000, host: nil, size: 12_345_678)
    client.answer(.conversations(["a1": found]))
    #expect(recorder.delivered == [.conversationsFound(id: "c1", ["a1": found])])
    let item = try #require((recorder.delivered[0].detail["conversations"] as? [String: [String: Any]])?["a1"])
    #expect(item["size"] as? Int64 == 12_345_678 && item["id"] as? String == found.id)
    #expect(item["host"] == nil, "this Mac's conversation names no host")
    // A host's conversation carries both.
    let remote = BridgeTerminalEvent.conversationsFound(id: "c2", ["a1": found.on(host: fakeHost.id)]).detail
    let remoteItem = try #require((remote["conversations"] as? [String: [String: Any]])?["a1"])
    #expect(remoteItem["host"] as? String == fakeHost.id && remoteItem["size"] as? Int64 == 12_345_678)
    #expect(TerminalTrustGate.refusal(.conversationsFind(id: "c1", host: nil, agents: agents))
      == .answer(.error(id: "c1", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
  }

  @Test @MainActor func anAccountPrepareGoesToTheBrokerAndOnlyItsPageHearsTheAnswer() {
    let client = FakeBrokerClient()
    let recorder = RouterRecorder()
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", now: { recorder.clock },
      deliver: { recorder.delivered.append($0) }, openTerminals: { recorder.opened.append($0) }, scheduler: FakeScheduler()))
    router.handle(.accountPrepare(id: "p1", account: codexPersonal))
    #expect(client.started == 1)
    #expect(client.sent == [.accountPrepare(account: codexPersonal)], "the paths go as the page sent them")
    client.answer(.accountPrepared(AccountPreparation(loggedIn: false)))
    #expect(recorder.delivered == [.accountPrepared(id: "p1", AccountPreparation(loggedIn: false))])
    router.handle(.accountPrepare(id: "p2", account: codexPersonal))
    router.pageDidChange()
    client.answer(.accountPrepared(AccountPreparation(loggedIn: true)))
    #expect(recorder.delivered.count == 1, "an answer for a page that is gone is dropped")
    client.push(.accountPrepared(AccountPreparation(loggedIn: true)))
    #expect(recorder.delivered.count == 1, "an answer nobody asked for is dropped")
  }

  @Test func anAccountPrepareFromAnUnverifiedPageIsRefused() {
    #expect(TerminalTrustGate.refusal(.accountPrepare(id: "p1", account: codexPersonal))
      == .answer(.error(id: "p1", code: .unauthorized, message: TerminalTrustGate.unverifiedMessage, stream: nil)))
  }

  @Test func dropsBadStreamMessages() {
    let bad: [[String: Any]] = [
      ["type": "terminal-attach", "session": "acme", "cols": 80, "rows": 24],
      ["type": "terminal-attach", "session": "hm-acme", "cols": 80],
      ["type": "terminal-attach", "session": "hm-acme", "cols": 80.5, "rows": 24],
      ["type": "terminal-attach", "session": "hm-acme", "cols": true, "rows": 24],
      ["type": "terminal-attach", "session": "hm-acme", "cols": 5000, "rows": 24],
      ["type": "terminal-input", "stream": 0, "data": "aGk="],
      ["type": "terminal-input", "stream": "1", "data": "aGk="],
      ["type": "terminal-input", "stream": 1, "data": ""],
      ["type": "terminal-input", "stream": 1, "data": "not base64!"],
      ["type": "terminal-input", "stream": 1, "data": Data(count: BrokerLimits.maxInputBytes + 1).base64EncodedString()],
      ["type": "terminal-input", "stream": 1],
      ["type": "terminal-resize", "stream": 1, "cols": 0, "rows": 0],
      ["type": "terminal-detach"],
      ["type": "terminal-ack", "stream": 1],
      ["type": "terminal-ack", "stream": 1, "bytes": 0],
      ["type": "terminal-ack", "stream": 1, "bytes": -5],
      ["type": "terminal-ack", "stream": 1, "bytes": 1.5],
      ["type": "terminal-ack", "stream": 1, "bytes": true],
      ["type": "terminal-ack", "stream": 0, "bytes": 1],
      ["type": "terminal-kill", "session": "hm-acme atlas"],
      ["type": "terminal-open", "session": 7],
      ["type": "terminal-shell", "command": "id"],
    ]
    for body in bad {
      #expect(BridgeMessage(body: body) == nil, "\(body)")
    }
    #expect(BridgeMessage(body: ["type": "terminal-input", "stream": 1,
                                 "data": Data(count: BrokerLimits.maxInputBytes).base64EncodedString()]) != nil)
  }

  @Test func parsesATerminalCopyUpToTheLimitInUTF8Bytes() {
    let copy = { (text: Any?) in BridgeMessage(body: ["type": "terminal-copy", "text": text as Any]) }
    #expect(copy("done-42\nline two\t") == .terminalCopy(text: "done-42\nline two\t"))
    #expect(copy("caffè ✓ 🐝") == .terminalCopy(text: "caffè ✓ 🐝"))
    let largest = String(repeating: "a", count: BridgeMessage.maxCopyBytes)
    #expect(copy(largest) == .terminalCopy(text: largest))
    #expect(copy(NSString(string: largest)) == .terminalCopy(text: largest), "as WebKit hands it over")
    // Counted in UTF-8 bytes: "è" is two, so half as many characters reach the limit.
    #expect(copy(String(repeating: "è", count: BridgeMessage.maxCopyBytes / 2)) != nil)
    #expect(copy(String(repeating: "è", count: BridgeMessage.maxCopyBytes / 2) + "a") == nil)
    #expect(copy(largest + "a") == nil)
    for bad: Any? in ["", nil, NSNull(), 42, true, ["done-42"], ["text": "done-42"]] {
      #expect(copy(bad) == nil, "\(String(describing: bad))")
    }
    #expect(BridgeMessage(body: ["type": "terminal-copy"]) == nil)
  }

  @Test @MainActor func aTerminalCopyGoesToTheAppsClipboardOnlyNeverToTheBroker() {
    let client = FakeBrokerClient()
    var copied: [String] = []
    var delivered: [BridgeTerminalEvent] = []
    let router = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", deliver: { delivered.append($0) }, openTerminals: { _ in },
      copy: { copied.append($0) }, scheduler: FakeScheduler()))
    router.handle(.terminalCopy(text: "done-42"))
    #expect(copied == ["done-42"])
    #expect(client.started == 0, "no broker connection for a copy")
    #expect(client.sent.isEmpty)
    #expect(delivered.isEmpty, "never answered")

    // A router with no clipboard drops it, and still sends nothing.
    let clipboardless = TerminalBridgeRouter(client: client, environment: .init(
      home: "/Users/me", tmuxConfigPath: "/tmp/tmux.conf", deliver: { delivered.append($0) }, openTerminals: { _ in },
      scheduler: FakeScheduler()))
    clipboardless.handle(.terminalCopy(text: "done-42"))
    #expect(copied == ["done-42"])
    #expect(client.sent.isEmpty)
    #expect(delivered.isEmpty)
  }
}

struct BridgeTerminalEventTests {
  private func detail(_ event: BridgeTerminalEvent) throws -> [String: Any] {
    let script = event.javaScript
    let prefix = #"window.dispatchEvent(new CustomEvent("hivemind:terminal", {detail: "#
    #expect(script.hasPrefix(prefix))
    #expect(script.hasSuffix("}));"))
    let json = script.dropFirst(prefix.count).dropLast(4)
    return try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
  }

  @Test func encodesEveryEventAsJSONDetail() throws {
    let status = try detail(.status(tmux: .missing, broker: .connected))
    #expect(status["type"] as? String == "terminal-status")
    #expect(status["tmux"] as? String == "missing")
    #expect(status["broker"] as? String == "connected")

    let sessions = try detail(.sessions([BrokerSession(name: atlas, project: "acme", agent: nil, alive: true, attached: 1, createdAt: 42)]))
    let item = try #require((sessions["items"] as? [[String: Any]])?.first)
    #expect(item["name"] as? String == "hm-acme-atlas")
    #expect(item["agent"] is NSNull)
    #expect(item["alive"] as? Bool == true)
    #expect(item["createdAt"] as? Int == 42)

    let launched = try detail(.launched(id: "r", names: [atlas, nil], created: [atlas],
                                        errors: [BrokerLaunchFailure(index: 1, code: .cwdMissing, message: "gone")]))
    #expect(launched["type"] as? String == "terminal-launched")
    #expect((launched["names"] as? [Any])?.count == 2)
    #expect((launched["names"] as? [Any])?.last is NSNull)
    #expect(((launched["errors"] as? [[String: Any]])?.first?["code"]) as? String == "cwd-missing")

    let output = try detail(.output(stream: 3, data: Data([0x1B, 0, 0xFF])))
    #expect(output["data"] as? String == Data([0x1B, 0, 0xFF]).base64EncodedString())
    #expect(try detail(.exit(stream: 3, status: nil))["status"] is NSNull)
    #expect(try detail(.attached(id: nil, stream: 3, session: atlas))["id"] is NSNull)
    #expect(try detail(.killed(id: "k", session: atlas))["type"] as? String == "terminal-killed")
    let many = try detail(.killedMany(id: "all", sessions: [atlas],
                                      errors: [BridgeKillFailure(session: SessionName("hm-acme-bea")!, code: .noSuchSession, message: "gone")]))
    #expect(many["type"] as? String == "terminal-killed")
    #expect(many["id"] as? String == "all")
    #expect(many["session"] == nil)
    #expect(many["sessions"] as? [String] == ["hm-acme-atlas"])
    #expect((many["errors"] as? [[String: String]]) == [["session": "hm-acme-bea", "code": "no-such-session", "message": "gone"]])
    let error = try detail(.error(id: "a", code: .noSuchSession, message: "</script>\u{2028}", stream: nil))
    #expect(error["message"] as? String == "</script>\u{2028}")
  }

  @Test func encodesTheAccountPreparedAnswerWithOkAndTheErrorOnlyWhenThereIsOne() throws {
    let ready = try detail(.accountPrepared(id: "p1", AccountPreparation(loggedIn: true)))
    #expect(ready["type"] as? String == "account-prepared")
    #expect(ready["id"] as? String == "p1")
    #expect(ready["ok"] as? Bool == true)
    #expect(ready["loggedIn"] as? Bool == true)
    #expect(ready["error"] == nil)
    let failed = try detail(.accountPrepared(id: nil, AccountPreparation(loggedIn: false, error: "Move it away.")))
    #expect(failed["id"] is NSNull)
    #expect(failed["ok"] as? Bool == false)
    #expect(failed["loggedIn"] as? Bool == false)
    #expect(failed["error"] as? String == "Move it away.")
    #expect(BridgeTerminalEvent(BrokerEventFrame(id: "b-3", .accountPrepared(AccountPreparation(loggedIn: false))), id: "p1")
      == .accountPrepared(id: "p1", AccountPreparation(loggedIn: false)))
  }

  @Test func neverSplicesRawTextIntoTheScript() throws {
    let message = "\"}}); alert(1); ({\"\u{2028}"
    let event = BridgeTerminalEvent.error(id: nil, code: .internal, message: message, stream: nil)
    #expect(!event.javaScript.contains("\u{2028}"))
    #expect(try detail(event)["message"] as? String == message)
  }

  @Test func mapsBrokerEventsForThePage() {
    #expect(BridgeTerminalEvent(BrokerEventFrame(.welcome(version: 1, tmuxPath: nil))) == nil)
    #expect(BridgeTerminalEvent(BrokerEventFrame(id: "b-7", .attached(stream: 1, session: atlas)), id: "page-1")
      == .attached(id: "page-1", stream: 1, session: atlas))
    #expect(BridgeTerminalEvent(BrokerEventFrame(.output(stream: 1, data: Data("x".utf8)))) == .output(stream: 1, data: Data("x".utf8)))
    #expect(BridgeTerminalEvent(BrokerEventFrame(.error(code: .tmuxMissing, message: "m", stream: nil)), id: "p")
      == .error(id: "p", code: .tmuxMissing, message: "m", stream: nil))
  }

  @Test func theNativeCommandsStillDispatchAsBefore() {
    #expect(BridgeCommand.navigate(hash: "#/c/general").javaScript
      == ##"window.dispatchEvent(new CustomEvent("hivemind:native", {detail: {"command":"navigate","hash":"#\/c\/general"}}));"##)
  }
}
