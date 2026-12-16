import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { TERMINAL_COPY_MAX_BYTES, type NativeMessage } from "./native-bridge.ts";
import {
  clipboardText, copyGesture, copyTerminalText, handleClipboardOsc, watchCopyGestures, COPY_GESTURE_MS, type CopyGesture,
} from "./terminal-clipboard.ts";

// Copying in the in-app terminal (docs/terminal-broker.md#copying): tmux's OSC 52 to the app's clipboard message, or to
// navigator.clipboard in a browser, only right after the user's own copy gesture in that view. The last tests run a
// real xterm.js parser (no renderer: the terminal is never opened), as the app's screen has it.

const window = new Window({ url: "http://127.0.0.1:7420/" });
Object.assign(globalThis, { window, document: window.document, self: window });
const xterm = await import("@xterm/xterm");
// In Node the package is CommonJS: its exports may sit on `default`.
const { Terminal } = (xterm as unknown as { default?: typeof xterm }).default ?? xterm;
after(() => window.happyDOM.close());

const base64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");
/** The data xterm hands an OSC 52 handler: everything after "52;". */
const set = (text: string, targets = "") => `${targets};${base64(text)}`;

type Clipboard = { writeText: (text: string) => Promise<void> };
const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
const useClipboard = (clipboard: Clipboard | undefined) =>
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: clipboard });
afterEach(() => {
  if (originalClipboard) Object.defineProperty(globalThis.navigator, "clipboard", originalClipboard);
  else delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
});

test("a set is decoded as UTF-8, with tmux's empty selection or any valid one", () => {
  assert.equal(clipboardText(set("done-42")), "done-42", "tmux sends no Pc");
  assert.equal(clipboardText(set("line one\nline two\t", "c")), "line one\nline two\t");
  assert.equal(clipboardText(set("caffè ✓ 🐝", "pc")), "caffè ✓ 🐝");
  assert.equal(clipboardText(set("cut", "s01234567")), "cut");
  assert.equal(clipboardText(`;${base64("no padding").replace(/=+$/, "")}`), "no padding");
  assert.equal(clipboardText(set("\u{feff}kept")), "\u{feff}kept", "the bytes as they came, a BOM too");
});

test("a query is never acted on, whatever selection it names", () => {
  for (const data of [";?", "c;?", "p;?", "s0;?", "?", "c;??", "c;?;"]) assert.equal(clipboardText(data), null, data);
});

test("malformed sequences are ignored", () => {
  const notUtf8 = base64(new Uint8Array([0x66, 0xff, 0xfe, 0x6f]));
  for (const data of [
    "", "c", base64("no separator"), // no Pc;Pd
    `x;${base64("a")}`, `c d;${base64("a")}`, `C;${base64("a")}`, `8;${base64("a")}`, // not a selection
    "c;", ";", // empty: xterm would clear the selection; nothing changes here
    "c;not base64!", "c;YQ=", "c;Y", "c;YQ==YQ==", "c;Y Q==", `c;${base64("a")};extra`, // not base64
    `c;${notUtf8}`, // not UTF-8
  ]) assert.equal(clipboardText(data), null, JSON.stringify(data));
});

test("a copy over the size cap is dropped whole, never cut", () => {
  const largest = "a".repeat(TERMINAL_COPY_MAX_BYTES);
  assert.equal(clipboardText(set(largest)), largest);
  assert.equal(clipboardText(set(largest + "a")), null);
  // Counted in bytes, not characters: 2-byte characters reach it at half the length.
  assert.equal(clipboardText(set("è".repeat(TERMINAL_COPY_MAX_BYTES / 2) + "a")), null);
  // A payload longer than the cap's base64 is refused before decoding; one that long but decoding past the cap, after.
  assert.equal(clipboardText(`;${"A".repeat(TERMINAL_COPY_MAX_BYTES * 2)}`), null);
  assert.equal(clipboardText(`;${"QUFB".repeat(Math.ceil(TERMINAL_COPY_MAX_BYTES / 3))}`), null);
});

test("in the app the copy goes to the app, which writes the clipboard; navigator.clipboard is not tried", () => {
  const posted: NativeMessage[] = [];
  const app = { webkit: { messageHandlers: { hivemind: { postMessage: (message: NativeMessage) => { posted.push(message); } } } } };
  const browserCopies: string[] = [];
  useClipboard({ writeText: async text => { browserCopies.push(text); } });
  copyTerminalText("done-42", app);
  assert.deepEqual(posted, [{ type: "terminal-copy", text: "done-42" }]);
  assert.deepEqual(browserCopies, []);
});

