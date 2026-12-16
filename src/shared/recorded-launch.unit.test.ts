import assert from "node:assert/strict";
import { test } from "node:test";
import { readRanSettings, recordedSettings, templateResume, type RecordedTemplateLaunch, type TemplateLaunchSettings } from "./recorded-launch.ts";
import { templateLaunchSnapshot } from "./template-stats.ts";

// Resuming a worker started from a template (docs/worker-templates.md#resuming-a-template-worker): the settings it was
// running with, as its launch recorded them, the profile a relaunch widened included; the template's current ones when
// Human switches. Pure.

const template = (revision: number, spec: Partial<TemplateLaunchSettings> & { label?: string } = {}) => ({ id: "tpl", revision,
  spec: { label: "Codex", software: "codex", model: "gpt-6-sol", effort: "high", extraFlags: "--search", permissionProfile: "development" as const,
    accountId: "xw", ...spec } });
const settings = (revision: number, patch: Partial<TemplateLaunchSettings> = {}): TemplateLaunchSettings => ({ revision, software: "codex",
  model: "gpt-6-sol", effort: "high", extraFlags: "--search", permissionProfile: "development", accountId: "xw", ...patch });
const entry = (patch: Partial<RecordedTemplateLaunch> = {}): RecordedTemplateLaunch => ({ templateId: "tpl", label: "Codex",
  recorded: { ...settings(2), templateProfile: "development" }, current: settings(2), ...patch });

test("a launch's snapshot records every setting a resume needs, and a resume reads them back", () => {
  const raw = templateLaunchSnapshot(template(2));
  assert.deepEqual(recordedSettings(raw, null, null), { ...settings(2), templateProfile: "development" });
  // A launch request's session profile wins: a relaunch may have widened it.
  assert.deepEqual(recordedSettings(raw, "full", null), { ...settings(2, { permissionProfile: "full" }), templateProfile: "development" });
  // A template saved before profiles and accounts: Unmanaged and Auto.
  const bare = templateLaunchSnapshot({ id: "tpl", revision: 1, spec: { label: "Codex", software: "codex", model: "", effort: "" } });
  assert.deepEqual(recordedSettings(bare, null, null), { revision: 1, software: "codex", model: "", effort: "", extraFlags: "",
    permissionProfile: "unmanaged", templateProfile: "unmanaged", accountId: null });
});

test("a snapshot from before resumes read it takes what it lacks from the template; one without a revision is no record", () => {
  const older = JSON.stringify({ id: "tpl", label: "Codex", revision: 2, software: "codex", model: "gpt-6-sol", effort: "high" });
  assert.deepEqual(recordedSettings(older, null, template(2)), { ...settings(2), templateProfile: "development" });
  assert.deepEqual(recordedSettings(older, "read-only", template(3, { extraFlags: "", accountId: null, permissionProfile: "full" })),
    { ...settings(2, { extraFlags: "", accountId: null, permissionProfile: "read-only" }), templateProfile: "full" });
  assert.equal(recordedSettings(JSON.stringify({ id: "tpl", label: "Codex" }), null, template(2)), null);
  assert.equal(recordedSettings(null, null, template(2)), null);
  assert.equal(recordedSettings("{", null, template(2)), null);
});

test("a resume uses the recorded settings; the template's current ones only when Human switches, and only when they launch differently", () => {
  const changed = entry({ current: settings(3, { model: "gpt-6-terra", permissionProfile: "full" }) });
  const recorded = templateResume(changed)!;
  assert.deepEqual(recorded, { settings: settings(2), label: "Codex", changed: { recorded: 2, current: 3 }, current: false });
  assert.deepEqual(templateResume(changed, { useCurrent: true }),
    { settings: settings(3, { model: "gpt-6-terra", permissionProfile: "full" }), label: "Codex", changed: { recorded: 2, current: 3 },
      current: true });
  // A revision that changed only the label launches alike: nothing to switch to.
  const relabelled = templateResume(entry({ current: settings(3) }), { useCurrent: true })!;
  assert.equal(relabelled.changed, null);
  assert.equal(relabelled.current, false);
  assert.equal(relabelled.settings.revision, 2);
});

test("a resume keeps the profile its session ran with, a relaunch's wider one included: Human's resume is not capped", () => {
  const widened = entry({ recorded: { ...settings(2, { permissionProfile: "full" }), templateProfile: "read-only" },
    current: settings(3, { permissionProfile: "read-only", model: "gpt-6-terra" }) });
  assert.equal(templateResume(widened)!.settings.permissionProfile, "full");
  // The template's own profile is what tells revisions apart: the widened session is not a change of the template.
  assert.deepEqual(templateResume(entry({ recorded: { ...settings(2, { permissionProfile: "full" }), templateProfile: "development" },
    current: settings(3) }))!.changed, null);
  assert.equal(templateResume(widened, { useCurrent: true })!.settings.permissionProfile, "read-only");
});

test("what a resume from this Mac ran is newer than the record only after a switch; nothing recorded runs the template now", () => {
  const ran = { templateId: "tpl", ...settings(3, { model: "gpt-6-terra" }) };
  const switched = templateResume(entry({ current: settings(3, { model: "gpt-6-terra" }) }), { ran })!;
  assert.deepEqual([switched.settings.revision, switched.changed], [3, null], "it runs the current settings already");
  // A launch the server recorded since wins, and so does another template's.
  assert.equal(templateResume(entry({ recorded: { ...settings(4), templateProfile: "development" }, current: settings(4) }), { ran })!
    .settings.revision, 4);
  assert.equal(templateResume(entry(), { ran: { ...ran, templateId: "other" } })!.settings.revision, 2);
  assert.deepEqual(templateResume(entry({ recorded: null, current: settings(5) })),
    { settings: settings(5), label: "Codex", changed: null, current: false });
  assert.equal(templateResume(entry({ recorded: null, current: null })), null);
});

test("a card's stored settings are read field by field", () => {
  const ran = { templateId: "tpl", ...settings(2) };
  assert.deepEqual(readRanSettings(JSON.parse(JSON.stringify(ran))), ran);
  assert.equal(readRanSettings({ ...ran, permissionProfile: "root" }), undefined);
  assert.equal(readRanSettings({ ...ran, revision: 0 }), undefined);
  assert.equal(readRanSettings(undefined), undefined);
  assert.deepEqual(Object.keys(readRanSettings({ ...ran, extra: "dropped" })!).sort(), Object.keys(ran).sort());
});
