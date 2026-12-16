import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PROJECT_MAXIMUM, DEFAULT_TEMPLATE_PROFILE, PERMISSION_PROFILES, PERMISSION_PROFILE_DESCRIPTIONS, PERMISSION_PROFILE_LABELS,
  TEMPLATE_PERMISSION_PROFILES, claudePermissions, claudeSettingsWithProfile, effectivePermissionProfile, isPermissionProfile,
  isTemplatePermissionProfile, permissionFlagConflict, permissionProfileApplication, permissionProfileEffect, permissionProfileFlags,
  permissionProfileRank, templatePermissionProfile,
} from "./permission-profiles.ts";

// CLI permission profiles (#426): the profiles, their order, and what each becomes for Claude, Codex and Cursor.

test("the profiles are ordered narrowest first, and unmanaged is a template's choice but not a rank", () => {
  assert.deepEqual([...PERMISSION_PROFILES], ["read-only", "development", "full"]);
  assert.deepEqual([...TEMPLATE_PERMISSION_PROFILES], ["read-only", "development", "full", "unmanaged"]);
  assert.deepEqual(PERMISSION_PROFILES.map(permissionProfileRank), [0, 1, 2]);
  assert.equal(DEFAULT_TEMPLATE_PROFILE, "development");
  assert.equal(DEFAULT_PROJECT_MAXIMUM, "read-only", "nothing is widened until Human raises the maximum");
  for (const profile of TEMPLATE_PERMISSION_PROFILES) {
    assert.ok(PERMISSION_PROFILE_LABELS[profile] && PERMISSION_PROFILE_DESCRIPTIONS[profile].length <= 200);
    assert.equal(isTemplatePermissionProfile(profile), true);
  }
  assert.equal(isPermissionProfile("unmanaged"), false);
  for (const value of ["Full", "", null, undefined, 2]) assert.equal(isTemplatePermissionProfile(value), false);
  assert.equal(templatePermissionProfile({}), "unmanaged", "a template saved before profiles");
  assert.equal(templatePermissionProfile({ permissionProfile: null }), "unmanaged");
  assert.equal(templatePermissionProfile({ permissionProfile: "full" }), "full");
});

test("a relaunch only widens: the wider of the template's profile and the worker's, and never an unmanaged template", () => {
  assert.equal(effectivePermissionProfile("read-only", null), "read-only");
  assert.equal(effectivePermissionProfile("read-only", "development"), "development");
  assert.equal(effectivePermissionProfile("full", "development"), "full", "Human widened the template since");
  assert.equal(effectivePermissionProfile("unmanaged", "full"), "unmanaged");
});

test("Claude's permissions: nothing asks below Full, Hivemind's tools are always allowed, and Read-only cannot change files", () => {
  const readOnly = claudePermissions("read-only"), development = claudePermissions("development"), full = claudePermissions("full");
  assert.equal(readOnly.defaultMode, "dontAsk");
  assert.equal(development.defaultMode, "dontAsk");
  assert.deepEqual(full, { defaultMode: "bypassPermissions" }, "Full adds no rule of its own");
  for (const permissions of [readOnly, development]) {
    assert.ok(permissions.allow!.includes("mcp__hivemind"), "the worker can always join and report");
    assert.ok(permissions.allow!.includes("Read"));
    for (const folder of ["~/.ssh", "~/.aws", "~/.gnupg", "~/.hivemind", "~/Library/Application Support/Hivemind"])
      assert.ok(permissions.deny!.includes(`Read(${folder}/**)`), `${folder} is kept from the file tools`);
  }
  for (const tool of ["Edit", "Write", "NotebookEdit"]) {
    assert.ok(readOnly.deny!.includes(tool) && !readOnly.allow!.includes(tool), `Read-only denies ${tool}`);
    assert.ok(development.allow!.includes(tool) && !development.deny!.includes(tool), `Development allows ${tool}`);
  }
  assert.ok(!readOnly.allow!.includes("Bash") && readOnly.allow!.includes("Bash(git diff *)"), "Read-only runs only a few read commands");
  assert.ok(development.allow!.includes("Bash") && development.deny!.includes("Bash(sudo *)"));
  assert.ok(development.deny!.includes("Edit(~/.ssh/**)"));
});

test("the settings file keeps whatever the launch already had and only adds the profile's permissions", () => {
  const tap = { statusLine: { type: "command", command: "/bin/sh tap status" },
    hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: "/bin/sh tap limit-error" }] }] } };
  const original = structuredClone(tap);
  const merged = claudeSettingsWithProfile(tap, "development");
  assert.deepEqual(tap, original, "the base is not changed");
  assert.deepEqual(merged, { ...tap, permissions: claudePermissions("development") });

  // Rules the base already had stay, ours follow, and the mode is the profile's.
  const withRules = claudeSettingsWithProfile({ permissions: { defaultMode: "plan", allow: ["Bash(make *)", "Read"], deny: ["WebFetch"],
    additionalDirectories: ["/data"] } }, "read-only");
  const permissions = withRules.permissions as { defaultMode: string; allow: string[]; deny: string[]; additionalDirectories: string[] };
  assert.equal(permissions.defaultMode, "dontAsk");
  assert.deepEqual(permissions.allow.slice(0, 2), ["Bash(make *)", "Read"]);
  assert.equal(permissions.allow.filter(rule => rule === "Read").length, 1, "no rule twice");
  assert.equal(permissions.deny[0], "WebFetch");
  assert.ok(permissions.deny.includes("Edit"));
  assert.deepEqual(permissions.additionalDirectories, ["/data"]);

  assert.deepEqual(claudeSettingsWithProfile({ permissions: { deny: ["Bash(curl *)"] } }, "full"),
    { permissions: { defaultMode: "bypassPermissions", deny: ["Bash(curl *)"] } }, "Full never drops a deny rule");
  for (const base of [null, undefined, "{}", [], 3])
    assert.deepEqual(claudeSettingsWithProfile(base, "full"), { permissions: { defaultMode: "bypassPermissions" } });
});

