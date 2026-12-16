import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_LAUNCH_PROFILE, DEFAULT_PROJECT_MAXIMUM, DEFAULT_TEMPLATE_PROFILE, PERMISSION_PROFILES, PERMISSION_PROFILE_DESCRIPTIONS,
  PERMISSION_PROFILE_LABELS, TEMPLATE_PERMISSION_PROFILES, cappedPermissionProfile, claudePermissions, claudeSettingsWithProfile,
  isPermissionProfile, isTemplatePermissionProfile, launchPermissionProfile, launchPermissionProfiles, PERMISSION_PROFILE_ENV,
  permissionFlagConflict, permissionProfileApplication,
  permissionProfileApplied, permissionProfileEffect, permissionProfileFlags, permissionProfileRank, permissionProfileSummary,
  templatePermissionProfile,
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

test("a launch's profile reaches Hivemind's MCP process by one variable, which only a profile name sets", () => {
  assert.equal(PERMISSION_PROFILE_ENV, "HIVEMIND_PERMISSION_PROFILE");
  for (const profile of TEMPLATE_PERMISSION_PROFILES) assert.equal(launchPermissionProfile({ HIVEMIND_PERMISSION_PROFILE: profile }), profile);
  for (const value of [undefined, "", "Read-only", "everything"]) assert.equal(launchPermissionProfile({ HIVEMIND_PERMISSION_PROFILE: value }), undefined);
});

test("Launch agent offers the profiles up to the project's maximum, then Unmanaged, and caps a wider one at the maximum", () => {
  assert.equal(DEFAULT_LAUNCH_PROFILE, "unmanaged", "a launch passes nothing until Human picks a profile, as before profiles");
  assert.deepEqual(launchPermissionProfiles("read-only"), ["read-only", "unmanaged"]);
  assert.deepEqual(launchPermissionProfiles("development"), ["read-only", "development", "unmanaged"]);
  assert.deepEqual(launchPermissionProfiles("full"), ["read-only", "development", "full", "unmanaged"]);
  assert.equal(cappedPermissionProfile("full", "development"), "development");
  assert.equal(cappedPermissionProfile("development", "read-only"), "read-only");
  assert.equal(cappedPermissionProfile("read-only", "full"), "read-only", "a narrower profile stays");
  for (const maximum of PERMISSION_PROFILES) {
    assert.equal(cappedPermissionProfile("unmanaged", maximum), "unmanaged", "Unmanaged passes nothing, so there is nothing to cap");
    for (const profile of TEMPLATE_PERMISSION_PROFILES) assert.ok(launchPermissionProfiles(maximum).includes(cappedPermissionProfile(profile, maximum)));
  }
});

test("Claude's permissions: nothing asks below Full, Hivemind's tools are always allowed, and Read-only has no shell and no file edits", () => {
  const readOnly = claudePermissions("read-only"), development = claudePermissions("development"), full = claudePermissions("full");
  assert.equal(readOnly.defaultMode, "dontAsk");
  assert.equal(development.defaultMode, "dontAsk");
  assert.deepEqual(full, { defaultMode: "bypassPermissions" }, "Full adds no rule of its own");
  for (const permissions of [readOnly, development]) {
    assert.ok(permissions.allow!.includes("mcp__hivemind"), "the worker can always join and report");
    assert.ok(permissions.allow!.includes("Read"));
    for (const folder of ["~/.ssh", "~/.aws", "~/.gnupg", "~/.hivemind", "~/.hivemind-backups", "~/Library/Application Support/Hivemind"])
      assert.ok(permissions.deny!.includes(`Read(${folder}/**)`), `${folder} is kept from the file tools`);
  }
  for (const tool of ["Edit", "Write", "NotebookEdit"]) {
    assert.ok(readOnly.deny!.includes(tool) && !readOnly.allow!.includes(tool), `Read-only denies ${tool}`);
    assert.ok(development.allow!.includes(tool) && !development.deny!.includes(tool), `Development allows ${tool}`);
  }
  // A command rule cannot tell reading from writing (`git diff --output=<file>` writes): Read-only has no Bash at all,
  // and a deny rule also outweighs any allow rule for Bash, the user's own included.
  assert.ok(readOnly.deny!.includes("Bash"), "Read-only denies the shell outright");
  assert.deepEqual(readOnly.allow!.filter(rule => rule.startsWith("Bash")), [], "and allows no command");
  // Development's limits, as the editor and docs state them: Bash whole, sudo refused only as a command pattern, and the
  // credential folders kept from the file tools only.
  assert.ok(development.allow!.includes("Bash") && development.deny!.includes("Bash(sudo *)"));
  assert.ok(development.deny!.includes("Edit(~/.ssh/**)"));
  assert.deepEqual(development.deny!.filter(rule => rule.startsWith("Bash")), ["Bash(sudo *)"], "no other command is refused");
});

