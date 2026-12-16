import type { IDisposable, IParser } from "@xterm/xterm";
import { decodeTerminalData, postNative, TERMINAL_COPY_MAX_BYTES } from "./native-bridge.ts";

// Copying in the in-app terminal (docs/terminal-broker.md#copying). tmux runs with `mouse on`, so a drag is a tmux
// copy-mode selection. On release tmux copies it, and, with the defaults Hivemind's tmux runs with (set-clipboard
// external, terminal feature xterm*:clipboard), also sends it to its client as OSC 52: ESC ] 52 ; Pc ; base64 BEL.
// tmux sends only its own copies this way; an OSC 52 that a program in a pane prints never reaches the client.
// xterm.js has no OSC 52 handler of its own: this one takes a set, and never acts on a query (`?`), which asks the
// terminal to answer with the clipboard's contents.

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
 * Handles OSC 52 on an xterm parser: a set goes to `copy`; a query or anything malformed does nothing. Every OSC 52
 * counts as handled, so xterm never shows it and nothing else answers it.
 */
export function handleClipboardOsc(
  parser: Pick<IParser, "registerOscHandler">, copy: (text: string) => void = text => copyTerminalText(text),
): IDisposable {
  return parser.registerOscHandler(OSC_CLIPBOARD, data => {
    const text = clipboardText(data);
    if (text !== null) copy(text);
    return true;
  });
}
