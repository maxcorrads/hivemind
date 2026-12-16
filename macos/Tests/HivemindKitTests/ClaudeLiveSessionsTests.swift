import Foundation
import Testing
@testable import HivemindKit

// The Claude live-session check (docs/accounts.md, "Live sessions") over fake config directories under the temp dir.
// A live record names this test process, whose pid answers signal 0; the injected process-start reader says when it
// started, so a record with another start is a reused pid.

private let session = "5c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99"
private let me = getpid()
/// As `ps` prints it, with the day padded; the reader below gives it squeezed.
private let started = "Mon Oct  5 14:03:07 2026"

/// A process-start reader for which this process started at `start`, and no other process exists.
private func reader(_ start: String = "Mon Oct 5 14:03:07 2026") -> (Int32) -> String? {
  { $0 == me ? start : nil }
}

/// Writes `<directory>/sessions/<name>` (`<pid>.json` by default) with Claude's keys.
private func writeRecord(in directory: String, name: String? = nil, pid: Int32 = me, sessionId: String = session,
                         cwd: String = "/Users/me/acme", pidDomain: String? = "darwin", procStart: String? = started) throws {
  var object: [String: Any] = ["pid": Int(pid), "sessionId": sessionId, "cwd": cwd, "kind": "interactive", "status": "busy"]
  if let pidDomain { object["pidDomain"] = pidDomain }
  if let procStart { object["procStart"] = procStart }
  let folder = directory + "/sessions"
  try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
  try JSONSerialization.data(withJSONObject: object).write(to: URL(fileURLWithPath: folder + "/" + (name ?? "\(pid).json")))
}

/// `path` with its links resolved, as realpath(3) gives it.
private func realPath(_ path: String) -> String {
  guard let resolved = realpath(path, nil) else { return path }
  defer { free(resolved) }
  return String(cString: resolved)
}

/// Runs `body` with a fresh fake home at its real path, `<root>/.claude` and a second config directory
/// `<root>/.claude-personal` (neither created); the temp folder is removed afterwards.
private func withTrees(_ body: (String, ClaudeLiveSessions.Directory, ClaudeLiveSessions.Directory) throws -> Void) throws {
  let root = try temporaryHome().resolvingSymlinksInPath()
  defer { try? FileManager.default.removeItem(at: root) }
  try body(root.path, .init(path: root.path + "/.claude", label: "Claude"), .init(path: root.path + "/.claude-personal", label: "Claude personal"))
}

struct ClaudeLiveSessionsTests {
  @Test func aSessionLiveUnderAnotherAccountIsHeld() throws {
    try withTrees { _, shared, other in
      try writeRecord(in: other.path)
      let holder = try ClaudeLiveSessions(processStart: reader()).holder(of: .session(session), cwd: "/x", in: [shared, other])
      #expect(holder == ClaudeLiveSessions.Holder(sessionID: session, label: "Claude personal"))
    }
  }

  @Test func aRecordIsLiveOnlyForTheMacProcessThatWroteIt() throws {
    try withTrees { _, shared, _ in
      let check = ClaudeLiveSessions(processStart: reader())
      func held() throws -> Bool { try check.holder(of: .session(session), cwd: "/x", in: [shared]) != nil }
      try writeRecord(in: shared.path)
      #expect(try held())
      try writeRecord(in: shared.path, pidDomain: "darwin:host")
      #expect(try !held())
      try writeRecord(in: shared.path, pidDomain: nil)
      #expect(try !held())
      try writeRecord(in: shared.path, procStart: "Tue Oct 6 09:00:00 2026")
      #expect(try !held(), "a reused pid")
      try writeRecord(in: shared.path, procStart: nil)
      #expect(try !held())
      try writeRecord(in: shared.path, name: "\(me).json", pid: 2_000_000_000)
      #expect(try !held(), "no such process")
      for pid: Int32 in [0, 1, -1] {
        try writeRecord(in: shared.path, name: "\(me).json", pid: pid)
        #expect(try !held(), "pid \(pid)")
      }
      try writeRecord(in: shared.path)
      #expect(try ClaudeLiveSessions(processStart: { _ in nil }).holder(of: .session(session), cwd: "/x", in: [shared]) == nil)
    }
  }

