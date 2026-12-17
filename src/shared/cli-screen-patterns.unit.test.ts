import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { screenFixtureSchema, screenPatternsSchema, type ScreenPatterns } from "./cli-screen-patterns.ts";
import { idleComposer } from "./needs-you.ts";

// The CLI screen patterns as one versioned data file (#465, docs/needs-you.md#screen-patterns), which the macOS build
// embeds, and the fixtures the Swift tests read with it (macos/Tests/HivemindKitTests/CLIScreenPatternsTests.swift).

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const file = path.join(here, "cli-screen-patterns.json");
const patterns = (): ScreenPatterns => screenPatternsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
const fixtures = () => readdirSync(path.join(here, "cli-screen-fixtures")).filter(name => name.endsWith(".json")).sort()
  .map(name => [name, screenFixtureSchema.parse(JSON.parse(readFileSync(path.join(here, "cli-screen-fixtures", name), "utf8")))] as const);

test("the patterns are one versioned file whose rules each have one id and no text twice", () => {
  const data = patterns();
  assert.ok(data.version >= 1);
  const ids = [...data.words.map(rule => rule.id), ...data.structural.map(rule => rule.id)];
  assert.equal(new Set(ids).size, ids.length, "every rule id once");
  for (const rule of data.words) assert.ok(rule.id.startsWith(`${rule.kind}.`), `${rule.id} is a ${rule.kind} rule`);
  const texts = data.words.flatMap(rule => rule.texts);
  assert.equal(new Set(texts).size, texts.length, "a text decides for one rule only");
  // The ones the reading names (WakeScreen, BrokerPromptCheck): a log line always names a rule of this file.
  for (const id of ["menu.pointer-number", "menu.above-composer", "prompt.numbered-option", "composer.box", "composer.unrecognized", "composer.none",
    "pane.shell", "pane.copy-mode", "pane.small", "session.changed", "host.unreachable", "check.rate-limited"]) assert.ok(ids.includes(id), id);
});

test("the macOS build embeds this very file", () => {
  const resource = path.join(root, "macos/Sources/HivemindKit/Resources/cli-screen-patterns.json");
  assert.equal(realpathSync(resource), realpathSync(file), "the resource is a link to src/shared, not a copy");
  const manifest = readFileSync(path.join(root, "macos/Package.swift"), "utf8");
  assert.match(manifest, /\.embedInCode\("Resources\/cli-screen-patterns\.json"\)/);
});

test("every fixture names a rule of the patterns that fits what it expects, and keeps nothing private", () => {
  const data = patterns();
  const kinds = new Map<string, string>([...data.words.map(rule => [rule.id, rule.kind] as const),
    ...data.structural.map(rule => [rule.id, rule.kind] as const)]);
  const readinessOf: Record<string, string[]> = { prompt: ["prompt"], busy: ["busy"], footer: ["ready"], ready: ["ready"],
    unknown: ["unknown"], clear: [] };
  const all = fixtures();
  assert.ok(all.length >= 10);
  const seen = new Set<string>();
  for (const [name, fixture] of all) {
    const kind = kinds.get(fixture.expect.rule);
    assert.ok(kind, `${name}: ${fixture.expect.rule} is a rule of the patterns`);
    assert.ok(readinessOf[kind!]!.includes(fixture.expect.readiness), `${name}: a ${kind} rule cannot decide ${fixture.expect.readiness}`);
    assert.equal(fixture.expect.text !== undefined, fixture.expect.readiness === "prompt", `${name}: a prompt's words, for a prompt only`);
    assert.ok(fixture.patterns <= data.version, name);
    assert.ok(fixture.screen.length > 0 && fixture.screen.length <= data.bottomLines, `${name}: the bottom lines only`);
    // The screen, the prompt's words and the note alike; and the file's name is no session's.
    const text = [...fixture.screen, fixture.expect.text ?? "", fixture.note].join("\n");
    assert.doesNotMatch(text, /\/(?:Users|home)\/(?!user\b)[^/\s]+/, `${name}: no one's home folder`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@(?!example\.com)[A-Za-z0-9-]+\.[A-Za-z]{2,}/, `${name}: no address`);
    assert.doesNotMatch(text, /(?<![0-9.])(?!192\.0\.2\.)(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9])/, `${name}: no network address`);
    assert.doesNotMatch(name, /^hm-/, `${name}: not named after a session`);
    seen.add(fixture.expect.readiness);
  }
  assert.deepEqual([...seen].sort(), ["busy", "prompt", "ready", "unknown"], "every readiness has a fixture");
});

test("#534: a clear read shows the CLI at its idle composer by the patterns' ready rules only; a running turn, wrapped or not, does not", () => {
  const data = patterns();
  const readiness = new Map<string, string>([...data.words.map(rule => [rule.id, rule.kind === "footer" ? "ready" : rule.kind] as const),
    ...data.structural.map(rule => [rule.id, rule.kind] as const)]);
  for (const [rule, kind] of readiness) {
    assert.equal(idleComposer({ state: "clear", rule }), kind === "ready", rule);
    for (const state of ["prompt", "unknown"] as const) assert.equal(idleComposer({ state, rule }), false, `${state} ${rule}`);
  }
  // Every screen a fixture holds, as the broker reports it (a ready or busy screen is `clear`): Codex's composer after a
  // turn that ended in an error, which ran no notify, is an idle composer; a running turn's status wrapped by the pane's
  // width, or a busy word in the conversation above an idle composer, is not.
  for (const [name, { expect }] of fixtures()) {
    const state = expect.readiness === "ready" || expect.readiness === "busy" ? "clear" : expect.readiness;
    assert.equal(idleComposer({ state, rule: expect.rule }), expect.readiness === "ready", name);
  }
  for (const name of ["codex-composer-after-error.json", "claude-busy-wrapped.json", "codex-busy-wrapped.json",
    "codex-interrupt-words-in-conversation.json"]) assert.ok(fixtures().some(([file]) => file === name), name);
  // The CLI exited, or a pane too small to show a running turn's status (BrokerPromptCheck): nothing said of the turn.
  assert.equal(idleComposer({ state: "clear", rule: "pane.shell" }), false);
  assert.equal(idleComposer({ state: "clear", rule: "pane.small" }), false);
});
