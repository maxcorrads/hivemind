import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { TERMINAL_COPY_MAX_BYTES, type NativeMessage } from "./native-bridge.ts";
import { clipboardText, copyTerminalText, handleClipboardOsc } from "./terminal-clipboard.ts";

// Copying in the in-app terminal (docs/terminal-broker.md#copying): tmux's OSC 52 to the app's clipboard message, or to
// navigator.clipboard in a browser. The last tests run a real xterm.js parser (no renderer: the terminal is never
// opened), as the app's screen has it.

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

/** A real xterm.js terminal with the handler, what it copied, what it answered and the text it shows. */
function terminal() {
  const term = new Terminal({ cols: 40, rows: 4, allowProposedApi: false });
  const copies: string[] = [];
  const answers: string[] = [];
  handleClipboardOsc(term.parser, text => copies.push(text));
  term.onData(data => answers.push(data));
  const write = (data: string) => new Promise<void>(resolve => term.write(data, resolve));
  const line = (row: number) => term.buffer.active.getLine(row)?.translateToString(true) ?? "";
  return { term, copies, answers, write, line };
}

test("xterm hands tmux's OSC 52 to the handler, which copies it and shows nothing", async () => {
  const { term, copies, answers, write, line } = terminal();
  // As tmux sends it on a mouse copy (BEL-terminated, no Pc), then with ST.
  await write(`before\x1b]52;;${base64("done-42")}\x07after`);
  await write(`\x1b]52;c;${base64("second")}\x1b\\!`);
  assert.deepEqual(copies, ["done-42", "second"]);
  assert.equal(line(0), "beforeafter!", "the sequence is never shown");
  assert.deepEqual(answers, []);
  term.dispose();
});

test("xterm's OSC 52 queries are never answered, and malformed or oversized sets change nothing", async () => {
  const { term, copies, answers, write, line } = terminal();
  await write("\x1b]52;c;?\x07\x1b]52;;?\x1b\\");
  await write("\x1b]52;c;not base64!\x07\x1b]52;z;YQ==\x07\x1b]52;c;\x07");
  await write(`\x1b]52;;${base64("a".repeat(TERMINAL_COPY_MAX_BYTES + 1))}\x07ok`);
  assert.deepEqual(copies, []);
  assert.deepEqual(answers, [], "no reply reaches the program, so nothing can read the clipboard");
  assert.equal(line(0), "ok");
  term.dispose();
});
