export type GoalTask = { activityId: string; sessionId: string; title: string; revision: number };
export type GoalDispatchAction = 'advance' | 'verify' | 'resolve' | 'retry';

export function isGoalDispatch(action: string): action is GoalDispatchAction {
  return action === 'resolve' || action === 'advance' || action === 'verify' || action === 'retry';
}

export function goalDispatchTarget(decision: { action: string; taskId?: string }, scope: {
  retryTarget?: GoalTask; availableTasks?: GoalTask[]; resourceOwners?: GoalTask[];
}) {
  if (decision.action === 'retry') return scope.retryTarget;
  if (!isGoalDispatch(decision.action) || !decision.taskId) return;
  const tasks = decision.action === 'resolve' ? scope.resourceOwners ?? scope.availableTasks : scope.availableTasks;
  const candidates = tasks?.filter(task => task.activityId === decision.taskId);
  return candidates?.length === 1 ? candidates[0] : undefined;
}

export function goalTaskScope(source: string, projects: readonly {
  activityId: string; sessionId: string; inputIds: readonly string[];
  view: { title: string; revision: number }; closeoutContinuable?: boolean;
  held?: boolean; superseded?: boolean; closeoutContinuation?: unknown;
}[]): GoalTask[] {
  return projects.filter(task => !task.held && !task.superseded && !task.closeoutContinuation
    && task.closeoutContinuable && task.inputIds.includes(source))
    .map(({ activityId, sessionId, view }) => ({ activityId, sessionId, title: view.title, revision: view.revision }));
}

export function goalProjectPlacement(
  placement: { projectDir: string | null; workingDir?: string },
  botDirectory: string | undefined,
) {
  if (placement.projectDir || !botDirectory) return placement;
  return { projectDir: botDirectory, workingDir: botDirectory };
}

export function goalOutcomePolicy(value: unknown): {
  afterDelivery?: 'deliver' | 'closeout' | 'closeout_and_archive'; retainAfterReport?: true; keepOpen?: true;
} | null {
  switch (value) {
    case 'report': return { afterDelivery: 'deliver' as const, retainAfterReport: true as const };
    case 'deliver':
    case 'closeout':
    case 'closeout_and_archive': return { afterDelivery: value };
    case 'keep_open': return { keepOpen: true as const };
    case undefined: return {};
    default: return null;
  }
}

export function goalObjective(input: {
  source: string; requests: readonly { id: string; text: string; constraints: readonly string[];
    target: { assignment?: { text: string }; afterDelivery?: string; retainAfterReport?: boolean } }[];
}) {
  const current = input.requests.find(request => request.id === input.source);
  if (!current) return;
  return {
    request: current.text.slice(0, 8000),
    assignment: current.target.assignment?.text.slice(0, 4000),
    constraints: current.constraints,
    disposition: current.target.afterDelivery !== 'deliver' ? current.target.afterDelivery
      : current.target.retainAfterReport ? 'report' : 'report_then_idle_review',
  };
}
