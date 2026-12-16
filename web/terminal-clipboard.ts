import type { IDisposable, IParser } from "@xterm/xterm";
import { decodeTerminalData, postNative, TERMINAL_COPY_MAX_BYTES } from "./native-bridge.ts";

// Copying in the in-app terminal (docs/terminal-broker.md#copying). tmux runs with `mouse on`, so a drag is a tmux
// copy-mode selection. On release tmux copies it, and, with the defaults Hivemind's tmux runs with (set-clipboard
// external, terminal feature xterm*:clipboard), also sends it to its client as OSC 52: ESC ] 52 ; Pc ; base64 BEL.
// xterm.js has no OSC 52 handler of its own: this one takes a set, and never acts on a query (`?`), which asks the
// terminal to answer with the clipboard's contents.
//
// tmux is not what keeps others off the clipboard. It sends a copy to every client showing the pane (another window,
// Terminal.app), anything that reaches its socket can send one (`tmux set-buffer -w`, a program in a pane among
// them), and a remote host's output reaches the page even before its tmux. So a view takes an OSC 52 only right
// after the user's own copy gesture in it (CopyGesture), once, and drops every other one.

/** xterm's "Manipulate Selection Data" (OSC 52). */
export const OSC_CLIPBOARD = 52;

/** The selections Pc may name: clipboard, primary, secondary, select, cut buffers 0–7. tmux names none. */
const TARGETS = /^[cpqs0-7]*$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The base64 length of TERMINAL_COPY_MAX_BYTES: anything longer is refused before it is decoded. */
const MAX_ENCODED_LENGTH = Math.ceil(TERMINAL_COPY_MAX_BYTES / 3) * 4;

/**
 * The text an OSC 52 set carries, from the sequence's data after "52;" ("Pc;Pd"); null for a query, an empty or
 * malformed payload, bytes that are not UTF-8, or more than TERMINAL_COPY_MAX_BYTES (dropped whole, never cut).
 */
export function clipboardText(data: string): string | null {
  const split = data.indexOf(";");
  if (split < 0 || !TARGETS.test(data.slice(0, split))) return null;
  const payload = data.slice(split + 1);
  // "?" is a query: nothing is ever answered, so nothing can read the clipboard.
  if (payload.length > MAX_ENCODED_LENGTH || !BASE64.test(payload)) return null;
  const bytes = decodeTerminalData(payload);
  if (bytes.length === 0 || bytes.length > TERMINAL_COPY_MAX_BYTES) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) || null;
  } catch {
    return null;
  }
}

/**
 * Puts a terminal copy on the clipboard. In the app, the app writes it (terminal-copy): WebKit refuses
 * navigator.clipboard outside a user gesture, and OSC 52 arrives after the mouse-up. In a browser,
 * navigator.clipboard, whose refusal is ignored.
 */
export function copyTerminalText(text: string, win?: unknown): void {
  if (postNative({ type: "terminal-copy", text }, win)) return;
  try {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  } catch { /* no clipboard here */ }
}

/**
 * How long after a copy gesture its copy may arrive, in ms. tmux's copy follows a mouse-up at once, and a double or
 * triple click's after tmux's own 0.3 s wait; the rest is room for a remote host's round trip.
 */
export const COPY_GESTURE_MS = 3000;

/**
 * One terminal view's copy gesture: armed by the user's own action in the view (watchCopyGestures), taken by the
 * first OSC 52 set within COPY_GESTURE_MS. take() is true at most once per gesture.
 */
export type CopyGesture = { arm(): void; take(): boolean };

export function copyGesture(now: () => number = () => Date.now(), windowMs: number = COPY_GESTURE_MS): CopyGesture {
  let until = Number.NEGATIVE_INFINITY;
  return {
    arm() { until = now() + windowMs; },
    take() {
      const live = now() <= until;
      until = Number.NEGATIVE_INFINITY;
      return live;
    },
  };
}

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/**
 * Arms `gesture` on the user's copy gestures in `element`, the view's xterm host: a mouse-up that ends a drag, or a
 * double or triple click, begun there with the main button (tmux selects and copies a word or a line); or a key, not
 * a modifier alone, while the terminal has focus (tmux's copy mode is driven by keys too). Returns the unsubscribe.
 */
export function watchCopyGestures(element: HTMLElement, gesture: CopyGesture, win: Window = window): () => void {
  let start: { x: number; y: number } | null = null;
  const down = (event: MouseEvent) => { start = event.button === 0 ? { x: event.clientX, y: event.clientY } : null; };
  const up = (event: MouseEvent) => {
    if (!start || event.button !== 0) return;
    const dragged = event.clientX !== start.x || event.clientY !== start.y;
    start = null;
    if (dragged || event.detail >= 2) gesture.arm();
  };
  const key = (event: KeyboardEvent) => { if (!MODIFIERS.has(event.key)) gesture.arm(); };
  // Capturing: xterm stops the mouse events it reports to tmux. The mouse-up is the window's: a drag may end outside.
  element.addEventListener("mousedown", down, true);
  win.addEventListener("mouseup", up, true);
  element.addEventListener("keydown", key, true);
  return () => {
    element.removeEventListener("mousedown", down, true);
    win.removeEventListener("mouseup", up, true);
    element.removeEventListener("keydown", key, true);
  };
}

/**
 * Handles OSC 52 on an xterm parser: a set goes to `copy` when it takes the view's `gesture`; a set without one, a
 * query or anything malformed does nothing. Every OSC 52 counts as handled, so xterm never shows it and nothing else
 * answers it.
 */
export function handleClipboardOsc(
  parser: Pick<IParser, "registerOscHandler">, gesture: CopyGesture,
  copy: (text: string) => void = text => copyTerminalText(text),
): IDisposable {
  return parser.registerOscHandler(OSC_CLIPBOARD, data => {
    const text = clipboardText(data);
    if (text !== null && gesture.take()) copy(text);
    return true;
  });
}
