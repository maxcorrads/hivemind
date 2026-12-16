import Foundation
import Testing
@testable import HivemindKit

// Launch on a host (docs/remote-hosts.md#launch), end to end on this Mac: the broker runs its host scripts through the
// fake `ssh` (FakeSSH), which runs each one with `sh -c` under a temp remote HOME, and the host's tmux is a fake one in
// the temp folder (FakeRemoteTmux): no real host, tmux server, login or home is ever reached.

private let atlas = SessionName("hm-acme-atlas")!
private let thread = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"
private let runtimeFolder = "Library/Application Support/Hivemind/remote/9.9.9"

/// A tmux in the fake host's files: its sessions in `~/.fake-tmux/sessions` (list-sessions' lines), the script each
/// new session would run in `~/.fake-tmux/script-<name>`, and every call in `~/.fake-tmux/calls`. Its attach-session
/// prints the session and TERM, then echoes one line typed into it. For Wake up, every session's pane is "%1" (the
/// first one listed); its screen is `~/.fake-tmux/screen` when there is one, else Codex's composer holding what was
/// pasted into it (`~/.fake-tmux/typed-<name>`); each Return is a line of `~/.fake-tmux/returns-<name>`. An exact kill's
/// if-shell removes the session its condition names, with that creation time.
private let fakeTmuxScript = #"""
  #!/bin/sh
  state="$HOME/.fake-tmux"
  mkdir -p "$state"
  printf '%s\n' "$*" >> "$state/calls"
  [ "$1" = -u ] && shift
  [ "$1" = -L ] && shift 2
  if [ "$1" = -f ]; then printf '%s\n' "$2" > "$state/conf"; shift 2; fi
  command=$1; shift
  target() { while [ $# -gt 0 ]; do if [ "$1" = -t ]; then printf '%s' "${2#=}"; return; fi; shift; done; }
  case $command in
    list-sessions)
      [ -f "$state/sessions" ] || { echo "no server running on /private/tmp/tmux-501/hivemind" >&2; exit 1; }
      cat "$state/sessions"; exit 0 ;;
    has-session)
      name=$(target "$@")
      grep -q "^$name|" "$state/sessions" 2>/dev/null && exit 0
      echo "can't find session: $name" >&2; exit 1 ;;
    attach-session)
      name=$(target "$@")
      grep -q "^$name|" "$state/sessions" 2>/dev/null || { echo "can't find session: $name" >&2; exit 1; }
      printf 'attached %s TERM=%s\n' "$name" "$TERM"
      IFS= read -r line && printf 'typed %s\n' "$line"
      exit 0 ;;
    display-message)
      t=$(target "$@")
      case $t in
        %*) line=$(head -n 1 "$state/sessions" 2>/dev/null) ;;
        *) n=${t%:}; line=$(grep "^$n|" "$state/sessions" 2>/dev/null) ;;
      esac
      [ -n "$line" ] || { echo "|||||"; exit 0; }
      name=${line%%|*}; rest=${line#*|}; created=${rest%%|*}
      printf '%%1|%s|%s|0|0|codex\n' "$name" "$created"
      case " $* " in
        *" capture-pane "*)
          if [ -f "$state/screen" ]; then cat "$state/screen"; else
            typed=$(cat "$state/typed-$name" 2>/dev/null)
            printf '› %s\n\n  100%% context left · ? for shortcuts\n' "${typed:-Ask Codex to do anything}"
          fi ;;
      esac
      exit 0 ;;
    set-buffer|if-shell)
      text= cond= then=
      [ "$command" = if-shell ] && cond=$4 && then=$5
      while [ "$command" = set-buffer ] && [ $# -gt 0 ]; do
        case $1 in
          --) text=$2; shift 2 ;;
          if-shell) cond=$5; break ;;
          *) shift ;;
        esac
      done
      name=$(printf '%s' "$cond" | sed -n 's/.*session_name},\([^}]*\)}.*/\1/p')
      created=$(printf '%s' "$cond" | sed -n 's/.*session_created},\([0-9]*\)}.*/\1/p')
      case $then in
        kill-session*)
          grep -q "^$name|$created|" "$state/sessions" 2>/dev/null || { echo hivemind-kill-changed; exit 0; }
          grep -v "^$name|" "$state/sessions" > "$state/next"; mv "$state/next" "$state/sessions"; echo hivemind-kill-killed; exit 0 ;;
      esac
      grep -q "^$name|$created|" "$state/sessions" 2>/dev/null || { echo hivemind-wake-changed; exit 0; }
      if [ "$command" = set-buffer ]; then printf '%s' "$text" >> "$state/typed-$name"; echo hivemind-wake-typed
      else echo enter >> "$state/returns-$name"; echo hivemind-wake-entered; fi
      exit 0 ;;
    delete-buffer)
      exit 0 ;;
    kill-session)
      name=$(target "$@")
      if grep -q "^$name|" "$state/sessions" 2>/dev/null; then
        grep -v "^$name|" "$state/sessions" > "$state/next"; mv "$state/next" "$state/sessions"; exit 0
      fi
      echo "can't find session: $name" >&2; exit 1 ;;
    new-session)
      name= project= agent= script=
      while [ $# -gt 0 ]; do
        case $1 in
          -s) name=$2; shift 2 ;;
          -lic) script=$2; shift 2 ;;
          @hivemind_project) project=$2; shift 2 ;;
          @hivemind_agent) agent=$2; shift 2 ;;
          *) shift ;;
        esac
      done
      if grep -q "^$name|" "$state/sessions" 2>/dev/null; then echo "duplicate session: $name" >&2; exit 1; fi
      printf '%s|1700000000|0|0|%s|%s\n' "$name" "$project" "$agent" >> "$state/sessions"
      printf '%s' "$script" > "$state/script-$name"
      exit 0 ;;
  esac
  echo "unknown command: $command" >&2
  exit 1
  """#

/// The broker's hosts over the fake ssh: each script runs as HostsService runs it, `RemoteRuntime.remote` over the
/// host's `commandSpec`, with SSHProcessRunner.
@MainActor
final class ShellHosts: BrokerRemoteHosts {
  let ssh: FakeSSH
  var hosts: [BrokerRemoteHost]
  var scripts: [String] = []
  /// What the broker said of each list: the host and why it failed (nil when it succeeded).
  var listings: [ListingReport] = []

  init(ssh: FakeSSH, hosts: [BrokerRemoteHost]) {
    self.ssh = ssh
    self.hosts = hosts
  }

  var brokerHosts: [BrokerRemoteHost] { hosts }

  /// What ssh says when it fails from now on (it cannot reach the host); nil while it works.
  var failing: String?

  func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    scripts.append(script)
    return await SSHProcessRunner().run(ssh.transport(fail: failing).commandSpec(fakeHost, command: RemoteRuntime.remote(script)),
                                        stdin: stdin, timeout: timeout)
  }

  func terminalSpec(onHost id: String, command: String) -> LaunchSpec? {
    hosts.contains { $0.id == id } ? ssh.transport().terminalSpec(fakeHost, command: command) : nil
  }

  func run(onHost id: String, script: String, input: LaunchSpec, timeout: TimeInterval) async -> SSHResult {
    scripts.append(script)
    return await SSHProcessRunner().run(ssh.transport().commandSpec(fakeHost, command: RemoteRuntime.remote(script)),
                                        input: input, timeout: timeout)
  }

  func stream(onHost id: String, script: String, stdin: Data, timeout: TimeInterval,
              line: @escaping @MainActor (String) -> Void) async -> SSHResult {
    scripts.append(script)
    return await SSHProcessRunner().stream(ssh.transport().commandSpec(fakeHost, command: RemoteRuntime.remote(script)),
                                           stdin: stdin, timeout: timeout, line: line)
  }

  func listed(host id: String, failure: String?) { listings.append(ListingReport(host: id, failure: failure)) }
}

struct ListingReport: Equatable {
  let host: String
  let failure: String?
}

/// One ready host whose every command fails as an ssh that cannot reach it does.
@MainActor
private final class UnreachableHosts: BrokerRemoteHosts {
  var listings: [ListingReport] = []
  var brokerHosts: [BrokerRemoteHost] {
    [BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: true, runtimeFolder: runtimeFolder)]
  }

  func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    SSHResult(status: 255, stderr: "ssh: connect to host mini.local port 22: Operation timed out\n")
  }

  func terminalSpec(onHost id: String, command: String) -> LaunchSpec? { nil }
  func listed(host id: String, failure: String?) { listings.append(ListingReport(host: id, failure: failure)) }
}

/// A broker with one host, Build Mac, whose home is FakeSSH's remote home, and a project folder there.
@MainActor
struct RemoteFixture {
  let ssh: FakeSSH
  let hosts: ShellHosts
  let h = BrokerHarness()
  let tmuxPath: String

  init(ready: Bool = true, hosts count: Int = 1) throws {
    ssh = try FakeSSH()
    tmuxPath = ssh.root.appendingPathComponent("bin/fake-tmux").path
    try Data(fakeTmuxScript.utf8).write(to: URL(fileURLWithPath: tmuxPath))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: tmuxPath)
    hosts = ShellHosts(ssh: ssh, hosts: count == 0 ? [] : [
      BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: ready, runtimeFolder: runtimeFolder)])
    try FileManager.default.createDirectory(atPath: project, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: support, withIntermediateDirectories: true)
    h.remoteHosts = hosts
    h.remoteTmux = RemoteTmuxLookup(candidates: [tmuxPath], searchPath: false)
    let codexPath = ssh.root.appendingPathComponent("bin/fake-codex").path
    try Data(fakeCodexScript.utf8).write(to: URL(fileURLWithPath: codexPath))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: codexPath)
    h.remoteCodex = RemoteCodexLookup(shell: ["/bin/zsh", "-c"], codex: codexPath)
    h.accountIdentity = identities
    h.home = ssh.root.appendingPathComponent("this mac", isDirectory: true).path
  }

  let identities = FakeAccountIdentity()

  /// Logs `directory` (under the host's home) in to Codex as `email`: an `auth.json`, and what the fake codex answers.
  func logInCodex(_ directory: String, email: String = FakeAccountIdentity.email) throws {
    let folder = home + "/" + directory
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: URL(fileURLWithPath: folder + "/auth.json"))
    try Data(codexAccountJSON(email: email).utf8).write(to: URL(fileURLWithPath: folder + "/fake-account"))
  }

  /// Logs `configFile` (under the host's home) in to Claude as `uuid`.
  func logInClaude(_ configFile: String, uuid: String = FakeAccountIdentity.uuid) throws {
    let file = URL(fileURLWithPath: home + "/" + configFile)
    try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["oauthAccount": ["accountUuid": uuid, "emailAddress": "user@example.com"],
                                                "mcpServers": ["x": ["env": ["TOKEN": "fake-secret"]]]]).write(to: file)
  }

  var home: String { ssh.remoteHome.path }
  var project: String { home + "/acme" }
  var support: String { home + "/Library/Application Support/Hivemind" }
  var secrets: String { support + "/launch-secrets" }
  var state: String { home + "/.fake-tmux" }

  func launch(_ agent: String? = "Atlas", cwd: String? = nil, command: String = "codex",
              environment: LaunchEnvironment? = nil, account: LaunchAccount? = nil, host: String? = fakeHost.id) throws -> BrokerLaunch {
    try BrokerLaunch(project: "acme", agent: agent, title: "Acme - \(agent ?? "new")", cwd: cwd ?? project, command: command,
                     environment: environment, account: account, host: host)
  }

  /// The host's launch files.
  func launchFiles() -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: secrets)) ?? []).sorted().map { secrets + "/" + $0 }
  }

  func read(_ path: String) -> String? { try? String(contentsOfFile: path, encoding: .utf8) }

  func seed(_ lines: [String]) throws {
    try FileManager.default.createDirectory(atPath: state, withIntermediateDirectories: true)
    try Data((lines.joined(separator: "\n") + "\n").utf8).write(to: URL(fileURLWithPath: state + "/sessions"))
  }

  func remove() { ssh.remove() }
}

private func mode(_ path: String) -> mode_t {
  var info = stat()
  return lstat(path, &info) == 0 ? info.st_mode & 0o7777 : 0
}

/// A git repository with one commit, for a host to clone; git runs with a home of its own, so no user config applies.
private func makeOrigin(at path: String) throws {
  for arguments in [["init", "--quiet", path], ["-C", path, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                                                "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "first"]] {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
    process.arguments = arguments
    process.environment = ["PATH": "/usr/bin:/bin", "HOME": (path as NSString).deletingLastPathComponent, "GIT_CONFIG_NOSYSTEM": "1"]
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    try #require(process.terminationStatus == 0)
  }
}

@MainActor
@Suite(.serialized)
struct RemoteHostLaunchTests {
  @Test func aLaunchOnAHostRunsThereWithItsVariablesOnStdinOnly() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    await r.h.start()
    let (transport, connection) = await r.h.client()
    let launch = try r.launch(environment: LaunchEnvironment(["TASK_ENV": "env-value", "TASK_TOKEN": "sk-secret-value"]))
    await r.h.send(connection, .launch([launch]), id: "go")
    #expect(transport.take().first == BrokerEventFrame(id: "go", .launched(names: [atlas], created: [atlas], errors: [])))
    #expect(r.h.tmux.calls("new-session").isEmpty, "nothing starts on this Mac")

    // The launch file: on the host, 0600, written from stdin; its values are on no command line.
    let files = r.launchFiles()
    try #require(files.count == 1)
    #expect(r.read(files[0]) == "TASK_ENV=env-value\nTASK_TOKEN=sk-secret-value\n")
    #expect(mode(files[0]) == 0o600)
    #expect(mode(r.secrets) == 0o700)
    let argv = r.ssh.calls().joined(separator: "\n")
    #expect(!argv.contains("sk-secret-value") && !argv.contains("env-value"))
    #expect(!r.hosts.scripts.joined().contains("sk-secret-value"))
    // The same TmuxCommand, with the host's tmux and its runtime's config; the script loads and deletes that file.
    let script = try #require(r.read(r.state + "/script-hm-acme-atlas"))
    #expect(script == TmuxCommand.script(cwd: r.project, command: "codex", environmentFile: LaunchEnvironmentFile(path: files[0])))
    #expect(r.read(r.state + "/conf") == r.home + "/" + runtimeFolder + "/tmux.conf\n")

    // Listed with its host.
    await r.h.send(connection, .sessionsList, id: "list")
    #expect(transport.take().first == BrokerEventFrame(id: "list", .sessions([BrokerSession(
      name: atlas, project: "acme", agent: "Atlas", alive: true, attached: 0, createdAt: 1_700_000_000_000, host: fakeHost.id)])))
  }

  @Test func namesAreUniqueAcrossHostsAndARunningAgentIsReusedWhereItRuns() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-new-1|1700000000|0|0|acme|", "hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    // Two launches on this Mac: the new agent skips the host's new-1, and Atlas runs on the host already.
    await r.h.send(connection, .launch([brokerLaunch(nil), brokerLaunch("Atlas")]))
    let second = SessionName("hm-acme-new-2")!
    #expect(transport.events().first == .launched(names: [second, atlas], created: [second], errors: []))
    #expect(r.h.tmux.calls("new-session").count == 1)
    // And a new agent on the host takes the next free number there too.
    await r.h.send(connection, .launch([try r.launch(nil)]))
    #expect(transport.events().first == .launched(names: [SessionName("hm-acme-new-3")!], created: [SessionName("hm-acme-new-3")!], errors: []))
  }

  @Test func aHostWithoutTheProjectAsksBeforeCloningWithItsSize() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let target = r.home + "/work/acme"
    r.h.origins[target] = "https://git.example.com/acme.git"
    r.h.repositorySizes[target] = 12 * 1024 * 1024
    try FileManager.default.createDirectory(atPath: r.home + "/work", withIntermediateDirectories: true)
    try Data().write(to: URL(fileURLWithPath: r.home + "/work/file"))
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch(cwd: target), try r.launch("Bea", cwd: r.home + "/nowhere"),
                                        try r.launch("Cy", cwd: r.home + "/work/file")]))
    guard case .launched(let names, let created, let errors) = transport.events().first else { Issue.record("no answer"); return }
    #expect(names == [nil, nil, nil])
    #expect(created.isEmpty)
    // Nothing is cloned without Human: the failure carries what a clone would take.
    #expect(errors.first == BrokerLaunchFailure(index: 0, code: .cloneRequired,
      message: "launches[0].cwd: `\(target)` is missing on Build Mac; clone the project there first",
      clone: BrokerCloneOffer(host: fakeHost.id, cwd: target, bytes: 12 * 1024 * 1024)))
    #expect(!FileManager.default.fileExists(atPath: target))
    #expect(errors[1] == BrokerLaunchFailure(index: 1, code: .cwdMissing,
      message: "launches[1].cwd: not a folder on Build Mac, and this Mac's copy has no origin to clone it from"))
    #expect(errors[2] == BrokerLaunchFailure(index: 2, code: .cwdMissing, message: "launches[2].cwd: not a folder on Build Mac"))
    #expect(r.h.tmux.calls("new-session").isEmpty && r.read(r.state + "/calls")?.contains("new-session") != true)
    // The offer reaches the page with the failure (docs/terminal-broker.md#bridge).
    let line = try BrokerEventFrame(.launched(names: [nil], created: [], errors: [errors[0]])).line()
    guard case .launched(_, _, let decoded) = try BrokerEventFrame.decode(line.dropLast()).event else { Issue.record("no decode"); return }
    #expect(decoded == [errors[0]])
  }

  @Test func theCloneSizeIsThisMacsCheckoutPacksAndLooseObjects() {
    let output = "count: 491\nsize: 3288\nin-pack: 12737\npacks: 3\nsize-pack: 11909\nprune-packable: 0\ngarbage: 0\nsize-garbage: 0\n"
    #expect(RemoteHostScripts.repositoryBytes(countObjects: output) == Int64((3288 + 11909) * 1024))
    #expect(RemoteHostScripts.repositoryBytes(countObjects: "fatal: not a git repository\n") == nil)
    #expect(RemoteHostScripts.cloneProgress("hivemind-clone-progress Receiving objects:  45%") == "Receiving objects:  45%")
    #expect(RemoteHostScripts.cloneProgress("Receiving objects") == nil)
    #expect(RemoteHostScripts.parseClone("noise\nhivemind-clone-failed fatal: no such repo\n") == .failed("fatal: no such repo"))
    #expect(RemoteHostScripts.parseClone("hivemind-clone-progress x\n") == nil)
  }

  @Test func credentialsInThisMacsOriginNeverReachTheHost() async throws {
    // docs/remote-hosts.md#launch: the host clones with its own credentials.
    #expect(RemoteHostScripts.cloneOrigin("https://x-access-token:ghp_secret@git.example.com/acme.git") == "https://git.example.com/acme.git")
    #expect(RemoteHostScripts.cloneOrigin("https://ghp_secret@git.example.com:8443/acme.git?x=1") == "https://git.example.com:8443/acme.git?x=1")
    #expect(RemoteHostScripts.cloneOrigin("HTTP://user:p%40ss@git.example.com/a") == "HTTP://git.example.com/a")
    #expect(RemoteHostScripts.cloneOrigin("ssh://git:secret@git.example.com/acme.git") == "ssh://git@git.example.com/acme.git")
    #expect(RemoteHostScripts.cloneOrigin("ssh://git@git.example.com:2222/acme.git") == "ssh://git@git.example.com:2222/acme.git")
    #expect(RemoteHostScripts.cloneOrigin("git@git.example.com:team/acme.git") == "git@git.example.com:team/acme.git")
    #expect(RemoteHostScripts.cloneOrigin("https://git.example.com/user@team/acme.git") == "https://git.example.com/user@team/acme.git")
    #expect(RemoteHostScripts.cloneOrigin(" https://git.example.com/acme.git ") == "https://git.example.com/acme.git")
    #expect(RemoteHostScripts.cloneOrigin("https://git.example.com/a\nb") == nil)
    #expect(RemoteHostScripts.cloneOrigin("") == nil)
    #expect(RemoteHostScripts.redactingCredentials("fatal: repository 'https://u:tok@git.example.com/a.git/' not found")
      == "fatal: repository 'https://git.example.com/a.git/' not found")
    #expect(RemoteHostScripts.cloneProgress("hivemind-clone-progress Cloning from https://tok@git.example.com/a.git")
      == "Cloning from https://git.example.com/a.git")
    #expect(RemoteHostScripts.parseClone("hivemind-clone-failed fatal: https://tok@h.example/x\n") == .failed("fatal: https://h.example/x"))

    // What reaches the host is the URL without them, on stdin.
    let r = try RemoteFixture()
    defer { r.remove() }
    let git = r.ssh.root.appendingPathComponent("bin/fake-git").path
    try Data("""
      #!/bin/sh
      echo "$4" > "$HOME/origin-seen"
      mkdir -p "$5/.git"
      """.utf8).write(to: URL(fileURLWithPath: git))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: git)
    r.h.remoteGit = git
    let target = r.home + "/work/acme"
    r.h.origins[target] = "https://x-access-token:ghp_secret@git.example.com/acme.git"
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .clone(host: fakeHost.id, cwd: target, tag: "t"), id: "c")
    #expect(transport.take().last == BrokerEventFrame(id: "c", .cloned(host: fakeHost.id, cwd: target)))
    #expect(r.read(r.home + "/origin-seen") == "https://git.example.com/acme.git\n")
    #expect(!r.ssh.calls().joined(separator: "\n").contains("ghp_secret"))
    #expect(!r.h.logs.joined(separator: "\n").contains("ghp_secret"))
    #expect(r.h.logs.contains("[broker] Build Mac: cloning \(target) (the origin's credentials stay on this Mac)"))
  }

  @Test func aConfirmedCloneRelaysItsProgressThenTheLaunchStartsThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let origin = r.ssh.root.appendingPathComponent("origin repo").path
    try makeOrigin(at: origin)
    let target = r.home + "/work/deep/acme"
    r.h.origins[target] = origin
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .clone(host: fakeHost.id, cwd: target, tag: "t1"), id: "c")
    let frames = transport.take()
    #expect(frames.last == BrokerEventFrame(id: "c", .cloned(host: fakeHost.id, cwd: target)))
    let progress = frames.compactMap { frame -> String? in if case .cloneProgress("t1", let text) = frame.event { text } else { nil } }
    #expect(progress.first == "Cloning into '\(target)'...", "git's own progress, pushed with the tag, naming the project folder")
    #expect(frames.dropLast().allSatisfy { $0.id == nil }, "progress is pushed, not an answer")
    #expect(FileManager.default.fileExists(atPath: target + "/.git"), "cloned at the same path")
    #expect(try FileManager.default.contentsOfDirectory(atPath: r.home + "/work/deep") == ["acme"], "no staging folder is left")
    // The origin went on stdin, never into a script.
    #expect(!r.hosts.scripts.joined().contains(origin))
    await r.h.send(connection, .launch([try r.launch(cwd: target)]))
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))

    // A failed clone says git's reason and leaves nothing behind; a second clone of a folder that is there is a no-op.
    let missing = r.home + "/work/gone/acme"
    r.h.origins[missing] = r.ssh.root.appendingPathComponent("no such repo").path
    await r.h.send(connection, .clone(host: fakeHost.id, cwd: missing, tag: "t2"), id: "f")
    guard case .error(let code, let message, _) = transport.take().last?.event else { Issue.record("no error"); return }
    #expect(code == .internal)
    #expect(message.hasPrefix("cannot clone the project into `\(missing)` on Build Mac: "))
    #expect(!FileManager.default.fileExists(atPath: r.home + "/work/gone"), "the parents it created go too")
    await r.h.send(connection, .clone(host: fakeHost.id, cwd: target, tag: "t3"), id: "again")
    #expect(transport.take().last == BrokerEventFrame(id: "again", .cloned(host: fakeHost.id, cwd: target)))
  }

  @Test func aCloneWhoseConnectionFallsSilentStopsByItselfAndRemovesWhatItCloned() throws {
    // The connection dropped without the host noticing: the broker's heartbeat stops arriving on stdin, which stays open.
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("hm-clone-silence-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let git = root.appendingPathComponent("fake-git").path
    try Data("""
      #!/bin/sh
      touch "$5/partial"
      exec sleep 60
      """.utf8).write(to: URL(fileURLWithPath: git))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: git)
    let target = root.appendingPathComponent("work/acme").path
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/sh")
    process.arguments = ["-c", RemoteHostScripts.clone(cwd: target, git: git, silence: 1)]
    let input = Pipe(), output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    try process.run()
    defer { try? input.fileHandleForWriting.close() }
    try input.fileHandleForWriting.write(contentsOf: Data("https://git.example.com/acme.git\n".utf8))
    let started = Date()
    let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    #expect(text.hasSuffix("hivemind-clone-cancelled\n"), "\(text)")
    #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("work").path), "nothing it created is left")
    #expect(Date().timeIntervalSince(started) < 20)
    #expect(RemoteHostScripts.clone(cwd: target).hasSuffix(" 'git' \(RemoteHostScripts.cloneSilence)\n"))
  }

  /// Runs the clone script for `target` with the fake `git`; `during` runs once `ready` says the clone is under way,
  /// then stdin closes when `cancel`, else stays open until the script ends. What the script printed.
  private func runClone(_ target: String, git: String, cancel: Bool, ready: () -> Bool, during: () throws -> Void) throws -> String {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/sh")
    process.arguments = ["-c", RemoteHostScripts.clone(cwd: target, git: git, silence: 0)]
    let input = Pipe(), output = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    try process.run()
    try input.fileHandleForWriting.write(contentsOf: Data("https://git.example.com/acme.git\n".utf8))
    for _ in 0..<400 where !ready() { Thread.sleep(forTimeInterval: 0.025) }
    try during()
    if cancel { try input.fileHandleForWriting.close() }
    let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    if !cancel { try? input.fileHandleForWriting.close() }
    return text
  }

  @Test func aCloneAppearsWholeAndRemovesOnlyTheStagingFolderItMade() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("hm-clone-stage-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root.appendingPathComponent("work"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let target = root.appendingPathComponent("work/acme").path
    let stageFile = root.appendingPathComponent("stage").path
    let release = root.appendingPathComponent("release").path
    // A git that clones into the folder it is given, says where, and waits for the test before it finishes.
    let git = root.appendingPathComponent("fake-git").path
    try Data("""
      #!/bin/sh
      mkdir -p "$5/.git" && touch "$5/README"
      echo "$5" > '\(stageFile)'
      while [ ! -e '\(release)' ]; do sleep 0.05; done
      """.utf8).write(to: URL(fileURLWithPath: git))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: git)
    let staged = { (try? String(contentsOfFile: stageFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) }
    func reset() {
      try? FileManager.default.removeItem(atPath: stageFile)
      try? FileManager.default.removeItem(atPath: release)
    }

    // Complete: the project folder appears only at the end, with what git cloned, and no staging folder is left.
    var text = try runClone(target, git: git, cancel: false, ready: { staged() != nil }) {
      #expect(!FileManager.default.fileExists(atPath: target), "no launch can start in a half-cloned folder")
      #expect(staged()?.hasPrefix(root.appendingPathComponent("work/.acme.hivemind-clone-").path) == true)
      FileManager.default.createFile(atPath: release, contents: nil)
    }
    #expect(text.hasSuffix("hivemind-cloned\n"), "\(text)")
    #expect(FileManager.default.fileExists(atPath: target + "/README"))
    #expect(try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("work").path) == ["acme"])

    // Something put at the path while it cloned is left alone; the clone is removed instead.
    try FileManager.default.removeItem(atPath: target)
    reset()
    text = try runClone(target, git: git, cancel: false, ready: { staged() != nil }) {
      try FileManager.default.createDirectory(atPath: target, withIntermediateDirectories: false)
      FileManager.default.createFile(atPath: target + "/mine", contents: nil)
      FileManager.default.createFile(atPath: release, contents: nil)
    }
    #expect(text.hasSuffix("hivemind-clone-failed something was put at \(target) while cloning; it was left alone\n"), "\(text)")
    #expect(FileManager.default.fileExists(atPath: target + "/mine") && !FileManager.default.fileExists(atPath: target + "/README"))
    #expect(try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("work").path) == ["acme"])

    // The staging folder was moved away and something else put in its place: cancelling removes neither.
    try FileManager.default.removeItem(atPath: target)
    reset()
    let moved = root.appendingPathComponent("moved").path
    var replaced = ""
    text = try runClone(target, git: git, cancel: true, ready: { staged() != nil }) {
      replaced = try #require(staged())
      try FileManager.default.moveItem(atPath: replaced, toPath: moved)
      try FileManager.default.createDirectory(atPath: replaced, withIntermediateDirectories: false)
      FileManager.default.createFile(atPath: replaced + "/unrelated", contents: nil)
    }
    #expect(text.hasSuffix("hivemind-clone-cancelled\n"), "\(text)")
    #expect(FileManager.default.fileExists(atPath: replaced + "/unrelated"), "what the script did not make is never removed")
    #expect(FileManager.default.fileExists(atPath: moved + "/README"))
    #expect(!FileManager.default.fileExists(atPath: target))
  }

  @Test func aCancelledOrAbandonedCloneStopsOnTheHostAndRemovesWhatItCloned() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    // A git that prints progress, writes into the folder, and leaves a child running in its process group.
    let git = r.ssh.root.appendingPathComponent("bin/fake-git").path
    try Data("""
      #!/bin/sh
      name=$(basename "$4" .git)
      echo "Cloning into '$5'..."
      printf 'Receiving objects:  10%% (1/10)\\r'
      touch "$5/partial"
      echo "$5" > "$HOME/stage-$name"
      sleep 60 &
      echo $! > "$HOME/child-$name.pid"
      wait
      """.utf8).write(to: URL(fileURLWithPath: git))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: git)
    r.h.remoteGit = git
    for name in ["one", "two"] { r.h.origins[r.home + "/work/\(name)"] = "https://git.example.com/\(name).git" }
    await r.h.start()
    let (transport, connection) = await r.h.client()

    func waitFor(_ condition: () -> Bool) async {
      for _ in 0..<400 where !condition() { try? await Task.sleep(for: .milliseconds(25)) }
    }
    func staged(_ name: String) -> String? {
      r.read(r.home + "/stage-\(name)")?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func childAlive(_ name: String) -> Bool {
      guard let text = r.read(r.home + "/child-\(name).pid"), let pid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
        return false
      }
      return kill(pid, 0) == 0
    }

    // Cancelled: the host stops git's whole group and removes the folder and the parent it created.
    connection.received(try BrokerRequestFrame(id: "c1", .clone(host: fakeHost.id, cwd: r.home + "/work/one", tag: "one")).line())
    var seen: [BrokerEventFrame] = []
    await waitFor {
      seen += transport.take()
      return seen.contains { if case .cloneProgress("one", let text) = $0.event { text.hasPrefix("Receiving objects") } else { false } }
        && staged("one").map { FileManager.default.fileExists(atPath: $0 + "/partial") } == true && childAlive("one")
    }
    #expect(childAlive("one"), "the clone runs")
    #expect(!FileManager.default.fileExists(atPath: r.home + "/work/one"), "the project folder appears only once the clone is complete")
    #expect(staged("one")?.hasPrefix(r.home + "/work/.one.hivemind-clone-") == true)
    // Neither a second clone of the folder nor a launch in it gets in while it runs.
    let refusedClone = BrokerEventFrame(id: "c1b", .error(code: .internal,
      message: "`\(r.home)/work/one` is already being cloned on Build Mac", stream: nil))
    let refusedLaunch = BrokerEventFrame(id: "l1", .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0,
      code: .internal, message: "launches[0].cwd: `\(r.home)/work/one` is being cloned on Build Mac; launch again once the clone is done")]))
    connection.received(try BrokerRequestFrame(id: "c1b", .clone(host: fakeHost.id, cwd: r.home + "/work/one", tag: "again")).line())
    connection.received(try BrokerRequestFrame(id: "l1", .launch([try r.launch(cwd: r.home + "/work/one")])).line())
    await waitFor {
      seen += transport.take()
      return seen.contains(refusedClone) && seen.contains(refusedLaunch)
    }
    #expect(seen.contains(refusedClone))
    #expect(seen.contains(refusedLaunch))
    connection.received(try BrokerRequestFrame(.cloneCancel(tag: "one")).line())
    await r.h.broker.settle()
    seen += transport.take()
    #expect(seen.last == BrokerEventFrame(id: "c1", .error(code: .internal,
      message: "The clone was cancelled; Build Mac removed what it had cloned", stream: nil)))
    #expect(!FileManager.default.fileExists(atPath: r.home + "/work"), "nothing it created is left")
    #expect(!childAlive("one"), "its process group is gone")

    // Abandoned: the client went away, so nobody waits for the clone.
    connection.received(try BrokerRequestFrame(id: "c2", .clone(host: fakeHost.id, cwd: r.home + "/work/two", tag: "two")).line())
    await waitFor { childAlive("two") }
    #expect(childAlive("two"))
    connection.closed()
    await r.h.broker.settle()
    #expect(!FileManager.default.fileExists(atPath: r.home + "/work"))
    #expect(!childAlive("two"))
    #expect(r.h.logs.contains("[broker] Build Mac: clone of \(r.home)/work/two cancelled"))
  }

  @Test func aHostSessionAttachesInAStreamOverTheMasterAndIsKilledThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    _ = transport.take()
    await r.h.send(connection, .attach(session: atlas, size: TerminalSize(columns: 120, rows: 40)!), id: "a")
    #expect(transport.take() == [BrokerEventFrame(id: "a", .attached(stream: 1, session: atlas))])
    let terminal = try #require(r.h.spawner.terminals.first)
    let spec = terminal.spec
    // The PTY runs ssh -tt over the host's master to the host's tmux and its runtime's tmux.conf.
    let tmux = TmuxCommand(executable: r.tmuxPath, configPath: "\(r.home)/\(runtimeFolder)/tmux.conf")
    let remote = RemoteRuntime.remote(tmux.attachShellLine(atlas))
    #expect(spec.executable == r.ssh.executable.path)
    #expect(spec.arguments == r.ssh.transport().terminalSpec(fakeHost, command: remote).arguments)
    #expect(Array(spec.arguments.suffix(7)) == ["-o", "LogLevel=ERROR", "-e", "none", "-tt", "user@mini.local", remote])
    #expect(spec.size == TerminalSize(columns: 120, rows: 40))
    #expect(spec.environment["TERM"] == "xterm-256color")
    #expect(spec.environment["TMUX"] == nil)
    #expect(r.h.tmux.calls("has-session").isEmpty, "this Mac's tmux is never asked")
    #expect(r.read(r.state + "/calls")?.contains("has-session -t =hm-acme-atlas") == true, "the host is, first")

    // Its frames are a local stream's: output batched, input passed through as typed.
    terminal.print("hello from the host")
    await r.h.advance(BrokerLimits.outputBatchInterval)
    #expect(transport.events() == [.output(stream: 1, data: Data("hello from the host".utf8))])
    await r.h.send(connection, .input(stream: 1, data: Data("~.\r".utf8)))
    #expect(terminal.input == [Data("~.\r".utf8)])

    // What the PTY runs reaches the host's attach-session, through the fake ssh.
    let ran = await SSHProcessRunner().run(LaunchSpec(executable: URL(fileURLWithPath: spec.executable), arguments: spec.arguments,
                                                      environment: spec.environment), stdin: Data("whoami\n".utf8), timeout: 20)
    #expect(ran.status == 0)
    #expect(ran.stdout == "attached hm-acme-atlas TERM=xterm-256color\ntyped whoami\n")
    #expect(r.read(r.state + "/calls")?.contains("-u -L hivemind -f \(r.home)/\(runtimeFolder)/tmux.conf attach-session -t =hm-acme-atlas") == true)
    #expect(r.ssh.calls().last?.contains("-o LogLevel=ERROR -e none -tt user@mini.local") == true)

    // Detaching ends ssh, as it ends tmux attach here; the session runs on, and a kill ends it on its host.
    await r.h.send(connection, .detach(stream: 1), id: "d")
    #expect(terminal.terminated == 1)
    #expect(transport.take() == [BrokerEventFrame(id: "d", .exit(stream: 1, status: nil))])
    await r.h.send(connection, .kill(session: atlas), id: "k")
    #expect(transport.take().first == BrokerEventFrame(id: "k", .killed(session: atlas)))
    #expect(r.read(r.state + "/sessions") == "", "killed on the host")
    #expect(r.h.tmux.calls("kill-session").isEmpty, "never on this Mac")
    await r.h.send(connection, .kill(session: atlas), id: "again")
    #expect(transport.take().first.map { errorCode($0.event) } == .noSuchSession)
  }

  @Test func aWakeOfAHostSessionListsItThereAgainThenTypesItsLineAndReturnIntoItsPaneThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    let wake = { (token: String) in
      try BrokerWake(expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_000_000), project: "acme", agent: "Atlas",
                     text: "Hivemind: wake up; read your mail", token: token, issuedAt: 1_000_000_000)
    }
    await r.h.send(connection, .wake(session: atlas, try wake("wake-0000001")), id: "w")
    #expect(transport.take().first == BrokerEventFrame(id: "w", .woken(session: atlas, outcome: .sent)))
    #expect(r.read(r.state + "/typed-hm-acme-atlas") == "Hivemind: wake up; read your mail")
    #expect(r.read(r.state + "/returns-hm-acme-atlas") == "enter\n")
    #expect(r.h.tmux.calls("display-message").isEmpty && r.h.tmux.calls("set-buffer").isEmpty && r.h.tmux.calls("if-shell").isEmpty,
            "never on this Mac")
    // A prompt on the host's screen: nothing more is typed.
    try Data("Would you like to run the following command?\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n".utf8)
      .write(to: URL(fileURLWithPath: r.state + "/screen"))
    await r.h.send(connection, .wake(session: atlas, try wake("wake-0000002")), id: "prompt")
    #expect(transport.events().first.map(errorCode) == .notReady)
    try FileManager.default.removeItem(atPath: r.state + "/screen")
    // Another session took the name on the host since: listed again first, it is refused and nothing is typed.
    try r.seed(["hm-acme-atlas|1700000099|0|0|acme|Atlas"])
    await r.h.send(connection, .wake(session: atlas, try wake("wake-0000003")), id: "again")
    #expect(transport.take().first.map { errorCode($0.event) } == .noSuchSession)
    #expect(r.read(r.state + "/typed-hm-acme-atlas") == "Hivemind: wake up; read your mail")
  }

  @Test func aPromptCheckOfAHostSessionReadsItsPaneThereAndTypesNothing() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let expect = BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_000_000)
    try Data("Would you like to run the following command?\n\n  $ make deploy\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n".utf8)
      .write(to: URL(fileURLWithPath: r.state + "/screen"))
    #expect(await r.h.broker.checkPrompt(atlas, expect: expect)
            == .prompt(text: "Would you like to run the following command?\n$ make deploy\n› 1. Yes, proceed (y)\n2. No (esc)",
                       rule: "prompt.would-you-like"))
    #expect(r.h.logs.contains { $0.hasPrefix("[broker] prompt check of hm-acme-atlas on Build Mac: prompt (rule prompt.would-you-like") })
    #expect(r.h.tmux.calls("display-message").isEmpty, "never on this Mac")
    #expect(r.read(r.state + "/typed-hm-acme-atlas") == nil && r.read(r.state + "/returns-hm-acme-atlas") == nil, "nothing typed")
    // Another session took the name since: not the one asked about.
    try FileManager.default.removeItem(atPath: r.state + "/screen")
    r.h.scheduler.clock = r.h.scheduler.clock.addingTimeInterval(PromptCheck.minInterval)
    #expect(await r.h.broker.checkPrompt(atlas, expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_099_000))
            == .unknown(rule: "session.changed"))
  }

  @Test func anExactKillOfAHostSessionListsItThereAgainThenKillsItOnlyWhileItsPaneIsStillThatSessions() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    // Another session took the name on the host since the page saw it: listed again first, nothing is killed.
    await r.h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_699_999_999_000)),
                   id: "old")
    #expect(transport.take().first.map { errorCode($0.event) } == .noSuchSession)
    #expect(r.read(r.state + "/sessions")?.contains("hm-acme-atlas") == true)
    await r.h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_000_000)),
                   id: "k")
    #expect(transport.take().first == BrokerEventFrame(id: "k", .killed(session: atlas)))
    #expect(r.read(r.state + "/sessions") == "", "killed on the host")
    let calls = r.read(r.state + "/calls") ?? ""
    #expect(calls.contains("display-message -p -t =hm-acme-atlas:") && calls.contains("if-shell -F -t %1"), "by its pane, guarded")
    #expect(!calls.contains("kill-session -t =hm-acme-atlas"), "never by name")
    #expect(r.h.tmux.calls("if-shell").isEmpty && r.h.tmux.calls("kill-session").isEmpty, "never on this Mac")
  }

  @Test func whenAHostCannotBeListedNowItsLastListNeverVouchesForAWakeOrAnExactStop() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    #expect(transport.events().first.map { if case .sessions(let items) = $0 { items.map(\.name) } else { [] } } == [atlas],
            "listed once, the session is known")
    // The host stops answering: the last list stays, but proves nothing about which session holds the name now.
    r.hosts.failing = "ssh: connect to host mini.local port 22: Operation timed out"
    let wake = try BrokerWake(expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_000_000), project: "acme",
                              agent: "Atlas", text: "Hivemind: wake up", token: "wake-0000001", issuedAt: 1_000_000_000)
    await r.h.send(connection, .wake(session: atlas, wake), id: "w")
    #expect(transport.events().first == .error(code: .internal,
      message: "the sessions of Build Mac could not be listed just now, so nothing was typed into hm-acme-atlas", stream: nil))
    await r.h.send(connection, .killExact(session: atlas, expect: BrokerSessionExpectation(host: fakeHost.id, createdAt: 1_700_000_000_000)),
                   id: "k")
    #expect(transport.events().first == .error(code: .internal,
      message: "the sessions of Build Mac could not be listed just now, so hm-acme-atlas was not stopped", stream: nil))
    #expect(r.read(r.state + "/typed-hm-acme-atlas") == nil && r.read(r.state + "/sessions")?.contains("hm-acme-atlas") == true,
            "nothing typed, nothing stopped")
  }

  @Test func aHostSessionNotListedYetIsFoundThereAndOneThatEndedIsNoSuchSession() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    await r.h.start()
    let (transport, connection) = await r.h.client()
    // Started on the host since its last list: this Mac's tmux has no such session, so the hosts are listed again and
    // it is found there.
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.send(connection, .attach(session: atlas, size: TerminalSize(columns: 80, rows: 24)!), id: "a")
    #expect(transport.take() == [BrokerEventFrame(id: "a", .attached(stream: 1, session: atlas))])
    #expect(r.h.tmux.calls("has-session").count == 1, "this Mac first")
    // Ended on the host since its last list: refused as here, and nothing spawned.
    try r.seed(["hm-acme-bea|1700000000|0|0|acme|Bea"])
    await r.h.send(connection, .attach(session: atlas, size: TerminalSize(columns: 80, rows: 24)!), id: "b")
    #expect(transport.take() == [BrokerEventFrame(id: "b", .error(code: .noSuchSession, message: "no session hm-acme-atlas", stream: nil))])
    #expect(r.h.spawner.terminals.count == 1)
    await r.h.send(connection, .attachCommand(session: atlas), id: "c")
    #expect(errorCode(transport.take().first?.event) == .noSuchSession)
  }

  @Test func anOfflineHostsSessionIsNotAttachedAndSaysWhy() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    _ = transport.take()
    r.hosts.hosts = [BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: false, runtimeFolder: runtimeFolder)]
    let scripts = r.hosts.scripts.count
    let offline = BrokerEvent.error(code: .internal, message: "hm-acme-atlas runs on Build Mac, which is offline; it keeps running there",
                                    stream: nil)
    await r.h.send(connection, .attach(session: atlas, size: TerminalSize(columns: 80, rows: 24)!), id: "a")
    await r.h.send(connection, .attachCommand(session: atlas), id: "c")
    #expect(transport.take() == [BrokerEventFrame(id: "a", offline), BrokerEventFrame(id: "c", offline)])
    #expect(r.h.spawner.terminals.isEmpty)
    #expect(r.hosts.scripts.count == scripts, "nothing ran over ssh")
  }

  @Test func openInTerminalGetsTheSSHLineForAHostsSessionAndTmuxAttachForThisMacs() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-atlas|1700000000|0|0|acme|Atlas"])
    r.h.tmux.add("hm-acme-bea")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    _ = transport.take()
    await r.h.send(connection, .attachCommand(session: atlas), id: "c")
    let tmux = TmuxCommand(executable: r.tmuxPath, configPath: "\(r.home)/\(runtimeFolder)/tmux.conf")
    let spec = r.ssh.transport().terminalSpec(fakeHost, command: RemoteRuntime.remote(tmux.attachShellLine(atlas)))
    let line = "exec " + ([spec.executable.path] + spec.arguments).map(TerminalScript.shellQuoted).joined(separator: " ")
    #expect(transport.take() == [BrokerEventFrame(id: "c", .attachCommand(session: atlas, command: line))])
    #expect(TerminalLaunch(title: "hm-acme-atlas", cwd: nil, command: line) != nil, "fits a .command file")
    #expect(r.h.spawner.terminals.isEmpty, "no stream here: the window runs it")
    // The .command's login shell runs the line, which reaches the host's attach-session through the fake ssh.
    let ran = await SSHProcessRunner().run(LaunchSpec(executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", line],
                                                      environment: r.ssh.transport().environment), stdin: Data("pwd\n".utf8), timeout: 20)
    #expect(ran.stdout.hasPrefix("attached hm-acme-atlas TERM="))
    #expect(ran.stdout.hasSuffix("\ntyped pwd\n"))
    // This Mac's session: tmux attach, as Hivemind.app builds it from the welcome.
    await r.h.send(connection, .attachCommand(session: SessionName("hm-acme-bea")!), id: "here")
    #expect(transport.take() == [BrokerEventFrame(id: "here", .attachCommand(
      session: SessionName("hm-acme-bea")!, command: TmuxCommand(executable: "/opt/homebrew/bin/tmux", configPath: BrokerHarness.config)
        .attachShellLine(SessionName("hm-acme-bea")!)))])
  }

  @Test func theBrokerTellsItsHostsWhetherEachListSucceeded() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    try r.seed(["hm-acme-bea|1700000000|0|0|acme|Bea"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .sessionsList)
    #expect(transport.events().first.map { if case .sessions(let list) = $0 { list.map(\.name.rawValue) } else { [] } } == ["hm-acme-bea"])
    #expect(r.hosts.listings.last == ListingReport(host: fakeHost.id, failure: nil))

    let unreachable = UnreachableHosts()
    let h = BrokerHarness()
    h.remoteHosts = unreachable
    await h.start()
    let (_, other) = await h.client()
    await h.send(other, .sessionsList)
    await h.broker.settle()
    #expect(unreachable.listings == [ListingReport(host: fakeHost.id,
      failure: "cannot list the sessions: ssh: connect to host mini.local port 22: Operation timed out")])
  }

  @Test func anOfflineHostRefusesItsLaunchAndIsNotListed() async throws {
    let r = try RemoteFixture(ready: false)
    defer { r.remove() }
    try r.seed(["hm-acme-bea|1700000000|0|0|acme|Bea"])
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch()]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [
      BrokerLaunchFailure(index: 0, code: .internal, message: "launches[0].host: Build Mac is offline")]))
    await r.h.send(connection, .sessionsList)
    #expect(transport.events().first == .sessions([]))
    #expect(r.hosts.scripts.isEmpty, "nothing ran over ssh")
    // An unknown host is refused the same way.
    await r.h.send(connection, .launch([try r.launch(host: "20000000-0000-4000-8000-0000000000ff")]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [
      BrokerLaunchFailure(index: 0, code: .internal, message: "launches[0].host: no such host")]))
  }

  @Test func withNoHostConfiguredEveryLaunchIsThisMacsExactlyAsBefore() async throws {
    let r = try RemoteFixture(hosts: 0)
    defer { r.remove() }
    let plain = BrokerHarness()
    var answers: [[BrokerEventFrame]] = []
    for h in [r.h, plain] {
      await h.start()
      let (transport, connection) = await h.client()
      await h.send(connection, .launch([brokerLaunch("Atlas"), brokerLaunch(nil)]), id: "go")
      await h.send(connection, .sessionsList, id: "list")
      await h.send(connection, .attach(session: atlas, size: TerminalSize(columns: 80, rows: 24)!), id: "attach")
      await h.send(connection, .attachCommand(session: atlas), id: "line")
      await h.send(connection, .kill(session: atlas), id: "kill")
      answers.append(transport.take().filter { $0.id != nil })
    }
    #expect(answers[0] == answers[1])
    #expect(answers[0].count == 5)
    // This Mac's terminals, exactly as before hosts: tmux attach in the stream's PTY and in the Terminal.app line.
    let local = TmuxCommand(executable: "/opt/homebrew/bin/tmux", configPath: BrokerHarness.config)
    #expect(answers[0].contains(BrokerEventFrame(id: "attach", .attached(stream: 1, session: atlas))))
    #expect(answers[0].contains(BrokerEventFrame(id: "line", .attachCommand(session: atlas, command: local.attachShellLine(atlas)))))
    #expect(r.h.spawner.terminals.map(\.spec) == plain.spawner.terminals.map(\.spec))
    #expect(r.h.spawner.terminals.first?.spec.executable == "/opt/homebrew/bin/tmux")
    #expect(r.h.tmux.calls == plain.tmux.calls)
    #expect(r.h.logs == plain.logs)
    #expect(r.hosts.scripts.isEmpty)
  }

  @Test func aCodexThreadOpenOnTheHostIsNotResumedThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let folder = r.home + "/.codex/thread-writer-locks"
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    let fd = open(folder + "/\(thread).lock", O_RDWR | O_CREAT, 0o600)
    try #require(fd >= 0)
    defer { close(fd) }
    try #require(flock(fd, LOCK_EX) == 0)
    let account = LaunchAccount(id: "codex-main", driver: .codex, label: "Codex", homePath: "")
    try r.logInCodex(".codex")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch(command: "codex resume \(thread)", account: account)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .internal,
      message: "launches[0].command: Codex thread `\(thread)` is already open in another process on Build Mac. Close it there, or start a new session.")]))
    #expect(r.launchFiles().isEmpty, "a refused launch leaves no file behind")
    try #require(flock(fd, LOCK_UN) == 0)
    await r.h.send(connection, .launch([try r.launch(command: "codex resume \(thread)", account: account)]))
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
  }

  @Test func anAccountsOwnCommandIsCheckedAndIdentifiedOnTheHostAsCodexIs() async throws {
    // docs/accounts.md, "Command": on a host the account's command runs in codex's place too.
    let r = try RemoteFixture()
    defer { r.remove() }
    // A wrapper on the host, named by its path: it records each run, then runs the host's fake codex.
    let wrapper = r.ssh.root.appendingPathComponent("bin/codex-work").path
    try #require(LaunchAccount.commandProblem(wrapper) == nil, "the temp folder's name is one plain word")
    let codex = r.ssh.root.appendingPathComponent("bin/fake-codex").path
    try Data("#!/bin/sh\necho \"$*\" >> \"$HOME/.fake-wrapper-runs\"\nexec \(TerminalScript.shellQuoted(codex)) \"$@\"\n".utf8)
      .write(to: URL(fileURLWithPath: wrapper))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: wrapper)
    let folder = r.home + "/.codex/thread-writer-locks"
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    let fd = open(folder + "/\(thread).lock", O_RDWR | O_CREAT, 0o600)
    try #require(fd >= 0)
    defer { close(fd) }
    try #require(flock(fd, LOCK_EX) == 0)
    let account = LaunchAccount(id: "codex-work", driver: .codex, label: "Codex work", homePath: "", command: wrapper)
    try r.logInCodex(".codex")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    let command = "HIVEMIND_ROLE='worker' \(wrapper) resume \(thread) 'prompt'"
    #expect(CodexThreadLock.resumedThread(in: command) == nil, "without the account the word names no Codex")
    await r.h.send(connection, .launch([try r.launch(command: command, account: account)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .internal,
      message: "launches[0].command: Codex thread `\(thread)` is already open in another process on Build Mac. Close it there, or start a new session.")]))
    #expect(r.read(r.home + "/.fake-wrapper-runs") == nil, "a refused launch runs nothing of the account there")
    try #require(flock(fd, LOCK_UN) == 0)
    await r.h.send(connection, .launch([try r.launch(command: command, account: account)]))
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
    // The same-account check asked the host which login this is through the account's own command.
    #expect(r.read(r.home + "/.fake-wrapper-runs") == "app-server\n")
    #expect(r.read(r.home + "/.fake-codex-runs") == r.home + "/.codex\n")
  }

  @Test func anOpenClaudeSessionOnTheHostIsNotResumedThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let session = "11111111-2222-4333-8444-555555555555"
    let sessions = r.home + "/.claude/sessions"
    try FileManager.default.createDirectory(atPath: sessions, withIntermediateDirectories: true)
    let started = try #require(ClaudeLiveSessions.systemProcessStart(getpid()))
    let record: [String: Any] = ["pid": Int(getpid()), "sessionId": session, "procStart": started, "pidDomain": "darwin", "cwd": r.project]
    try JSONSerialization.data(withJSONObject: record).write(to: URL(fileURLWithPath: sessions + "/\(getpid()).json"))
    let account = LaunchAccount(id: "claude-main", driver: .claude, label: "Claude", homePath: "")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch(command: "claude --resume \(session)", account: account)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .internal,
      message: "launches[0].command: Claude session `\(session)` is already open in another process on Build Mac (account `Claude`).")]))
    // A project setting that overrides the login is read on the host too.
    try FileManager.default.removeItem(atPath: sessions + "/\(getpid()).json")
    try FileManager.default.createDirectory(atPath: r.project + "/.claude", withIntermediateDirectories: true)
    try Data(#"{"env":{"anthropic_api_key":"x"}}"#.utf8).write(to: URL(fileURLWithPath: r.project + "/.claude/settings.local.json"))
    await r.h.send(connection, .launch([try r.launch(command: "claude --resume \(session)", account: account)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .badMessage,
      message: "launches[0].account: `\(r.project)/.claude/settings.local.json` sets `anthropic_api_key`, which overrides the account `Claude`. Remove it from that file.")]))
  }

  @Test func aSessionLiveOnTheHostUnderAFolderSharingTheTranscriptsIsHeld() async throws {
    // A former shadow account there (#475): its folder's `projects` still links to its tree's.
    let r = try RemoteFixture()
    defer { r.remove() }
    let session = "11111111-2222-4333-8444-555555555555"
    let tree = r.home + "/.claude", former = r.home + "/.claude-work"
    try FileManager.default.createDirectory(atPath: tree + "/projects", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: former, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: former + "/projects", withDestinationPath: tree + "/projects")
    let started = try #require(ClaudeLiveSessions.systemProcessStart(getpid()))
    let record: [String: Any] = ["pid": Int(getpid()), "sessionId": session, "procStart": started, "pidDomain": "darwin", "cwd": r.project]
    func live(in folder: String) throws {
      try FileManager.default.createDirectory(atPath: folder + "/sessions", withIntermediateDirectories: true)
      try JSONSerialization.data(withJSONObject: record).write(to: URL(fileURLWithPath: folder + "/sessions/\(getpid()).json"))
    }
    let primary = LaunchAccount(id: "claude-main", driver: .claude, label: "Claude", homePath: "")
    let work = LaunchAccount(id: "claude-work", driver: .claude, label: "Claude work", homePath: "~/.claude-work")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    try live(in: former)
    await r.h.send(connection, .launch([try r.launch(command: "claude --resume \(session)", account: primary)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .internal,
      message: "launches[0].command: Claude session `\(session)` is already open in another process on Build Mac (account `\(former)`).")]))
    try FileManager.default.removeItem(atPath: former + "/sessions")
    try live(in: tree)
    await r.h.send(connection, .launch([try r.launch(command: "claude --resume \(session)", account: work)]))
    #expect(transport.events().first == .launched(names: [nil], created: [], errors: [BrokerLaunchFailure(index: 0, code: .internal,
      message: "launches[0].command: Claude session `\(session)` is already open in another process on Build Mac (account `\(tree)`).")]))
  }

  @Test func aCodexAccountOnAHostRunsUnderItsOwnHomeThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let home = r.home + "/.codex-work"
    let account = LaunchAccount(id: "codex-work", driver: .codex, label: "Codex work", homePath: "~/.codex-work")
    try r.logInCodex(".codex-work")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch(account: account)]))
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
    #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: home + "/sessions")) == nil, "nothing is linked")
    let file = try #require(r.launchFiles().first)
    #expect(r.read(file) == "CODEX_HOME=\(home)\n", "the account's path is the host's")
  }

  @Test func aClaudeLaunchOnAHostGetsTheStatusLineTapThere() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    r.h.claudeTap = ClaudeStatusTap(folder: r.ssh.root.appendingPathComponent("this mac accounts"))
    let account = LaunchAccount(id: "claude-work", driver: .claude, label: "Claude work", homePath: "~/.claude-work")
    try r.logInClaude(".claude-work/.claude.json")
    await r.h.start()
    let (transport, connection) = await r.h.client()
    await r.h.send(connection, .launch([try r.launch(command: "claude", account: account)]))
    #expect(transport.events().first == .launched(names: [atlas], created: [atlas], errors: []))
    let tap = ClaudeStatusTap(folder: URL(fileURLWithPath: r.support + "/accounts"))
    let settings = r.support + "/accounts/claude-work/settings.json"
    #expect(r.read(settings).map { Data($0.utf8) } == tap.settings(for: account, home: r.home))
    #expect(r.read(tap.script.path) == ClaudeStatusTap.scriptText)
    #expect(mode(settings) == 0o600 && mode(tap.script.path) == 0o600 && mode(r.support + "/accounts/claude-work") == 0o700)
    let file = try #require(r.launchFiles().first)
    #expect(r.read(file) == "CLAUDE_CONFIG_DIR=\(r.home)/.claude-work\nHIVEMIND_CLAUDE_SETTINGS=\(settings)\n")
    #expect(!FileManager.default.fileExists(atPath: r.ssh.root.appendingPathComponent("this mac accounts").path), "nothing here")
  }
  @Test func aKillOfASessionOnAHostThatWentOfflineIsNotTakenAsDone() async throws {
    let r = try RemoteFixture()
    defer { r.remove() }
    let journal = r.ssh.root.appendingPathComponent("journal")
    await r.h.start()
    let adapter = InProcessLauncherBroker(current: { r.h.broker })
    let service = LauncherService(server: { nil }, http: NoHTTP(), broker: adapter, journal: FileLauncherJournal(folder: journal))
    #expect(try await adapter.launch(try r.launch()) == atlas)
    // The connection drops between the launch and the hard-pause's kill: the session runs on, unlisted.
    let online = r.hosts.hosts
    r.hosts.hosts = online.map { BrokerRemoteHost(id: $0.id, label: $0.label, ready: false, runtimeFolder: $0.runtimeFolder) }
    let kill = LauncherCommand(id: "44444444-4444-4444-8444-444444444444", kind: .kill, session: atlas.rawValue)
    #expect(try await service.execute(kill) == .failed("broker kill failed"))
    #expect(r.read(r.state + "/sessions")?.hasPrefix("hm-acme-atlas|") == true, "still running on the host")
    // Back online, a new kill ends it there.
    r.hosts.hosts = online
    let again = LauncherCommand(id: "55555555-5555-4555-8555-555555555555", kind: .kill, session: atlas.rawValue)
    #expect(try await service.execute(again) == .killed)
    #expect(r.read(r.state + "/sessions") == "")
    #expect(r.h.tmux.calls("kill-session").isEmpty, "never on this Mac")
    await r.h.broker.settle()
  }

  @Test func aHungHostHoldsUpNeitherThisMacsListNorItsLaunchesAndKills() async throws {
    let h = BrokerHarness()
    let hosts = HungHosts()
    h.remoteHosts = hosts
    h.broker.start()
    await until { h.broker.sessions != nil && hosts.pending.count == 1 }
    #expect(h.broker.sessions == [], "this Mac's list is out while the host's list hangs")
    #expect(hosts.pending.count == 1)
    let transport = FakeTransport()
    let connection = try #require(h.broker.accept(transport))
    var asked = 0
    func ask(_ request: BrokerRequest) async -> BrokerEvent? {
      asked += 1
      let id = "q\(asked)"
      connection.received(try! BrokerRequestFrame(id: id, request).line())
      await until { transport.frames.contains { $0.id == id } }
      return transport.frames.first { $0.id == id }?.event
    }
    _ = await ask(.hello(version: 1, token: h.token.value, client: "test"))
    _ = await ask(.sessionsSubscribe)
    // The poll lists this Mac again and again; the host is asked once at a time.
    for _ in 0..<3 {
      let lists = h.tmux.calls("list-sessions").count
      h.scheduler.advance(BrokerLimits.sessionsPollInterval)
      await until { h.tmux.calls("list-sessions").count > lists && h.scheduler.pending.count == 1 }
      #expect(h.tmux.calls("list-sessions").count > lists)
    }
    #expect(hosts.pending.count == 1)
    // A list that fails waits the interval before the next one, like one that succeeds.
    hosts.release(SSHResult(status: 255, stderr: "Connection timed out\n"))
    await h.broker.settle()
    h.scheduler.advance(BrokerLimits.sessionsPollInterval)
    await h.broker.settle()
    #expect(hosts.calls == 1)
    h.scheduler.advance(BrokerLimits.remoteSessionsPollInterval)
    await until { hosts.calls == 2 }
    #expect(hosts.pending.count == 1)
    // The host was asked once, so a launch and a kill on this Mac wait for no list of it, and ask it nothing.
    #expect(await ask(.launch([brokerLaunch("Atlas")])) == .launched(names: [atlas], created: [atlas], errors: []))
    #expect(await ask(.kill(session: atlas)) == .killed(session: atlas))
    #expect(hosts.calls == 2)
    hosts.release(SSHResult(status: 255, stderr: "Connection timed out\n"))
    await h.broker.settle()
  }
}

/// One ready host whose every command waits until the test releases it, as a host that stopped answering does.
@MainActor
private final class HungHosts: BrokerRemoteHosts {
  var pending: [CheckedContinuation<SSHResult, Never>] = []
  var calls = 0
  var brokerHosts: [BrokerRemoteHost] {
    [BrokerRemoteHost(id: fakeHost.id, label: fakeHost.label, ready: true, runtimeFolder: runtimeFolder)]
  }

  func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    calls += 1
    return await withCheckedContinuation { pending.append($0) }
  }

  func terminalSpec(onHost id: String, command: String) -> LaunchSpec? { nil }

  func release(_ result: SSHResult) {
    for continuation in pending { continuation.resume(returning: result) }
    pending.removeAll()
  }
}

/// Yields until `condition` holds, for work the test cannot settle because a hung host's task never ends.
@MainActor
private func until(_ condition: () -> Bool) async {
  for _ in 0..<10_000 where !condition() { await Task.yield() }
}

/// A server that never answers: no catalog reaches anything in these tests.
private struct NoHTTP: LauncherHTTP {
  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) { throw URLError(.cannotConnectToHost) }
}

private func errorCode(_ event: BrokerEvent?) -> BrokerErrorCode? {
  if case .error(let code, _, _) = event { return code }
  return nil
}

@MainActor
struct RemoteHostScriptTests {
  @Test func aProbeReadsTheHomeTmuxAndSessionsPastWhatTheShellPrints() {
    let output = "Welcome!\nhivemind-home /Users/someone\nhivemind-tmux /opt/homebrew/bin/tmux\nhivemind-list 0\n"
      + "hm-acme-atlas|1700000000|1|0|acme|Atlas\nnot ours\n"
    let probe = RemoteHostScripts.parseProbe(output, host: fakeHost.id)
    #expect(probe == RemoteHostProbe(home: "/Users/someone", tmux: "/opt/homebrew/bin/tmux", sessions: .success([BrokerSession(
      name: atlas, project: "acme", agent: "Atlas", alive: true, attached: 1, createdAt: 1_700_000_000_000, host: fakeHost.id)])))
    #expect(RemoteHostScripts.parseProbe("hivemind-home /u\nhivemind-tmux \n", host: fakeHost.id)?.tmux == nil)
    #expect(RemoteHostScripts.parseProbe("hivemind-home /u\nhivemind-tmux /t\nhivemind-list 1\nno server running on /tmp/x\n",
                                         host: fakeHost.id)?.sessions == .success([]))
    #expect(RemoteHostScripts.parseProbe("nothing", host: fakeHost.id) == nil)
  }

  @Test func theHostsCommandIsOneShellScriptOverTheMasterWithStdin() async {
    let runner = FakeSSHRunner()
    let installer = FakeInstaller()
    let root = (try? temporaryHome()) ?? FileManager.default.temporaryDirectory
    defer { try? FileManager.default.removeItem(at: root) }
    let transport = SSHTransport(environment: [:], controlFolder: root.appendingPathComponent("ssh"))
    let service = HostsService(store: RemoteHostStore(file: root.appendingPathComponent("hosts.json")), server: { nil },
                               dependencies: .init(transport: transport, launcher: FakeLauncher(), runner: runner, scheduler: FakeScheduler(),
                                                   installer: installer, http: NoHTTP()))
    #expect(service.brokerHosts.isEmpty, "no host, nothing for the broker")
    try? service.add(fakeHost)
    #expect(service.brokerHosts == [BrokerRemoteHost(id: fakeHost.id, label: "Build Mac", ready: false, runtimeFolder: installer.runtimeFolder)])
    _ = await service.run(onHost: fakeHost.id, script: "echo hi", stdin: Data("secret\n".utf8), timeout: 5)
    #expect(runner.calls.last == transport.commandSpec(fakeHost, command: RemoteRuntime.remote("echo hi")))
    #expect(runner.stdins.last == Data("secret\n".utf8))
    let unknown = await service.run(onHost: "20000000-0000-4000-8000-0000000000ff", script: "echo hi", stdin: Data(), timeout: 5)
    #expect(unknown.status == SSHResult.launchFailed)
    // A terminal on the host goes over the same master, with a PTY there and every byte passed on.
    #expect(service.terminalSpec(onHost: fakeHost.id, command: "tmux") == transport.terminalSpec(fakeHost, command: "tmux"))
    #expect(transport.terminalSpec(fakeHost, command: "tmux").arguments == [
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-S", transport.controlPath(for: fakeHost).path,
      "-o", "ControlMaster=no", "-o", "LogLevel=ERROR", "-e", "none", "-tt", "user@mini.local", "tmux"])
    #expect(service.terminalSpec(onHost: "20000000-0000-4000-8000-0000000000ff", command: "tmux") == nil)
  }
}
