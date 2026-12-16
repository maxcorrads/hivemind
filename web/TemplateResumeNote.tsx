import { PERMISSION_PROFILE_LABELS } from "../src/shared/permission-profiles.ts";
import type { TemplateResume } from "../src/shared/recorded-launch.ts";

/**
 * What a worker started from a template resumes with (docs/worker-templates.md#resuming-a-template-worker), on its
 * Resume card and in restart recovery: the settings it was running with, or its template's current ones once Human
 * switched, and the switch when the template changed since.
 */
export function TemplateResumeNote({ plan, disabled, onChoose }: {
  plan: TemplateResume;
  disabled?: boolean;
  /** true: the template's current settings; false: the recorded ones. */
  onChoose: (current: boolean) => void;
}) {
  const { settings, changed } = plan;
  const profile = `${PERMISSION_PROFILE_LABELS[settings.permissionProfile]} permissions`;
  return (
    <div className="template-resume">
      <p className="help-p">
        {plan.current
          ? `Resumes with ${plan.label}'s current settings (revision ${settings.revision}), ${profile}.`
          : `Resumes with the settings it was running with: ${plan.label}, revision ${settings.revision}, ${profile}.`}
      </p>
      {changed && (
        <p className="help-p" role="status">
          {`${plan.label} changed since it started (revision ${changed.recorded}, now ${changed.current}). `}
          <button type="button" className="btn" disabled={disabled} onClick={() => onChoose(!plan.current)}>
            {plan.current ? "Use the recorded settings" : "Use the template's current settings"}
          </button>
        </p>
      )}
    </div>
  );
}