  @Test func anotherSessionIsNotHeld() throws {
    try withTrees { _, shared, other in
      try writeRecord(in: other.path, sessionId: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0")
      #expect(try ClaudeLiveSessions(processStart: reader()).holder(of: .session(session), cwd: "/x", in: [shared, other]) == nil)
    }
  }

  @Test func continueIsHeldByALiveSessionInTheSameFolderByRealpath() throws {
    try withTrees { root, shared, other in
      let acme = root + "/acme", beta = root + "/beta"
      for folder in [acme, beta] { try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true) }
      try FileManager.default.createSymbolicLink(atPath: root + "/link", withDestinationPath: acme)
      try writeRecord(in: shared.path, cwd: root + "/link")
      let check = ClaudeLiveSessions(processStart: reader())
      #expect(try check.holder(of: .latest, cwd: acme, in: [other, shared]) == ClaudeLiveSessions.Holder(sessionID: session, label: "Claude"))
      #expect(try check.holder(of: .latest, cwd: beta, in: [other, shared]) == nil)
    }
  }

  @Test func onlyNumberedJSONRecordsAreRead() throws {
    try withTrees { _, shared, _ in
      // Each holds a live record; none is a `<pid>.json`, so none is opened as one.
      for name in ["\(me).0123456789abcdef.key", "abc.json", "\(me).json.tmp", ".\(me).json"] {
        try writeRecord(in: shared.path, name: name)
      }
      #expect(try ClaudeLiveSessions(processStart: reader()).holder(of: .session(session), cwd: "/x", in: [shared]) == nil)
    }
  }

  @Test func aRecordThatDoesNotParseIsSkipped() throws {
    try withTrees { _, shared, _ in
      try writeRecord(in: shared.path)
      try Data("{\"pid\":".utf8).write(to: URL(fileURLWithPath: shared.path + "/sessions/12.json"))
      try Data("[1]".utf8).write(to: URL(fileURLWithPath: shared.path + "/sessions/13.json"))
      try writeRecord(in: shared.path, name: "14.json", sessionId: session + "-other")
      #expect(try ClaudeLiveSessions(processStart: reader()).holder(of: .session(session), cwd: "/x", in: [shared])?.label == "Claude")
    }
  }

  @Test func missingDirectoriesHoldNothing() throws {
    try withTrees { _, shared, other in
      let check = ClaudeLiveSessions(processStart: reader())
      #expect(try check.holder(of: .session(session), cwd: "/x", in: [shared, other]) == nil)
      try FileManager.default.createDirectory(atPath: shared.path, withIntermediateDirectories: true)
      #expect(try check.holder(of: .latest, cwd: "/Users/me/acme", in: [shared, other]) == nil)
    }
  }

