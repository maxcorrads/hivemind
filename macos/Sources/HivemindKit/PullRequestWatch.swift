import Foundation

// Pull request watches (docs/pull-requests.md) on Hivemind Server.app's side. Every 2 minutes it asks the server which
// pull requests its tasks watch (`GET /api/launcher/pull-requests`), reads each one with the user's own `gh`
// (`gh pr view N --repo R --json …`) and posts what it saw (`POST /api/launcher/pull-requests/:id`). The server compares
// that with its last read and tells the task thread what changed. The app stores no token: `gh` uses its own login.
// It reads a pull request only when its repository is a git remote of the project's worktree on this Mac, which Human
// set; any other is refused without running `gh`. What it posts is a summary of the read (states, check counts and
// failed check names, who reviewed and how), never a review's text or the command's output; a read that failed is one
// of a few fixed messages.

/// One watched pull request, as the server lists it.
public struct WatchedPullRequest: Decodable, Equatable, Sendable {
  public let id: String
  /// `OWNER/REPO`, or `HOST/OWNER/REPO` for a GitHub Enterprise host.
  public let repo: String
  public let number: Int
  /// The worktree of the task's project (an absolute path), whose git remotes are the repositories it may read; nil
  /// when the project has none.
  public let folder: String?

  public init(id: String, repo: String, number: Int, folder: String? = nil) {
    self.id = id; self.repo = repo; self.number = number; self.folder = folder
  }

  /// What the app checks before it runs `git` or `gh` with it, as the server did (src/shared/pull-requests.ts): an id
  /// that is a UUID, a repository that can never read as an option, a positive number, and a worktree that is an
  /// absolute path when there is one.
  public var isValid: Bool {
    UUID(uuidString: id) != nil && (1...2_147_483_647).contains(number) && repo.utf8.count <= 400
      && repo.wholeMatch(of: #/(?:[A-Za-z0-9][A-Za-z0-9.\-]{0,252}/)?[A-Za-z0-9][A-Za-z0-9\-]{0,38}/[A-Za-z0-9._\-]{1,100}/#) != nil
      && !repo.hasSuffix("/.") && !repo.hasSuffix("/..")
      && folder.map { $0.hasPrefix("/") && $0.utf8.count <= 4096 && !$0.contains("\0") } ?? true
  }
}

/// Which repositories a project's worktree authorizes: its git remotes. A watch's `OWNER/REPO` (github.com) or
/// `HOST/OWNER/REPO` is read only when a remote's URL names the same owner and repository on the same host, compared
/// without case. A remote through an SSH host alias (a host without a dot, or the host followed by `-` and a name, such
/// as `github.com-work`) counts for any host, since the alias hides the host it stands for.
public enum PullRequestRepository {
  /// The host and `owner/repo` (lowercased) a remote URL names: https, http, ssh, git, or scp-like `user@host:owner/repo`;
  /// nil for a local path or anything else.
  static func identity(ofRemote url: String) -> (host: String, path: String)? {
    var host: String, path: String
    if url.contains("://") {
      guard let components = URLComponents(string: url), let scheme = components.scheme?.lowercased(),
            ["https", "http", "ssh", "git", "git+ssh", "ssh+git"].contains(scheme), let name = components.host, !name.isEmpty
      else { return nil }
      host = name; path = components.path
    } else if let match = url.wholeMatch(of: #/(?:[^@/:]+@)?([^@/:]+):(.+)/#) {
      host = String(match.1); path = String(match.2)
    } else {
      return nil
    }
    while path.hasPrefix("/") { path.removeFirst() }
    while path.hasSuffix("/") { path.removeLast() }
    if path.lowercased().hasSuffix(".git") { path.removeLast(4) }
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty }) else { return nil }
    host = host.lowercased()
    if ["ssh.github.com", "www.github.com"].contains(host) { host = "github.com" }
    return (host, path.lowercased())
  }

  /// Whether `repo`, as a watch names it, is one of `remotes` (the URLs `git remote -v` prints).
  public static func isRemote(_ repo: String, of remotes: [String]) -> Bool {
    let parts = repo.lowercased().split(separator: "/").map(String.init)
    guard parts.count == 2 || parts.count == 3 else { return false }
    let host = parts.count == 3 ? parts[0] : "github.com", path = parts.suffix(2).joined(separator: "/")
    return remotes.compactMap(identity(ofRemote:)).contains { remote in
      remote.path == path && (remote.host == host || !remote.host.contains(".") || remote.host.hasPrefix(host + "-"))
    }
  }
}

