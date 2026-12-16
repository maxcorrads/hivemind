import type { Agent } from "../src/shared/types.ts";
import { PERMISSION_PROFILES, PERMISSION_PROFILE_LABELS, type PermissionProfile } from "../src/shared/permission-profiles.ts";
import { api } from "./api.ts";
import { Modal } from "./Modal.tsx";
import type { ProjectSheets } from "./use-sheets.ts";

/**
 * What each maximum lets a brain do when a worker blocks on a permission (docs/worker-templates.md#permissions). It
 * limits brains only: Launch agent offers Human every profile (docs/worker-templates.md#launch-agent).
 */
const PERMISSION_MAXIMUM_HELP: Record<PermissionProfile, string> = {
  "read-only": "When a worker blocks on a permission, its brain asks you. A worker template's own profile is not limited by this.",
  development: "When a worker blocks on a permission, its brain may relaunch it with the Development profile without asking you. For Full it asks.",
  full: "When a worker blocks on a permission, its brain may relaunch it with any wider profile, Full included, without asking you.",
};

export function ProjectSettingsSheet({ form, project, agents, onWorkerTemplates, onAuthorizationRules, refreshSnap, setErr }: {
  form: ProjectSheets;
  /** Slug of the project being edited. */
  project: string;
  agents: Agent[];
  onWorkerTemplates: () => void;
  /** Opens what the project's agents may do without asking Human (docs/authorization-rules.md). */
  onAuthorizationRules: () => void;
  refreshSnap: () => Promise<unknown>;
  setErr: (error: string) => void;
}) {
  const { setEditingProject, newProjectName, setNewProjectName, newProjectTree, setNewProjectTree,
    projectMaximum, setProjectMaximum, projectMaximumRead, projectDeleteConfirm, setProjectDeleteConfirm, deletingProject, setDeletingProject } = form;
  const editingBusy = agents.filter((a) => a.role !== "human" && a.project === project && a.online);
  const canDeleteProject =
    !deletingProject &&
    projectDeleteConfirm.trim().toLowerCase() === project &&
    editingBusy.length === 0;
  const close = () => {
    setEditingProject(null);
    setProjectDeleteConfirm("");
  };

  return (
    <Modal onClose={close}>
      <form
        className="sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          api
            .updateProject(project, {
              name: newProjectName.trim(),
              worktree: newProjectTree.trim() || null,
              // Sent only when changed, against the value the sheet read: a sheet opened before another one lowered
              // the maximum cannot put it back.
              ...(projectMaximum !== projectMaximumRead
                ? { maxPermissionProfile: projectMaximum, expectedMaxPermissionProfile: projectMaximumRead } : {}),
            })
            .then(async () => {
              close();
              await refreshSnap();
            })
            .catch((ex) => setErr(String(ex.message || ex)));
        }}
      >
        <h2>Project {project}</h2>
        <button type="button" className="text-btn" onClick={onWorkerTemplates}>Worker templates…</button>
        <button type="button" className="text-btn" onClick={onAuthorizationRules}>Authorization rules…</button>
        <label>
          Name
          <input value={newProjectName} onChange={(e) => setNewProjectName(e.target.value)} autoFocus />
        </label>
        <label>
          Worktree
          <input value={newProjectTree} onChange={(e) => setNewProjectTree(e.target.value)} placeholder="absolute path" />
        </label>
        <p className="help-p">Join from this path, or pass project={project}. Agents cannot see other projects.</p>
        <label>
          Permission maximum
          <select value={projectMaximum} aria-describedby="project-permission-help"
            onChange={(e) => setProjectMaximum(e.target.value as PermissionProfile)}>
            {PERMISSION_PROFILES.map((profile) => (
              <option key={profile} value={profile}>
                {PERMISSION_PROFILE_LABELS[profile]}{profile === PERMISSION_PROFILES[0] ? " (brains widen nothing)" : ""}
              </option>
            ))}
          </select>
        </label>
        <p className="help-p" id="project-permission-help">
          {PERMISSION_MAXIMUM_HELP[projectMaximum]} It limits brains only: in Launch agent you may pick any profile.
        </p>
        <div className="row">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Save
          </button>
        </div>
        <div className="danger-block">
          <p className="help-p">
            Deletes this hive (channels, mail, roster). Does not touch the worktree.
          </p>
          {editingBusy.length > 0 && (
            <p className="help-p">
              Cannot delete while {editingBusy.map((a) => a.name).join(", ")}{" "}
              {editingBusy.length === 1 ? "is" : "are"} still online or waiting.
            </p>
          )}
          <label>
            Type {project} to delete
            <input
              value={projectDeleteConfirm}
              onChange={(e) => setProjectDeleteConfirm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault();
              }}
              autoComplete="off"
            />
          </label>
          <div className="row">
            <button
              type="button"
              className="danger"
              disabled={!canDeleteProject}
              onClick={() => {
                setDeletingProject(true);
                api
                  .deleteProject(project)
                  .then(async () => {
                    close();
                    await refreshSnap();
                  })
                  .catch((ex) => setErr(String(ex.message || ex)))
                  .finally(() => setDeletingProject(false));
              }}
            >
              Delete project
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

export function CreateProjectSheet({ form, refreshSnap, onCreated, setErr }: {
  form: ProjectSheets;
  refreshSnap: () => Promise<unknown>;
  /** Opens the new project, once the refreshed snapshot has it. */
  onCreated: (slug: string) => void;
  setErr: (error: string) => void;
}) {
  const { setCreatingProject, newProjectName, setNewProjectName, newProjectSlug, setNewProjectSlug,
    newProjectTree, setNewProjectTree } = form;
  return (
    <Modal onClose={() => setCreatingProject(false)}>
      <form
        className="sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          api
            .createProject(newProjectName.trim(), newProjectSlug.trim() || undefined, newProjectTree.trim() || undefined)
            .then(async ({ project }) => {
              setCreatingProject(false);
              setNewProjectName("");
              setNewProjectSlug("");
              setNewProjectTree("");
              await refreshSnap();
              onCreated(project.slug);
            })
            .catch((ex) => setErr(String(ex.message || ex)));
        }}
      >
        <h2>New project</h2>
        <label>
          Name
          <input value={newProjectName} onChange={(e) => setNewProjectName(e.target.value)} placeholder="Another" autoFocus />
        </label>
        <label>
          Slug
          <input value={newProjectSlug} onChange={(e) => setNewProjectSlug(e.target.value)} placeholder="altro" />
        </label>
        <label>
          Worktree
          <input value={newProjectTree} onChange={(e) => setNewProjectTree(e.target.value)} placeholder="absolute path" />
        </label>
        <div className="row">
          <button type="button" onClick={() => setCreatingProject(false)}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Create
          </button>
        </div>
      </form>
    </Modal>
  );
}
