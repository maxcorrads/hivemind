import type { TaskCoordinationDeps } from './services/ports.ts';
import { HiveError, type Agent } from '../shared/types.ts';
import { DEPENDENCY_GRAPH_LIMIT, type TaskContract, type TaskCoordinationView, type TaskSnapshot } from '../shared/tasks.ts';

/** Task dependencies: their validation, their view and the gate. Mutating callers run inside TaskStore's writer transaction. */
export class TaskCoordination {
  constructor(private readonly deps: TaskCoordinationDeps) {}
  private get db() { return this.deps.storage.db; }
  private snapshot(id: string, projectId: string | null): TaskSnapshot | undefined {
    const row = this.db.prepare('SELECT channel_id, snapshot FROM task_records WHERE id = ?').get(id) as
      { channel_id: string; snapshot: string } | undefined;
    if (!row || projectId === null || this.deps.channels.getChannel(row.channel_id).projectId !== projectId) return undefined;
    return JSON.parse(row.snapshot) as TaskSnapshot;
  }
  private visible(actor: Agent, task: TaskSnapshot | undefined): task is TaskSnapshot {
    return !!task && actor.role !== 'bot' && this.deps.channels.canSeeChannel(actor, this.deps.channels.getChannel(task.channelId));
  }
  /** Walk only a bounded same-project graph, never expose invisible ancestor content. */
  validateDependencies(actor: Agent, contract: TaskContract, targetId?: string) {
    const seen = new Set<string>(), visiting = new Set<string>();
    const visit = (id: string) => {
      if (id === targetId || visiting.has(id)) throw new HiveError(409, 'Task dependency cycle');
      if (seen.has(id)) return;
      if (seen.size >= DEPENDENCY_GRAPH_LIMIT) throw new HiveError(409, 'Dependency graph exceeds the 256-task validation budget');
      const task = this.snapshot(id, actor.projectId);
      if (!task) throw new HiveError(409, 'Dependency graph contains an unavailable prerequisite');
      seen.add(id); visiting.add(id);
      for (const parent of task.contract.dependencies) visit(parent);
      visiting.delete(id);
    };
    for (const id of contract.dependencies) {
      if (id === targetId) throw new HiveError(400, 'A task cannot depend on itself');
      const direct = this.snapshot(id, actor.projectId);
      if (!direct) throw new HiveError(404, 'Task not found');
      if (!this.visible(actor, direct)) throw new HiveError(403, 'Cannot reference an unavailable task');
      visit(id);
    }
  }
  view(actor: Agent, task: TaskSnapshot): TaskCoordinationView {
    const projectId = this.deps.channels.getChannel(task.channelId).projectId;
    const dependencies = task.contract.dependencies.map(taskId => {
      const dependency = this.snapshot(taskId, projectId);
      return { taskId, status: !this.visible(actor, dependency) ? 'unavailable' as const :
        dependency.state === 'accepted_complete' ? 'accepted_complete' as const : 'not_complete' as const };
    });
    return { dependencies };
  }
  /** The dependency gate: accept, result and an accepted review need every immediate prerequisite accepted-complete. */
  assertReady(task: TaskSnapshot) {
    const projectId = this.deps.channels.getChannel(task.channelId).projectId;
    if (task.contract.dependencies.some(id => this.snapshot(id, projectId)?.state !== 'accepted_complete'))
      throw new HiveError(409, 'An immediate prerequisite is not accepted-complete; inspect the task dependency view');
  }
}