/// Reads the git remotes of a worktree: GitRemotes in the app, a fake in the tests. Nil when git cannot tell.
public protocol GitRemoteReading: Sendable {
  func remotes(of folder: String) async -> [String]?
}

/// `/usr/bin/git -C FOLDER remote -v`, with an environment of its own, no stdin, ended after 10 seconds: the URLs it
/// prints, insteadOf rewrites applied.
public struct GitRemotes: GitRemoteReading {
  public init() {}

  public func remotes(of folder: String) async -> [String]? {
    let environment = ["PATH": "/usr/bin:/bin", "HOME": NSHomeDirectory(), "GIT_TERMINAL_PROMPT": "0", "LANG": "C"]
    return await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .utility).async {
        let run = GitHubCLI.run(executable: "/usr/bin/git", arguments: ["-C", folder, "remote", "-v"], environment: environment,
                                timeout: 10)
        guard case .exited(status: 0, output: let output, errors: _) = run else { return continuation.resume(returning: nil) }
        continuation.resume(returning: Self.urls(String(decoding: output, as: UTF8.self)))
      }
    }
  }

  /// The URLs of `git remote -v`'s lines (`NAME<TAB>URL (fetch)`), each once.
  static func urls(_ output: String) -> [String] {
    var seen = Set<String>()
    return output.split(whereSeparator: \.isNewline).compactMap { line -> String? in
      guard let tab = line.firstIndex(of: "\t") else { return nil }
      var url = line[line.index(after: tab)...]
      for suffix in [" (fetch)", " (push)"] where url.hasSuffix(suffix) { url = url.dropLast(suffix.count) }
      let text = String(url).trimmingCharacters(in: .whitespaces)
      return !text.isEmpty && seen.insert(text).inserted ? text : nil
    }
  }
}

/// What a read found, as `POST /api/launcher/pull-requests/:id` takes it (src/shared/pull-requests.ts,
/// pullRequestSnapshotSchema). Every key is sent, `head` and `url` as null when unknown.
public struct PullRequestSnapshot: Encodable, Equatable, Sendable {
  /// The checks and commit statuses of the head commit, the newest attempt of each: how many, how many have not
  /// finished, how many failed (with the names of the first 20), and a fingerprint of the attempts.
  public struct Checks: Encodable, Equatable, Sendable {
    public let total: Int
    public let pending: Int
    public let failed: Int
    public let failedNames: [String]
    /// SHA-256 (hex) of each check's identity, attempt and outcome: a new check or a re-run changes it.
    public let fingerprint: String
  }

  /// A submitted review, without its text; `submittedAt` in Unix ms.
  public struct Review: Encodable, Equatable, Sendable {
    public let id: String
    public let author: String
    public let state: String
    public let submittedAt: Int
  }

  /// The most failed check names and reviews one read carries, and the longest name, login or id.
  static let maxFailedNames = 20
  static let maxReviews = 30
  static let maxLabel = 100

  /// OPEN, CLOSED or MERGED.
  public let state: String
  /// MERGEABLE, CONFLICTING, or UNKNOWN while GitHub computes it.
  public let mergeable: String
  public let head: String?
  public let url: String?
  public let checks: Checks
  public let reviews: [Review]