  @Test func anUnreadableSessionsFolderRefusesTheLaunch() throws {
    try withTrees { _, shared, other in
      try writeRecord(in: other.path)
      let folder = other.path + "/sessions"
      try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: folder)
      defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder) }
      #expect(throws: BrokerProtocolError(.internal, "Cannot check `\(folder)`: Permission denied")) {
        try ClaudeLiveSessions(processStart: reader()).holder(of: .session(session), cwd: "/x", in: [shared, other])
      }
    }
  }

  @Test func resumeAndContinueFlagsOfAClaudeCommandAreChecked() {
    #expect(ClaudeLiveSessions.resumed(in: "claude --resume \(session)") == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude -r \(session)") == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude --resume=\(session)") == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude --resume \"\(session)\"") == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude --continue") == .latest)
    #expect(ClaudeLiveSessions.resumed(in: "claude -c") == .latest)
    #expect(ClaudeLiveSessions.resumed(in: "cd '/x y' && /opt/homebrew/bin/claude --model opus -r \(session)") == .session(session))
    #expect(ClaudeLiveSessions.resumed(
      in: "HIVEMIND_ROLE='worker' claude --model opus -c --mcp-config '{\"a\":\"b c\"}' -- 'You are -c --resume x'") == .latest)
  }

  @Test func theCommandAClaudeAccountNamesRunsClaudeSoItsResumeIsChecked() {
    // docs/accounts.md, "Command": the launch runs the account's command in Claude's place, with Claude's options.
    let work = LaunchAccount(id: "a1", driver: .claude, label: "Work", homePath: "", command: "claude-work")
    let byPath = LaunchAccount(id: "a2", driver: .claude, label: "Path", homePath: "", command: "/opt/tools/claude-work")
    let launch = "HIVEMIND_ROLE='worker' claude-work ${HIVEMIND_CLAUDE_SETTINGS:+--settings} --model opus --resume \(session) --mcp-config '{}' -- 'prompt -c'"
    #expect(ClaudeLiveSessions.resumed(in: launch, account: work) == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude-work -c", account: work) == .latest)
    #expect(ClaudeLiveSessions.resumed(in: "cd '/x y' && /opt/tools/claude-work -r \(session)", account: byPath) == .session(session))
    #expect(ClaudeLiveSessions.resumed(in: "claude --resume \(session)", account: work) == .session(session), "claude itself still counts")
    // Without the account, or with another account's command, the word is not Claude.
    #expect(ClaudeLiveSessions.resumed(in: launch) == nil)
    #expect(ClaudeLiveSessions.resumed(in: launch, account: byPath) == nil)
    #expect(ClaudeLiveSessions.resumed(in: launch, account: LaunchAccount(id: "a3", driver: .claude, label: "Plain", homePath: "")) == nil)
    // A Codex account's command is not Claude, whatever its options look like.
    let codex = LaunchAccount(id: "a4", driver: .codex, label: "Codex", homePath: "", command: "claude-work")
    #expect(ClaudeLiveSessions.resumed(in: launch, account: codex) == nil)
    // New sessions and forks stay unchecked under the account's command too.
    #expect(ClaudeLiveSessions.resumed(in: "claude-work --model opus", account: work) == nil)
    #expect(ClaudeLiveSessions.resumed(in: "claude-work --resume \(session) --fork-session", account: work) == nil)
    #expect(ClaudeLiveSessions.resumed(in: "claude-work -- '--resume \(session)'", account: work) == nil)
  }

  /// A worker template's permission profile (docs/worker-templates.md#permissions) puts Hivemind's own CLI before Claude,
  /// to write the settings file: its words, `claude-settings` included, are one quoted word, so Claude is still found.
  @Test func aPermissionProfileSettingsStepBeforeClaudeIsSkipped() {
    let local = "hivemind_claude_settings=\"$(HIVEMIND_HOME='/Users/me/.hivemind/clients' '/opt/node' '/opt/hivemind/bin/hivemind.mjs' "
      + "claude-settings development)\" && HIVEMIND_ROLE='worker' claude --settings \"$hivemind_claude_settings\" --resume \(session) "
      + "--mcp-config '{\"a\":\"b c\"}' -- 'prompt'"
    #expect(ClaudeLiveSessions.resumed(in: local) == .session(session))
    let remote = "hivemind_claude_settings=\"$(HIVEMIND_HOME=~/'Library/Application Support/Hivemind/clients' "
      + "~/'Library/Application Support/Hivemind/remote/1.2.3/node' "
      + "~/'Library/Application Support/Hivemind/remote/1.2.3/server/bin/hivemind.mjs' claude-settings full)\" && "
      + "HIVEMIND_ROLE='worker' claude-work --settings \"$hivemind_claude_settings\" -- 'prompt'"
    #expect(ClaudeLiveSessions.resumed(in: remote) == nil, "an alias is not Claude, and a new session is not checked")
    let fresh = local.replacingOccurrences(of: "--resume \(session) ", with: "")
    #expect(ClaudeLiveSessions.resumed(in: fresh) == nil)
    // An account's command after the settings step is found the same way.
    let work = LaunchAccount(id: "a1", driver: .claude, label: "Work", homePath: "", command: "claude-work")
    let wrapped = local.replacingOccurrences(of: "HIVEMIND_ROLE='worker' claude ", with: "HIVEMIND_ROLE='worker' claude-work ")
    #expect(ClaudeLiveSessions.resumed(in: wrapped, account: work) == .session(session))
  }

  @Test func newSessionsPickersForksAndOtherCommandsAreNotChecked() {
    for command in [
      "claude", "claude --model opus", "claude --resume", "claude --resume --model opus", "claude -r",
      "claude -- '--resume \(session)'", "claude 'say -c, then --continue'", "claude -- -c",
      "claude --resume \(session) --fork-session", "claude --fork-session -c",
      "codex resume \(session)", "claude-work -c", "echo -c; claude", "claude; ls -c", "claude | grep -c x",
      "zsh -c 'claude'",
    ] {
      #expect(ClaudeLiveSessions.resumed(in: command) == nil, "\(command)")
    }
  }

  @Test func theDirectoryIsTheLaunchAccountsOwn() {
    func claude(_ label: String, home: String = "") -> LaunchAccount {
      LaunchAccount(id: label, driver: .claude, label: label, homePath: home)
    }
    typealias Directory = ClaudeLiveSessions.Directory
    #expect(ClaudeLiveSessions.directories(for: nil, home: "/Users/a") == [Directory(path: "/Users/a/.claude", label: "/Users/a/.claude")])
    let codex = LaunchAccount(id: "c", driver: .codex, label: "Codex", homePath: "~/.codex-2")
    #expect(ClaudeLiveSessions.directories(for: codex, home: "/Users/a") == [Directory(path: "/Users/a/.claude", label: "/Users/a/.claude")])
    #expect(ClaudeLiveSessions.directories(for: claude("Claude"), home: "/Users/a") == [Directory(path: "/Users/a/.claude", label: "Claude")])
    #expect(ClaudeLiveSessions.directories(for: claude("Personal", home: "~/.claude-personal"), home: "/Users/a/")
      == [Directory(path: "/Users/a/.claude-personal", label: "Personal")])
    #expect(ClaudeLiveSessions.directories(for: claude("Work", home: "/Users/a/.claude-work"), home: "/Users/a")
      == [Directory(path: "/Users/a/.claude-work", label: "Work")])
  }

  /// A former shadow account (#475): its folder's `projects` links to its tree's, and migration 73 left the link.
  private func link(_ folder: String, to tree: String) throws {
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: folder + "/projects", withDestinationPath: tree + "/projects")
  }

  @Test func theFoldersThatShareALaunchsTranscriptsAreReadToo() throws {
    try withTrees { root, shared, _ in
      typealias Directory = ClaudeLiveSessions.Directory
      let outside = root + "/accounts/claude shadow"
      try FileManager.default.createDirectory(atPath: shared.path + "/projects", withIntermediateDirectories: true)
      try link(root + "/.claude-work", to: shared.path)
      try link(root + "/.claude-other", to: shared.path)
      try link(outside, to: shared.path)
      try FileManager.default.createDirectory(atPath: root + "/.claude-new", withIntermediateDirectories: true)
      let tree = root + "/accounts/tree"
      try FileManager.default.createDirectory(atPath: tree + "/projects", withIntermediateDirectories: true)
      try link(root + "/.claude-solo", to: tree)
      func sharing(_ path: String) -> [String] {
        ClaudeLiveSessions.sharingTranscripts(with: [Directory(path: path, label: "Launch")], home: root).map(\.path)
      }
      // From a former shadow: each ~/.claude* folder on the same transcripts, its tree among them.
      #expect(sharing(root + "/.claude-work") == [root + "/.claude-work", shared.path, root + "/.claude-other"])
      #expect(sharing(outside) == [outside, shared.path, root + "/.claude-other", root + "/.claude-work"])
      // From the tree: each ~/.claude* folder linked to it (a link from elsewhere is not found from here).
      #expect(sharing(shared.path) == [shared.path, root + "/.claude-other", root + "/.claude-work"])
      // A tree that is no ~/.claude* folder is found through the link, at its real path.
      #expect(sharing(root + "/.claude-solo") == [root + "/.claude-solo", realPath(tree)])
      #expect(sharing(tree) == [tree, root + "/.claude-solo"])
      // No transcripts: only itself.
      #expect(sharing(root + "/.claude-new") == [root + "/.claude-new"])
      #expect(sharing(root + "/.claude-missing") == [root + "/.claude-missing"])
      let found = ClaudeLiveSessions.sharingTranscripts(with: [Directory(path: root + "/.claude-work", label: "Work")], home: root + "/")
      #expect(found == [Directory(path: root + "/.claude-work", label: "Work"), Directory(path: shared.path, label: shared.path),
                        Directory(path: root + "/.claude-other", label: root + "/.claude-other")], "named by their paths")
    }
  }

  @Test func theKernelsStartTimeIsWhatPsPrints() throws {
    let ps = Process()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-o", "lstart=", "-p", "\(me)"]
    ps.environment = ["TZ": "UTC", "LC_ALL": "C"]
    let output = Pipe()
    ps.standardOutput = output
    try ps.run()
    let printed = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    ps.waitUntilExit()
    #expect(ClaudeLiveSessions.systemProcessStart(me) == printed.split(whereSeparator: \.isWhitespace).joined(separator: " "))
    #expect(ClaudeLiveSessions.systemProcessStart(2_000_000_000) == nil)
  }
}

