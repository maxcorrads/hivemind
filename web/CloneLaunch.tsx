import { GitBranch, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { HostCatalogEntry } from "../src/shared/hosts.ts";
import { Modal } from "./Modal.tsx";
import type { CloneOffer, TerminalLaunchFailure, TerminalSessionLaunch } from "./native-bridge.ts";
import { approximateSize } from "./resume-launch.ts";
import type { TerminalHub, TerminalLaunched } from "./use-terminal.ts";

// A launch on a remote host whose project folder is missing there (docs/remote-hosts.md#launch): the broker refuses it
// with clone-required and what a clone would take. The page asks Human with the size and the folder, clones with git's
// progress shown (Cancel stops it, and the host removes what it cloned), then launches those employees again.

/** What the page asks of Human, and tells while a clone runs. */
export type CloneUi = {
  /** A launch starts: from here, Cancel clone or the sheet going away cancels it, and nothing of it launches again. */
  begin: () => { cancelled: () => boolean };
  /** Whether to clone `offer`. */
  ask: (offer: CloneOffer) => Promise<boolean>;
  /** A clone started: `cancel` stops it. */
  cloning: (offer: CloneOffer, cancel: () => void) => void;
  progress: (text: string) => void;
  done: () => void;
};

/** The app throttles terminal-launch to one a second per window: a launch again waits that out. */
export const RELAUNCH_GAP_MS = 1_100;

/** What a launch with clones needs of the terminal hub. */
export type CloneHub = Pick<TerminalHub, "launch" | "clone">;

export type CloneOptions = {
  sleep?: (ms: number) => Promise<void>;
  /**
   * The launches at `indices` wait for Human and a clone, which can take far longer than what they hold lasts (a
   * reserved worker's ticket): it is given back first.
   */
  release?: (indices: number[]) => Promise<void>;
  /** The launches at `indices` again, built right before they launch again (a new reservation and its ticket). */
  rebuild?: (indices: number[]) => Promise<TerminalSessionLaunch[]>;
};

const CANCELLED = "Not launched: the clone was cancelled.";

/**
 * Launches `launches`; the ones refused with clone-required are cloned once Human agrees (one clone per host and
 * folder), then launched again. The answer is the first launch's, with each relaunched item's outcome in its place.
 * Once Human cancels a clone, or the sheet goes away, nothing more is asked, cloned or launched: a clone that still
 * ends well launches nobody.
 */
export async function launchWithClone(hub: CloneHub, launches: readonly TerminalSessionLaunch[], openInTerminal: boolean,
  ui: CloneUi, options: CloneOptions = {}): Promise<TerminalLaunched> {
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const operation = ui.begin();
  const first = await hub.launch(launches, openInTerminal);
  const startedAt = Date.now();
  const offers = first.errors.filter((error): error is TerminalLaunchFailure & { clone: CloneOffer } =>
    error.code === "clone-required" && Boolean(error.clone));
  if (offers.length === 0) return first;
  const names = [...first.names];
  const created = [...first.created];
  const errors = new Map(first.errors.map(error => [error.index, error]));
  const cloned = new Set<string>();
  const key = (offer: CloneOffer) => `${offer.host}\u0000${offer.cwd}`;
  const refuse = (offer: CloneOffer, message: string) => {
    for (const error of offers) if (key(error.clone) === key(offer)) errors.set(error.index, { ...error, code: "not-cloned", message });
  };
  const answer = () => ({ ...first, names, created, errors: [...errors.values()].sort((a, b) => a.index - b.index) });
  if (options.release) await options.release(offers.map(error => error.index));
  for (const { clone: offer } of offers) {
    if (cloned.has(key(offer))) continue;
    if (operation.cancelled()) { refuse(offer, CANCELLED); continue; }
    if (!(await ui.ask(offer))) {
      refuse(offer, `Not launched: ${offer.cwd} is missing there and was not cloned.`);
      continue;
    }
    if (operation.cancelled()) { refuse(offer, CANCELLED); continue; }
    const run = hub.clone(offer.host, offer.cwd, ui.progress);
    ui.cloning(offer, run.cancel);
    try {
      await run.done;
      // Cancelled after git had already finished: the folder stays, but nobody launches.
      if (operation.cancelled()) refuse(offer, CANCELLED);
      else cloned.add(key(offer));
    } catch (error) {
      // The host says what became of it (cancelled, and what it removed).
      refuse(offer, String((error as Error).message || error) || CANCELLED);
    } finally {
      ui.done();
    }
  }
  const again = offers.filter(error => cloned.has(key(error.clone)));
  if (again.length === 0) return answer();
  const wait = RELAUNCH_GAP_MS - (Date.now() - startedAt);
  if (wait > 0) await sleep(wait);
  let items = again.map(error => launches[error.index]!);
  let rebuilt = false;
  if (options.rebuild && !operation.cancelled()) {
    try {
      items = await options.rebuild(again.map(error => error.index));
      rebuilt = true;
    } catch (error) {
      for (const failure of again) errors.set(failure.index, { ...failure, code: "not-launched", message: String((error as Error).message || error) });
      return answer();
    }
  }
  // The last moment to stop: Human cancelled, or the sheet went away, while the clone ended or the launch was built
  // (what was built for it is given back again).
  if (operation.cancelled()) {
    if (rebuilt && options.release) await options.release(again.map(error => error.index)).catch(() => undefined);
    for (const failure of again) errors.set(failure.index, { ...failure, code: "not-cloned", message: CANCELLED });
    return answer();
  }
  const second = await hub.launch(items, openInTerminal);
  again.forEach((error, position) => {
    names[error.index] = second.names[position] ?? null;
    errors.delete(error.index);
  });
  for (const failure of second.errors) {
    const index = again[failure.index]?.index;
    if (index !== undefined) errors.set(index, { ...failure, index });
  }
  created.push(...second.created.filter(name => !created.includes(name)));
  return answer();
}

type CloneState =
  | { phase: "ask"; offer: CloneOffer; answer: (yes: boolean) => void }
  | { phase: "cloning"; offer: CloneOffer; progress: string; cancel: () => void; cancelling: boolean };

/** The UI of `launchWithClone`: the question with the size, then git's progress with Cancel. Render `element`. */
export function useCloneFlow(hosts: readonly HostCatalogEntry[]): { ui: CloneUi; element: ReactNode } {
  const [state, setState] = useState<CloneState | null>(null);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const stateRef = useRef(state);
  stateRef.current = state;
  // Each launch's number; Cancel clone cancels the launch running now, and the sheet going away every launch.
  const launch = useRef({ current: 0, cancelled: 0, gone: false });
  // The sheet went away: its launch is cancelled, so a question is answered no and a running clone is stopped (the host
  // removes what it cloned).
  useEffect(() => {
    const flow = launch.current;
    flow.gone = false;
    return () => {
      flow.gone = true;
      const current = stateRef.current;
      if (current?.phase === "ask") current.answer(false);
      else if (current?.phase === "cloning" && !current.cancelling) current.cancel();
    };
  }, []);
  const [ui] = useState<CloneUi>(() => ({
    begin: () => {
      const flow = launch.current;
      const id = ++flow.current;
      return { cancelled: () => flow.gone || flow.cancelled >= id };
    },
    ask: offer => new Promise<boolean>(resolve => {
      setState({ phase: "ask", offer, answer: yes => { setState(null); resolve(yes); } });
    }),
    cloning: (offer, cancel) => setState({ phase: "cloning", offer, progress: "", cancel, cancelling: false }),
    progress: text => setState(old => old?.phase === "cloning" ? { ...old, progress: text } : old),
    done: () => setState(null),
  }));
  const label = (id: string) => hostsRef.current.find(entry => entry.id === id)?.label ?? "the host";
  const element = state && <CloneSheet state={state} hostLabel={label(state.offer.host)}
    onCancel={() => setState(old => {
      if (old?.phase !== "cloning" || old.cancelling) return old;
      launch.current.cancelled = launch.current.current;
      old.cancel();
      return { ...old, cancelling: true };
    })} />;
  return { ui, element };
}

function CloneSheet({ state, hostLabel, onCancel }: { state: CloneState; hostLabel: string; onCancel: () => void }) {
  const { offer } = state;
  const size = offer.bytes === null ? "of unknown size" : approximateSize(offer.bytes);
  const close = () => { if (state.phase === "ask") state.answer(false); else onCancel(); };
  return (
    <Modal usage="screen.launch.clone" onClose={close}>
      <div className="sheet clone-sheet" role="dialog" aria-modal="true" aria-label="Clone the project" onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <span className="sheet-icon" aria-hidden="true"><GitBranch size={18} /></span>
          <div>
            <h2>{state.phase === "ask" ? `Clone the project on ${hostLabel}?` : `Cloning on ${hostLabel}…`}</h2>
            <p>The project folder is missing there.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close dialog" title="Close" onClick={close}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">
          <p className="help-p">
            Hivemind clones this Mac's origin into <code>{offer.cwd}</code> on {hostLabel} ({size}, from this Mac's checkout),
            then starts the agents there. The clone uses {hostLabel}'s own git credentials.
          </p>
          {state.phase === "cloning" && (
            <p className="help-p clone-progress mono" role="status" aria-live="polite">
              {state.cancelling ? "Stopping the clone…" : state.progress || "Starting git clone…"}
            </p>
          )}
        </div>
        <div className="row sheet-footer">
          {state.phase === "ask" ? (
            <>
              <button type="button" className="launch-close" onClick={() => state.answer(false)}>Don't clone</button>
              <button type="button" className="primary" onClick={() => state.answer(true)}>Clone and launch</button>
            </>
          ) : (
            <button type="button" className="launch-close" disabled={state.cancelling} onClick={onCancel}>Cancel clone</button>
          )}
        </div>
      </div>
    </Modal>
  );
}
