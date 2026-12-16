import Foundation

// Launches, session lists and kills on a remote host (docs/remote-hosts.md#launch). The broker does on a host what it
// does here, over the host's master connection (BrokerRemoteHosts): each step is one `/bin/sh` script run with
// `ssh … <host> /bin/sh -c '<script>'`, built here from quoted values only, and what it prints is read back from marker
// lines, so the host's shell startup files can print what they like around them. Secrets go on the script's stdin,
// never in it. Nothing here runs anything: the broker runs the scripts, and the tests run them with a fake ssh.
//
//   probe     the host's home and tmux, and its Hivemind sessions (tmux -L hivemind list-sessions)
//   prepare   reads the host's facts with its own perl: the folder, the Codex writer lock, Claude's live sessions, the
//             project's Claude settings, the shadow account's files and the account's login (its check, and for Claude
//             the digest of its account; RemoteHostAccounts.swift)
//   clone     only after Human confirmed it (`clone`): clones a missing project folder from this Mac's origin (read
//             from stdin) with git's progress relayed, and stops it, removing what it cloned, when stdin ends
//   start     applies the shadow's links, puts a Codex account's MCP block in its config.toml, installs the Claude
//             status-line tap, writes the launch file from stdin (0600, O_EXCL, in the host's launch-secrets folder)
//             and runs the same TmuxCommand there
//   kill      tmux kill-session on the host
//   attach    tmux has-session on the host, then `ssh -tt` to its attach-session in a stream's PTY or a Terminal window

/// A configured host as the broker sees it.
public struct BrokerRemoteHost: Equatable, Sendable {
  public let id: String
  public let label: String
  /// The connection is up and the host's runtime is this app's: the host takes launches and its sessions are listed.
  public let ready: Bool
  /// The host's runtime folder relative to its home (RemoteRuntime.remoteFolder): its tmux.conf is the one the host's
  /// Hivemind tmux server loads. Nil when this app has no bundled runtime.
  public let runtimeFolder: String?

  public init(id: String, label: String, ready: Bool, runtimeFolder: String?) {
    self.id = id
    self.label = label
    self.ready = ready
    self.runtimeFolder = runtimeFolder
  }
}

/// The hosts the broker launches on and lists: HostsService in Server.app, a fake in the tests.
@MainActor public protocol BrokerRemoteHosts: AnyObject {
  /// Every configured host, ready or not, in hosts.json's order.
  var brokerHosts: [BrokerRemoteHost] { get }
  /// Runs `script` with /bin/sh on host `id` over its master, `stdin` on its standard input, for at most `timeout`.
  func run(onHost id: String, script: String, stdin: Data, timeout: TimeInterval) async -> SSHResult
  /// The same, with the output of the local command `input` on its standard input (a `tar` of this Mac's files).
  func run(onHost id: String, script: String, input: LaunchSpec, timeout: TimeInterval) async -> SSHResult
  /// What runs `command` on host `id` over its master in a terminal of its own (SSHTransport.terminalSpec): a stream's
  /// PTY runs it, and so does a Terminal.app window. Nil when the host is not configured.
  func terminalSpec(onHost id: String, command: String) -> LaunchSpec?
  /// Runs `script` as `run` does, but keeps its stdin open after `stdin` until the script ends, and hands each line it
  /// prints to `line` as it comes (a clone's progress). Cancelling the task closes stdin, which tells the script, and
  /// ends ssh when the host does not answer.
  func stream(onHost id: String, script: String, stdin: Data, timeout: TimeInterval,
              line: @escaping @MainActor (String) -> Void) async -> SSHResult
  /// The broker's last list of host `id`: nil when it succeeded, else why it failed. HostsService reports a failure
  /// to the server as the host's problem (docs/needs-you.md); with no report a host has none.
  func listed(host id: String, failure: String?)
  /// Needs you's Retry of a host that is not ready: reconnects it, as its Reconnect in the menu does, when it cannot be
  /// reached or its runtime failed; nothing otherwise.
  func retryConnection(host id: String)
}

extension BrokerRemoteHosts {
  /// Hosts that cannot take a copy of this Mac's files refuse it.
  public func run(onHost id: String, script: String, input: LaunchSpec, timeout: TimeInterval) async -> SSHResult {
    SSHResult(status: SSHResult.launchFailed, stderr: "This host cannot take a copy of this Mac's files")
  }

  /// Without streaming: the lines once the script has ended.
  public func stream(onHost id: String, script: String, stdin: Data, timeout: TimeInterval,
                     line: @escaping @MainActor (String) -> Void) async -> SSHResult {
    let result = await run(onHost: id, script: script, stdin: stdin, timeout: timeout)
    for text in result.stdout.split(whereSeparator: \.isNewline) { line(String(text)) }
    return result
  }

  /// Hosts that report no problem ignore the broker's lists.
  public func listed(host id: String, failure: String?) {}

  public func retryConnection(host id: String) {}
}

/// Where a host script looks for tmux: the Homebrew locations, then the PATH of the host's shell, as TmuxLocator does
/// here. The tests give a fake tmux and no PATH search, so no script of theirs can reach a real tmux server.
public struct RemoteTmuxLookup: Equatable, Sendable {
  public var candidates: [String]
  public var searchPath: Bool

  public init(candidates: [String], searchPath: Bool) {
    self.candidates = candidates
    self.searchPath = searchPath
  }

  public static let standard = RemoteTmuxLookup(candidates: TmuxLocator.candidates, searchPath: true)
}

