import { z } from 'zod';
import type { Agent, AgentTrafficView, InboxStatus, QueueEstimate } from './types.ts';
import type { AgentWork } from './tasks.ts';
import type { TaskOverview } from './task-views.ts';

export const agentRemoveSchema = z.object({ impactToken: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export const agentRuntimeEventSchema = z.object({
  kind: z.enum(['stop_requested', 'stop_observed']),
  session: z.string().min(1).max(100),
}).strict();

/**
 * `context_cleared` and `identity_edited` are history only: the removed clear_context tool (#473) recorded the first,
 * and Human's edits of an agent's focus or seniority in older releases the second. Nothing writes them now.
 */
export type AgentLifecycleKind = 'joined' | 'resumed' | 'superseded' | 'offline' | 'stalled' |
  'session_ended' | 'context_cleared' | 'identity_edited' | 'removed' | 'archived' |
  'stop_requested' | 'stop_observed';
export type AgentLifecycleEvent = { seq: number; agentId: string; projectId: string | null;
  actorId: string | null; kind: AgentLifecycleKind; summary: string; at: number; source: 'server' | 'human_ui' };

export type AgentProfile = { type: 'fixed' } | { type: 'task_bound'; templateId: string;
  label: string | null; software: string | null; model: string | null; effort: string | null;
  configurationSource: 'current_template' | 'unavailable' };
export type AgentOverview = { agent: Agent; profile: AgentProfile;
  work: AgentWork | null; currentTask: TaskOverview | null; inbox: InboxStatus & { queued: QueueEstimate };
  traffic: AgentTrafficView | null; lifecycle: AgentLifecycleEvent[] };
export type AgentRemoveImpact = { agentId: string; name: string;
  cancelled: { count: number; taskIds: string[] }; unreviewed: { count: number; taskIds: string[] };
  terminalSession: string | null;
  launch: { requestId: string; state: string; session: string | null; closeState: string | null } | null;
  pendingLaunch: boolean; pendingNativeCleanup: boolean;
  impactToken: string };
