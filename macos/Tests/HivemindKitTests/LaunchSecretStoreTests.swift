import Foundation
import Testing
@testable import HivemindKit

// The launch file (LaunchSecretStore): the session script that loads it and
// the broker's private files. LaunchEnvironmentTests covers what a launch
// puts in it. Files go under a temporary folder only; tmux, PTYs and sockets
// are fakes.

private let key = "sk-TEST_s3cr3t_VALUE"
private let atlas = SessionName("hm-acme-atlas")!

private func variables(_ value: String = key) -> LaunchEnvironment {
  try! LaunchEnvironment(["TOOL_TOKEN": value])
}

private func mode(_ path: String) -> mode_t {
  var info = stat()
  _ = lstat(path, &info)
  return info.st_mode & 0o7777
}

struct LaunchFileScriptTests {
  let tmux = TmuxCommand(executable: "/opt/homebrew/bin/tmux", configPath: "/Users/me/Library/Application Support/Hivemind/tmux.conf")
  let file = LaunchEnvironmentFile(path: "/Users/me/Library/Application Support/Hivemind/launch-secrets/A.env")

  @Test func theScriptLoadsTheFileAndDeletesItBeforeAnythingElse() {
    let script = TmuxCommand.script(cwd: "/Users/me/acme", command: "codex\n", environmentFile: file)
    let quoted = "'/Users/me/Library/Application Support/Hivemind/launch-secrets/A.env'"
    #expect(script == """
      if builtin test -r \(quoted); then while IFS= builtin read -r hivemind_env_line; do \
      hivemind_env_name=${hivemind_env_line%%=*}; case ${(tP)hivemind_env_name-}:$hivemind_env_name in \
      *readonly*:*|array*:*|association*:*|*:UID|*:EUID|*:GID|*:EGID) \
      builtin print -ru2 -- "Hivemind: $hivemind_env_name is a zsh parameter of its own; not set" ;; \
      *) builtin export -- "$hivemind_env_line" ;; esac; done < \(quoted); fi; \
      builtin unset hivemind_env_line hivemind_env_name; /bin/rm -f -- \(quoted)
      cd -- '/Users/me/acme' || exit 1
      codex

      exec /bin/zsh -l
      """)
    // Without a file the script is what it always was.
    #expect(TmuxCommand.script(cwd: "/Users/me/acme", command: "codex") == "cd -- '/Users/me/acme' || exit 1\ncodex\n\nexec /bin/zsh -l")
    // The helper variables are names no launch may set.
    #expect(LaunchEnvironment.isDenied("hivemind_env_line") && LaunchEnvironment.isDenied("hivemind_env_name"))
  }

}

struct LaunchSecretStoreTests {
  @Test func writesTheVariablesToAFresh0600FileInA0700Folder() throws {
    let paths = HivemindPaths(home: try temporaryHome())
    let store = LaunchSecretStore(folder: paths.launchSecrets)
    #expect(paths.launchSecrets.path.hasSuffix("Library/Application Support/Hivemind/launch-secrets"))
    let file = store.file()
    #expect(file.path.hasPrefix(paths.launchSecrets.path + "/"))
    #expect(file.path.hasSuffix(".env"))
    #expect(!file.path.contains(key))
    #expect(!FileManager.default.fileExists(atPath: file.path), "nothing is written before write")
    try store.write(environment: variables(), to: file)
    #expect(mode(paths.launchSecrets.path) == 0o700)
    #expect(mode(file.path) == 0o600)
    #expect(try Data(contentsOf: URL(fileURLWithPath: file.path)) == Data("TOOL_TOKEN=\(key)\n".utf8), "one NAME=value line")
    #expect(store.file() != file, "every launch gets a new name")
    store.remove(file)
    #expect(!FileManager.default.fileExists(atPath: file.path))
    #expect(throws: BrokerFiles.Failure.self, "never outside the folder") {
      try store.write(environment: variables(), to: LaunchEnvironmentFile(path: paths.appSupport.appendingPathComponent("x.env").path))
    }
  }

  @Test func neverWritesThroughAnExistingFileOrLink() throws {
    let paths = HivemindPaths(home: try temporaryHome())
    let store = LaunchSecretStore(folder: paths.launchSecrets)
    try store.prepareFolder()
    let target = paths.appSupport.appendingPathComponent("elsewhere")
    try Data("keep".utf8).write(to: target)
    let file = store.file()
    try FileManager.default.createSymbolicLink(atPath: file.path, withDestinationPath: target.path)
    #expect(throws: BrokerFiles.Failure.self) { try store.write(environment: variables(), to: file) }
    #expect(try String(contentsOf: target, encoding: .utf8) == "keep")
  }

  @Test func refusesASymlinkedFolderAndTightensAnOpenOne() throws {
    let paths = HivemindPaths(home: try temporaryHome())
    let store = LaunchSecretStore(folder: paths.launchSecrets)
    try BrokerFiles.preparePrivateFolder(paths.appSupport)
    let other = paths.appSupport.appendingPathComponent("other", isDirectory: true)
    try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: paths.launchSecrets.path, withDestinationPath: other.path)
    #expect(throws: BrokerFiles.Failure.self) { try store.write(environment: variables(), to: store.file()) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: other.path).isEmpty)
    // Nor does a sweep follow it.
    let old = other.appendingPathComponent("old.secret")
    try Data("x".utf8).write(to: old)
    try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: old.path)
    #expect(store.sweep() == 0)
    #expect(FileManager.default.fileExists(atPath: old.path))

    try FileManager.default.removeItem(atPath: paths.launchSecrets.path)
    try FileManager.default.createDirectory(at: paths.launchSecrets, withIntermediateDirectories: true)
    chmod(paths.launchSecrets.path, 0o755)
    try store.prepareFolder()
    #expect(mode(paths.launchSecrets.path) == 0o700)
  }

  @Test func aSweepDeletesOnlyFilesOlderThanTenMinutes() throws {
    let paths = HivemindPaths(home: try temporaryHome())
    let store = LaunchSecretStore(folder: paths.launchSecrets)
    #expect(store.sweep() == 0, "no folder yet")
    let stale = store.file()
    let fresh = store.file()
    try store.write(environment: variables(), to: stale)
    try store.write(environment: variables(), to: fresh)
    try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -(LaunchSecretStore.maxAge + 5))],
                                          ofItemAtPath: stale.path)
    #expect(LaunchSecretStore.maxAge == 600)
    #expect(store.sweep() == 1)
    #expect(!FileManager.default.fileExists(atPath: stale.path))
    #expect(FileManager.default.fileExists(atPath: fresh.path))
    #expect(store.sweep(now: Date(timeIntervalSinceNow: LaunchSecretStore.maxAge + 5)) == 1)
    #expect(try FileManager.default.contentsOfDirectory(atPath: paths.launchSecrets.path).isEmpty)
  }
}

@MainActor
struct BrokerLaunchFileTests {
  let base = ["-u", "-L", "hivemind", "-f", BrokerHarness.config]

  func harness() throws -> (BrokerHarness, LaunchSecretStore) {
    let h = BrokerHarness()
    let store = LaunchSecretStore(folder: HivemindPaths(home: try temporaryHome()).launchSecrets)
    h.secretStore = store
    return (h, store)
  }

  func files(_ store: LaunchSecretStore) -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: store.folder.path)) ?? []).map { store.folder.appendingPathComponent($0).path }
  }

  func withVariables(_ agent: String? = "Atlas") throws -> BrokerLaunch {
    try BrokerLaunch(project: "acme", agent: agent, title: "Acme - \(agent ?? "new")", cwd: "/Users/me/acme", command: "codex",
                     environment: variables())
  }

  @Test func aSessionAnotherLaunchStartedMeanwhileDropsTheFile() async throws {
    let (h, store) = try harness()
    await h.start()
    let (transport, connection) = await h.client()
    h.tmux.scripted["new-session"] = TmuxResult(status: 1, stderr: "duplicate session: hm-acme-atlas\n")
    // has-session finds it: someone else started it between the list and new-session.
    h.tmux.scripted["has-session"] = TmuxResult(status: 0)
    await h.send(connection, .launch([try withVariables()]))
    #expect(transport.events().first == .launched(names: [atlas], created: [], errors: []))
    #expect(files(store).isEmpty)
  }

  @Test func startAndEveryLaunchSweepLeftoverFiles() async throws {
    let (h, store) = try harness()
    let stale = store.file()
    try store.write(environment: variables(), to: stale)
    let old = Date(timeIntervalSinceNow: -(LaunchSecretStore.maxAge + 60))
    try FileManager.default.setAttributes([.modificationDate: old], ofItemAtPath: stale.path)
    await h.start()
    #expect(files(store).isEmpty, "the start swept it")
    #expect(h.logs.contains("[broker] removed 1 unread launch file(s)"))

    let again = store.file()
    try store.write(environment: variables(), to: again)
    try FileManager.default.setAttributes([.modificationDate: old], ofItemAtPath: again.path)
    let (_, connection) = await h.client()
    await h.send(connection, .launch([brokerLaunch("Bea")]))
    #expect(files(store).isEmpty, "a launch swept it")
  }
}