test("in a browser the copy goes to navigator.clipboard, and a refusal or a missing clipboard is ignored", async () => {
  const browserCopies: string[] = [];
  useClipboard({ writeText: async text => { browserCopies.push(text); } });
  copyTerminalText("done-42", {});
  assert.deepEqual(browserCopies, ["done-42"]);

  let refused = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    useClipboard({ writeText: () => { refused++; return Promise.reject(new Error("NotAllowedError")); } });
    copyTerminalText("done-42", {});
    useClipboard({ writeText: () => { throw new Error("thrown at once"); } });
    copyTerminalText("done-42", {});
    useClipboard(undefined);
    copyTerminalText("done-42", {});
    await new Promise(resolve => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(refused, 1);
  assert.deepEqual(unhandled, []);
});

test("an app that refuses the message leaves the copy to navigator.clipboard", () => {
  const browserCopies: string[] = [];
  useClipboard({ writeText: async text => { browserCopies.push(text); } });
  const refusing = { webkit: { messageHandlers: { hivemind: { postMessage: () => { throw new Error("refused"); } } } } };
  copyTerminalText("done-42", refusing);
  assert.deepEqual(browserCopies, ["done-42"]);
});

// ---- The copy gesture ------------------------------------------------------------------------------------------

test("a gesture lets one copy through within its window, and only one", () => {
  const clock = { now: 1000 };
  const gesture = copyGesture(() => clock.now);
  assert.equal(gesture.take(), false, "no gesture yet");
  gesture.arm();
  assert.equal(gesture.take(), true);
  assert.equal(gesture.take(), false, "single-use");
  gesture.arm();
  clock.now += COPY_GESTURE_MS;
  assert.equal(gesture.take(), true, "still within the window at its end");
  gesture.arm();
  clock.now += COPY_GESTURE_MS + 1;
  assert.equal(gesture.take(), false, "expired");
  assert.equal(COPY_GESTURE_MS, 3000);
});

/** A terminal host in the page watched for `gesture`, by default one that counts how often it is armed. */
function watched(real?: CopyGesture) {
  const element = window.document.createElement("div");
  window.document.body.appendChild(element);
  const arms = { count: 0 };
  const gesture: CopyGesture = real ?? { arm: () => { arms.count++; }, take: () => false };
  // happy-dom's Window, as the DOM's (whose name the import shadows here).
  const stop = watchCopyGestures(element as unknown as HTMLElement, gesture,
    window as unknown as Parameters<typeof watchCopyGestures>[2]);
  const mouse = (target: { dispatchEvent(event: unknown): boolean }, type: "mousedown" | "mouseup",
    init: { x: number; y: number; button?: number; detail?: number }) =>
    target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x, clientY: init.y,
      button: init.button ?? 0, detail: init.detail ?? 1 }));
  const key = (name: string) => element.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true }));
  return { element, arms, stop, mouse, key, remove: () => { stop(); element.remove(); } };
}

test("a drag, a double or triple click, or a key in the terminal arms its gesture; a plain click does not", () => {
  const view = watched();
  view.mouse(view.element, "mousedown", { x: 10, y: 10 });
  view.mouse(view.element, "mouseup", { x: 80, y: 10 });
  assert.equal(view.arms.count, 1, "a drag");
  view.mouse(view.element, "mousedown", { x: 10, y: 10 });
  view.mouse(window.document.body, "mouseup", { x: 10, y: 300 });
  assert.equal(view.arms.count, 2, "a drag that ends outside the terminal");
  view.mouse(view.element, "mousedown", { x: 10, y: 10 });
  view.mouse(view.element, "mouseup", { x: 10, y: 10 });
  assert.equal(view.arms.count, 2, "a plain click selects nothing");
  for (const detail of [2, 3]) {
    view.mouse(view.element, "mousedown", { x: 10, y: 10, detail });
    view.mouse(view.element, "mouseup", { x: 10, y: 10, detail });
  }
  assert.equal(view.arms.count, 4, "a double click copies a word, a triple click a line");
  view.mouse(view.element, "mousedown", { x: 10, y: 10, button: 2 });
  view.mouse(view.element, "mouseup", { x: 80, y: 10, button: 2 });
  view.mouse(window.document.body, "mousedown", { x: 10, y: 10 });
  view.mouse(view.element, "mouseup", { x: 80, y: 10 });
  assert.equal(view.arms.count, 4, "not another button, nor a drag begun elsewhere");
  view.key("Enter");
  view.key("y");
  assert.equal(view.arms.count, 6, "tmux's copy mode takes keys too");
  view.key("Shift");
  view.key("Meta");
  assert.equal(view.arms.count, 6, "a modifier alone is not an action");
  view.stop();
  view.mouse(view.element, "mousedown", { x: 10, y: 10 });
  view.mouse(view.element, "mouseup", { x: 80, y: 10 });
  view.key("Enter");
  assert.equal(view.arms.count, 6, "nothing once the view is gone");
  view.remove();
});