/// What a probe found on a host.
public struct RemoteHostProbe: Equatable, Sendable {
  /// The host user's home, which a launch's `~/` paths expand with there.
  public let home: String
  /// The host's tmux, or nil when it has none.
  public let tmux: String?
  /// The host's Hivemind sessions, each tagged with the host; a failure when its tmux could not list them.
  public let sessions: Result<[BrokerSession], BrokerProtocolError>
}

/// The facts a launch reads on a host before it starts anything there (`RemoteHostScripts.prepare`).
public struct RemoteFactsRequest: Codable, Equatable, Sendable {
  public struct CodexLock: Codable, Equatable, Sendable {
    public let directory: String
    public let thread: String
  }

  public struct Claude: Codable, Equatable, Sendable {
    public let directories: [String]
  }

  public struct Shadow: Codable, Equatable, Sendable {
    public let home: String
    public let shadow: String
    public let driver: String
  }

  /// Where an account's login lives on the host (AccountLogin): its login check, and for Claude its identity.
  public struct Login: Codable, Equatable, Sendable {
    public let driver: String
    public let directory: String
    public let configFile: String?

    public init(_ login: AccountLogin, driver: LaunchAccount.Driver) {
      self.driver = driver.rawValue
      directory = login.directory
      configFile = login.configFile
    }
  }

  public var cwd: String
  public var codexLock: CodexLock?
  public var claude: Claude?
  /// The project's Claude settings files whose `apiKeyHelper` and `env` names are read.
  public var projectSettings: [String]?
  public var shadow: Shadow?
  public var login: Login?

  public init(cwd: String, codexLock: CodexLock? = nil, claude: Claude? = nil, projectSettings: [String]? = nil, shadow: Shadow? = nil,
              login: Login? = nil) {
    self.cwd = cwd
    self.codexLock = codexLock
    self.claude = claude
    self.projectSettings = projectSettings
    self.shadow = shadow
    self.login = login
  }
}

/// What the host's perl answered. No value of a file is in it but the names and keys the checks compare.
public struct RemoteFacts: Codable, Equatable, Sendable {
  public struct Folder: Codable, Equatable, Sendable {
    public let directory: Bool
    public let real: String?
    /// Anything is at the path (a folder, a file, a link); nil from an older host script.
    public let exists: Bool?
  }

  /// One `sessions/<pid>.json` of a Claude config folder: the five keys ClaudeLiveSessions reads, the record's folder
  /// resolved, and the start time of its process when it runs.
  public struct ClaudeRecord: Codable, Equatable, Sendable {
    public let directory: Int
    public let pid: Int64
    public let sessionId: String
    public let procStart: String?
    public let pidDomain: String?
    public let cwd: String?
    public let cwdReal: String?
    public let started: String?
  }

  public struct ClaudeSessions: Codable, Equatable, Sendable {
    public let records: [ClaudeRecord]?
    public let error: String?
  }

  public struct ProjectSettings: Codable, Equatable, Sendable {
    public let path: String
    public let apiKeyHelper: Bool
    public let env: [String]
  }

  /// An account's login on the host: the layout's check, the login file's `dev:ino:size:mtime` (or `none`), and for
  /// Claude the digest of `oauthAccount.accountUuid`. Never a login's contents.
  public struct Login: Codable, Equatable, Sendable {
    public let loggedIn: Bool
    public let stamp: String
    public let identity: String?
  }

  public let cwd: Folder
  /// `open`, `free`, or `error:<reason>`.
  public let codexLock: String?
  public let claude: ClaudeSessions?
  public let projectSettings: [ProjectSettings]?
  public let shadow: ShadowFacts?
  public let login: Login?
}

/// What a prepare script did.
public enum RemotePrepared: Equatable, Sendable {
  case facts(RemoteFacts)
  case failed(String)
}

/// How a clone script ended (`RemoteHostScripts.clone`).
public enum RemoteCloned: Equatable, Sendable {
  case cloned
  /// Something was already at the path; nothing was cloned or removed.
  case exists
  /// Its stdin ended (cancelled, or the connection dropped): the clone was stopped and what it cloned removed.
  case cancelled
  /// git's last line, or why the clone could not start; what it cloned was removed.
  case failed(String)
}

/// What a start script did.
public struct RemoteStarted: Equatable, Sendable {
  /// A step before tmux refused, naming why; nothing was started.
  public let error: String?
  /// The tap was asked for and written (its variable stayed in the launch file).
  public let tap: Bool?
  /// tmux's exit status, and whether the session runs now (it may have been another launch's).
  public let status: Int32
  public let started: Bool
  public let duplicate: Bool
  /// tmux's first line.
  public let said: String?
  /// The Codex home's MCP block could not be written.
  public var mcpFailed = false
}

/// The scripts, for one host's runtime.
public struct RemoteHostScripts: Sendable {
  /// Where the host's Hivemind folder is, relative to its home (as here).
  public static let supportFolder = "Library/Application Support/Hivemind"
  /// The longest a probe, a kill, a prepare and a start may take.
  public static let stepTimeout: TimeInterval = 30
  /// A clone may take this long; Human can cancel it sooner.
  public static let cloneTimeout: TimeInterval = 60 * 60
  /// A clone's script stops it when its stdin has been silent this long (seconds): the broker writes a newline every
  /// `SSHProcessRunner.heartbeat`, so silence means the connection dropped without the host noticing yet.
  public static let cloneSilence = 45

  public let runtimeFolder: String
  public let tmux: RemoteTmuxLookup

