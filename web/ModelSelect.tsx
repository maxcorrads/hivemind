import { useState } from "react";
import { modelChoiceGroups, parseChoiceId, selectedChoiceId } from "../src/shared/launch-models.ts";
import { CODEX_ONLY_EFFORTS, EFFORTS, effectiveSoftware, sanitizeModel, softwareFamily } from "../src/shared/launch-prompt.ts";

/** The select value that switches the picker to a model typed by hand. */
export const CUSTOM_MODEL = "custom-model";

function modelError(model: string): string {
  try {
    sanitizeModel(model);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The model and effort picker of the Launch sheet and the worker template editor. */
export function ModelSelect({
  software,
  model,
  effort,
  inherit,
  onChange,
}: {
  software: string;
  model: string;
  effort: string;
  inherit?: string;
  onChange: (next: { model: string; effort: string }) => void;
}) {
  const alias = effectiveSoftware(software);
  const family = softwareFamily(alias);
  const groups = modelChoiceGroups(alias);
  const value = selectedChoiceId(alias, model, effort);
  const known = new Set(groups.flatMap((g) => g.choices.map((c) => c.id)));
  // A model that is in no list (typed by hand, or saved before the list changed) opens as custom.
  const [customPicked, setCustomPicked] = useState(false);
  const custom = customPicked || (value !== "" && !known.has(value));
  // Cursor folds the effort into the model slug, and OpenCode does not take one.
  const takesEffort = family !== "cursor" && family !== "opencode";
  const efforts = EFFORTS.filter((level) => family === "codex" || !CODEX_ONLY_EFFORTS.has(level));
  const error = custom && model.trim() ? modelError(model) : "";
  return (
    <>
      <label>
        Model
        <select
          value={custom ? CUSTOM_MODEL : value}
          onChange={(e) => {
            const id = e.target.value;
            if (id === CUSTOM_MODEL) {
              setCustomPicked(true);
              return;
            }
            setCustomPicked(false);
            if (!id) {
              onChange({ model: "", effort: "" });
              return;
            }
            const hit = groups.flatMap((g) => g.choices).find((c) => c.id === id);
            onChange(hit ? { model: hit.model, effort: hit.effort } : parseChoiceId(id));
          }}
        >
          <option value="">{inherit ? `same as above (${inherit})` : "default"}</option>
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.choices.map((choice) => (
                <option key={`${group.label}:${choice.id}`} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </optgroup>
          ))}
          <option value={CUSTOM_MODEL}>Custom model…</option>
        </select>
      </label>
      {custom && (
        <>
          <label>
            Custom model
            <input
              className="mono"
              value={model}
              onChange={(e) => {
                // Typing keeps the field open even when the text is empty or matches a listed model.
                setCustomPicked(true);
                onChange({ model: e.target.value, effort });
              }}
              placeholder="the model name the CLI takes, e.g. gpt-6.4-astra"
              aria-invalid={error ? true : undefined}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          {error && <p className="help-p" role="alert">{error}</p>}
          {takesEffort && (
            <label>
              Effort
              <select value={effort} onChange={(e) => onChange({ model, effort: e.target.value })}>
                <option value="">default</option>
                {effort && !(efforts as readonly string[]).includes(effort) && <option value={effort}>{effort}</option>}
                {efforts.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
    </>
  );
}
