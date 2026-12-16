import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeSettings, newestRecord, recordedSettings, recordKey, resumedLaunchSchema, resumedRecord, resumedRecordJson, templateResume,
  type RecordedTemplateLaunch, type TemplateLaunchSettings,
} from "./recorded-launch.ts";
import { templateLaunchSnapshot } from "./template-stats.ts";

// Resuming a worker started from a template (docs/worker-templates.md#resuming-a-template-worker): the settings it was
// running with, as its latest launch recorded them field by field, the profile a relaunch widened included; the
// template's current ones only when Human chooses them; never a guess. Pure.

const template = (revision: number, spec: Partial<TemplateLaunchSettings> & { label?: string } = {}) => ({ id: "tpl", revision,
  spec: { label: "Codex", software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", permissionProfile: "development" as const,
    accountId: "xw", ...spec } });
const settings = (revision: number, patch: Partial<TemplateLaunchSettings> = {}): TemplateLaunchSettings => ({ revision, software: "codex",
  model: "gpt-6-sol", effort: "high", extraFlags: "--search", permissionProfile: "development", accountId: "xw", ...patch });
const entry = (patch: Partial<RecordedTemplateLaunch> = {}): RecordedTemplateLaunch => ({ templateId: "tpl", label: "Codex",
  recorded: { ...settings(2), at: 10, source: "launch" }, current: settings(2), ...patch });
const record = (raw: string | null, extra: { session?: "full" | null; template?: ReturnType<typeof template> | null } = {}) =>
  recordedSettings({ raw, session: extra.session ?? null, template: extra.template ?? null, at: 10, source: "launch" });

test("a launch's snapshot records every setting a resume needs, and a resume reads them back", () => {
  const raw = templateLaunchSnapshot(template(2));
  assert.deepEqual(record(raw), { ...settings(2), at: 10, source: "launch" });
  // A launch request's session profile wins: a relaunch may have widened it.
  assert.equal(record(raw, { session: "full" })!.permissionProfile, "full");
  // A template saved before profiles and accounts: Unmanaged and Auto, as it ran.
  const bare = templateLaunchSnapshot({ id: "tpl", revision: 1, spec: { label: "Codex", software: "codex", model: "", effort: "" } });
  assert.deepEqual(completeSettings(record(bare)), { revision: 1, software: "codex", model: "", effort: "", extraFlags: "",
    permissionProfile: "unmanaged", accountId: null });
});

test("an older snapshot keeps each field from its own source: never another revision's, and a known session profile stays", () => {
  const older = JSON.stringify({ id: "tpl", label: "Codex", revision: 2, software: "codex", model: "gpt-6-sol", effort: "high" });
  // Its revision is still the template's: the missing fields are that revision's, the same.
  assert.deepEqual(completeSettings(record(older, { template: template(2) })), settings(2));
  // The template moved on: what the snapshot lacks is not taken from another revision, so the record is partial.
  const moved = record(older, { session: "full", template: template(3, { software: "claude", extraFlags: "", accountId: null }) })!;
  assert.deepEqual(moved, { revision: 2, software: "codex", model: "gpt-6-sol", effort: "high", permissionProfile: "full", at: 10, source: "launch" });
  assert.equal(completeSettings(moved), null);
  // A snapshot of id and label only (Hivemind 0.11.0), or unreadable, still keeps the session's profile.
  assert.deepEqual(record(JSON.stringify({ id: "tpl", label: "Codex" }), { session: "full", template: template(2) }),
    { permissionProfile: "full", at: 10, source: "launch" });
  assert.deepEqual(record("{", { session: "full" }), { permissionProfile: "full", at: 10, source: "launch" });
  assert.equal(record(null), null);
  // A field that is off is left out, not guessed.
  assert.deepEqual(record(JSON.stringify({ revision: 2, software: "", model: 5, effort: "high", permissionProfile: "root" })),
    { revision: 2, effort: "high", at: 10, source: "launch" });
});

test("a resume from the apps is recorded whole and read back; the newest record wins", () => {
  const raw = resumedRecordJson(settings(3, { model: "gpt-6-terra" }), 20);
  assert.deepEqual(resumedRecord(raw), { ...settings(3, { model: "gpt-6-terra" }), at: 20, source: "resume" });
  assert.equal(resumedRecord(JSON.stringify({ at: 20, settings: { ...settings(3), permissionProfile: "root" } })), null);
  assert.equal(resumedRecord(null), null);
  assert.equal(resumedLaunchSchema.safeParse({ ...settings(3), extra: 1 }).success, false);
  const launch = record(templateLaunchSnapshot(template(2)))!;
  assert.equal(newestRecord([launch, resumedRecord(raw), null])!.source, "resume");
  assert.equal(newestRecord([{ ...launch, at: 30 }, resumedRecord(raw)])!.source, "launch");
  assert.equal(newestRecord([null, null]), null);
});

test("a resume runs the recorded settings, its widened profile too; the template's current ones only when Human chooses them", () => {
  const widened = entry({ recorded: { ...settings(2, { permissionProfile: "full" }), at: 10, source: "launch" },
    current: settings(3, { model: "gpt-6-terra", permissionProfile: "read-only" }) });
  const plan = templateResume(widened);
  assert.deepEqual(plan, { label: "Codex", settings: settings(2, { permissionProfile: "full" }), partial: false,
    changed: { recorded: 2, current: 3 }, current: false, currentRevision: 3, recordedProfile: "full" });
  assert.deepEqual(templateResume(widened, { useCurrent: true }).settings, settings(3, { model: "gpt-6-terra", permissionProfile: "read-only" }));
  // Another revision is a change, whatever it changed: the notice is the revision's.
  assert.deepEqual(templateResume(entry({ current: settings(3) })).changed, { recorded: 2, current: 3 });
  // The same revision: nothing to choose, and choosing changes nothing.
  assert.equal(templateResume(entry(), { useCurrent: true }).current, false);
});

test("a record that cannot be rebuilt runs nothing until Human chooses the template's current settings", () => {
  const partial = entry({ recorded: { revision: 2, software: "codex", model: "", effort: "", permissionProfile: "full", at: 10, source: "launch" },
    current: settings(3) });
  const waiting = templateResume(partial);
  assert.deepEqual([waiting.settings, waiting.partial, waiting.changed, waiting.recordedProfile], [null, true, null, "full"]);
  assert.deepEqual(templateResume(partial, { useCurrent: true }).settings, settings(3));
  // Nothing recorded at all: the same choice.
  assert.equal(templateResume(entry({ recorded: null, current: settings(5) })).settings, null);
  // Nothing recorded and the template deleted: nothing to choose.
  const gone = templateResume(entry({ recorded: null, current: null }), { useCurrent: true });
  assert.deepEqual([gone.settings, gone.currentRevision], [null, null]);
  // A complete record runs even once its template was deleted.
  assert.deepEqual(templateResume(entry({ current: null })).settings, settings(2));
});

test("a switch holds only for the record it was chosen for", () => {
  const before = entry({ current: settings(3) });
  assert.equal(recordKey(before), recordKey(entry({ current: settings(3, { model: "other" }) })));
  assert.notEqual(recordKey(before), recordKey(entry({ current: settings(4) })), "the template changed again");
  assert.notEqual(recordKey(before), recordKey(entry({ recorded: { ...settings(3), at: 11, source: "resume" }, current: settings(3) })));
  assert.equal(recordKey(undefined), "");
});