  private enum Keys: String, CodingKey { case state, mergeable, head, url, checks, reviews }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: Keys.self)
    try container.encode(state, forKey: .state)
    try container.encode(mergeable, forKey: .mergeable)
    try container.encode(head, forKey: .head)
    try container.encode(url, forKey: .url)
    try container.encode(checks, forKey: .checks)
    try container.encode(reviews, forKey: .reviews)
  }

  public struct Unreadable: Error, Equatable {}

  /// What `gh pr view --json state,mergeable,headRefOid,url,statusCheckRollup,reviews` printed, summarized. A check
  /// that ran more than once (a re-run) counts by its newest attempt only, as `gh pr checks` does: one check is a
  /// workflow and a name, or a status context, and its newest attempt is the one started last, or one not started yet.
  /// A check run is pending until it completed; then it passed on SUCCESS, NEUTRAL or SKIPPED, failed when it failed,
  /// timed out, was cancelled, needs action or did not start, and is still pending on any other conclusion (STALE, none,
  /// one GitHub adds later). A commit status passed on SUCCESS, failed on FAILURE or ERROR, and is pending otherwise. A
  /// pending review (a draft) is left out.
  public static func parse(_ data: Data) throws -> PullRequestSnapshot {
    guard let view = try? JSONDecoder().decode(View.self, from: data), ["OPEN", "CLOSED", "MERGED"].contains(view.state) else {
      throw Unreadable()
    }
    var pending = 0, failedNames: [String] = [], failed = 0
    let checks = newestAttempts(Array((view.statusCheckRollup ?? []).prefix(100_000)))
    for check in checks {
      switch check.outcome {
      case .pending: pending += 1
      case .failed:
        failed += 1
        let name = label(check.name ?? check.context ?? "", fallback: "unnamed check")
        if failedNames.count < maxFailedNames, !failedNames.contains(name) { failedNames.append(name) }
      case .passed: break
      }
    }
    let fingerprint = SHA256Hash.hex(Data(checks.map(\.attempt).sorted().joined(separator: "\n").utf8))
    let reviews = (view.reviews ?? []).compactMap { review -> Review? in
      guard let state = review.state, ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].contains(state),
            let id = review.id, !id.isEmpty, let at = review.submittedAt.flatMap(milliseconds) else { return nil }
      return Review(id: label(id, fallback: "review"), author: label(review.author?.login ?? "", fallback: "ghost"), state: state,
                    submittedAt: at)
    }
    let head = view.headRefOid.flatMap { $0.wholeMatch(of: #/[0-9a-f]{7,64}/#) != nil ? $0 : nil }
    let url = view.url.flatMap { $0.hasPrefix("https://") && $0.utf16.count <= 400 && !$0.contains(where: \.isWhitespace) ? $0 : nil }
    return PullRequestSnapshot(
      state: view.state, mergeable: ["MERGEABLE", "CONFLICTING"].contains(view.mergeable ?? "") ? view.mergeable! : "UNKNOWN",
      head: head, url: url,
      checks: Checks(total: checks.count, pending: pending, failed: failed, failedNames: failedNames, fingerprint: fingerprint),
      reviews: Array(reviews.sorted { $0.submittedAt > $1.submittedAt }.prefix(maxReviews)))
  }

  /// The newest attempt of each check, in the order the checks first appear.
  private static func newestAttempts(_ rollup: [Check]) -> [Check] {
    var order: [String] = [], newest: [String: Check] = [:]
    for check in rollup {
      guard let current = newest[check.key] else {
        order.append(check.key); newest[check.key] = check
        continue
      }
      if check.started > current.started { newest[check.key] = check }
    }
    return order.compactMap { newest[$0] }
  }

  /// One line of visible text of at most `maxLabel` UTF-16 code units (as the server counts), never empty.
  static func label(_ text: String, fallback: String) -> String {
    let visible = String(String.UnicodeScalarView(text.unicodeScalars.map {
      CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : $0
    })).trimmingCharacters(in: .whitespaces)
    var result = ""
    for character in visible {
      guard result.utf16.count + character.utf16.count <= maxLabel else { break }
      result.append(character)
    }
    return result.isEmpty ? fallback : result
  }

  /// An ISO 8601 time, with or without fractions of a second, in Unix ms.
  static func milliseconds(_ text: String) -> Int? {
    let plain = ISO8601DateFormatter(), fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let date = plain.date(from: text) ?? fractional.date(from: text) else { return nil }
    return max(0, Int((date.timeIntervalSince1970 * 1000).rounded()))
  }

  /// What `gh` prints, the fields read and no others.
  private struct View: Decodable {
    let state: String
    let mergeable: String?
    let headRefOid: String?
    let url: String?
    let statusCheckRollup: [Check]?
    let reviews: [ViewReview]?
  }

  private struct Check: Decodable {
    let typename: String?
    let name: String?
    let workflowName: String?
    let context: String?
    let status: String?
    let conclusion: String?
    let state: String?
    /// A check run's start, or a commit status's creation (gh prints both as startedAt).
    let startedAt: String?

    private enum CodingKeys: String, CodingKey {
      case typename = "__typename", name, workflowName, context, status, conclusion, state, startedAt
    }

    enum Outcome { case pending, failed, passed }

    /// A commit status rather than a check run.
    var isStatus: Bool { typename == "StatusContext" || (typename == nil && state != nil && conclusion == nil && status == nil) }

    /// What tells one check from another: its workflow and name, or its context.
    var key: String { isStatus ? "status\u{1F}\(context ?? "")" : "run\u{1F}\(workflowName ?? "")\u{1F}\(name ?? "")" }

    /// When this attempt started; one not started yet (no time, or gh's zero time) is the newest of all.
    var started: Int {
      guard let at = startedAt.flatMap(PullRequestSnapshot.milliseconds), at > 0 else { return .max }
      return at
    }

    /// The check, its attempt and its outcome, for the fingerprint. A commit status counts by its state alone: a status
    /// posted again with the same state is the same news.
    var attempt: String {
      isStatus ? "\(key)\u{1F}\(state ?? "")" : "\(key)\u{1F}\(startedAt ?? "")\u{1F}\(status ?? "")\u{1F}\(conclusion ?? "")"
    }

    var outcome: Outcome {
      if isStatus {
        return state == "SUCCESS" ? .passed : ["FAILURE", "ERROR"].contains(state ?? "") ? .failed : .pending
      }
      guard status == "COMPLETED" else { return .pending }
      if ["SUCCESS", "NEUTRAL", "SKIPPED"].contains(conclusion ?? "") { return .passed }
      return ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"].contains(conclusion ?? "") ? .failed : .pending
    }
  }

  private struct ViewReview: Decodable {
    struct Author: Decodable { let login: String? }
    let id: String?
    let author: Author?
    let state: String?
    let submittedAt: String?
  }
}

