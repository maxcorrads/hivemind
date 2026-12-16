import { useEffect, useState } from "react";
import type { Project } from "../src/shared/types.ts";
import { DEFAULT_PROJECT_MAXIMUM, type PermissionProfile } from "../src/shared/permission-profiles.ts";
import { api, type Snapshot } from "./api.ts";

// Sheet form state lives above the sheets so a cancelled draft is still there
// when the sheet opens again.

/** New-channel and invite sheets. */
export function useChannelSheets() {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newTopic, setNewTopic] = useState("");
  const [newType, setNewType] = useState<"public" | "private">("public");
  const [newMembers, setNewMembers] = useState<string[]>([]);
  const [createIn, setCreateIn] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteNames, setInviteNames] = useState<string[]>([]);
  return {
    creating, setCreating, newName, setNewName, newTopic, setNewTopic, newType, setNewType, newMembers, setNewMembers,
    createIn, setCreateIn, inviteOpen, setInviteOpen, inviteNames, setInviteNames,
  };
}

export type ChannelSheets = ReturnType<typeof useChannelSheets>;

/**
 * The new-project and project-settings sheets
 * (which share the name and worktree fields). Sheets aimed at a project that
 * disappeared from the snapshot close.
 */
export function useProjectSheets(snap: Snapshot | null, { createIn, setCreateIn }: Pick<ChannelSheets, "createIn" | "setCreateIn">) {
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
    if (createIn && !snap.projects.some((p) => p.slug === createIn)) setCreateIn(null);
  }, [snap, editingProject, createIn]);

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

/** Clear-context and remove confirmations for a brain or worker. */
export function useAgentConfirm(refreshSnap: () => Promise<unknown>, setErr: (error: string) => void) {
  const [agentConfirm, setAgentConfirm] = useState<{ name: string; kind: "clear" | "remove" } | null>(null);
  const [agentBusy, setAgentBusy] = useState(false);

  const onAgentConfirm = async () => {
    if (!agentConfirm) return;
    setAgentBusy(true);
    try {
      if (agentConfirm.kind === "clear") await api.clearContext(agentConfirm.name);
      else await api.removeAgent(agentConfirm.name);
      setAgentConfirm(null);
      await refreshSnap();
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setAgentBusy(false);
    }
  };

  return { agentConfirm, setAgentConfirm, agentBusy, onAgentConfirm };
}

export type AgentConfirm = ReturnType<typeof useAgentConfirm>;
