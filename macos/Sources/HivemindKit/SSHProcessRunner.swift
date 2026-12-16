import Foundation

/// SSHRunning with Foundation.Process, off the main thread: argv only, no local shell. With an input command, that one
/// runs too and a pipe joins its stdout to the command's stdin (`tar … | ssh …`). A run that has not ended after its
/// timeout is terminated, the input with it.
public struct SSHProcessRunner: SSHRunning {
  /// A check prints two lines and an install nothing; anything past this is cut.
  nonisolated static let maxOutputBytes = 1 << 20

  public init() {}

  public func run(_ spec: LaunchSpec, input: LaunchSpec?, timeout: TimeInterval) async -> SSHResult {
    await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .utility).async {
        continuation.resume(returning: Self.runBlocking(spec, input: input, stdin: nil, timeout: timeout))
      }
    }
  }

  public func run(_ spec: LaunchSpec, stdin: Data, timeout: TimeInterval) async -> SSHResult {
    await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .utility).async {
        continuation.resume(returning: Self.runBlocking(spec, input: nil, stdin: stdin, timeout: timeout))
      }
    }
  }

  /// After a cancel closes a stream's input, how long the command may take to end by itself (the host stopping a clone
  /// and removing what it cloned) before it is terminated.
  public nonisolated static let cancelGrace: TimeInterval = 15
  /// While a stream runs, a newline goes to its input this often: a script on a host that hears nothing for a while
  /// knows the connection dropped (RemoteHostScripts.cloneSilence).
  public nonisolated static let heartbeat: TimeInterval = 10

  public func stream(_ spec: LaunchSpec, stdin: Data, timeout: TimeInterval, line: @escaping @MainActor (String) -> Void) async -> SSHResult {
    let control = StreamControl()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        DispatchQueue.global(qos: .utility).async {
          continuation.resume(returning: Self.streamBlocking(spec, stdin: stdin, timeout: timeout, control: control, line: line))
        }
      }
    } onCancel: {
      control.cancel(grace: Self.cancelGrace)
    }
  }

  /// A stream's process and the write end of its input, shared with a cancel that may come from any thread, before the
  /// process starts or after it ended.
  private final class StreamControl: @unchecked Sendable {
    private let lock = NSLock()
    private var process: Process?
    private var input: FileHandle?
    private var cancelled = false

    /// Hands the running process and its input over; false (and both ended) when a cancel came first.
    func started(_ process: Process, input: FileHandle) -> Bool {
      let go = lock.withLock { () -> Bool in
        guard !cancelled else { return false }
        self.process = process
        self.input = input
        return true
      }
      if !go {
        try? input.close()
        process.terminate()
      }
      return go
    }

    /// The heartbeat: a newline on the input while it is open.
    func beat() {
      lock.withLock {
        guard let input else { return }
        try? input.write(contentsOf: Data([0x0A]))
      }
    }

    /// The process ended: its input closes, and a cancel has nothing left to do.
    func ended() {
      let input = lock.withLock { () -> FileHandle? in
        defer { self.input = nil; self.process = nil }
        return self.input
      }
      try? input?.close()
    }

    func cancel(grace: TimeInterval) {
      let (process, input) = lock.withLock { () -> (Process?, FileHandle?) in
        cancelled = true
        defer { self.input = nil }
        return (self.process, self.input)
      }
      try? input?.close()
      guard let process else { return }
      DispatchQueue.global().asyncAfter(deadline: .now() + grace) { if process.isRunning { process.terminate() } }
    }
  }

  nonisolated private static func streamBlocking(_ spec: LaunchSpec, stdin: Data, timeout: TimeInterval, control: StreamControl,
                                                 line: @escaping @MainActor (String) -> Void) -> SSHResult {
    let command = process(spec)
    let out = Pipe(), err = Pipe(), input = Pipe()
    command.standardOutput = out
    command.standardError = err
    command.standardInput = input
    do {
      try command.run()
    } catch {
      return SSHResult(status: SSHResult.launchFailed, stderr: "cannot run \(spec.executable.path): \(error.localizedDescription)")
    }
    let writer = input.fileHandleForWriting
    _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
    // The bytes go first (a line, well under a pipe's buffer); the input stays open after them until the command ends
    // or a cancel closes it.
    try? writer.write(contentsOf: stdin)
    guard control.started(command, input: writer) else {
      command.waitUntilExit()
      return SSHResult(status: SSHResult.launchFailed, stderr: "Cancelled")
    }

    let heartbeat = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
    heartbeat.schedule(deadline: .now() + Self.heartbeat, repeating: Self.heartbeat)
    heartbeat.setEventHandler { control.beat() }
    heartbeat.resume()
    defer { heartbeat.cancel() }

    let collected = Collected()
    let group = DispatchGroup()
    group.enter()
    DispatchQueue.global(qos: .utility).async {
      var data = Data()
      var partial = Data()
      let handle = out.fileHandleForReading
      while true {
        let chunk = handle.availableData
        if chunk.isEmpty { break }
        if data.count < maxOutputBytes { data.append(chunk.prefix(maxOutputBytes - data.count)) }
        partial.append(chunk)
        while let end = partial.firstIndex(of: UInt8(ascii: "\n")) {
          let text = String(decoding: partial[partial.startIndex..<end], as: UTF8.self)
          partial.removeSubrange(partial.startIndex...end)
          DispatchQueue.main.async { MainActor.assumeIsolated { line(text) } }
        }
        // A line longer than the output cap is not a line anyone reads.
        if partial.count > maxOutputBytes { partial.removeAll() }
      }
      if !partial.isEmpty {
        let text = String(decoding: partial, as: UTF8.self)
        DispatchQueue.main.async { MainActor.assumeIsolated { line(text) } }
      }
      collected.set(data, isError: false)
      group.leave()
    }
    group.enter()
    DispatchQueue.global(qos: .utility).async {
      var data = Data()
      let handle = err.fileHandleForReading
      while true {
        let chunk = handle.availableData
        if chunk.isEmpty { break }
        if data.count < maxOutputBytes { data.append(chunk.prefix(maxOutputBytes - data.count)) }
      }
      collected.set(data, isError: true)
      group.leave()
    }
    let expired = Expired()
    let deadline = DispatchWorkItem {
      expired.set()
      if command.isRunning { command.terminate() }
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline)
    command.waitUntilExit()
    deadline.cancel()
    control.ended()
    if group.wait(timeout: .now() + 2) == .timedOut {
      try? out.fileHandleForReading.close()
      try? err.fileHandleForReading.close()
    }
    let (stdout, stderr) = collected.values
    var result = SSHResult(
      status: command.terminationReason == .uncaughtSignal ? 128 + command.terminationStatus : command.terminationStatus,
      stdout: String(decoding: stdout, as: UTF8.self), stderr: String(decoding: stderr, as: UTF8.self))
    if expired.value {
      result.status = SSHResult.launchFailed
      result.stderr += "\nTimed out after \(Int(timeout)) s"
    }
    return result
  }

  nonisolated private static func process(_ spec: LaunchSpec) -> Process {
    let process = Process()
    process.executableURL = spec.executable
    process.arguments = spec.arguments
    process.environment = spec.environment
    process.currentDirectoryURL = spec.workingDirectory ?? FileManager.default.homeDirectoryForCurrentUser
    return process
  }

  nonisolated private static func runBlocking(_ spec: LaunchSpec, input: LaunchSpec?, stdin: Data?, timeout: TimeInterval) -> SSHResult {
    let command = process(spec)
    let out = Pipe(), err = Pipe()
    command.standardOutput = out
    command.standardError = err
    var feeder: Process?
    let stream = Pipe()
    if let input {
      let source = process(input)
      source.standardOutput = stream
      source.standardError = FileHandle.nullDevice
      command.standardInput = stream
      feeder = source
    } else if stdin != nil {
      command.standardInput = stream
    } else {
      command.standardInput = FileHandle.nullDevice
    }
    do {
      try command.run()
    } catch {
      return SSHResult(status: SSHResult.launchFailed, stderr: "cannot run \(spec.executable.path): \(error.localizedDescription)")
    }
    // The bytes go from a queue of their own, so a command that does not read them all cannot block this one; the
    // write end closes after them (or once the command is gone), which is the command's end of input.
    if let stdin {
      let writer = stream.fileHandleForWriting
      // An ssh that exits before reading everything gets EPIPE here, not the app a SIGPIPE.
      _ = fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1)
      DispatchQueue.global(qos: .utility).async {
        try? writer.write(contentsOf: stdin)
        try? writer.close()
      }
    }
    // The command first: an input started with no reader could block on a full pipe forever.
    if let feeder {
      do { try feeder.run() } catch {
        try? stream.fileHandleForWriting.close()
        command.terminate()
        command.waitUntilExit()
        return SSHResult(status: SSHResult.launchFailed, stderr: "cannot run \(feeder.executableURL?.path ?? "the input"): \(error.localizedDescription)")
      }
    }

    let collected = Collected()
    let group = DispatchGroup()
    for (pipe, isError) in [(out, false), (err, true)] {
      group.enter()
      DispatchQueue.global(qos: .utility).async {
        var data = Data()
        let handle = pipe.fileHandleForReading
        while true {
          let chunk = handle.availableData
          if chunk.isEmpty { break }
          if data.count < maxOutputBytes { data.append(chunk.prefix(maxOutputBytes - data.count)) }
        }
        collected.set(data, isError: isError)
        group.leave()
      }
    }
    let expired = Expired()
    let deadline = DispatchWorkItem {
      expired.set()
      if command.isRunning { command.terminate() }
      if let feeder, feeder.isRunning { feeder.terminate() }
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: deadline)
    command.waitUntilExit()
    feeder?.waitUntilExit()
    deadline.cancel()
    // A process the command left behind may hold its pipes open; its output is not waited for.
    if group.wait(timeout: .now() + 2) == .timedOut {
      try? out.fileHandleForReading.close()
      try? err.fileHandleForReading.close()
    }
    let (stdout, stderr) = collected.values
    var result = SSHResult(
      status: command.terminationReason == .uncaughtSignal ? 128 + command.terminationStatus : command.terminationStatus,
      stdout: String(decoding: stdout, as: UTF8.self), stderr: String(decoding: stderr, as: UTF8.self))
    if expired.value {
      result.status = SSHResult.launchFailed
      result.stderr += "\nTimed out after \(Int(timeout)) s"
    } else if let feeder, feeder.terminationStatus != 0 || feeder.terminationReason == .uncaughtSignal, result.succeeded {
      result.status = SSHResult.launchFailed
      result.stderr += "\nThe archive could not be written (\(feeder.executableURL?.lastPathComponent ?? "input") exited with status \(feeder.terminationStatus))"
    }
    return result
  }

  private final class Collected: @unchecked Sendable {
    private let lock = NSLock()
    private var stdout = Data()
    private var stderr = Data()

    func set(_ data: Data, isError: Bool) {
      lock.withLock { if isError { stderr = data } else { stdout = data } }
    }

    var values: (Data, Data) { lock.withLock { (stdout, stderr) } }
  }

  private final class Expired: @unchecked Sendable {
    private let lock = NSLock()
    private var expired = false
    func set() { lock.withLock { expired = true } }
    var value: Bool { lock.withLock { expired } }
  }
}
