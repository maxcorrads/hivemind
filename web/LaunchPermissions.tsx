import { ChevronRight } from "lucide-react";
import { softwareFamily } from "../src/shared/launch-prompt.ts";
import {
  CURSOR_HIVEMIND_TOOLS, PERMISSION_PROFILE_DESCRIPTIONS, PERMISSION_PROFILE_LABELS, TEMPLATE_PERMISSION_PROFILES, claudePermissions,
  hivemindToolsApproved, isPermissionProfile, permissionProfileApplied, permissionProfileEffect, type TemplatePermissionProfile,
} from "../src/shared/permission-profiles.ts";

/**
 * What a managed profile leaves out for `software`'s CLI, beside its effect, or null: Cursor gets no approval of
 * Hivemind's own tools from a launch (docs/worker-templates.md#launch-agent).
 */
export function hivemindToolsNote(software: string, profile: TemplatePermissionProfile): string | null {
  const family = softwareFamily(software.trim() || "codex");
  return family === "cursor" && isPermissionProfile(profile) && permissionProfileApplied(family, profile) &&
    !hivemindToolsApproved(family, profile) ? CURSOR_HIVEMIND_TOOLS : null;
}

/**
 * Launch agent's **Permissions** (docs/worker-templates.md#launch-agent): every worker template profile, and Unmanaged,
 * whatever the project's permission maximum (that limits brains only), with what the chosen one does for the Software's
 * CLI. `value` is what the launch runs with.
 */
export function LaunchPermissions(props: {
  software: string; value: TemplatePermissionProfile; note?: string | null; onChange: (profile: TemplatePermissionProfile) => void;
}) {
  const { software, value } = props;
  const family = softwareFamily(software.trim() || "codex");
  return (
    <>
      <label>
        Permissions
        <select value={value} aria-describedby="launch-permission-help"
          onChange={(event) => props.onChange(event.target.value as TemplatePermissionProfile)}>
          {TEMPLATE_PERMISSION_PROFILES.map((profile) => (
            <option key={profile} value={profile}>{PERMISSION_PROFILE_LABELS[profile]}</option>
          ))}
        </select>
      </label>
      <p className="help-p" id="launch-permission-help">
        {/* A profile its CLI does not get promises nothing: only the effect, which says so, is shown. */}
        {permissionProfileApplied(family, value) ? `${PERMISSION_PROFILE_DESCRIPTIONS[value]} ` : ""}
        {permissionProfileEffect(family, value)}
        {hivemindToolsNote(software, value) && ` ${hivemindToolsNote(software, value)}`}
        {props.note && ` ${props.note}`}
      </p>
      {isPermissionProfile(value) && family === "claude" && (
        <details className="settings-disclosure sheet-disclosure">
          <summary><ChevronRight size={14} aria-hidden="true" /><span>Claude's permission rules</span></summary>
          <section className="launch-preview" aria-label="Claude's permission rules">
            <pre className="launch-pre">{JSON.stringify({ permissions: claudePermissions(value) }, null, 2)}</pre>
          </section>
        </details>
      )}
    </>
  );
}
