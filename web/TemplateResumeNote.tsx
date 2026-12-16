import { effectiveSoftware, softwareFamily } from "../src/shared/launch-prompt.ts";
import { PERMISSION_PROFILE_LABELS, permissionProfileSummary } from "../src/shared/permission-profiles.ts";
import type { TemplateResume } from "../src/shared/recorded-launch.ts";

/**
 * What a worker started from a template resumes with (docs/worker-templates.md#resuming-a-template-worker), on its
 * Resume card and in restart recovery: the settings it was running with, or its template's current ones once Human
 * chose them; the choice when the template changed since, or when its record cannot be rebuilt.
 */
export function TemplateResumeNote({ plan, disabled, onChoose }: {
  plan: TemplateResume;
  disabled?: boolean;
  /** true: the template's current settings; false: the recorded ones. */
  onChoose: (current: boolean) => void;
}) {
  const { settings, changed } = plan;
  // What the profile does for its CLI: one that CLI does not get says so.
  const profile = settings
    ? permissionProfileSummary(effectiveSoftware(settings.software), softwareFamily(settings.software), settings.permissionProfile)
    : null;
  const useCurrent = (
    <button type="button" className="btn" disabled={disabled} onClick={() => onChoose(true)}>Use the template's current settings</button>
  );
  if (!settings) {
    const ran = plan.recordedProfile ? `, with ${PERMISSION_PROFILE_LABELS[plan.recordedProfile]} permissions` : "";
    return (
      <div className="template-resume">
        <p className="help-p" role="status">
          {plan.currentRevision === null
            ? `Its launch did not record every setting it ran${ran}, and ${plan.label} was deleted: it cannot resume from here.`
            : `Its launch did not record every setting it ran${ran}, so they cannot be rebuilt. `}
          {plan.currentRevision !== null && useCurrent}
        </p>
      </div>
    );
  }
  return (
    <div className="template-resume">
      <p className="help-p">
        {plan.current
          ? `Resumes with ${plan.label}'s current settings (revision ${settings.revision}): ${settings.software}, ${profile}.`
          : `Resumes with the settings it was running with: ${plan.label}, revision ${settings.revision}, ${settings.software}, ${profile}.`}
      </p>
      {changed && (
        <p className="help-p" role="status">
          {`${plan.label} changed since it started (revision ${changed.recorded}, now ${changed.current}). `}
          {plan.current
            ? <button type="button" className="btn" disabled={disabled} onClick={() => onChoose(false)}>Use the recorded settings</button>
            : useCurrent}
        </p>
      )}
    </div>
  );
}