/// One read: what `gh` found, or why it could not (one of GitHubCLI's fixed messages).
public enum PullRequestRead: Equatable, Sendable {
  case read(PullRequestSnapshot)
  case failed(String)
}

/// Reads a pull request: GitHubCLI in the app, a fake in the tests.
public protocol PullRequestReading: Sendable {
  func read(repo: String, number: Int) async -> PullRequestRead
}

/// Finds `gh`. Apps started by launchd get a bare PATH, so the Homebrew locations come first, then PATH, as for tmux.
public struct GitHubCLILocator: Sendable {
  public static let candidates = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]

  private let path: String?
  private let isExecutable: @Sendable (String) -> Bool

  public init(path: String? = ProcessInfo.processInfo.environment["PATH"],
              isExecutable: @escaping @Sendable (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }) {
    self.path = path
    self.isExecutable = isExecutable
  }

  /// Every place looked at, in order, without duplicates; relative PATH entries are skipped.
  public var searchPaths: [String] {
    var seen = Set<String>()
    let fromPath = (path ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
      .map { ($0.hasSuffix("/") ? String($0.dropLast()) : $0) + "/gh" }
    return (Self.candidates + fromPath).filter { seen.insert($0).inserted }
  }

  /// Looked up again on every read, so installing gh needs no restart.
  public func locate() -> String? { searchPaths.first(where: isExecutable) }
}

/// `gh pr view` under the user's own login. It runs with a short environment of its own (the home, a PATH with
/// Homebrew, gh's config folder when set, and gh's prompts, spinner and update notices off) in the home folder, gets
/// no stdin, and is ended after `timeout`. stdout goes only to the parser and stderr only to the classification below.
public struct GitHubCLI: PullRequestReading {
  public static let fields = "state,mergeable,headRefOid,url,statusCheckRollup,reviews"
  nonisolated public static let timeout: TimeInterval = 30
  /// A pull request with thousands of checks prints a few megabytes; more is not read.
  nonisolated static let maxOutputBytes = 16 << 20
  nonisolated static let maxErrorBytes = 64 << 10
  nonisolated static let exitGrace: TimeInterval = 2

