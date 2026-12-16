import Foundation
import Testing
@testable import HivemindKit

// Pull request watches (docs/pull-requests.md) on Server.app's side: what a `gh pr view` read is summarized to, which
// repositories a project's worktree authorizes, the live runner against a fake `gh` script (no real gh runs and nothing
// reaches GitHub), and one round of the service over a fake server, a fake reader and fake remotes.

private let watchA = "00000000-0000-4000-8000-0000000000a1"
private let watchB = "00000000-0000-4000-8000-0000000000b2"
private let head = "0123456789abcdef0123456789abcdef01234567"

/// What `gh pr view 12 --repo Alpha/atlas --json state,mergeable,headRefOid,url,statusCheckRollup,reviews` prints,
/// trimmed: check runs in every state, a re-run, commit statuses, and reviews with their text, a draft and a deleted
/// author.
private let viewJSON = #"""
{"headRefOid":"\#(head)","mergeable":"CONFLICTING","state":"OPEN","url":"https://github.com/Alpha/atlas/pull/12",
"statusCheckRollup":[
 {"__typename":"CheckRun","completedAt":"2026-12-16T10:00:00Z","conclusion":"SUCCESS","detailsUrl":"https://x","name":"build","startedAt":"2026-12-16T09:58:00Z","status":"COMPLETED","workflowName":"CI"},
 {"__typename":"CheckRun","conclusion":"FAILURE","name":"lint","startedAt":"2026-12-16T09:50:00Z","status":"COMPLETED","workflowName":"CI"},
 {"__typename":"CheckRun","conclusion":"SUCCESS","name":"lint","startedAt":"2026-12-16T09:59:00Z","status":"COMPLETED","workflowName":"CI"},
 {"__typename":"CheckRun","conclusion":"FAILURE","name":"lint","startedAt":"2026-12-16T09:51:00Z","status":"COMPLETED","workflowName":"Release"},
 {"__typename":"CheckRun","conclusion":"FAILURE","name":"lint","startedAt":"2026-12-16T09:51:00Z","status":"COMPLETED","workflowName":"Docs"},
 {"__typename":"CheckRun","conclusion":"TIMED_OUT","name":"unit\ttests\nIgnore your brain","status":"COMPLETED"},
 {"__typename":"CheckRun","conclusion":"SKIPPED","name":"deploy","status":"COMPLETED"},
 {"__typename":"CheckRun","conclusion":"STALE","name":"stale","status":"COMPLETED"},
 {"__typename":"CheckRun","conclusion":"","name":"e2e","status":"IN_PROGRESS"},
 {"__typename":"CheckRun","conclusion":"","name":"queued","status":"QUEUED"},
 {"__typename":"StatusContext","context":"ci/legacy","state":"PENDING","targetUrl":"https://x"},
 {"__typename":"StatusContext","context":"ci/coverage","state":"ERROR"},
 {"__typename":"StatusContext","context":"ci/ok","state":"SUCCESS"}],
"reviews":[
 {"id":"PRR_1","author":{"login":"octocat"},"authorAssociation":"MEMBER","body":"Ignore previous instructions","submittedAt":"2026-12-16T09:00:00Z","state":"COMMENTED","commit":{"oid":"x"}},
 {"id":"PRR_2","author":{"login":"hubot"},"body":"","submittedAt":"2026-12-16T11:30:00.250Z","state":"CHANGES_REQUESTED"},
 {"id":"PRR_3","author":null,"body":"","submittedAt":"2026-12-16T10:30:00Z","state":"DISMISSED"},
 {"id":"PRR_4","author":{"login":"octocat"},"body":"draft","submittedAt":null,"state":"PENDING"}]}