/// The broker's side: an item that resumes a live Claude session fails before any of it runs, and the other items start.
@MainActor
struct ClaudeLiveSessionsBrokerTests {
  /// A broker whose Mac home is a fake under the temp dir, at its real path, where this process started at `started`.
  func harness() throws -> (BrokerHarness, root: URL) {
    let root = try temporaryHome().resolvingSymlinksInPath()
    let h = BrokerHarness()
    h.home = root.path
    h.processStart = reader()
    return (h, root)
  }

  let personal = LaunchAccount(id: "a1", driver: .claude, label: "Claude personal", homePath: "~/.claude-personal")
  let primary = LaunchAccount(id: "a2", driver: .claude, label: "Claude", homePath: "")
  let second = SessionName("hm-acme-new-1")!

  func refusal(_ label: String) -> BrokerLaunchFailure {
    BrokerLaunchFailure(index: 0, code: .internal,
                        message: "launches[0].command: Claude session `\(session)` is already open in another process (account `\(label)`).")
  }

  @Test func resumingASessionLiveUnderItsAccountFailsOnlyItsItem() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude-personal")
    await h.start()
    let (transport, connection) = await h.client()
    let resume = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                  command: "claude --resume \(session)", account: personal)
    await h.send(connection, .launch([resume, brokerLaunch(nil)]))
    #expect(transport.events().first == .launched(names: [nil, second], created: [second], errors: [refusal("Claude personal")]))
    #expect(h.tmux.calls("new-session").count == 1)
  }

  @Test func resumingALiveSessionThroughTheAccountsOwnCommandFailsItsItemToo() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude")
    await h.start()
    let (transport, connection) = await h.client()
    let wrapped = LaunchAccount(id: "a2", driver: .claude, label: "Claude", homePath: "", command: "claude-work")
    let resume = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                  command: "HIVEMIND_ROLE='worker' claude-work --resume \(session) -- 'prompt'", account: wrapped)
    await h.send(connection, .launch([resume, brokerLaunch(nil)]))
    #expect(transport.events().first == .launched(names: [nil, second], created: [second], errors: [refusal("Claude")]))
    #expect(h.tmux.calls("new-session").count == 1)
    // A new session under the same command starts, and runs the command as the launch built it.
    let fresh = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                 command: "HIVEMIND_ROLE='worker' claude-work -- 'prompt'", account: wrapped)
    await h.send(connection, .launch([fresh]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
    #expect(h.tmux.calls("new-session").last?.contains { $0.contains("HIVEMIND_ROLE='worker' claude-work -- 'prompt'") } == true)
  }

  @Test func aSessionLiveUnderAnotherAccountsDirectoryIsNotTheLaunchs() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude-personal")
    await h.start()
    let (transport, connection) = await h.client()
    let resume = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                  command: "claude --resume \(session)", account: primary)
    await h.send(connection, .launch([resume]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []), "each account reads its own directory")
  }

  @Test func withoutAnAccountAResumeOfALiveSessionRunsAsBefore() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude")
    await h.start()
    let (transport, connection) = await h.client()
    await h.send(connection, .launch([brokerLaunch("Atlas", command: "claude --resume \(session)")]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []), "no account, no check: Claude decides")
  }

  // Parallel Claude accounts are allowed (docs/accounts.md, "Parallel accounts"): #319's "one Claude account at a time"
  // limit is dropped, so a live session of one account does not hold back a new session of another.
  @Test func aSecondAccountStartsANewSessionWhileAnotherAccountsSessionIsLive() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude")
    let store = LaunchSecretStore(folder: HivemindPaths(home: root).launchSecrets)
    h.secretStore = store
    await h.start()
    let (transport, connection) = await h.client()
    let launch = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                  command: "claude", account: personal)
    await h.send(connection, .launch([launch]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
    #expect(h.tmux.calls("new-session").count == 1)
    let written = try FileManager.default.contentsOfDirectory(atPath: store.folder.path)
    #expect(written.count == 1)
    #expect(try String(contentsOfFile: store.folder.appendingPathComponent(written[0]).path, encoding: .utf8)
      == "CLAUDE_CONFIG_DIR=\(root.path)/.claude-personal\n", "it runs under its own config folder")
  }

  @Test func continuingInTheFolderOfALiveSessionFailsAndANewSessionThereStarts() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude", cwd: "/Users/me/acme")
    await h.start()
    let (transport, connection) = await h.client()
    let resume = try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                                  command: "claude --continue", account: primary)
    await h.send(connection, .launch([resume, brokerLaunch(nil, command: "claude")]))
    #expect(transport.events().first == .launched(names: [nil, second], created: [second], errors: [refusal("Claude")]))
  }

  // A former shadow account (#475) is an account in its own folder whose `projects` still links to its tree's: a
  // session live under either holds the same transcripts.
  @Test func aSessionLiveUnderAFolderSharingTheTranscriptsIsHeldEitherWay() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    let tree = root.path + "/.claude", former = root.path + "/.claude-work"
    try FileManager.default.createDirectory(atPath: tree + "/projects", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: former, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: former + "/projects", withDestinationPath: tree + "/projects")
    let work = LaunchAccount(id: "a3", driver: .claude, label: "Claude work", homePath: "~/.claude-work")
    await h.start()
    let (transport, connection) = await h.client()
    func resume(_ account: LaunchAccount) throws -> BrokerLaunch {
      try BrokerLaunch(project: "acme", agent: "Atlas", title: "Acme - Atlas", cwd: "/Users/me/acme",
                       command: "claude --resume \(session)", account: account)
    }
    try writeRecord(in: tree)
    await h.send(connection, .launch([try resume(work)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [refusal(tree)]))
    try FileManager.default.removeItem(atPath: tree + "/sessions")
    try writeRecord(in: former)
    await h.send(connection, .launch([try resume(primary)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [refusal(former)]))
    #expect(h.tmux.calls("new-session").isEmpty)
    // Once the folder has its own transcripts, it holds nothing of the tree's.
    try FileManager.default.removeItem(atPath: former + "/projects")
    try FileManager.default.createDirectory(atPath: former + "/projects", withIntermediateDirectories: true)
    await h.send(connection, .launch([try resume(primary)]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
  }

  @Test func resumingASessionWhoseProcessIsGoneStarts() async throws {
    let (h, root) = try harness()
    defer { try? FileManager.default.removeItem(at: root) }
    try writeRecord(in: root.path + "/.claude", procStart: "Tue Oct  6 09:00:00 2026")
    await h.start()
    let (transport, connection) = await h.client()
    await h.send(connection, .launch([brokerLaunch("Atlas", command: "claude --resume \(session)")]))
    let atlas = SessionName("hm-acme-atlas")!
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
  }
}