  // The fixed messages a failed read is reported with (at most 200 characters each).
  public static let notInstalled = "GitHub CLI (gh) is not installed on this Mac: brew install gh, then gh auth login"
  public static let notLoggedIn = "gh is not logged in on this Mac: run gh auth login"
  public static let notFound = "gh cannot find this pull request, or its login cannot read it"
  public static let timedOut = "gh did not answer within 30 seconds"
  public static let unreadable = "gh answered with something Hivemind cannot read"
  public static func exited(_ status: Int32) -> String { "gh pr view failed (exit status \(status))" }

  private let gh: @Sendable () -> String?
  private let environment: [String: String]
  private let timeout: TimeInterval

  public init(gh: @escaping @Sendable () -> String? = { GitHubCLILocator().locate() },
              environment: [String: String] = GitHubCLI.environment(from: ProcessInfo.processInfo.environment),
              timeout: TimeInterval = GitHubCLI.timeout) {
    self.gh = gh; self.environment = environment; self.timeout = timeout
  }

  public static func arguments(repo: String, number: Int) -> [String] {
    ["pr", "view", String(number), "--repo", repo, "--json", fields]
  }

  /// The app's home and gh's own config location, nothing else of the app's environment: no token from it.
  public static func environment(from base: [String: String]) -> [String: String] {
    var environment = ["PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "GH_PROMPT_DISABLED": "1",
                       "GH_NO_UPDATE_NOTIFIER": "1", "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1", "GH_SPINNER_DISABLED": "1",
                       "NO_COLOR": "1", "LANG": "en_US.UTF-8"]
    for name in ["HOME", "USER", "LOGNAME", "TMPDIR", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"] { environment[name] = base[name] }
    if environment["HOME"] == nil { environment["HOME"] = NSHomeDirectory() }
    return environment
  }

  public func read(repo: String, number: Int) async -> PullRequestRead {
    guard let executable = gh() else { return .failed(Self.notInstalled) }
    let (arguments, environment, timeout) = (Self.arguments(repo: repo, number: number), environment, timeout)
    return await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .utility).async {
        continuation.resume(returning: Self.outcome(Self.run(executable: executable, arguments: arguments,
                                                             environment: environment, timeout: timeout)))
      }
    }
  }

  enum Run: Equatable {
    case notRun, timedOut, tooLarge
    case exited(status: Int32, output: Data, errors: Data)
  }

  /// What a run of gh means.
  static func outcome(_ run: Run) -> PullRequestRead {
    switch run {
    case .notRun: return .failed(notInstalled)
    case .timedOut: return .failed(timedOut)
    case .tooLarge: return .failed(unreadable)
    case .exited(let status, let output, let errors):
      if status == 0 {
        guard let snapshot = try? PullRequestSnapshot.parse(output) else { return .failed(unreadable) }
        return .read(snapshot)
      }
      let text = String(decoding: errors, as: UTF8.self).lowercased()
      if ["gh auth login", "not logged in", "authentication", "http 401", "bad credentials"].contains(where: text.contains) {
        return .failed(notLoggedIn)
      }
      if ["could not resolve", "not found", "http 404", "no pull requests found"].contains(where: text.contains) {
        return .failed(notFound)
      }
      return .failed(exited(status))
    }
  }

  nonisolated static func run(executable: String, arguments: [String], environment: [String: String], timeout: TimeInterval) -> Run {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    process.environment = environment
    process.currentDirectoryURL = URL(fileURLWithPath: environment["HOME"] ?? NSHomeDirectory())
    process.standardInput = FileHandle.nullDevice
    let output = Pipe(), errors = Pipe()
    process.standardOutput = output
    process.standardError = errors
    let exited = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in exited.signal() }
    do { try process.run() } catch { return .notRun }
    // stderr is drained beside stdout, so a chatty gh never blocks on a full pipe. The drain owns its end of the pipe
    // and closes it when it is done: closing it here, under a read in progress, could hand its number to another file.
    let drained = DrainedPipe(errors.fileHandleForReading, max: maxErrorBytes)
    defer { try? output.fileHandleForReading.close() }
    let deadline = Date().addingTimeInterval(timeout)
    let read = readToEnd(output.fileHandleForReading.fileDescriptor, max: maxOutputBytes, until: deadline)
    var finished = false
    if case .done = read { finished = exited.wait(timeout: .now() + max(deadline.timeIntervalSinceNow, exitGrace)) == .success }
    guard finished, case .done(let data) = read else {
      process.terminate()
      if exited.wait(timeout: .now() + exitGrace) == .timedOut {
        Darwin.kill(process.processIdentifier, SIGKILL)
        _ = exited.wait(timeout: .now() + exitGrace)
      }
      if case .tooLarge = read { return .tooLarge }
      return .timedOut
    }
    return .exited(status: process.terminationStatus, output: data, errors: drained.finish(until: Date().addingTimeInterval(exitGrace)))
  }

  enum Read: Equatable { case done(Data), timedOut, tooLarge }

  /// Everything on `fd` until its end, unless `deadline` or `max` bytes come first.
  nonisolated static func readToEnd(_ fd: Int32, max: Int, until deadline: Date) -> Read {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
      let remaining = deadline.timeIntervalSinceNow
      guard remaining > 0 else { return .timedOut }
      var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
      let ready = poll(&descriptor, 1, Int32((remaining * 1000).rounded(.up)))
      if ready < 0 && errno == EINTR { continue }
      guard ready > 0 else { return .timedOut }
      let count = buffer.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
      if count < 0 && errno == EINTR { continue }
      guard count > 0 else { return .done(data) }
      data.append(contentsOf: buffer[0..<count])
      if data.count > max { return .tooLarge }
    }
  }
}