  public init(runtimeFolder: String, tmux: RemoteTmuxLookup = .standard) {
    self.runtimeFolder = runtimeFolder
    self.tmux = tmux
  }

  private static func q(_ value: String) -> String { TerminalScript.shellQuoted(value) }

  /// Homebrew first, as the app's own PATH has it: the host user's non-interactive shell often has only the system's.
  private static let path = "PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; export PATH\n"

  /// The host's tmux.conf (installed with the runtime) under `home`.
  public func configPath(home: String) -> String { "\(home)/\(runtimeFolder)/tmux.conf" }

  /// The tmux of every later step: the host's executable and its runtime's config.
  public func tmuxCommand(_ probe: RemoteHostProbe) -> TmuxCommand? {
    probe.tmux.map { TmuxCommand(executable: $0, configPath: configPath(home: probe.home)) }
  }

  // MARK: probe

  public var probe: String {
    var script = Self.path + "tmux=\nfor candidate in \(tmux.candidates.map(Self.q).joined(separator: " ")); do\n"
      + "  if [ -x \"$candidate\" ]; then tmux=$candidate; break; fi\ndone\n"
    if tmux.searchPath { script += "if [ -z \"$tmux\" ]; then tmux=$(command -v tmux 2>/dev/null) || tmux=; fi\n" }
    let list = (["-u", "-L", TmuxCommand.socketName, "-f"].map(Self.q) + ["\"$HOME\"/\(Self.q(runtimeFolder + "/tmux.conf"))"]
      + ["list-sessions", "-F", TmuxCommand.listFormat].map(Self.q)).joined(separator: " ")
    script += """
      printf 'hivemind-home %s\\n' "$HOME"
      printf 'hivemind-tmux %s\\n' "$tmux"
      if [ -n "$tmux" ]; then
        list=$("$tmux" \(list) 2>&1)
        printf 'hivemind-list %s\\n' "$?"
        printf '%s\\n' "$list"
      fi
      """
    return script
  }

  /// What a probe printed on host `id`, or nil when it printed no home.
  public static func parseProbe(_ output: String, host id: String) -> RemoteHostProbe? {
    let lines = output.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
    func value(_ marker: String) -> String? {
      lines.last { $0.hasPrefix(marker + " ") }.map { String($0.dropFirst(marker.count + 1)) }
    }
    guard let home = value("hivemind-home"), home.hasPrefix("/") else { return nil }
    let tmux = value("hivemind-tmux").flatMap { $0.isEmpty ? nil : $0 }
    guard tmux != nil, let marker = lines.lastIndex(where: { $0.hasPrefix("hivemind-list ") }) else {
      return RemoteHostProbe(home: home, tmux: tmux, sessions: .success([]))
    }
    let listed = lines[(marker + 1)...].joined(separator: "\n")
    let sessions: Result<[BrokerSession], BrokerProtocolError>
    if lines[marker] == "hivemind-list 0" {
      sessions = .success(TmuxCommand.parseSessions(listed).map { $0.on(host: id) })
    } else if TmuxCommand.isNoServer(stderr: listed) {
      sessions = .success([])
    } else {
      let first = listed.split(whereSeparator: \.isNewline).first.map(String.init) ?? "tmux list-sessions failed"
      sessions = .failure(BrokerProtocolError(.tmuxFailed, String(first.prefix(200))))
    }
    return RemoteHostProbe(home: home, tmux: tmux, sessions: sessions)
  }

  // MARK: kill and attach

  public static func kill(_ name: SessionName, tmux: TmuxCommand) -> String { status(of: tmux.killSession(name), tmux: tmux) }

  /// One tmux call on the host (Needs you's Wake up steps, TmuxCommand.wakePane and the rest), with its status and
  /// what it printed, as `parseStatus` reads them.
  public static func tmux(_ arguments: [String], tmux: TmuxCommand) -> String { status(of: arguments, tmux: tmux) }

  /// Whether the session is there, before a terminal is attached to it.
  public static func hasSession(_ name: SessionName, tmux: TmuxCommand) -> String { status(of: tmux.hasSession(name), tmux: tmux) }

  /// What a terminal on the host runs: its tmux attach-session, as TmuxCommand.attachShellLine has it here.
  public static func attach(_ name: SessionName, tmux: TmuxCommand) -> String { tmux.attachShellLine(name) }

  /// Runs tmux with `arguments` and prints its status after a marker, then what it said.
  private static func status(of arguments: [String], tmux: TmuxCommand) -> String {
    let argv = ([tmux.executable] + arguments).map(q).joined(separator: " ")
    return "out=$(\(argv) 2>&1)\nprintf 'hivemind-status %s\\n' \"$?\"\nprintf '%s\\n' \"$out\"\n"
  }

  /// A kill's or a has-session's tmux status and what tmux said, as a TmuxResult; nil when the script printed no status.
  public static func parseStatus(_ output: String) -> TmuxResult? {
    let lines = output.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
    guard let marker = lines.lastIndex(where: { $0.hasPrefix("hivemind-status ") }),
          let status = Int32(lines[marker].dropFirst("hivemind-status ".count)) else { return nil }
    return TmuxResult(status: status, stdout: "", stderr: lines[(marker + 1)...].joined(separator: "\n"))
  }

  // MARK: prepare

  /// Prints the facts of the request on stdin. A missing project folder is never cloned here: that waits for Human
  /// (`clone`).
  public static func prepare(cwd: String) -> String {
    path + """
      echo hivemind-facts
      exec /usr/bin/perl -e \(q(factsProgram))

      """
  }