test("Codex gets its sandbox and never asks; Cursor what its CLI has; another CLI nothing", () => {
  const mcp = "-c mcp_servers.hivemind.default_tools_approval_mode=approve";
  assert.equal(permissionProfileFlags("codex", "read-only"), `-s read-only -a never ${mcp}`);
  assert.equal(permissionProfileFlags("codex", "development"), "-s workspace-write -c sandbox_workspace_write.network_access=true " +
    `-c 'sandbox_workspace_write.writable_roots=[".git"]' -a never ${mcp}`, "Development can fetch and commit inside the project");
  assert.equal(permissionProfileFlags("codex", "full"), `-s danger-full-access -a never ${mcp}`);
  assert.equal(permissionProfileFlags("cursor", "read-only"), "", "Cursor's CLI has no read-only setting");
  assert.equal(permissionProfileFlags("cursor", "development"), "--sandbox enabled");
  assert.equal(permissionProfileFlags("cursor", "full"), "--force");
  for (const profile of PERMISSION_PROFILES) {
    assert.equal(permissionProfileFlags("claude", profile), "", "Claude takes a settings file, not flags");
    assert.equal(permissionProfileFlags("other", profile), "");
    assert.equal(permissionProfileApplication("claude", profile), "settings");
    assert.equal(permissionProfileApplication("codex", profile), "flags");
    assert.equal(permissionProfileApplication("other", profile), "none");
  }
  assert.equal(permissionProfileApplication("cursor", "read-only"), "none");
  assert.equal(permissionProfileApplication("cursor", "full"), "flags");
  for (const family of ["claude", "codex", "cursor", "other"] as const) {
    assert.equal(permissionProfileApplication(family, "unmanaged"), "none");
    assert.equal(permissionProfileEffect(family, "unmanaged"), "Nothing is passed to the CLI.");
  }
  for (const profile of PERMISSION_PROFILES)
    assert.match(permissionProfileEffect("claude", profile), new RegExp(`settings file on top of your own settings.*${claudePermissions(profile).defaultMode} mode`));
  assert.match(permissionProfileEffect("claude", "development"), /not sudo or credential folders/);
  assert.equal(permissionProfileEffect("codex", "full"), "Codex runs without a sandbox and never asks.");
  assert.match(permissionProfileEffect("codex", "development"), /workspace-write sandbox, with the network and the project's \.git folder writable/);
  assert.match(permissionProfileEffect("cursor", "full"), /\(--force\)\.$/);
  assert.match(permissionProfileEffect("cursor", "read-only"), /^Not applied: Cursor's CLI has no read-only setting/);
  assert.match(permissionProfileEffect("other", "full"), /^Not applied/);
});

test("a managed profile and a CLI flag that sets permissions disagree; without a profile any flag passes", () => {
  const conflict = (family: Parameters<typeof permissionFlagConflict>[0], flags: string) => permissionFlagConflict(family, flags, "development");
  assert.match(conflict("claude", "--verbose --dangerously-skip-permissions")!, /\(--dangerously-skip-permissions\): remove it, or choose the Unmanaged permission profile/);
  assert.match(conflict("claude", "--permission-mode=plan")!, /\(--permission-mode\)/);
  assert.match(conflict("claude", "--settings /tmp/own.json")!, /\(--settings\)/);
  assert.equal(conflict("claude", "--verbose --add-dir ../shared --allowedTools WebSearch"), null, "flags that only add stay");
  for (const flag of ["-s read-only", "--sandbox=read-only", "-a on-request", "--ask-for-approval never", "--full-auto", "--yolo",
    "--dangerously-bypass-approvals-and-sandbox", "--approve-for-me"]) assert.ok(conflict("codex", flag), flag);
  for (const flag of ["-c sandbox_mode=danger-full-access", "--config=approval_policy=on-request", "-c sandbox_workspace_write.network_access=false",
    "-c 'sandbox_workspace_write.writable_roots=[\"/\"]'", "-c mcp_servers.hivemind.default_tools_approval_mode=prompt"]) {
    assert.match(conflict("codex", flag) ?? "", /CLI flags set permissions themselves \((sandbox_mode|approval_policy|sandbox_workspace_write\.\w+|mcp_servers\.hivemind\.default_tools_approval_mode)\)/, flag);
  }
  assert.equal(conflict("codex", "--search -c model_verbosity=low -c mcp_servers.hivemind.tool_timeout_sec=60"), null);
  for (const flag of ["--force", "-f", "--yolo", "--sandbox disabled", "--mode plan", "--plan", "--auto-review"]) assert.ok(conflict("cursor", flag), flag);
  assert.equal(conflict("other", "--yolo --force"), null, "an unknown CLI gets nothing from a profile, so nothing can disagree");
  for (const profile of ["unmanaged", null, undefined] as const)
    assert.equal(permissionFlagConflict("codex", "--dangerously-bypass-approvals-and-sandbox", profile), null);
});