/// Reads a pipe to its end, keeping up to `max` bytes, on a queue of its own; it closes the pipe once it ended.
private final class DrainedPipe: @unchecked Sendable {
  private let lock = NSLock()
  private var data = Data()
  private let done = DispatchSemaphore(value: 0)

  init(_ handle: FileHandle, max: Int) {
    DispatchQueue.global(qos: .utility).async { [self] in
      let fd = handle.fileDescriptor
      var buffer = [UInt8](repeating: 0, count: 16 * 1024)
      while true {
        let count = buffer.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { break }
        lock.withLock { if data.count < max { data.append(contentsOf: buffer[0..<min(count, max - data.count)]) } }
      }
      try? handle.close()
      done.signal()
    }
  }

  /// What was read, once the pipe ended or `deadline` passed.
  func finish(until deadline: Date) -> Data {
    _ = done.wait(timeout: .now() + max(0, deadline.timeIntervalSinceNow))
    return lock.withLock { data }
  }
}

/// Reads every watched pull request and posts each read to the server this app runs: one round at start, then one
/// every `interval` from the start of the last, or at once when a round took longer (docs/pull-requests.md).
@MainActor public final class PullRequestWatchService {
  nonisolated public static let path = "/api/launcher/pull-requests"
  public static let interval: Duration = .seconds(120)
  /// The most watches one round reads (the server's own limit), and how many it reads at once.
  static let maxWatches = 64
  static let concurrentReads = 4
  /// The fixed message of a read whose project's worktree git could not list the remotes of.
  public static let remotesUnreadable = "git cannot list the remotes of this project's worktree on this Mac"

  private struct List: Decodable { let watches: [WatchedPullRequest] }
  private struct Snapshot: Encodable { let snapshot: PullRequestSnapshot }
  private struct Failure: Encodable { let error: String }
  private struct Refusal: Encodable { let refused = "repository" }

  /// The remotes of each worktree, read once per round whatever the number of its watches.
  @MainActor private final class Remotes {
    private let reader: any GitRemoteReading
    private var folders: [String: Task<[String]?, Never>] = [:]
    init(_ reader: any GitRemoteReading) { self.reader = reader }
    func of(_ folder: String) async -> [String]? {
      if let read = folders[folder] { return await read.value }
      let reader = self.reader
      let read = Task { await reader.remotes(of: folder) }
      folders[folder] = read
      return await read.value
    }
  }

  private let server: @MainActor () -> LauncherService.Server?
  private let http: any LauncherHTTP
  private let reader: any PullRequestReading
  private let remotes: any GitRemoteReading
  private let now: @Sendable () -> Date
  private let log: (@MainActor (String) -> Void)?
  private var loop: Task<Void, Never>?
  /// A replacement loop waits for the old one's round to end, so two never read at once.
  private var draining: Task<Void, Never>?

