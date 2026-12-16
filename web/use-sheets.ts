import { useEffect, useState } from "react";
import type { Project } from "../src/shared/types.ts";
import { DEFAULT_PROJECT_MAXIMUM, type PermissionProfile } from "../src/shared/permission-profiles.ts";
import type { Snapshot } from "./api.ts";

// Sheet form state lives above the sheets so a cancelled draft is still there
// when the sheet opens again.

/** The invite sheet. */
export function useChannelSheets() {
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteNames, setInviteNames] = useState<string[]>([]);
  return { inviteOpen, setInviteOpen, inviteNames, setInviteNames };
}

export type ChannelSheets = ReturnType<typeof useChannelSheets>;

/**
 * The new-project and project-settings sheets
 * (which share the name and worktree fields). Sheets aimed at a project that
 * disappeared from the snapshot close.
 */
export function useProjectSheets(snap: Snapshot | null) {
  const [creatingProject, setCreatingProject] = useState(false);
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectSlug, setNewProjectSlug] = useState("");
  const [newProjectTree, setNewProjectTree] = useState("");
  const [projectMaximum, setProjectMaximum] = useState<PermissionProfile>(DEFAULT_PROJECT_MAXIMUM);
  // The maximum as the sheet read it: only a change of it is sent, and only against this value.
  const [projectMaximumRead, setProjectMaximumRead] = useState<PermissionProfile>(DEFAULT_PROJECT_MAXIMUM);
  const [projectDeleteConfirm, setProjectDeleteConfirm] = useState("");
  const [deletingProject, setDeletingProject] = useState(false);

  useEffect(() => {
    if (!snap) return;
    if (editingProject && !snap.projects.some((p) => p.slug === editingProject)) {
      setEditingProject(null);
      setProjectDeleteConfirm("");
      setDeletingProject(false);
    }
  }, [snap, editingProject]);

  const editProject = (project: Project) => {
    setEditingProject(project.slug);
    setNewProjectName(project.name);
    setNewProjectTree(project.worktree ?? "");
    setProjectMaximum(project.maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM);
    setProjectMaximumRead(project.maxPermissionProfile ?? DEFAULT_PROJECT_MAXIMUM);
    setProjectDeleteConfirm("");
  };

  return {
    creatingProject, setCreatingProject, editingProject, setEditingProject,
    newProjectName, setNewProjectName, newProjectSlug, setNewProjectSlug, newProjectTree, setNewProjectTree,
    projectMaximum, setProjectMaximum, projectMaximumRead,
    projectDeleteConfirm, setProjectDeleteConfirm, deletingProject, setDeletingProject, editProject,
  };
}

export type ProjectSheets = ReturnType<typeof useProjectSheets>;
