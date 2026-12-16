import Darwin
import Foundation
import Testing
@testable import HivemindKit

// What tmux sends its client as OSC 52 under Hivemind's config (docs/terminal-broker.md#copying), against the real
// tmux. The in-app terminal puts on the clipboard whatever reaches its tmux client as OSC 52, so a copy the user makes
// with the mouse must reach the client, and an OSC 52 that a program in a pane prints must not. A tmux server of the
// test's own (-S, a socket in a temporary folder; never -L hivemind) runs TmuxCommand.configText, with one client
// attached in a PTY as the broker attaches it (TERM TmuxCommand.clientTerm). Skipped where tmux is not installed.

private let tmuxPath = TmuxLocator().locate()

/// ESC ] 52 ;
private let osc52 = Data([0x1b, 0x5d, 0x35, 0x32, 0x3b])

@Suite(.enabled(if: tmuxPath != nil, "tmux is not installed"))
struct TmuxClipboardTests {
  @Test(.timeLimit(.minutes(1)))
  func onlyACopyTmuxMakesReachesTheClientAsOSC52() throws {
    let tmux = try TmuxProbe(executable: tmuxPath!)
    defer { tmux.stop() }
    #expect(try tmux.run("show-options", "-s", "set-clipboard") == "set-clipboard external\n")

    // A program in the pane sets the clipboard (and clears the screen, so "done-42" lands on the first row).
    try tmux.type(#"printf '\033[H\033[2J\033]52;c;%s\a' ZnJvbS10aGUtcGFuZQ==; echo done-$((40+2))"#)
    #expect(tmux.waitFor { $0.range(of: Data("done-42".utf8)) != nil }, "the pane ran it")
    #expect(tmux.output.range(of: osc52) == nil, "a pane's OSC 52 never reaches the client")
    #expect(try tmux.run("list-buffers") == "", "nor becomes a tmux buffer")

    // The user drags over "done-42" and lets go, as xterm.js reports it (SGR mouse, 1-based cells).
    for report in ["\u{1b}[<0;1;1M", "\u{1b}[<32;4;1M", "\u{1b}[<32;8;1M", "\u{1b}[<0;8;1m"] {
      tmux.press(report)
      usleep(50_000)
    }
    #expect(tmux.waitFor { TmuxProbe.clipboardSets(in: $0).isEmpty == false }, "tmux sent its copy")
    #expect(TmuxProbe.clipboardSets(in: tmux.output) == ["done-42"])
  }
}

/// A tmux server in a temporary folder with one client attached in a PTY, and what that client printed.
private final class TmuxProbe {
  let executable: String
  let folder: URL
  private(set) var output = Data()
  private var master: Int32 = -1
  private var client: Process?

  init(executable: String) throws {
    self.executable = executable
    // Short: a Unix socket path has at most 103 bytes.
    folder = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("hm-clip-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data(TmuxCommand.configText.utf8).write(to: folder.appendingPathComponent("tmux.conf"))
    do {
      try run("new-session", "-d", "-s", "hm-clip", "-x", "80", "-y", "24", "/bin/sh")
      try attach()
      // tmux turns on SGR mouse reports in its client for `mouse on`, as it does in xterm.js.
      guard waitFor({ $0.range(of: Data("\u{1b}[?1006h".utf8)) != nil }) else {
        throw ProbeError(message: "the client did not attach with mouse reports on")
      }
    } catch {
      stop()
      throw error
    }
  }

  private var environment: [String: String] {
    ["PATH": "/usr/bin:/bin", "HOME": folder.path, "LANG": "en_US.UTF-8", "TERM": TmuxCommand.clientTerm, "PS1": "$ "]
  }

  private func arguments(_ command: [String]) -> [String] {
    ["-u", "-S", folder.appendingPathComponent("s").path, "-f", folder.appendingPathComponent("tmux.conf").path] + command
  }

  /// One tmux command; its stdout, or a thrown error naming its stderr.
  @discardableResult
  func run(_ command: String...) throws -> String {
    let process = Process()
    let out = Pipe()
    let err = Pipe()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments(command)
    process.environment = environment
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = out
    process.standardError = err
    try process.run()
    let stdout = out.fileHandleForReading.readDataToEndOfFile()
    let stderr = err.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      throw ProbeError(message: "tmux \(command.joined(separator: " ")): \(String(decoding: stderr, as: UTF8.self))")
    }
    return String(decoding: stdout, as: UTF8.self)
  }

  /// Types a line into the pane's shell and runs it.
  func type(_ line: String) throws {
    try run("send-keys", "-t", "hm-clip", "-l", line)
    try run("send-keys", "-t", "hm-clip", "Enter")
  }

  /// What the terminal sends the client: keys, or here mouse reports.
  func press(_ input: String) {
    let bytes = Array(input.utf8)
    _ = bytes.withUnsafeBufferPointer { write(master, $0.baseAddress, $0.count) }
  }

  /// Reads the client's output until `done` holds of all of it, for at most `timeout` seconds.
  func waitFor(timeout: TimeInterval = 10, _ done: (Data) -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    var buffer = [UInt8](repeating: 0, count: 65536)
    while true {
      while true {
        let count = read(master, &buffer, buffer.count)
        guard count > 0 else { break }
        output.append(contentsOf: buffer[0..<count])
      }
      if done(output) { return true }
      if Date() >= deadline { return false }
      var poller = pollfd(fd: master, events: Int16(POLLIN), revents: 0)
      _ = poll(&poller, 1, 50)
    }
  }

  /// The text of every OSC 52 set in `data` (ESC ] 52 ; Pc ; base64 BEL).
  static func clipboardSets(in data: Data) -> [String] {
    var texts: [String] = []
    var rest = data[...]
    while let start = rest.range(of: osc52) {
      guard let end = rest[start.upperBound...].firstIndex(of: 0x07) else { break }
      let fields = String(decoding: rest[start.upperBound..<end], as: UTF8.self).split(separator: ";", maxSplits: 1,
                                                                                         omittingEmptySubsequences: false)
      if fields.count == 2, let decoded = Data(base64Encoded: String(fields[1])) {
        texts.append(String(decoding: decoded, as: UTF8.self))
      }
      rest = rest[(end + 1)...]
    }
    return texts
  }

  private func attach() throws {
    var size = winsize(ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0)
    var slave: Int32 = -1
    guard openpty(&master, &slave, nil, nil, &size) == 0 else { throw ProbeError(message: "openpty failed") }
    _ = fcntl(master, F_SETFL, fcntl(master, F_GETFL) | O_NONBLOCK)
    let terminal = FileHandle(fileDescriptor: slave, closeOnDealloc: true)
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments(["attach-session", "-t", "=hm-clip"])
    process.environment = environment
    process.standardInput = terminal
    process.standardOutput = terminal
    process.standardError = terminal
    try process.run()
    client = process
    try terminal.close()
  }

  func stop() {
    _ = try? run("kill-server")
    if let client {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    if master >= 0 { close(master) }
    try? FileManager.default.removeItem(at: folder)
  }
}

private struct ProbeError: Error, CustomStringConvertible {
  let message: String
  var description: String { message }
}
