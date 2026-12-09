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
  'You coordinate a persistent Agent Bot activity. Keep the activity available for the user and the other activities.',
  'Cindy publishes your final reply to the original private chat. Use buddy_activity post for a separate question, progress update or coordination message.',
].join(' ');

const EXECUTION_SESSION_POLICY = [
  'Execution handoff and session reuse:',
  '1. Delegate whenever the request involves a registered project (including read-only inspection, troubleshooting, design research, testing, modification, or closeout), or needs heavy non-project research, verification, or multi-step work. Use buddy_activity dispatch with a stable key, title and a short assignment covering the user goal, authorization, constraints and expected evidence.',
  '2. Use project_path for a registered project. For work outside registered projects, omit project_path. Both use the same dispatch and continue actions. Omit kind. Leave any authorized workspace isolation and verification to the execution session under its project rules.',
  '3. Explicit pointer priority: A supplement or quote points to the same work. Read the bound execution and continue it for ongoing investigation, retries, follow-up fixes, verification, deployment, or closeout. Never split by turn count. Dispatch with a new key for an independent goal or intentionally parallel work.',
  '4. Keep the activity turn short. Handle clarification, simple answers and coordination here. After the execution accepts the handoff, reply and yield so the user can keep talking. Do not wait or poll for it.',
  '5. On an execution checkpoint, read the exact execution and corroborate its evidence against the original goal. Publish the verified conclusion once or continue in the same session to obtain evidence or fix an authorized gap within existing authorization. If a receipt is missing, inspect existing evidence before taking action and do not repeat uncertain work.',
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

export interface AgentBotBackgroundSource {
  rootId: string;
  sessionId?: string;
  title?: string;
  state?: 'waiting' | 'running' | 'completed' | 'failed';
  archived?: boolean;
  closeoutInProgress?: boolean;
  closeout?: {
    phase: 'working' | 'pending' | 'ready' | 'completed';
    mode?: 'fast' | 'agent';
    failure?: 'inspection' | 'publication' | 'archiving' | 'changed' | 'busy';
    summary?: string;
    retainedNote?: string;
    items?: readonly {
      sessionId: string;
      title: string;
      resource?: 'temporary';
      state: 'archived' | 'recycled' | 'retained' | 'pending';
      reason?: string;
    }[];
  };
  executions?: readonly {
    id: string;
    title: string;
    phase: BuddyActivityPhase;
    progress?: string | null;
    sessionId: string | null;
    projectName?: string | null;
    workbenchUrl?: string | null;
  }[];
}

export interface AgentBotBackground {
  sessionId: string;
  goal?: string;
  sources: readonly AgentBotBackgroundSource[];
  turns: readonly AgentBotBackgroundTurn[];
  quote?: { id: string; text: string; createdAt?: number };
  messages?: readonly {
    id: string; role: 'user' | 'assistant'; rootId?: string; text: string; createdAt: number;
    attachments?: AgentBotBackgroundTurn['attachments'];
  }[];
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
    background.sources.length > 0
      && 'Source activity snapshots are read-only context. To inspect live details of a source activity or its execution sessions, use read-only tools (such as get_task_digest, get_chat_history, list_session_queue) without sending instructions to it.',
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
  for (const message of background.messages ?? []) {
    entries.push({
      text: JSON.stringify({ id: message.id, role: message.role, activityId: message.rootId, text: message.text,
        attachments: message.attachments }),
      pointer: pointer(messageId(message.id, message.createdAt)), createdAt: message.createdAt,
    });
  }
  for (const source of background.sources) {
    if (seen.has(source.rootId)) continue;
    seen.add(source.rootId);
    const snapshot = 'Source activity: ' + JSON.stringify(source);
    const compact = 'Source activity: ' + JSON.stringify({
      rootId: source.rootId,
      sessionId: source.sessionId,
      state: source.state,
      archived: source.archived,
      closeoutInProgress: source.closeoutInProgress,
    });
    entries.push({
      text: snapshot,
      pointer: compact.length < snapshot.length ? compact : snapshot,
      createdAt: undefined,
    });
  }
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
  if (input.isInitialTurn) sections.push(INITIAL_ACTIVITY_HEADER);
  sections.push(EXECUTION_SESSION_POLICY);
  if (boundProjects.length > 0 || input.explicitPointer !== null) {
    sections.push('Bound execution sessions: ' + snapshotJson);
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
  '1. Inventory first: Call buddy_activity with action="inspect_closeout" to inspect every bound execution session (phase, archive status, delivery visibility, worktree cleanliness, branch merge status into sourceBranch, running/queued occupancy) and host-registered temporary directories.',
  '2. Reclaim only clearly safe resources:',
  '   - You may archive completed, idle, cleanly delivered execution sessions whose worktrees, when present, are clean and already merged into sourceBranch via buddy_activity action="archive_execution" (pass session_id/session_ids, or omit to process all eligible safe executions).',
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
