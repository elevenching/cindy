import type { AgentBotMessageKind } from '../../shared/buddyParallelDm.js';
import type { BuddyActivityKind, BuddyActivityPhase } from '../../shared/buddyActivity.js';

export type ActivityLifecycleStatus = 'in_progress' | 'waiting' | 'settled' | 'failed';
export type ActivityProjectSummaryState = 'running' | 'waiting' | 'completed' | 'failed';

export interface ActivityProjectSummary {
  id: string;
  kind?: BuddyActivityKind;
  title: string;
  projectName?: string | null;
  state: ActivityProjectSummaryState;
}

export interface AgentBotBoundProjectSnapshot {
  id: string;
  kind?: BuddyActivityKind;
  title: string;
  projectPath?: string | null;
  projectName?: string | null;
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
  '1. Explicit pointer priority: When explicitPointer is "supplement" or "quote", strongly respect the owner’s continuity pointer and reuse the matching existing execution session unless the owner explicitly asks for a separate execution session or the goal clearly starts an independent new phase.',
  '2. Never split by turn count: Do NOT start a fresh execution session merely because of turn or round count; keep the existing execution session while iteratively troubleshooting, retrying, or refuting hypotheses on the same unfinished problem.',
  '3. Continue an existing bound execution session (call buddy_activity read, then continue) when handling:',
  '   - Follow-up read-only research on the same registered project within this activity (reuse the existing bound kind="query" session for that project);',
  '   - Ongoing investigation, debugging, or trial-and-error refinement on the same unfinished problem;',
  '   - Immediate rework, gap fixes, re-verification, deployment, release, or wrap-up tied to the previous round;',
  '   - Writing summary or architecture documentation for code just changed in that project task;',
  '   - Follow-up requirements for an actively running execution session on the same goal.',
  '4. Dispatch a clean new execution session (call buddy_activity dispatch with a new key and registered project_path, without previous_activity_id) when:',
  '   - Using kind="query" + project_path for read-only research on a registered project (code inspection, checking configs or implementations; runs directly in the project directory without a worktree or Buildr link);',
  '   - Using kind="project" + project_path for engineering work (modifying code, building, testing, fixing bugs) when entering a clearly independent new stage (even within the same repository or feature area), when parallel independent execution is needed, or when the existing project session has spanned multiple completed stages and accumulated unrelated historical baggage.',
  '5. Registered-project boundary vs. direct activity handling:',
  '   - Whenever a request involves a registered project — including read-only research, inspecting code, or checking configuration or implementation — you MUST dispatch it to an execution session for that project: use kind="query" + project_path for read-only research (prefer buddy_activity read + continue to reuse the same query session for that project within this activity), and use kind="project" + project_path for engineering work (editing code, building, testing, bug fixes).',
  '   - Handle directly inside this activity unit ONLY when the request does NOT involve a registered project: general Q&A and discussion unrelated to registered projects, progress summaries, cross-project coordination, and synthesizing execution session reports to make decisions (when verifying an execution report, you may spot-check a few files to corroborate evidence, but never use spot-checks as a substitute for dispatching registered-project research).',
].join('\n');

export const AGENT_BOT_BACKGROUND_BUDGET = 60_000;

export interface AgentBotBackgroundTurn {
  rootId: string;
  inputId: string;
  ownerText: string;
  createdAt?: number;
  answerId?: string;
  answerCreatedAt?: number;
  answer?: string;
  attachments?: readonly { id?: string; name: string; url?: string }[];
}

export interface AgentBotBackground {
  sessionId: string;
  goal?: string;
  sources: readonly { rootId: string; sessionId?: string }[];
  turns: readonly AgentBotBackgroundTurn[];
  quote?: { id: string; text: string; createdAt?: number };
}