test("the settings file keeps whatever the launch already had and only adds the profile's permissions", () => {
  const tap = { statusLine: { type: "command", command: "/bin/sh tap status" },
    hooks: { StopFailure: [{ matcher: "rate_limit", hooks: [{ type: "command", command: "/bin/sh tap limit-error" }] }] } };
  const original = structuredClone(tap);
  const merged = claudeSettingsWithProfile(tap, "development");
  assert.deepEqual(tap, original, "the base is not changed");
  assert.deepEqual(merged, { ...tap, permissions: claudePermissions("development") });

  // Rules the base already had stay, ours follow, and the mode is the profile's. An allow rule for a command stays
  // written but cannot run under Read-only: Claude checks the deny rules first, and Read-only denies Bash.
  const withRules = claudeSettingsWithProfile({ permissions: { defaultMode: "plan", allow: ["Bash(make *)", "Read"], deny: ["WebFetch"],
    additionalDirectories: ["/data"] } }, "read-only");
  const permissions = withRules.permissions as { defaultMode: string; allow: string[]; deny: string[]; additionalDirectories: string[] };
  assert.equal(permissions.defaultMode, "dontAsk");
  assert.deepEqual(permissions.allow.slice(0, 2), ["Bash(make *)", "Read"]);
  assert.equal(permissions.allow.filter(rule => rule === "Read").length, 1, "no rule twice");
  assert.equal(permissions.deny[0], "WebFetch");
  assert.ok(permissions.deny.includes("Edit") && permissions.deny.includes("Bash"), "the inherited Bash(make *) is outweighed");
  assert.deepEqual(permissions.additionalDirectories, ["/data"]);

  assert.deepEqual(claudeSettingsWithProfile({ permissions: { deny: ["Bash(curl *)"] } }, "full"),
    { permissions: { defaultMode: "bypassPermissions", deny: ["Bash(curl *)"] } }, "Full never drops a deny rule");
  for (const base of [null, undefined, "{}", [], 3])
    assert.deepEqual(claudeSettingsWithProfile(base, "full"), { permissions: { defaultMode: "bypassPermissions" } });
});