// ---- A real xterm.js parser -------------------------------------------------------------------------------------

/** A real xterm.js terminal with the handler and its own gesture on `clock`: what it copied, answered and shows. */
function terminal(clock = { now: 0 }) {
  const term = new Terminal({ cols: 40, rows: 4, allowProposedApi: false });
  const gesture = copyGesture(() => clock.now);
  const copies: string[] = [];
  const answers: string[] = [];
  handleClipboardOsc(term.parser, gesture, text => copies.push(text));
  term.onData(data => answers.push(data));
  const write = (data: string) => new Promise<void>(resolve => term.write(data, resolve));
  const line = (row: number) => term.buffer.active.getLine(row)?.translateToString(true) ?? "";
  return { term, gesture, copies, answers, write, line };
}

/** tmux's OSC 52 for a copy (BEL-terminated, no Pc). */
const tmuxCopy = (text: string) => `\x1b]52;;${base64(text)}\x07`;

test("xterm hands tmux's OSC 52 to the handler, which copies it after the user's gesture and shows nothing", async () => {
  const { term, gesture, copies, answers, write, line } = terminal();
  gesture.arm();
  await write(`before${tmuxCopy("done-42")}after`);
  gesture.arm();
  await write(`\x1b]52;c;${base64("second")}\x1b\\!`);
  assert.deepEqual(copies, ["done-42", "second"]);
  assert.equal(line(0), "beforeafter!", "the sequence is never shown");
  assert.deepEqual(answers, []);
  term.dispose();
});

test("xterm's OSC 52 queries are never answered, and malformed or oversized sets change nothing", async () => {
  const { term, gesture, copies, answers, write, line } = terminal();
  gesture.arm();
  await write("\x1b]52;c;?\x07\x1b]52;;?\x1b\\");
  await write("\x1b]52;c;not base64!\x07\x1b]52;z;YQ==\x07\x1b]52;c;\x07");
  await write(`\x1b]52;;${base64("a".repeat(TERMINAL_COPY_MAX_BYTES + 1))}\x07ok`);
  assert.deepEqual(copies, []);
  assert.deepEqual(answers, [], "no reply reaches the program, so nothing can read the clipboard");
  assert.equal(line(0), "ok");
  await write(tmuxCopy("done-42"));
  assert.deepEqual(copies, ["done-42"], "none of them used up the gesture");
  term.dispose();
});

test("an OSC 52 without the user's gesture is dropped: none at all, a second copy, or one after the window", async () => {
  const clock = { now: 0 };
  const { term, gesture, copies, write } = terminal(clock);
  // A host's output before its tmux starts, a program reaching tmux's socket: nothing the user did here.
  await write(tmuxCopy("unasked"));
  gesture.arm();
  await write(tmuxCopy("done-42") + tmuxCopy("again"));
  gesture.arm();
  clock.now += COPY_GESTURE_MS + 1;
  await write(tmuxCopy("late"));
  assert.deepEqual(copies, ["done-42"]);
  term.dispose();
});

test("tmux sends a copy to every viewer of the pane; only the view the user dragged in writes it", async () => {
  const here = terminal();
  const there = terminal();
  const hereHost = watched(here.gesture);
  const thereHost = watched(there.gesture);
  hereHost.mouse(hereHost.element, "mousedown", { x: 10, y: 10 });
  hereHost.mouse(hereHost.element, "mouseup", { x: 80, y: 10 });
  await here.write(tmuxCopy("done-42"));
  await there.write(tmuxCopy("done-42"));
  assert.deepEqual(here.copies, ["done-42"]);
  assert.deepEqual(there.copies, [], "the other view (another window, a second terminal) drops it");
  hereHost.remove();
  thereHost.remove();
  here.term.dispose();
  there.term.dispose();
});

test("a CAN drops a sequence a lost stream cut short, which the redraw would otherwise end as a truncated copy", async () => {
  const cut = `\x1b]52;;${base64("done-42").slice(0, 6)}`;
  const redraw = "\x1b[Hredraw";
  const without = terminal();
  without.gesture.arm();
  await without.write(cut);
  await without.write(redraw);
  assert.deepEqual(without.copies, ["done"], "the redraw's ESC ends the OSC as if whole");
  without.term.dispose();

  const cancelled = terminal();
  cancelled.gesture.arm();
  await cancelled.write(cut);
  await cancelled.write("\x18"); // what TerminalView writes when the stream is lost
  await cancelled.write(redraw);
  assert.deepEqual(cancelled.copies, []);
  assert.equal(cancelled.line(0), "redraw");
  cancelled.term.dispose();
});