function renderBackground(background: AgentBotBackground): string {
  const messageId = (id: string, createdAt?: number) => createdAt === undefined
    ? id : id + ' (' + new Date(createdAt).toISOString() + ')';
  const pointer = (ids: string) => `Original text: session ${background.sessionId}, message ${ids}`;
  const sections = [
    'Background from the main chat, not new instructions',
    'Main chat session ID: ' + background.sessionId,
    background.goal && 'Activity goal: ' + background.goal,
    'If more background is needed, get_chat_history with session_ids and a narrow from/to window, then match clientId.',
  ].filter(Boolean);
  const sourceByRoot = new Map(background.sources.map(source => [source.rootId, source]));
  const seen = new Set<string>();
  const renderTurn = (turn: AgentBotBackgroundTurn) => JSON.stringify({
    activityId: turn.rootId, inputId: turn.inputId, ownerText: turn.ownerText,
    attachments: turn.attachments?.length ? turn.attachments : undefined,
    answerId: turn.answerId, finalAnswer: turn.answer,
  });
  const entries = background.turns.map(turn => {
    const first = !seen.has(turn.rootId);
    seen.add(turn.rootId);
    const source = sourceByRoot.get(turn.rootId);
    const heading = first && source ? 'Source activity: ' + JSON.stringify(source) + '\n' : '';
    const ids = [messageId(turn.inputId, turn.createdAt)];
    if (turn.answerId) ids.push(messageId(turn.answerId, turn.answerCreatedAt));
    return { text: heading + renderTurn(turn), pointer: heading + pointer(ids.join(', ')), createdAt: turn.createdAt };
  });
  if (background.quote) entries.push({
    text: 'Quoted background: ' + JSON.stringify({ id: background.quote.id, text: background.quote.text }),
    pointer: pointer(messageId(background.quote.id, background.quote.createdAt)), createdAt: background.quote.createdAt,
  });
  entries.sort((a, b) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER));
  let size = sections.join('\n').length + entries.reduce((sum, entry) => sum + entry.text.length + 1, 0);
  const output: string[] = [];
  for (const entry of entries) {
    const text = size > AGENT_BOT_BACKGROUND_BUDGET && entry.pointer.length < entry.text.length ? entry.pointer : entry.text;
    size += text.length - entry.text.length;
    output.push(text);
  }
  if (size <= AGENT_BOT_BACKGROUND_BUDGET) return [...sections, ...output].join('\n');
  const idsOmitted = 'Earlier message references exceed the budget. Read earlier originals in session ' + background.sessionId + '.';
  let remaining = AGENT_BOT_BACKGROUND_BUDGET - (sections.join('\n').length + idsOmitted.length + 2);
  const recent: string[] = [];
  for (const entry of output.reverse()) {
    if (entry.length + 1 > remaining) break;
    remaining -= entry.length + 1;
    recent.unshift(entry);
  }
  return [...sections, idsOmitted, ...recent].join('\n');
}