  /// stdin of a prepare: the request.
  public static func prepareInput(request: RemoteFactsRequest) -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return (try? encoder.encode(request)) ?? Data("{}".utf8)
  }

  public static func parsePrepare(_ output: String) -> RemotePrepared {
    let lines = output.split(whereSeparator: \.isNewline).map(String.init)
    guard let marker = lines.lastIndex(of: "hivemind-facts") else {
      return .failed(SSHTransport.reason(in: lines) ?? "the host printed no facts")
    }
    guard let json = lines[(marker + 1)...].last(where: { $0.hasPrefix("{") }),
          let facts = try? JSONDecoder().decode(RemoteFacts.self, from: Data(json.utf8)) else {
      return .failed(SSHTransport.reason(in: Array(lines[(marker + 1)...])) ?? "the host's facts could not be read")
    }
    return .facts(facts)
  }

  // MARK: clone

  /// Clones the missing project folder `cwd` from the origin on stdin's first line with `git` (`git clone --progress`,
  /// credentials the host's own, never a prompt), in a process group of its own. git's progress comes back as
  /// `hivemind-clone-progress` lines, at most two a second. The rest of stdin stays open while it runs: when it ends
  /// (the broker cancelled, or the connection dropped), when it is silent for `silence` seconds (the broker's
  /// heartbeat stopped arriving: a connection that dropped unnoticed; 0 never) or when the script is signalled, the
  /// host's perl stops the clone's group and removes what it cloned, and any parent folders it created. git clones into
  /// a staging folder of the script's own beside `cwd` (`.<name>.hivemind-clone-<pid>-<random>`), which one rename
  /// moves to `cwd` once the clone is complete: no launch starts in a half-cloned folder, and only that staging folder,
  /// while it is still the one the script made, is ever removed. Something already at `cwd`, or put there meanwhile,
  /// is left alone.
  public static func clone(cwd: String, git: String = "git", silence: Int = cloneSilence) -> String {
    path + "exec /usr/bin/perl -e \(q(cloneProgram)) \(q(cwd)) \(q(git)) \(max(0, silence))\n"
  }

  /// What `git count-objects -v` says this Mac's checkout holds, in bytes: its packs and loose objects, an estimate of
  /// what a clone downloads (shown before a clone on a host). Nil when the output has neither.
  public static func repositoryBytes(countObjects output: String) -> Int64? {
    var kibibytes: Int64?
    for line in output.split(whereSeparator: \.isNewline) {
      let parts = line.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
      guard parts.count == 2, parts[0] == "size" || parts[0] == "size-pack", let value = Int64(parts[1]), value >= 0 else { continue }
      kibibytes = (kibibytes ?? 0) + value
    }
    return kibibytes.map { $0 * 1024 }
  }

  /// A progress line's text, or nil for any other line. A URL's user info in it is left out.
  public static func cloneProgress(_ line: String) -> String? {
    guard line.hasPrefix("hivemind-clone-progress ") else { return nil }
    let text = redactingCredentials(line.dropFirst("hivemind-clone-progress ".count).trimmingCharacters(in: .whitespaces))
    return text.isEmpty ? nil : String(text.prefix(BrokerLimits.maxCloneProgressCharacters))
  }

  /// The origin a host clones from (docs/remote-hosts.md#launch): this Mac's origin URL without the credentials it may
  /// hold, so they never reach the host's process list or its clone's config; the host's own git credentials apply
  /// there. An http(s) or ftp(s) URL loses its user info; another URL with a scheme (ssh://, git://) keeps its user
  /// name but never a password; an scp-like `user@host:path` or a path is kept as it is. Nil when it is empty or holds a
  /// line break or NUL.
  public static func cloneOrigin(_ url: String) -> String? {
    let trimmed = url.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty, !trimmed.contains(where: { $0.isNewline || $0 == "\0" }) else { return nil }
    guard let separator = trimmed.range(of: "://") else { return trimmed }
    let scheme = String(trimmed[..<separator.lowerBound])
    guard let first = scheme.unicodeScalars.first, CharacterSet.letters.contains(first), scheme.allSatisfy({ character in
      character.isASCII && (character.isLetter || character.isNumber || "+.-".contains(character))
    }) else { return trimmed }
    let rest = trimmed[separator.upperBound...]
    let authorityEnd = rest.firstIndex(where: { "/?#".contains($0) }) ?? rest.endIndex
    let authority = rest[..<authorityEnd]
    guard let at = authority.lastIndex(of: "@") else { return trimmed }
    let user: String
    if ["http", "https", "ftp", "ftps"].contains(scheme.lowercased()) {
      user = ""
    } else {
      user = String(authority[..<at].split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
    }
    let hostAndPath = String(authority[authority.index(after: at)...]) + String(rest[authorityEnd...])
    return scheme + "://" + (user.isEmpty ? "" : user + "@") + hostAndPath
  }

  /// `text` with the user info of every URL in it left out: git names the origin in its progress and errors.
  public static func redactingCredentials(_ text: String) -> String {
    guard text.contains("@"), text.contains("://") else { return text }
    var out = ""
    var rest = Substring(text)
    while let separator = rest.range(of: "://") {
      out += rest[..<separator.upperBound]
      let after = rest[separator.upperBound...]
      let end = after.firstIndex(where: { $0.isWhitespace || "/?#'\"".contains($0) }) ?? after.endIndex
      if let at = after[..<end].lastIndex(of: "@") { rest = after[after.index(after: at)...] } else { rest = after }
    }
    return out + rest
  }

  /// How the clone ended, or nil when the script printed no end.
  public static func parseClone(_ output: String) -> RemoteCloned? {
    let lines = output.split(whereSeparator: \.isNewline).map(String.init)
    for line in lines.reversed() {
      switch line {
      case "hivemind-cloned": return .cloned
      case "hivemind-clone-exists": return .exists
      case "hivemind-clone-cancelled": return .cancelled
      default:
        guard line.hasPrefix("hivemind-clone-failed") else { continue }
        let reason = redactingCredentials(line.dropFirst("hivemind-clone-failed".count).trimmingCharacters(in: .whitespaces))
        return .failed(reason.isEmpty ? "git clone failed" : String(reason.prefix(200)))
      }
    }
    return nil
  }

  static let cloneProgram = #"""
    use strict; use warnings;
    use POSIX qw(setpgid WNOHANG);
    use IO::Select;
    use File::Path qw(remove_tree);
    use Time::HiRes qw(time sleep);
    $SIG{PIPE} = 'IGNORE';
    my $signalled = 0;
    $SIG{TERM} = $SIG{HUP} = $SIG{INT} = sub { $signalled = 1; };
    my ($cwd, $git, $silence) = @ARGV;
    sub say_line { my ($line) = @_; syswrite(STDOUT, "$line\n"); }
    my $origin = '';
    while (1) {
      my $read = sysread(STDIN, my $byte, 1);
      last unless $read;
      last if $byte eq "\n";
      $origin .= $byte;
      if (length($origin) > 8192) { say_line('hivemind-clone-failed the origin is too long'); exit 0; }
    }
    if ($origin eq '') { say_line('hivemind-clone-failed this Mac has no origin to clone from'); exit 0; }
    if (-e $cwd || -l $cwd) { say_line('hivemind-clone-exists'); exit 0; }
    my ($dir, $base) = $cwd =~ m{\A(.*)/([^/]+)\z} ? ($1, $2) : ('', 'clone');
    $dir = '/' if $dir eq '';
    my (@missing, @made);
    my $parent = $cwd;
    while ($parent =~ s{/[^/]*\z}{} && length $parent) { last if -e $parent || -l $parent; unshift(@missing, $parent); }
    # git clones into a staging folder of this script's own beside the project folder, which appears only once the
    # clone is complete: no launch can start in a half-cloned folder, and only the staging folder is ever removed, and
    # only while it is still the one this script made (same device and inode).
    my $stage = sprintf('%s/.%s.hivemind-clone-%d-%06x', $dir eq '/' ? '' : $dir, $base, $$, int(rand(0x1000000)));
    my @owned;
    sub ours { my @now = lstat($stage); return @owned && @now && $now[0] == $owned[0] && $now[1] == $owned[1]; }
    sub undo { remove_tree($stage) if ours(); rmdir($_) for reverse @made; }
    for my $folder (@missing) {
      unless (mkdir($folder, 0755)) { say_line("hivemind-clone-failed cannot create $folder: $!"); undo(); exit 0; }
      push(@made, $folder);
    }
    unless (mkdir($stage, 0700)) { say_line("hivemind-clone-failed cannot create a folder beside $cwd: $!"); undo(); exit 0; }
    @owned = (lstat($stage))[0, 1];
    pipe(my $reader, my $writer) or do { say_line("hivemind-clone-failed $!"); undo(); exit 0; };
    my $pid = fork();
    unless (defined $pid) { say_line("hivemind-clone-failed cannot start git: $!"); undo(); exit 0; }
    if ($pid == 0) {
      close($reader);
      setpgid(0, 0);
      $SIG{TERM} = $SIG{HUP} = $SIG{INT} = 'DEFAULT';
      open(STDIN, '<', '/dev/null');
      open(STDOUT, '>&', $writer);
      open(STDERR, '>&', $writer);
      $ENV{GIT_TERMINAL_PROMPT} = '0';
      exec { $git } $git, 'clone', '--progress', '--', $origin, $stage or POSIX::_exit(127);
    }
    close($writer);
    setpgid($pid, $pid);
    my $select = IO::Select->new($reader, \*STDIN);
    my $stdin = fileno(STDIN);
    my ($buffer, $last, $pending, $shown, $cancelled, $deadline, $killed) = ('', '', undef, 0, 0, 0, 0);
    my $heard = time();
    sub stop { return if $cancelled; $cancelled = 1; $deadline = time() + 5; kill('-TERM', $pid); }
    LOOP: while (1) {
      my @ready = $select->can_read(0.25);
      stop() if $signalled;
      stop() if $silence > 0 && time() - $heard > $silence;
      if ($cancelled && time() > $deadline) {
        last LOOP if $killed;
        kill('-KILL', $pid);
        ($killed, $deadline) = (1, time() + 2);
      }
      if (!$cancelled && defined $pending && time() - $shown >= 0.5) {
        say_line("hivemind-clone-progress $pending");
        ($pending, $shown) = (undef, time());
      }
      for my $handle (@ready) {
        if (fileno($handle) == $stdin) {
          my $read = sysread(STDIN, my $ignored, 4096);
          if ($read) { $heard = time(); next; }
          $select->remove(\*STDIN);
          stop();
          next;
        }
        my $read = sysread($reader, my $chunk, 65536);
        last LOOP unless $read;
        $buffer .= $chunk;
        while ($buffer =~ s/\A([^\r\n]*)[\r\n]//) {
          my $line = $1;
          $line =~ s/\s+\z//;
          # git names the folder it clones into: the project folder, as Human knows it.
          $line =~ s/\Q$stage\E/$cwd/g;
          next unless length $line;
          ($last, $pending) = ($line, $line);
          if ($line =~ /done\.?\z/ || time() - $shown >= 0.5) {
            say_line("hivemind-clone-progress $line") unless $cancelled;
            ($pending, $shown) = (undef, time());
          }
        }
      }
    }
    my $status;
    for (1 .. 50) {
      if (waitpid($pid, WNOHANG) > 0) { $status = $?; last; }
      last unless $cancelled;
      sleep(0.1);
    }
    unless (defined $status) { kill('-KILL', $pid) if $cancelled; waitpid($pid, 0); $status = $?; }
    kill('-KILL', $pid) if $cancelled;
    $cancelled = 1 if $signalled;
    my $ok = !$cancelled && $status == 0;
    my $failure;
    # Published with one rename, never over anything: a folder that appeared at the path meanwhile is left alone (a
    # rename never replaces one that holds anything), and the clone is removed instead.
    if ($ok && (-e $cwd || -l $cwd)) { ($ok, $failure) = (0, "something was put at $cwd while cloning; it was left alone"); }
    elsif ($ok && !ours()) { ($ok, $failure) = (0, 'the clone was moved away while it ran'); }
    elsif ($ok && !rename($stage, $cwd)) { ($ok, $failure) = (0, "cannot move the clone to $cwd: $!"); }
    undo() unless $ok;
    if ($cancelled) { say_line('hivemind-clone-cancelled'); }
    elsif ($ok) { say_line('hivemind-cloned'); }
    elsif (defined $failure) { say_line("hivemind-clone-failed $failure"); }
    else { say_line('hivemind-clone-failed ' . (length $last ? $last : 'git clone exited with status ' . ($status >> 8))); }
    """#

  /// The host's perl reads the facts of a request on stdin and prints them as one JSON line. It follows the checks of
  /// CodexThreadLock, ClaudeLiveSessions, TerminalBroker.projectOverride and LocalShadowFiles, and reads of each file
  /// only what they compare: names, kinds, link targets, `cleanupPeriodDays`, the credential store line, whether a
  /// login is there, the five keys of a session record. macOS ships perl and its JSON::PP.
  static let factsProgram = #"""
    use strict; use warnings;
    use Fcntl qw(:flock :mode O_RDWR O_CREAT);
    use Cwd qw(realpath);
    use JSON::PP;
    use Digest::SHA qw(sha256_hex);
    my $json = JSON::PP->new->canonical;
    my $text = do { local $/; <STDIN> };
    my $request = $json->decode(defined $text && length $text ? $text : '{}');
    my %out;
    sub kind {
      my ($path) = @_;
      my @info = lstat($path);
      unless (@info) { return ($!{ENOENT} || $!{ENOTDIR}) ? 'none' : "error:$!"; }
      my $mode = $info[2];
      return S_ISDIR($mode) ? 'dir' : S_ISREG($mode) ? 'file' : S_ISLNK($mode) ? 'link' : 'other';
    }
    sub entry {
      my ($path) = @_;
      my %entry = (kind => kind($path));
      $entry{link} = readlink($path) if $entry{kind} eq 'link';
      my $real = realpath($path);
      $entry{real} = $real if defined $real;
      if ($entry{kind} eq 'dir') {
        my %entries;
        if (opendir(my $dh, $path)) {
          for my $name (readdir($dh)) {
            next if $name eq '.' || $name eq '..';
            my %child = (kind => kind("$path/$name"));
            $child{link} = readlink("$path/$name") if $child{kind} eq 'link';
            $entries{$name} = \%child;
          }
          closedir($dh);
          $entry{entries} = \%entries;
        } else { $entry{kind} = "error:$!"; }
      }
      return \%entry;
    }
    sub read_json {
      my ($path) = @_;
      return undef unless -e $path;
      open(my $fh, '<', $path) or return 0;
      my $data = do { local $/; <$fh> };
      close($fh);
      my $value = eval { JSON::PP->new->decode(defined $data ? $data : '') };
      return ref($value) eq 'HASH' ? $value : 0;
    }
    sub cleanup {
      my ($path) = @_;
      my $settings = read_json($path);
      return 'default' unless defined $settings;
      return 'invalid' unless ref $settings;
      my $days = $settings->{cleanupPeriodDays};
      return 'default' unless defined $days;
      return ref($days) && !JSON::PP::is_bool($days) ? $json->encode($days) : "$days";
    }
    sub codex_lock {
      my ($dir, $id) = @_;
      my $coordination = "$dir/.coordination.lock";
      my ($cf, $tf);
      unless (sysopen($cf, $coordination, O_RDWR | O_CREAT, 0600)) { return $!{ENOENT} ? 'free' : "error:Cannot check `$coordination`: $!"; }
      flock($cf, LOCK_EX) or return "error:Cannot check `$coordination`: $!";
      my $thread = "$dir/$id.lock";
      unless (sysopen($tf, $thread, O_RDWR)) { return $!{ENOENT} ? 'free' : "error:Cannot check `$thread`: $!"; }
      if (flock($tf, LOCK_EX | LOCK_NB)) { flock($tf, LOCK_UN); return 'free'; }
      return $!{EWOULDBLOCK} ? 'open' : "error:Cannot check `$thread`: $!";
    }
    my $cwd = $request->{cwd};
    $out{cwd} = { directory => (-d $cwd ? JSON::PP::true : JSON::PP::false), exists => ((-e $cwd || -l $cwd) ? JSON::PP::true : JSON::PP::false) };
    my $real = realpath($cwd);
    $out{cwd}{real} = $real if defined $real;
    if (my $lock = $request->{codexLock}) { $out{codexLock} = codex_lock($lock->{directory}, $lock->{thread}); }
    if (my $claude = $request->{claude}) {
      my (@records, $error);
      my $dirs = $claude->{directories};
      DIR: for my $index (0 .. $#$dirs) {
        my $folder = "$dirs->[$index]/sessions";
        my $dh;
        unless (opendir($dh, $folder)) { next DIR if $!{ENOENT}; $error = "Cannot check `$folder`: $!"; last DIR; }
        for my $name (readdir($dh)) {
          next unless $name =~ /\A[0-9]+\.json\z/;
          open(my $fh, '<', "$folder/$name") or next;
          my $data = '';
          read($fh, $data, 65536);
          close($fh);
          my $record = eval { JSON::PP->new->decode($data) };
          next unless ref($record) eq 'HASH';
          my ($pid, $session) = ($record->{pid}, $record->{sessionId});
          next unless defined $pid && !ref($pid) && $pid =~ /\A-?[0-9]{1,10}\z/ && defined $session && !ref($session);
          my %item = (directory => $index + 0, pid => $pid + 0, sessionId => "$session");
          for my $key (qw(procStart pidDomain cwd)) { $item{$key} = "$record->{$key}" if defined $record->{$key} && !ref($record->{$key}); }
          if (defined $item{cwd}) { my $resolved = realpath($item{cwd}); $item{cwdReal} = $resolved if defined $resolved; }
          if ($pid > 1 && kill(0, $pid)) {
            my $started = `TZ=UTC LC_ALL=C /bin/ps -o lstart= -p $pid 2>/dev/null`;
            $started =~ s/\A\s+|\s+\z//g;
            $item{started} = $started if length $started;
          }
          push(@records, \%item);
        }
        closedir($dh);
      }
      $out{claude} = defined $error ? { error => $error } : { records => \@records };
    }
    if (my $files = $request->{projectSettings}) {
      my @found;
      for my $path (@$files) {
        my $settings = read_json($path);
        next unless ref $settings;
        push(@found, { path => $path, apiKeyHelper => (defined $settings->{apiKeyHelper} ? JSON::PP::true : JSON::PP::false),
                       env => (ref($settings->{env}) eq 'HASH' ? [sort keys %{$settings->{env}}] : []) });
      }
      $out{projectSettings} = \@found;
    }
    if (my $shadow = $request->{shadow}) {
      my ($home, $own) = ($shadow->{home}, $shadow->{shadow});
      my %facts = (paths => { $home => entry($home), $own => entry($own) },
                   cleanup => { "$home/settings.json" => cleanup("$home/settings.json"), "$own/settings.json" => cleanup("$own/settings.json") },
                   loggedIn => JSON::PP::false);
      if ($shadow->{driver} eq 'codex') {
        if (open(my $fh, '<', "$home/config.toml")) {
          while (my $line = <$fh>) {
            last if $line =~ /\A\s*\[/;
            if ($line =~ /\A\s*cli_auth_credentials_store\s*=\s*["']?(keyring|auto|ephemeral)["']?/) { $facts{credentialStore} = $1; last; }
          }
          close($fh);
        }
        $facts{loggedIn} = kind("$own/auth.json") eq 'file' ? JSON::PP::true : JSON::PP::false;
      } else {
        my $login = kind("$own/.credentials.json") eq 'file';
        if (!$login && kind("$own/.claude.json") eq 'file') { my $config = read_json("$own/.claude.json"); $login = ref($config) && exists $config->{oauthAccount}; }
        $facts{loggedIn} = $login ? JSON::PP::true : JSON::PP::false;
      }
      $out{shadow} = \%facts;
    }
    if (my $login = $request->{login}) {
      my ($dir, $config) = ($login->{directory}, $login->{configFile});
      my $file = $login->{driver} eq 'codex' ? "$dir/auth.json" : $config;
      my @info = stat($file);
      my %facts = (stamp => (@info ? "$info[0]:$info[1]:$info[7]:$info[9]" : 'none'), loggedIn => JSON::PP::false);
      if ($login->{driver} eq 'codex') {
        $facts{loggedIn} = kind($file) eq 'file' ? JSON::PP::true : JSON::PP::false;
      } else {
        my $data = kind($config) eq 'file' ? read_json($config) : undef;
        my $signed = kind("$dir/.credentials.json") eq 'file' || (ref($data) && exists $data->{oauthAccount});
        $facts{loggedIn} = $signed ? JSON::PP::true : JSON::PP::false;
        my $uuid = ref($data) && ref($data->{oauthAccount}) eq 'HASH' ? $data->{oauthAccount}{accountUuid} : undef;
        if (defined $uuid && !ref($uuid) && length $uuid) { my $text = "$uuid"; utf8::encode($text); $facts{identity} = sha256_hex($text); }
      }
      $out{login} = \%facts;
    }
    print $json->encode(\%out), "\n";
    """#

  // MARK: start

  /// A file the start script writes, 0600 through a temporary file and a rename, in 0700 folders: the tap's.
  public struct PrivateFile: Equatable, Sendable {
    public let path: String
    public let contents: String

    public init(path: String, contents: String) {
      self.path = path
      self.contents = contents
    }
  }

  /// Applies `actions`, writes `tapFiles` (a failure only drops the tap's variable from the launch file), writes the
  /// launch file at `file` from stdin, then runs `arguments` with `tmux`. A launch file nobody will read (tmux failed,
  /// or the name was another launch's) is deleted at once; leftovers older than 10 minutes go before each launch.
  public static func start(actions: [SnapshotShadowFiles.Action], tapFiles: [PrivateFile], file: LaunchEnvironmentFile?,
                           tmux: TmuxCommand, arguments: [String], name: SessionName, codexConfig: (path: String, block: String)? = nil) -> String {
    var script = path + "fail() { printf 'hivemind-error %s\\n' \"$1\"; exit 0; }\n" + RemoteAccountScripts.applying(actions, again: "launch again")
    // A Codex account's home gets this runtime's MCP block back when it differs (docs/remote-hosts.md#accounts); a
    // failure leaves the session to start with what the file has.
    if let codexConfig { script += RemoteAccountScripts.ensureCodexBlock(config: codexConfig.path, block: codexConfig.block) }
    var tap = "1"
    if !tapFiles.isEmpty {
      script += "tap=1\n"
      for written in tapFiles {
        let folder = (written.path as NSString).deletingLastPathComponent
        script += "if [ \"$tap\" = 1 ]; then\n"
          + "  if mkdir -p -m 700 -- \(q(folder)) && [ -d \(q(folder)) ] && [ ! -L \(q(folder)) ] && chmod 700 \(q(folder))"
          + " && temporary=$(mktemp \(q(folder + "/.hivemind.XXXXXX"))); then\n"
          + "    printf '%s' \(q(written.contents)) > \"$temporary\" && mv -f -- \"$temporary\" \(q(written.path)) || { rm -f -- \"$temporary\"; tap=0; }\n"
          + "  else tap=0; fi\nfi\n"
      }
      script += "printf 'hivemind-tap %s\\n' \"$tap\"\n"
      tap = "\"$tap\""
    }
    if let file {
      let folder = (file.path as NSString).deletingLastPathComponent
      script += "dir=\(q(folder))\n"
        + "[ -d \"$dir\" ] || mkdir -m 700 -- \"$dir\" 2>/dev/null\n"
        + "if [ -d \"$dir\" ] && [ ! -L \"$dir\" ] && [ -O \"$dir\" ] && chmod 700 \"$dir\"; then :; else fail \(q("`\(folder)` is not a private folder of this user's")); fi\n"
        + "find \"$dir\" -type f -mmin +\(Int(LaunchSecretStore.maxAge / 60)) -exec rm -f {} + 2>/dev/null\n"
        + "/usr/bin/perl -e \(q(writerProgram)) \(q(file.path)) \(tap) || fail \(q("Cannot write \(file.path)"))\n"
    }
    let run = ([tmux.executable] + arguments).map(q).joined(separator: " ")
    let check = ([tmux.executable] + tmux.hasSession(name)).map(q).joined(separator: " ")
    script += """
      out=$(\(run) 2>&1)
      status=$?
      started=1
      if [ "$status" -ne 0 ]; then \(check) >/dev/null 2>&1 || started=0; fi
      case $out in *"duplicate session"*) duplicate=1 ;; *) duplicate=0 ;; esac

      """
    if let file { script += "if [ \"$started\" = 0 ] || [ \"$duplicate\" = 1 ]; then rm -f -- \(q(file.path)); fi\n" }
    script += """
      printf 'hivemind-started %s %s %s\\n' "$status" "$started" "$duplicate"
      printf '%s\\n' "$out" | sed -n '1s/^/hivemind-tmux-said /p'

      """
    return script
  }

  /// Writes stdin to the launch file as LaunchSecretStore does here: O_CREAT | O_EXCL | O_NOFOLLOW at 0600, nothing
  /// left behind on failure. Its second argument 0 drops the tap's variable, whose settings file could not be written.
  static let writerProgram = #"""
    use strict;
    use Fcntl qw(O_WRONLY O_CREAT O_EXCL O_NOFOLLOW);
    my ($path, $tap) = @ARGV;
    my $data = do { local $/; <STDIN> };
    $data = '' unless defined $data;
    $data = join('', grep { !/\AHIVEMIND_CLAUDE_SETTINGS=/ } split(/^/, $data)) unless $tap;
    sysopen(my $fh, $path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or exit 1;
    chmod(0600, $path);
    my $ok = print {$fh} $data;
    $ok = close($fh) && $ok;
    unless ($ok) { unlink($path); exit 1; }
    """#

  public static func parseStart(_ output: String) -> RemoteStarted? {
    let lines = output.split(whereSeparator: \.isNewline).map(String.init)
    if let error = lines.last(where: { $0.hasPrefix("hivemind-error ") }) {
      return RemoteStarted(error: String(error.dropFirst("hivemind-error ".count)), tap: nil, status: 1, started: false,
                           duplicate: false, said: nil)
    }
    guard let line = lines.last(where: { $0.hasPrefix("hivemind-started ") }) else { return nil }
    let fields = line.split(separator: " ").dropFirst().map(String.init)
    guard fields.count == 3, let status = Int32(fields[0]) else { return nil }
    let tap = lines.last { $0.hasPrefix("hivemind-tap ") }.map { $0 == "hivemind-tap 1" }
    let said = lines.last { $0.hasPrefix("hivemind-tmux-said ") }.map { String($0.dropFirst("hivemind-tmux-said ".count).prefix(200)) }
    return RemoteStarted(error: nil, tap: tap, status: status, started: fields[1] == "1", duplicate: fields[2] == "1", said: said,
                         mcpFailed: lines.contains("hivemind-mcp-failed"))
  }
}
