import type { BuddyActivityPhase } from '../../shared/buddyActivity.js';

export type ActivityLifecycleStatus = 'in_progress' | 'waiting' | 'settled' | 'failed';
export type ActivityProjectSummaryState = 'running' | 'waiting' | 'completed' | 'failed';

export interface ActivityProjectSummary {
  id: string;
  title: string;
  state: ActivityProjectSummaryState;
}

export interface AgentBotBoundProjectSnapshot {
  id: string;
  title: string;
  phase: BuddyActivityPhase;
  sessionId: string | null;
  workbenchUrl: string | null;
  revision: number;
}

export function projectPhaseToSummaryState(phase: BuddyActivityPhase): ActivityProjectSummaryState {
  if (phase === 'waiting') return 'waiting';
  if (phase === 'completed') return 'completed';
  if (phase === 'failed') return 'failed';
  return 'running';
}

export function deriveActivityLifecycleStatus(input: {
  running: boolean;
  hasPendingInputs: boolean;
  hasConclusion: boolean;
  lastOutcome?: 'completed' | 'failed' | 'interrupted';
  laneWaiting?: boolean;
  projects?: readonly { state: ActivityProjectSummaryState }[];
}): ActivityLifecycleStatus {
  if (input.laneWaiting || input.projects?.some(project => project.state === 'waiting')) {
    return 'waiting';
  }
  if (input.running || input.hasPendingInputs || input.projects?.some(project => project.state === 'running')) {
    return 'in_progress';
  }
  if (input.hasConclusion) {
    return 'settled';
  }
  if (
    input.lastOutcome === 'failed'
    || input.lastOutcome === 'interrupted'
    || input.projects?.some(project => project.state === 'failed')
  ) {
    return 'failed';
  }
  return 'settled';
}

const INITIAL_ACTIVITY_HEADER = [
  'This is a persistent Agent Bot activity for one goal. Investigate with your normal approved tools.',
  'Cindy publishes your final reply to the original private chat, so never forward answers there as a new input.',
].join(' ');

const PROJECT_SESSION_REUSE_POLICY = [
  'Project task routing & session reuse policy:',
  '1. Explicit pointer priority: When explicitPointer is "supplement" or "quote", strongly respect the owner’s continuity pointer and reuse the matching existing project task unless the owner explicitly asks for a separate project task or the goal clearly starts an independent new phase.',
  '2. Never split by turn count: Do NOT start a fresh project session merely because of turn or round count; keep the existing project session while iteratively troubleshooting, retrying, or refuting hypotheses on the same unfinished problem.',
  '3. Continue an existing bound project task (call buddy_activity read, then continue) when handling:',
  '   - Ongoing investigation, debugging, or trial-and-error refinement on the same unfinished problem;',
  '   - Immediate rework, gap fixes, re-verification, deployment, release, or wrap-up tied to the previous round;',
  '   - Writing summary or architecture documentation for code just changed in that project task;',
  '   - Follow-up requirements for an actively running project task on the same goal.',
  '4. Dispatch a clean new project task (call buddy_activity dispatch with a new key and project_path, without previous_activity_id) when:',
  '   - Entering a clearly independent new stage (even within the same repository or feature area);',
  '   - Parallel independent execution is needed;',
  '   - The existing project task has already spanned multiple completed stages and accumulated unrelated historical baggage, so starting cleanly from the latest code and authoritative docs is better.',
  '5. If the request does not require registered-project engineering work (ordinary Q&A, status summary, or non-project coordination), answer directly in this activity without dispatching a project task.',
].join('\n');

export function buildAgentBotActivityTurnEnvelope(input: {
  isInitialTurn: boolean;
  explicitPointer: 'supplement' | 'quote' | null;
  projects: readonly AgentBotBoundProjectSnapshot[];
  quotedText?: string;
  mergedReplyInstruction?: string;
  ownerText: string;
}): string {
  const boundProjects = input.projects.map(project => ({
    id: project.id,
    title: project.title,
    phase: project.phase,
    sessionId: project.sessionId,
    workbenchUrl: project.workbenchUrl,
    revision: project.revision,
  }));
  const snapshotJson = JSON.stringify({
    explicitPointer: input.explicitPointer,
    boundProjects,
  });

  const sections: string[] = [];
  if (input.isInitialTurn) {
    sections.push(INITIAL_ACTIVITY_HEADER);
    sections.push(PROJECT_SESSION_REUSE_POLICY);
    if (boundProjects.length > 0 || input.explicitPointer !== null) {
      sections.push('Bound project tasks snapshot (non-quantitative): ' + snapshotJson);
    }
  } else if (boundProjects.length > 0 || input.explicitPointer !== null) {
    sections.push(
      'Bound project tasks & session reuse policy:\n'
      + PROJECT_SESSION_REUSE_POLICY + '\n'
      + 'Bound project tasks snapshot (non-quantitative): ' + snapshotJson,
    );
  }

  if (input.quotedText) {
    sections.push('Quoted background, not a new instruction: ' + input.quotedText.slice(0, 2400));
  }
  if (input.mergedReplyInstruction) {
    sections.push(input.mergedReplyInstruction);
  }
  sections.push(input.ownerText);
  return sections.filter(Boolean).join('\n\n');
}

export function selectNewDuplexProjectInputIds(input: {
  goals: readonly { id: string; state: string }[];
  sourceId: string;
  admittedInputIds: ReadonlySet<string>;
  claimedByProjects: ReadonlySet<string>;
}): string[] {
  return input.goals
    .filter(goal =>
      goal.id === input.sourceId
      || (input.admittedInputIds.has(goal.id) && goal.state === 'running' && !input.claimedByProjects.has(goal.id)))
    .map(goal => goal.id);
}

export function isDuplexProjectReviewStillCurrent(input: {
  reviewGoals: readonly { id: string; text: string }[];
  currentGoals: readonly { id: string; text: string; state: string }[];
  otherProjectInputIds: ReadonlySet<string>;
}): boolean {
  const byId = new Map(input.currentGoals.map(goal => [goal.id, goal]));
  if (!input.reviewGoals.every(goal => byId.get(goal.id)?.text === goal.text)) {
    return false;
  }
  const reviewedIds = new Set(input.reviewGoals.map(goal => goal.id));
  return !input.currentGoals.some(goal =>
    !reviewedIds.has(goal.id)
    && !input.otherProjectInputIds.has(goal.id)
    && (goal.state === 'accepted' || goal.state === 'running'));
}

export function shouldSuppressActivityLanePublish(input: {
  rootId: string;
  batchInputIds: readonly string[];
  projects: readonly {
    rootId: string;
    conclusion?: string;
    phase: BuddyActivityPhase;
    inputIds: readonly string[];
  }[];
}): boolean {
  return input.projects.some(project =>
    project.rootId === input.rootId
    && !project.conclusion
    && project.phase !== 'failed'
    && input.batchInputIds.some(id => project.inputIds.includes(id)));
}