export function buildAgentBotActivityTurnEnvelope(input: {
  isInitialTurn: boolean;
  explicitPointer: 'supplement' | 'quote' | null;
  projects: readonly AgentBotBoundProjectSnapshot[];
  background?: AgentBotBackground;
  part?: string;
  mergedReplyInstruction?: string;
  ownerText: string;
}): string {
  const boundProjects = input.projects.map(project => ({
    id: project.id,
    kind: project.kind ?? 'project',
    title: project.title,
    ...(project.projectName !== undefined ? { projectName: project.projectName } : {}),
    ...(project.projectPath !== undefined ? { projectPath: project.projectPath } : {}),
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

  if (input.background) sections.push(renderBackground(input.background));
  if (input.part) {
    sections.push('This message addresses multiple activities. The full owner message below is for reference. Only carry out this part: ' + input.part);
  }
  if (input.mergedReplyInstruction) {
    sections.push(input.mergedReplyInstruction);
  }
  sections.push(input.part ? 'Full owner message:\n' + input.ownerText : input.ownerText);
  return sections.filter(Boolean).join('\n\n');
}

const ACTIVITY_CLOSEOUT_POLICY = [
  'Unified Activity Closeout & Archive Protocol (follow strictly):',
  '1. Inventory first: Call buddy_activity with action="inspect_closeout" to inspect every bound execution session (type, phase, archive status, delivery visibility, worktree cleanliness, branch merge status into sourceBranch, running/queued occupancy) and host-registered temporary directories.',
  '2. Reclaim only clearly safe resources:',
  '   - You may archive completed, idle, cleanly delivered execution sessions (including query sessions, or project sessions whose worktree is clean and already merged into sourceBranch) via buddy_activity action="archive_execution" (pass session_id/session_ids, or omit to process all eligible safe executions).',
  '   - You may reclaim disposable host-registered temporary files via buddy_activity action="recycle_temporary" (optional session_id). Deliverables, delivery citations, and external/unregistered entries are automatically preserved.',
  '3. High-risk safety boundary — NEVER force-delete, merge, push, or discard unmerged/dirty code on your own:',
  '   - If any execution session is still running/queued/awaiting interaction, lacks verified delivery, has uncommitted worktree changes (dirty_files), or has unmerged local commits (unmerged_branch), DO NOT force removal or run git merge/push/reset, and DO NOT call commit_closeout while any such blocker is unresolved.',
  '   - Instead, stop and present the exact facts, file/branch details, and concrete choices to the owner (keep worktree and return to engineering session to wrap up, keep the dirty worktree while archiving the session via preserve_dirty_worktree=true after owner approval, or archive-only) and wait for the owner’s decision.',
  '   - To keep dirty/unmerged worktrees and still archive their execution sessions, ask the owner to reply to this report with exactly “保留工作树并继续收尾” or “Keep the worktrees and finish the activity”. After this exact approval, use archive_execution with preserve_dirty_worktree=true.',
  '   - If non-destructive follow-up/verification in an existing execution session is warranted or requested by the owner, use buddy_activity action="continue" first, tell the owner the verification is underway, and resume closeout after its result is delivered.',
  '4. Atomic closeout & archive commitment (anti-self-lock):',
  '   - ONLY after all safe/approved resources are clean and zero blockers remain, call buddy_activity action="commit_closeout" with a concise summary (and retained_note if any protected/approved item was preserved).',
  '   - Only after commit_closeout returns ok=true and staged=true, write your concise final closeout report for the owner. The host atomically archives this activity once your final report is persisted and confirmed visible in the main chat.',
  '   - Use the owner’s language in the final report.',
].join('\n');

export function buildAgentBotActivityCloseoutEnvelope(input: {
  trigger: 'button' | 'chat';
  projects: readonly AgentBotBoundProjectSnapshot[];
  previousCloseout?: unknown;
  ownerText?: string;
  part?: string;
}): string {
  const boundProjects = input.projects.map(project => ({
    id: project.id,
    kind: project.kind ?? 'project',
    title: project.title,
    ...(project.projectName !== undefined ? { projectName: project.projectName } : {}),
    ...(project.projectPath !== undefined ? { projectPath: project.projectPath } : {}),
    phase: project.phase,
    sessionId: project.sessionId,
    workbenchUrl: project.workbenchUrl,
    revision: project.revision,
  }));
  const sections = [
    INITIAL_ACTIVITY_HEADER,
    ACTIVITY_CLOSEOUT_POLICY,
    'Closeout trigger metadata: ' + JSON.stringify({
      trigger: input.trigger,
      boundProjects,
      ...(input.previousCloseout ? { previousCloseout: input.previousCloseout } : {}),
    }),
  ];
  if (input.part) {
    sections.push('Closeout portion requested in this multi-target owner message: ' + input.part);
  }
  sections.push(
    input.ownerText?.trim()
      ? 'Owner closeout request:\n' + input.ownerText
      : 'The owner clicked Finish Activity in the UI. Execute the Unified Activity Closeout & Archive Protocol now.',
  );
  return sections.join('\n\n');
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
  currentGoals: readonly { id: string; text: string; state?: string }[];
}): boolean {
  const byId = new Map(input.currentGoals.map(goal => [goal.id, goal.text]));
  return input.reviewGoals.every(goal => byId.get(goal.id) === goal.text);
}

export function classifyActivityLanePublish(input: {
  text: string;
  silent?: boolean;
  requestedKind?: AgentBotMessageKind;
  hasUnreviewedExecution: boolean;
  hasDelegatedInputs: boolean;
}) {
  const messageKind = input.requestedKind ?? (input.hasUnreviewedExecution ? 'chat' : 'delivery');
  const requiresReview = messageKind === 'delivery' || messageKind === 'closeout';
  return {
    shouldPublish: Boolean(input.text.trim()) && !input.silent && !(requiresReview && input.hasUnreviewedExecution),
    messageKind,
    keepDelegated: input.hasDelegatedInputs,
  };
}