test("Codex gets its sandbox and never asks; Cursor what its CLI has; another CLI nothing", () => {
  // Hivemind's tools are approved, and its MCP process learns the profile (docs/worker-templates.md#launch-agent).
  const mcp = (profile: string) =>
    `-c mcp_servers.hivemind.default_tools_approval_mode=approve -c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=${profile}`;
  assert.equal(permissionProfileFlags("codex", "read-only"), `-s read-only -a never ${mcp("read-only")}`);
  assert.equal(permissionProfileFlags("codex", "development"), "-s workspace-write -c sandbox_workspace_write.network_access=true " +
    `-c 'sandbox_workspace_write.writable_roots=[".git"]' -a never ${mcp("development")}`, "Development can fetch and commit inside the project");
  assert.equal(permissionProfileFlags("codex", "full"), `-s danger-full-access -a never ${mcp("full")}`);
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
  assert.match(permissionProfileEffect("claude", "development"), /Bash is not sandboxed: a command reaches every file you can/);
  assert.match(permissionProfileEffect("claude", "read-only"), /no Bash and no file edits/);
  assert.equal(permissionProfileEffect("codex", "full"), "Codex runs without a sandbox and never asks.");
  assert.match(permissionProfileEffect("codex", "development"), /workspace-write sandbox, with the network and the project's \.git folder writable/);
  assert.match(permissionProfileEffect("cursor", "full"), /\(--force\)\.$/);
  assert.match(permissionProfileEffect("cursor", "read-only"), /^Not applied: Cursor's CLI has no read-only sandbox, so nothing is passed and the worker can change files\.$/);
  assert.match(permissionProfileEffect("other", "full"), /^Not applied/);
});

test("where templates are picked, a profile its CLI does not get says so", () => {
  assert.equal(permissionProfileApplied("cursor", "read-only"), false);
  assert.equal(permissionProfileApplied("other", "development"), false);
  assert.equal(permissionProfileApplied("cursor", "development"), true);
  assert.equal(permissionProfileApplied("codex", "unmanaged"), true, "Unmanaged promises nothing, so nothing is unapplied");
  assert.equal(permissionProfileSummary("agent", "cursor", "read-only"), "Read-only permissions (not applied to agent)");
  assert.equal(permissionProfileSummary("gemini", "other", "full"), "Full permissions (not applied to gemini)");
  assert.equal(permissionProfileSummary("codex", "codex", "read-only"), "Read-only permissions");
  assert.equal(permissionProfileSummary("codex", "codex", "unmanaged"), "Unmanaged permissions");
});

test("a managed profile and a CLI flag that sets permissions disagree; without a profile any flag passes", () => {
  const conflict = (family: Parameters<typeof permissionFlagConflict>[0], flags: string) => permissionFlagConflict(family, flags, "development");
  assert.match(conflict("claude", "--verbose --dangerously-skip-permissions")!, /\(--dangerously-skip-permissions\): remove it, or choose the Unmanaged permission profile/);
  assert.match(conflict("claude", "--permission-mode=plan")!, /\(--permission-mode\)/);
  assert.match(conflict("claude", "--settings /tmp/own.json")!, /\(--settings\)/);
  // Leaving out the user's or local settings would leave out their deny rules too.
  assert.match(conflict("claude", "--setting-sources project")!, /\(--setting-sources\)/);
  assert.match(conflict("claude", "--verbose --setting-sources=project,local")!, /\(--setting-sources\)/);
  assert.equal(conflict("claude", "--verbose --add-dir ../shared --allowedTools WebSearch"), null, "flags that only add stay");
  for (const flag of ["-s read-only", "--sandbox=read-only", "-a on-request", "--ask-for-approval never", "--full-auto", "--yolo",
    "--dangerously-bypass-approvals-and-sandbox", "--approve-for-me"]) assert.ok(conflict("codex", flag), flag);
  for (const flag of ["-c sandbox_mode=danger-full-access", "--config=approval_policy=on-request", "-c sandbox_workspace_write.network_access=false",
    "-c 'sandbox_workspace_write.writable_roots=[\"/\"]'", "-c mcp_servers.hivemind.default_tools_approval_mode=prompt"]) {
    assert.match(conflict("codex", flag) ?? "", /CLI flags set permissions themselves \((sandbox_mode|approval_policy|sandbox_workspace_write\.\w+|mcp_servers\.hivemind\.default_tools_approval_mode)\)/, flag);
  }
  // The profile Hivemind's MCP process learns is the launch's to set too.
  assert.match(conflict("codex", "-c mcp_servers.hivemind.env.HIVEMIND_PERMISSION_PROFILE=full") ?? "",
    /\(mcp_servers\.hivemind\.env\.HIVEMIND_PERMISSION_PROFILE\)/);
  assert.equal(conflict("codex", "--search -c model_verbosity=low -c mcp_servers.hivemind.tool_timeout_sec=60 -c mcp_servers.hivemind.env.NO_COLOR=1"), null);
  for (const flag of ["--force", "-f", "--yolo", "--sandbox disabled", "--mode plan", "--plan", "--auto-review"]) assert.ok(conflict("cursor", flag), flag);
  assert.equal(conflict("other", "--yolo --force"), null, "an unknown CLI gets nothing from a profile, so nothing can disagree");
  for (const profile of ["unmanaged", null, undefined] as const)
    assert.equal(permissionFlagConflict("codex", "--dangerously-bypass-approvals-and-sandbox", profile), null);
});