  public init(server: @escaping @MainActor () -> LauncherService.Server?, http: any LauncherHTTP = URLSessionLauncherHTTP(),
              reader: any PullRequestReading = GitHubCLI(), remotes: any GitRemoteReading = GitRemotes(),
              now: @escaping @Sendable () -> Date = Date.init, log: (@MainActor (String) -> Void)? = nil) {
    self.server = server; self.http = http; self.reader = reader; self.remotes = remotes; self.now = now; self.log = log
  }

  public func start() {
    guard loop == nil, server() != nil else { return }
    let previous = draining
    loop = Task { [weak self] in
      await previous?.value
      guard !Task.isCancelled else { return }
      await self?.run()
    }
  }

  public func stop() {
    loop?.cancel()
    if let loop { draining = loop }
    loop = nil
  }

  public func serverChanged() { stop(); if server() != nil { start() } }

  /// Rounds on a fixed cadence: the next one is due `interval` after this one started, however long it took.
  private func run() async {
    let clock = ContinuousClock()
    while !Task.isCancelled {
      let due = clock.now.advanced(by: Self.interval)
      do { try await pollOnce() } catch is CancellationError { return } catch {
        log?("[pull-requests] round failed (\(error.localizedDescription)); next round in 2 minutes")
      }
      try? await Task.sleep(until: due, clock: clock)
    }
  }

  /// One round: the list, then each watch read and its read posted, `concurrentReads` at a time, the least recently
  /// read first. A watch that does not look like one is skipped, never run; one whose repository is not a git remote
  /// of its project's worktree is refused without running gh. What fails for one watch (a post the server refuses or
  /// that does not arrive) is logged and the others go on. Exposed for fake HTTP tests; a live run uses the same path.
  public func pollOnce() async throws {
    guard let current = server() else { return }
    guard await http.verifies(current), server() == current else {
      throw BrokerFiles.Failure("pull requests server verification failed")
    }
    let (status, data) = try await http.signed(current, method: "GET", path: Self.path, body: nil, timeout: 5, now: now())
    guard status == 200 else { throw BrokerFiles.Failure("pull requests HTTP \(status)") }
    let listed = try JSONDecoder().decode(List.self, from: data).watches.prefix(Self.maxWatches)
    let watches = listed.filter { watch in
      if !watch.isValid { log?("[pull-requests] skipped a watch the server listed with an invalid id, repository, number or folder") }
      return watch.isValid
    }
    let remotes = Remotes(self.remotes)
    await withTaskGroup(of: Void.self) { group in
      var next = watches.makeIterator()
      for _ in 0..<Self.concurrentReads {
        guard let watch = next.next() else { break }
        group.addTask { await self.process(watch, on: current, remotes: remotes) }
      }
      while await group.next() != nil {
        guard !Task.isCancelled, let watch = next.next() else { continue }
        group.addTask { await self.process(watch, on: current, remotes: remotes) }
      }
    }
    try Task.checkCancellation()
  }

  /// One watch: its repository checked against its project's remotes, its read, and the read posted.
  private func process(_ watch: WatchedPullRequest, on current: LauncherService.Server, remotes: Remotes) async {
    do {
      try Task.checkCancellation()
      let body: Data
      if let folder = watch.folder, let found = await remotes.of(folder) {
        if PullRequestRepository.isRemote(watch.repo, of: found) {
          body = switch await reader.read(repo: watch.repo, number: watch.number) {
          case .read(let snapshot): try JSONEncoder().encode(Snapshot(snapshot: snapshot))
          case .failed(let message): try JSONEncoder().encode(Failure(error: message))
          }
        } else {
          body = try JSONEncoder().encode(Refusal())
        }
      } else if watch.folder != nil {
        body = try JSONEncoder().encode(Failure(error: Self.remotesUnreadable))
      } else {
        body = try JSONEncoder().encode(Refusal())
      }
      try Task.checkCancellation()
      guard server() == current else { return }
      let (posted, _) = try await http.signed(current, method: "POST", path: "\(Self.path)/\(watch.id)", body: body, timeout: 5,
                                              now: now())
      if posted != 200 { log?("[pull-requests] the server refused the read of \(watch.repo)#\(watch.number) (HTTP \(posted))") }
    } catch is CancellationError {
      return
    } catch {
      log?("[pull-requests] could not post the read of \(watch.repo)#\(watch.number) (\(error.localizedDescription)); the next round tries again")
    }
  }
}
