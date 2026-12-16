import Foundation

// A kill of exactly the session a client confirmed (BrokerRequest.killExact: the agent panel's and Needs you's Stop,
// Terminals' Terminate, and the launcher queue's close of a worker it launched), bound as Wake up binds its steps
// (BrokerWake.swift). The broker
//
// 1. lists the session's host (or this Mac) afresh, and goes on only when that list has the session with the expected
//    creation time (BrokerConnection.killExact);
// 2. finds the session's active pane by name once, and goes on only when it belongs to the session of that name with
//    that creation time;
// 3. kills the session in one tmux call, `if-shell -F` on that pane's id, its session's name and its creation time:
//    tmux runs the kill only while the pane is still that session's. A session made again under the name since has
//    another pane and another creation time, and is never killed.
//
// tmux gives creation times to the second. Between the list and the pane's lookup, a session ended and made again
// under the same name within that same second would pass as the expected one; from the lookup on, its pane id holds it.

/// The markers an exact kill's tmux call prints, so the broker knows which branch ran.
public enum KillMarker {
  nonisolated public static let killed = "hivemind-kill-killed"
  nonisolated public static let changed = "hivemind-kill-changed"
}

extension TmuxCommand {
  /// The session of `target`'s pane, killed only while the pane is still that session's (WakeTarget.condition).
  /// Prints KillMarker.killed or .changed. A pane id names its session to kill-session.
  public func exactKill(_ target: WakeTarget) -> [String] {
    baseArguments + [
      "if-shell", "-F", "-t", target.pane, target.condition,
      "kill-session -t \(target.pane) ; display-message -p \(KillMarker.killed)",
      "display-message -p \(KillMarker.changed)",
    ]
  }
}

/// Steps 2 and 3 against one tmux (this Mac's or a host's): `run` makes a tmux call there and gives its result, or nil
/// when it could not be asked (a host that stopped answering: nothing is known of what the call did).
@MainActor
struct ExactKillProcedure {
  enum Result: Equatable {
    case killed
    /// The session ended, or another took its name: nothing was killed.
    case changed
    /// tmux could not be asked; `killing`: on the kill itself, whose outcome is then unknown.
    case unreachable(killing: Bool)
    case failed(TmuxResult)
  }

  let session: SessionName
  let expect: BrokerSessionExpectation
  let tmux: TmuxCommand
  let run: @MainActor ([String]) async -> TmuxResult?

  func perform() async -> Result {
    guard let found = await run(tmux.wakePane(session)) else { return .unreachable(killing: false) }
    guard found.succeeded, let header = WakeProcedure.Header(found.stdout), header.session == session.rawValue,
          header.createdSeconds * 1000 == expect.createdAt,
          let target = WakeTarget(pane: header.pane, session: session, createdSeconds: header.createdSeconds) else {
      return .changed
    }
    guard let killed = await run(tmux.exactKill(target)) else { return .unreachable(killing: true) }
    if killed.stdout.contains(KillMarker.killed) { return .killed }
    if killed.succeeded || BrokerConnection.noSuchSession(killed) { return .changed }
    return .failed(killed)
  }
}