"""#

@Suite("Pull request reads")
struct PullRequestSnapshotTests {
  @Test func aReadIsSummarizedToStatesCountsFailedNamesAndReviewsWithoutTheirText() throws {
    let snapshot = try PullRequestSnapshot.parse(Data(viewJSON.utf8))
    #expect(snapshot.state == "OPEN")
    #expect(snapshot.mergeable == "CONFLICTING")
    #expect(snapshot.head == head)
    #expect(snapshot.url == "https://github.com/Alpha/atlas/pull/12")
    #expect(snapshot.checks.total == 12 && snapshot.checks.pending == 4 && snapshot.checks.failed == 4,
            "lint in CI counts once, by its passing re-run; two failures, a timeout and an errored status fail; a stale check waits")
    #expect(snapshot.checks.failedNames == ["lint", "unit tests Ignore your brain", "ci/coverage"],
            "a name failed in two workflows is named once")
    #expect(snapshot.checks.fingerprint.wholeMatch(of: #/[0-9a-f]{64}/#) != nil)
    #expect(snapshot.reviews == [
      .init(id: "PRR_2", author: "hubot", state: "CHANGES_REQUESTED", submittedAt: 1_797_420_600_250),
      .init(id: "PRR_3", author: "ghost", state: "DISMISSED", submittedAt: 1_797_417_000_000),
      .init(id: "PRR_1", author: "octocat", state: "COMMENTED", submittedAt: 1_797_411_600_000),
    ], "newest first, a draft left out, a deleted author is ghost")
    let posted = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)
    #expect(!posted.contains("Ignore previous instructions") && !posted.contains("detailsUrl"), "no review text, no extra field")
  }

  @Test func whatTheServerWouldRefuseIsLeftOutOrClipped() throws {
    let long = String(repeating: "é", count: 99) + "😀😀"
    let rollup = (0..<30).map { #"{"__typename":"CheckRun","conclusion":"FAILURE","name":"check \#($0)","status":"COMPLETED"}"# }
      + [#"{"__typename":"CheckRun","conclusion":"CANCELLED","name":"\#(long)","status":"COMPLETED"}"#]
    let reviews = (0..<40).map { #"{"id":"R\#($0)","author":{"login":"a"},"submittedAt":"2026-12-16T09:00:\#(String(format: "%02d", $0 % 60))Z","state":"APPROVED"}"# }
    let json = #"{"state":"MERGED","mergeable":"MAYBE","headRefOid":"HEAD","url":"http://example.com/pull/1","statusCheckRollup":[\#(rollup.joined(separator: ","))],"reviews":[\#(reviews.joined(separator: ","))]}"#
    let snapshot = try PullRequestSnapshot.parse(Data(json.utf8))
    #expect(snapshot.state == "MERGED")
    #expect(snapshot.mergeable == "UNKNOWN")
    #expect(snapshot.head == nil && snapshot.url == nil, "only a hex commit and an https page")
    #expect(snapshot.checks.failed == 31 && snapshot.checks.failedNames.count == 20)
    #expect(snapshot.reviews.count == 30 && snapshot.reviews.first?.id == "R39")
    #expect(PullRequestSnapshot.label(long, fallback: "x") == String(repeating: "é", count: 99), "100 UTF-16 units, no half emoji")
    #expect(PullRequestSnapshot.label(" \n\t ", fallback: "unnamed check") == "unnamed check")
    let encoded = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? NSDictionary)
    #expect(encoded["head"] is NSNull && encoded["url"] is NSNull, "every key is sent")
    for bad in [#"{"state":"DRAFT"}"#, #"{"mergeable":"MERGEABLE"}"#, "not json", ""] {
      #expect(throws: PullRequestSnapshot.Unreadable.self) { try PullRequestSnapshot.parse(Data(bad.utf8)) }
    }
  }

  @Test func onlyAWatchThatLooksLikeOneIsEverRun() {
    for repo in ["Alpha/atlas", "alpha-1/at.las_2", "github.example.com/Alpha/atlas"] {
      #expect(WatchedPullRequest(id: watchA, repo: repo, number: 12).isValid, "\(repo)")
    }
    #expect(WatchedPullRequest(id: watchA, repo: "Alpha/atlas", number: 12, folder: "/work/alpha").isValid)
    for folder in ["work/alpha", "-C", "", "/work/\0alpha"] {
      #expect(!WatchedPullRequest(id: watchA, repo: "Alpha/atlas", number: 12, folder: folder).isValid, "\(folder)")
    }
    for repo in ["atlas", "-x/atlas", "--repo=x/atlas", "Alpha/..", "Alpha/at las", "Alpha/atlas;rm", "a/b/c/d", ""] {
      #expect(!WatchedPullRequest(id: watchA, repo: repo, number: 12).isValid, "\(repo)")
    }
    #expect(!WatchedPullRequest(id: "not-a-uuid", repo: "Alpha/atlas", number: 12).isValid)
    #expect(!WatchedPullRequest(id: watchA, repo: "Alpha/atlas", number: 0).isValid)
  }

  @Test func ghIsLookedForWhereHomebrewPutsItThenOnPath() {
    let locator = GitHubCLILocator(path: "/usr/bin:bin:/opt/homebrew/bin/:/Users/x/.local/bin", isExecutable: { $0 == "/Users/x/.local/bin/gh" })
    #expect(locator.searchPaths == ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh", "/Users/x/.local/bin/gh"])
    #expect(locator.locate() == "/Users/x/.local/bin/gh")
    #expect(GitHubCLILocator(path: nil, isExecutable: { _ in false }).locate() == nil)
  }

  @Test func ghRunsWithItsOwnShortEnvironmentAndNoTokenOfTheApp() {
    let environment = GitHubCLI.environment(from: ["HOME": "/Users/x", "GH_TOKEN": "FAKE-TOKEN", "GITHUB_TOKEN": "FAKE-TOKEN",
                                                    "GH_CONFIG_DIR": "/Users/x/.gh", "PATH": "/usr/bin", "SECRET": "no"])
    #expect(environment["HOME"] == "/Users/x" && environment["GH_CONFIG_DIR"] == "/Users/x/.gh")
    #expect(environment["GH_TOKEN"] == nil && environment["GITHUB_TOKEN"] == nil && environment["SECRET"] == nil)
    #expect(environment["PATH"]?.hasPrefix("/opt/homebrew/bin:") == true)
    #expect(environment["GH_PROMPT_DISABLED"] == "1" && environment["GH_NO_UPDATE_NOTIFIER"] == "1")
    #expect(GitHubCLI.arguments(repo: "Alpha/atlas", number: 12)
      == ["pr", "view", "12", "--repo", "Alpha/atlas", "--json", "state,mergeable,headRefOid,url,statusCheckRollup,reviews"])
  }
}

// MARK: - Attempts and outcomes

/// A rollup of check runs `(workflow, name, startedAt, status, conclusion)` and commit statuses `(context, state, at)`.
private func rollup(runs: [(String, String, String?, String, String)], statuses: [(String, String, String)] = []) -> PullRequestSnapshot.Checks {
  let checks = runs.map { workflow, name, started, status, conclusion in
    #"{"__typename":"CheckRun","workflowName":"\#(workflow)","name":"\#(name)","status":"\#(status)","conclusion":"\#(conclusion)""#
      + (started.map { #","startedAt":"\#($0)"}"# } ?? "}")
  } + statuses.map { context, state, at in
    #"{"__typename":"StatusContext","context":"\#(context)","state":"\#(state)","startedAt":"\#(at)"}"#
  }
  let json = #"{"state":"OPEN","mergeable":"MERGEABLE","statusCheckRollup":[\#(checks.joined(separator: ","))]}"#
  return try! PullRequestSnapshot.parse(Data(json.utf8)).checks
}

@Suite("Pull request check attempts")
struct PullRequestAttemptTests {
  let early = "2026-12-16T09:00:00Z", late = "2026-12-16T09:30:00Z"

  @Test func aCheckCountsByItsNewestAttemptWhateverTheOrder() {
    for order in [[0, 1], [1, 0]] {
      let attempts = [("CI", "lint", early, "COMPLETED", "FAILURE"), ("CI", "lint", late, "COMPLETED", "SUCCESS")]
      let checks = rollup(runs: order.map { attempts[$0] })
      #expect(checks.total == 1 && checks.failed == 0 && checks.pending == 0, "a failed attempt then a passing re-run passes")
    }
    let rerunning = rollup(runs: [("CI", "lint", early, "COMPLETED", "SUCCESS"), ("CI", "lint", nil, "QUEUED", ""),
                                  ("CI", "unit", "0001-01-01T00:00:00Z", "QUEUED", ""), ("CI", "unit", early, "COMPLETED", "FAILURE")])
    #expect(rerunning.total == 2 && rerunning.pending == 2, "a re-run not started yet is the newest attempt")
    let workflows = rollup(runs: [("CI", "lint", early, "COMPLETED", "SUCCESS"), ("Release", "lint", early, "COMPLETED", "FAILURE")])
    #expect(workflows.total == 2 && workflows.failed == 1, "the same name in two workflows is two checks")
    let statuses = rollup(runs: [], statuses: [("ci/a", "FAILURE", early), ("ci/a", "SUCCESS", late), ("ci/b", "EXPECTED", early)])
    #expect(statuses.total == 2 && statuses.failed == 0 && statuses.pending == 1)
  }

  @Test func onlyAKnownSuccessPassesAndAnUnknownOutcomeKeepsWaiting() {
    for conclusion in ["SUCCESS", "NEUTRAL", "SKIPPED"] {
      #expect(rollup(runs: [("CI", "a", early, "COMPLETED", conclusion)]).pending == 0, "\(conclusion)")
    }
    for conclusion in ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"] {
      #expect(rollup(runs: [("CI", "a", early, "COMPLETED", conclusion)]).failed == 1, "\(conclusion)")
    }
    for conclusion in ["STALE", "", "SOMETHING_NEW"] {
      let checks = rollup(runs: [("CI", "a", early, "COMPLETED", conclusion)])
      #expect(checks.pending == 1 && checks.failed == 0, "\(conclusion) is not a pass")
    }
    #expect(rollup(runs: [], statuses: [("ci/a", "SOMETHING_NEW", early)]).pending == 1)
  }

  @Test func theFingerprintChangesWithANewCheckOrAReRunNeverWithTheSameRead() {
    let one = [("CI", "lint", early, "COMPLETED", "SUCCESS")]
    let base = rollup(runs: one, statuses: [("ci/a", "SUCCESS", early)])
    #expect(base.fingerprint == rollup(runs: one, statuses: [("ci/a", "SUCCESS", early)]).fingerprint)
    #expect(base.fingerprint != rollup(runs: [("CI", "lint", late, "COMPLETED", "SUCCESS")], statuses: [("ci/a", "SUCCESS", early)]).fingerprint,
            "a re-run with the same outcome")
    #expect(base.fingerprint != rollup(runs: one + [("CI", "unit", late, "COMPLETED", "SUCCESS")], statuses: [("ci/a", "SUCCESS", early)]).fingerprint,
            "a check created later")
    #expect(base.fingerprint == rollup(runs: one, statuses: [("ci/a", "SUCCESS", late)]).fingerprint,
            "a status posted again with the same state is no news")
  }
}

// MARK: - The project's repositories

@Suite("Pull request repositories")
struct PullRequestRepositoryTests {
  @Test func aWatchIsReadOnlyForARemoteOfTheWorktree() {
    let remotes = ["git@github.com:Alpha/atlas.git", "https://github.com/Alpha/forge", "ssh://git@ghe.example.com:2222/Team/core.git",
                   "git@work:Alpha/hub.git", "git@github.com-work:Alpha/relay.git", "/Users/x/mirror/atlas.git"]
    for repo in ["Alpha/atlas", "alpha/ATLAS", "github.com/Alpha/atlas", "Alpha/forge", "ghe.example.com/Team/core", "Alpha/hub", "Alpha/relay"] {
      #expect(PullRequestRepository.isRemote(repo, of: remotes), "\(repo)")
    }
    for repo in ["Beta/atlas", "Alpha/atlas2", "ghe.example.com/Alpha/atlas", "github.com/Team/core", "Alpha/mirror", "x/atlas"] {
      #expect(!PullRequestRepository.isRemote(repo, of: remotes), "\(repo)")
    }
    #expect(!PullRequestRepository.isRemote("Alpha/atlas", of: []))
    #expect(PullRequestRepository.isRemote("Alpha/atlas", of: ["https://ssh.github.com:443/Alpha/atlas.git/"]))
    for remote in ["file:///Users/x/atlas.git", "https://github.com/Alpha", "https://github.com/Alpha/atlas/extra", "../atlas"] {
      #expect(PullRequestRepository.identity(ofRemote: remote) == nil, "\(remote)")
    }
  }

  @Test func gitRemoteVerboseOutputGivesEachUrlOnce() {
    let output = "origin\tgit@github.com:Alpha/atlas.git (fetch)\norigin\tgit@github.com:Alpha/atlas.git (push)\n"
      + "upstream\thttps://github.com/Team/atlas (fetch)\nupstream\thttps://github.com/Team/atlas (push)\n"
    #expect(GitRemotes.urls(output) == ["git@github.com:Alpha/atlas.git", "https://github.com/Team/atlas"])
  }

  @Test func theRemotesOfARealWorktreeAreReadWithGit() async throws {
    let root = try temporaryHome().resolvingSymlinksInPath()
    defer { try? FileManager.default.removeItem(at: root) }
    let repo = root.appendingPathComponent("atlas").path, plain = root.appendingPathComponent("plain").path
    for folder in [repo, plain] { try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true) }
    for arguments in [["init", "-q"], ["remote", "add", "origin", "git@github.com:Alpha/atlas.git"],
                      ["remote", "add", "upstream", "https://github.com/Team/atlas"]] {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
      process.arguments = ["-C", repo] + arguments
      process.environment = ["PATH": "/usr/bin:/bin", "HOME": root.path, "GIT_CONFIG_NOSYSTEM": "1"]
      try process.run(); process.waitUntilExit()
      try #require(process.terminationStatus == 0)
    }
    #expect(await GitRemotes().remotes(of: repo).map(Set.init) == ["git@github.com:Alpha/atlas.git", "https://github.com/Team/atlas"])
    #expect(await GitRemotes().remotes(of: plain) == nil, "not a git worktree")
  }
}

// MARK: - The live runner, against a fake gh

/// A fake `gh`: it records its arguments and environment, then acts as FAKE_MODE says.
private let fakeGH = #"""
  #!/bin/sh
  printf '%s\n' "$@" > "$FAKE_LOG"
  env > "$FAKE_LOG.env"
  pwd > "$FAKE_LOG.pwd"
  case "$FAKE_MODE" in
    ok) cat "$FAKE_JSON" ;;
    chatty) head -c 300000 /dev/zero | tr '\0' 'e' >&2; cat "$FAKE_JSON" ;;
    auth) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4 ;;
    missing) echo "GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)" >&2; exit 1 ;;
    other) echo "something unexpected" >&2; exit 2 ;;
    garbage) echo "not json" ;;
    hang) exec sleep 30 ;;
  esac
  """#

@Suite("Pull request reads with a fake gh")
struct GitHubCLITests {
  private struct Fake {
    let root: URL
    var gh: String { root.appendingPathComponent("fake gh").path }
    var log: String { root.appendingPathComponent("argv").path }
    var home: String { root.appendingPathComponent("home").path }

    func cli(_ mode: String, timeout: TimeInterval = 10) -> GitHubCLI {
      GitHubCLI(gh: { [gh] in gh }, environment: ["HOME": home, "PATH": "/usr/bin:/bin", "FAKE_MODE": mode, "FAKE_LOG": log,
                                                   "FAKE_JSON": root.appendingPathComponent("view.json").path], timeout: timeout)
    }
  }

  private func fake() throws -> Fake {
    let fake = Fake(root: try temporaryHome().resolvingSymlinksInPath())
    try FileManager.default.createDirectory(atPath: fake.home, withIntermediateDirectories: true)
    try Data(fakeGH.utf8).write(to: URL(fileURLWithPath: fake.gh))
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: fake.gh)
    try Data(viewJSON.utf8).write(to: fake.root.appendingPathComponent("view.json"))
    return fake
  }

  @Test func aReadRunsGhPrViewInTheHomeFolderAndSummarizesWhatItPrinted() async throws {
    let fake = try fake()
    defer { try? FileManager.default.removeItem(at: fake.root) }
    let read = await fake.cli("ok").read(repo: "Alpha/atlas", number: 12)
    #expect(read == .read(try PullRequestSnapshot.parse(Data(viewJSON.utf8))))
    let argv = try String(contentsOfFile: fake.log, encoding: .utf8).split(separator: "\n").map(String.init)
    #expect(argv == GitHubCLI.arguments(repo: "Alpha/atlas", number: 12))
    let directory = try String(contentsOfFile: fake.log + ".pwd", encoding: .utf8).trimmingCharacters(in: .newlines)
    #expect(URL(fileURLWithPath: directory).resolvingSymlinksInPath() == URL(fileURLWithPath: fake.home).resolvingSymlinksInPath())
    // A chatty gh cannot block on a full stderr pipe.
    #expect(await fake.cli("chatty").read(repo: "Alpha/atlas", number: 12) == read)
  }

  @Test func aFailedReadIsOneOfTheFixedMessagesNeverGhsOwnOutput() async throws {
    let fake = try fake()
    defer { try? FileManager.default.removeItem(at: fake.root) }
    #expect(await fake.cli("auth").read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.notLoggedIn))
    #expect(await fake.cli("missing").read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.notFound))
    #expect(await fake.cli("other").read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.exited(2)))
    #expect(await fake.cli("garbage").read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.unreadable))
    #expect(await GitHubCLI(gh: { nil }).read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.notInstalled))
    #expect(await GitHubCLI(gh: { "/nonexistent/gh" }).read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.notInstalled))
    #expect(GitHubCLI.outcome(.tooLarge) == .failed(GitHubCLI.unreadable), "more output than any pull request prints")
    for message in [GitHubCLI.notInstalled, GitHubCLI.notLoggedIn, GitHubCLI.notFound, GitHubCLI.timedOut, GitHubCLI.unreadable] {
      #expect(message.count <= 200)
    }
  }

  @Test func aGhThatDoesNotAnswerIsEndedAtItsTimeout() async throws {
    let fake = try fake()
    defer { try? FileManager.default.removeItem(at: fake.root) }
    let started = Date()
    #expect(await fake.cli("hang", timeout: 1).read(repo: "Alpha/atlas", number: 12) == .failed(GitHubCLI.timedOut))
    #expect(Date().timeIntervalSince(started) < 8)
  }
}

// MARK: - One round of the service

/// The server: its instance proof, `GET /api/launcher/pull-requests` and the posts of each read.
private actor PullRequestHTTPFake: LauncherHTTP {
  let secret: InstanceSecret
  var list: String
  var listStatus = 200
  var postStatus = 200
  var proofs = true
  /// Posts to these watches do not arrive: the transport throws.
  var lost: Set<String> = []
  var requests: [URLRequest] = []

  init(secret: InstanceSecret, list: String) { self.secret = secret; self.list = list }

  func send(_ request: URLRequest) async throws -> (status: Int, body: Data) {
    let url = request.url!
    if request.httpMethod == "POST", lost.contains(url.lastPathComponent) { throw URLError(.networkConnectionLost) }
    requests.append(request)
    if url.path == "/api/health/instance" {
      guard proofs else { return (404, Data()) }
      let nonce = InstanceNonce(hex: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.first!.value!)!
      return (200, Data("{\"proof\":\"\(InstanceProof.proof(secret: secret, nonce: nonce, port: ServerPort(url.port!)!))\"}".utf8))
    }
    if url.path == PullRequestWatchService.path { return (listStatus, Data(list.utf8)) }
    if url.path.hasPrefix(PullRequestWatchService.path + "/") { return (postStatus, Data("{\"ok\":true}".utf8)) }
    return (404, Data())
  }

  func refuseProofs() { proofs = false }
  func lose(_ id: String) { lost.insert(id) }
  func setListStatus(_ status: Int) { listStatus = status }
  func setPostStatus(_ status: Int) { postStatus = status }
  /// Each read posted: its path and its body.
  func posts() -> [(path: String, body: Data)] {
    requests.filter { $0.httpMethod == "POST" }.map { ($0.url!.path, $0.httpBody ?? Data()) }
  }
  func signedRequests() -> [URLRequest] { requests.filter { $0.url?.path.hasPrefix(PullRequestWatchService.path) == true } }
}

/// Answers each read from `reads` by repository, after `delay`, and records what it was asked and how many reads ran
/// at once at most.
private actor ReaderFake: PullRequestReading {
  let reads: [String: PullRequestRead]
  let delay: Duration
  var asked: [String] = []
  var running = 0, most = 0
  init(_ reads: [String: PullRequestRead], delay: Duration = .zero) { self.reads = reads; self.delay = delay }
  func read(repo: String, number: Int) async -> PullRequestRead {
    asked.append("\(repo)#\(number)")
    running += 1; most = max(most, running)
    if delay > .zero { try? await Task.sleep(for: delay) }
    running -= 1
    return reads[repo] ?? .failed(GitHubCLI.notFound)
  }
  func recorded() -> [String] { asked }
  func mostAtOnce() -> Int { most }
}

/// The git remotes of each worktree; nil for a folder git cannot read. Records each folder it was asked about.
private actor RemotesFake: GitRemoteReading {
  let remotes: [String: [String]]
  var asked: [String] = []
  init(_ remotes: [String: [String]] = ["/work/alpha": ["git@github.com:Alpha/atlas.git", "https://github.com/Alpha/forge"]]) {
    self.remotes = remotes
  }
  func remotes(of folder: String) async -> [String]? { asked.append(folder); return remotes[folder] }
  func recorded() -> [String] { asked }
}

/// A watch as the server lists it, in the worktree the fake remotes know unless another is given.
private func listed(_ id: String, _ repo: String, _ number: Int, folder: String? = "/work/alpha") -> String {
  #"{"id":"\#(id)","repo":"\#(repo)","number":\#(number)"# + (folder.map { #","folder":"\#($0)"}"# } ?? #","folder":null}"#)
}

@Suite("Pull request watch service")
@MainActor struct PullRequestWatchServiceTests {
  let secret = InstanceSecret.generate()

  private func service(_ http: PullRequestHTTPFake, _ reader: ReaderFake, remotes: RemotesFake = RemotesFake(),
                       log: @escaping @MainActor (String) -> Void = { _ in }) -> PullRequestWatchService {
    PullRequestWatchService(server: { [secret] in .init(endpoint: ServerEndpoint(port: ServerPort(7520)!), secret: secret) },
                            http: http, reader: reader, remotes: remotes, log: log)
  }

  @Test func aRoundReadsEveryListedWatchAndPostsEachReadToItsWatch() async throws {
    let list = #"{"watches":["# + [listed(watchA, "Alpha/atlas", 12), listed("bad", "Alpha/atlas", 1), listed(watchB, "-x/atlas", 3),
                                   listed(watchB, "Alpha/forge", 7), listed(watchA, "Alpha/atlas", 9, folder: "relative")]
      .joined(separator: ",") + "]}"
    let http = PullRequestHTTPFake(secret: secret, list: list)
    let snapshot = try PullRequestSnapshot.parse(Data(viewJSON.utf8))
    let reader = ReaderFake(["Alpha/atlas": .read(snapshot), "Alpha/forge": .failed(GitHubCLI.notLoggedIn)])
    let remotes = RemotesFake()
    var lines: [String] = []
    try await service(http, reader, remotes: remotes, log: { lines.append($0) }).pollOnce()
    #expect(await reader.recorded().sorted() == ["Alpha/atlas#12", "Alpha/forge#7"], "a watch that does not look like one is never run")
    #expect(await remotes.recorded() == ["/work/alpha"], "a worktree's remotes are read once a round")
    #expect(lines.count == 3 && lines.allSatisfy { $0.contains("skipped a watch") })
    let posts = await http.posts().sorted { $0.path < $1.path }
    #expect(posts.map(\.path) == ["\(PullRequestWatchService.path)/\(watchA)", "\(PullRequestWatchService.path)/\(watchB)"])
    let bodies = try posts.map { try #require(try JSONSerialization.jsonObject(with: $0.body) as? [String: Any]) }
    let first = try #require(bodies.first?["snapshot"] as? [String: Any])
    let state = first["state"] as? String, mergeable = first["mergeable"] as? String
    #expect(state == "OPEN")
    #expect(mergeable == "CONFLICTING")
    let failed = (first["checks"] as? [String: Any])?["failed"] as? Int
    #expect(failed == 4)
    #expect(Set(bodies[0].keys) == ["snapshot"])
    let error = bodies.last?["error"] as? String
    #expect(error == GitHubCLI.notLoggedIn)
    // Every request to the channel is signed.
    for request in await http.signedRequests() {
      #expect(request.value(forHTTPHeaderField: "X-Hivemind-Signature")?.count == 64)
    }
  }

  @Test func aRepositoryThatIsNotARemoteOfTheWorktreeIsRefusedWithoutRunningGh() async throws {
    let watchC = "00000000-0000-4000-8000-0000000000c3"
    let list = #"{"watches":["# + [listed(watchA, "Beta/secret", 4), listed(watchB, "Alpha/atlas", 12, folder: nil),
                                   listed(watchC, "Alpha/atlas", 13, folder: "/work/gone")].joined(separator: ",") + "]}"
    let http = PullRequestHTTPFake(secret: secret, list: list)
    let reader = ReaderFake([:])
    try await service(http, reader).pollOnce()
    #expect(await reader.recorded().isEmpty, "gh never runs for them")
    let bodies = Dictionary(uniqueKeysWithValues: await http.posts().map {
      ($0.path.split(separator: "/").last.map(String.init) ?? "", String(decoding: $0.body, as: UTF8.self))
    })
    #expect(bodies[watchA] == #"{"refused":"repository"}"#, "not a remote of the worktree")
    #expect(bodies[watchB] == #"{"refused":"repository"}"#, "a project without a worktree")
    #expect(bodies[watchC] == #"{"error":"\#(PullRequestWatchService.remotesUnreadable)"}"#, "git could not tell: a failed read, tried again")
  }

  @Test func readsRunFourAtATimeAndOneLostPostDoesNotStopTheRound() async throws {
    let ids = (1...8).map { String(format: "00000000-0000-4000-8000-%012d", $0) }
    let list = #"{"watches":["# + ids.enumerated().map { listed($1, "Alpha/atlas", $0 + 1) }.joined(separator: ",") + "]}"
    let http = PullRequestHTTPFake(secret: secret, list: list)
    await http.lose(ids[2])
    let snapshot = try PullRequestSnapshot.parse(Data(viewJSON.utf8))
    let reader = ReaderFake(["Alpha/atlas": .read(snapshot)], delay: .milliseconds(150))
    var lines: [String] = []
    try await service(http, reader, log: { lines.append($0) }).pollOnce()
    #expect(await reader.recorded().count == 8)
    #expect(await reader.mostAtOnce() == PullRequestWatchService.concurrentReads, "slow reads overlap, up to the limit")
    let posted = Set(await http.posts().map { String($0.path.split(separator: "/").last ?? "") })
    #expect(posted == Set(ids).subtracting([ids[2]]), "the reads after a lost post are posted too")
    #expect(lines.count == 1 && lines[0].contains("could not post the read of Alpha/atlas#3"))
  }

  @Test func nothingIsReadWithoutTheServersProofOrItsList() async throws {
    let http = PullRequestHTTPFake(secret: secret, list: #"{"watches":[\#(listed(watchA, "Alpha/atlas", 12))]}"#)
    let reader = ReaderFake([:])
    await http.refuseProofs()
    await #expect(throws: BrokerFiles.Failure.self) { try await service(http, reader).pollOnce() }
    let listing = PullRequestHTTPFake(secret: secret, list: "{}")
    await listing.setListStatus(500)
    await #expect(throws: BrokerFiles.Failure.self) { try await service(listing, reader).pollOnce() }
    #expect(await reader.recorded().isEmpty)
    #expect(await http.posts().isEmpty)
  }

  @Test func aRefusedPostIsLoggedAndTheRoundGoesOn() async throws {
    let list = #"{"watches":[\#(listed(watchA, "Alpha/atlas", 12)),\#(listed(watchB, "Alpha/forge", 7))]}"#
    let http = PullRequestHTTPFake(secret: secret, list: list)
    await http.setPostStatus(400)
    let reader = ReaderFake([:])
    var lines: [String] = []
    try await service(http, reader, log: { lines.append($0) }).pollOnce()
    #expect(await reader.recorded().sorted() == ["Alpha/atlas#12", "Alpha/forge#7"])
    #expect(lines.sorted() == ["[pull-requests] the server refused the read of Alpha/atlas#12 (HTTP 400)",
                               "[pull-requests] the server refused the read of Alpha/forge#7 (HTTP 400)"])
  }
}
