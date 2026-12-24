import { messageWindow, routingWindowEnabled, routingWindowLimit, withinAnchorBudget } from './agentBotRoutingWindow.js';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { readLocalAgentResumeId } from '../local-agent/groupRoute.js';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';
import { beginAgentBotCacheDiagnostic } from '../maker-host/agent-bot-cache-diagnostics.js';
import { writeAtomicJsonFile } from '../remote-agent/host/atomicJsonFile.js';
import { AgentBotRoutingOpenTimeout, AgentBotRoutingUnavailable, openAgentBotRoutingRuntime } from './agentBotRoutingRuntime.js';
import { AgentBotDecisionProblem } from './agentBotDecision.js';
import {
  InvalidSharedRequest,
  RebatchOwnerInputs,
  agentBotNewActivityId,
  runAgentBotModel,
  type ActivitySummary,
  type AgentBotRoutingInput,
  type AgentBotRoutingMessage,
  type AgentBotRoutingTurn,
  type Route,
  type RouteTarget,
} from './agentBotDuplex.js';
import type { AgentBotReceiptSource, AgentBotTextRef } from '../../shared/buddyParallelDm.js';
import { MAX_AGENT_BOT_VISION_IMAGES, type AgentBotAttachmentMeta, type AgentBotVisionImage } from './agentBotAttachments.js';
import {
  createDirectReplyPreview,
  publicReply,
  readExecutionDecision,
  type DirectResult,
  type DirectTools,
  type ExecutionEvent,
} from './agentBotDirect.js';
import {
  createAgentBotTurnProposalBuffer,
  type LookupChatMessages,
  evaluateEmbeddedActionList,
  evaluateEmbeddedAgentBotActions,
  splitEmbeddedAgentBotActions,
  validateJsonSchema,
} from './agentBotMainChatTools.js';
import {
  INTERNAL_TOOL_SPEC_MAP,
  MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS,
  MAX_AGENT_BOT_GOAL_REVIEW_CHARS,
  RECEIPT_ALLOWED_TOOL_NAME_SET,
  assembleEventRules,
  assembleMainChatRoutingPrompt,
  assembleRepairInstruction,
  looksLikeRawJsonEnvelope,
  parseEmbeddedActionsPayload,
  type AgentBotRepairKind,
  type JsonSchemaObject,
} from './agent-bot-rules/index.js';

type CacheDiagnostic = ReturnType<typeof beginAgentBotCacheDiagnostic>;

type SettledDecision = {
  inputId: string;
  route: Route;
  corrections?: { activityId: string; ref: AgentBotTextRef; constraints?: AgentBotTextRef[] }[];
  corrected?: true;
};

type Checkpoint = {
  version: 1;
  instructionSlot?: 'system';
  resume?: string;
  instructionHash?: string;
  offered: Record<string, string>;
  fields?: Record<string, Record<string, string>>;
  watermarks?: Record<string, number>;
  recentText?: Record<string, string>;
  visibleInputIds?: string[];
  settledBatch?: SettledDecision[];
  participantIndex?: string;
  archiveIndex?: { all: string; prefix: string; lastId?: string };
  toolIndex?: ToolIndex;
  offeredCore?: Record<string, string>;
  offeredTurns?: Record<string, string>;
  windowFrom?: number;
  windowSize?: number;
  positions?: Record<string, number>;
  offeredMessages?: Record<string, string>;
  reanchorNextTurn?: boolean;
  modelIdentity?: string;
  nativeKey?: string;
  pending?: string;
  pendingBatch?: string[];
  generation?: number;
  settled?: SettledDecision;
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function discardAgentBotRoutingSession(directory: string, scope: readonly unknown[]) {
  const key = digest(scope);
  const file = path.join(directory, key + '.json');
  let nativeKey: string | undefined;
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as { nativeKey?: unknown };
    if (typeof saved.nativeKey === 'string' && /^[0-9a-f]{64}$/.test(saved.nativeKey)) nativeKey = saved.nativeKey;
  } catch {
  }
  await Promise.all([...new Set([key, ...(nativeKey && nativeKey !== key ? [nativeKey] : [])])]
    .map(name => rm(path.join(directory, name + '.json'), { force: true }).catch(() => {})));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

type ToolIndex = {
  assistant: string;
  projects?: string;
  tasks?: Record<string, string>;
};

function sessionToolChanges(tools: DirectTools, previous: ToolIndex | undefined, user: boolean) {
  const assistant = digest(tools.assistant);
  const profile = previous?.assistant === assistant ? {} : { assistant: tools.assistant };
  if (!user) return { index: { ...previous, assistant }, payload: profile };
  const projects = digest(tools.projects);
  const visibleTasks = tools.tasks.map(task => task.archived
    ? { activityId: task.activityId, sessionId: task.sessionId, title: task.title, phase: task.phase, archived: true }
    : task);
  const tasks = Object.fromEntries(visibleTasks.map(task => [task.sessionId, digest(task)]));
  const priorTasks = previous?.tasks;
  const taskUpdates = visibleTasks.filter(task => priorTasks?.[task.sessionId] !== tasks[task.sessionId]);
  const removedTaskIds = Object.keys(priorTasks ?? {}).filter(id => !Object.hasOwn(tasks, id));
  return {
    index: { assistant, projects, tasks },
    payload: {
      ...profile,
      ...(!previous?.projects && { sessionId: tools.sessionId }),
      ...(previous?.projects !== projects && { projects: tools.projects }),
      ...(!priorTasks || taskUpdates.length + removedTaskIds.length > tools.tasks.length
        ? { tasks: visibleTasks }
        : { ...(taskUpdates.length && { taskUpdates }), ...(removedTaskIds.length && { removedTaskIds }) }),
    },
  };
}

async function readCheckpoint(file: string): Promise<Checkpoint> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { version: 1, offered: {} };
  }
  const state = JSON.parse(content) as Checkpoint;
  if (state.version !== 1 || !state.offered || typeof state.offered !== 'object'
    || (state.resume !== undefined && typeof state.resume !== 'string')
    || (state.instructionHash !== undefined && typeof state.instructionHash !== 'string')) {
    throw new Error('Invalid Agent Bot discriminator checkpoint.');
  }
  return state;
}

function activitySkeleton(activity: ActivitySummary, count: number) {
  const pending = {
    ...(activity.followUp && { followUp: activity.followUp }),
    ...(activity.pendingQuestions?.length && { pendingQuestions: activity.pendingQuestions }),
    ...(activity.description && count <= 20 && { description: activity.description }),
  };
  if (routingWindowEnabled) {
    const core = { ...pending, id: activity.id, goal: activity.goal.slice(0, 200), status: activity.status };
    if (count > 20) return core;
    const latest = activity.projects?.at(-1);
    return {
      ...core,
      ...(activity.conclusion && { note: activity.conclusion.slice(0, 200) }),
      ...(latest && { projects: [{ phase: latest.phase ?? latest.state, progress: latest.progress }] }),
    };
  }
  return {
    ...pending,
    id: activity.id,
    kind: activity.kind,
    goal: activity.goal,
    status: activity.status,
    ...(activity.conclusion ? { note: activity.conclusion } : {}),
    ...(activity.projects?.length && { projects: activity.projects }),
    ...(activity.updatedAt !== undefined && { updatedAt: activity.updatedAt }),
    ...(activity.collaborationId && { collaborationId: activity.collaborationId }),
    ...(activity.closeoutInProgress ? { closeoutInProgress: true } : {}),
    ...(activity.closeoutPhase ? { closeoutPhase: activity.closeoutPhase } : {}),
    ...(activity.closeoutFailure ? { closeoutFailure: activity.closeoutFailure } : {}),
  };
}

export interface AgentBotRoutingOptions {
  dialogue?: readonly { text: string; reply: string }[];
  assistantReply?: string;
  sessionTools?: DirectTools;
  lookupMessages?: LookupChatMessages;
  previewReply?(inputId: string, text?: string): void;
  onDecision?(steer: () => void): () => void;
  executionResult?: { results: DirectResult[]; pending: string[] };
  goalReview?: { rootId: string; instructions: string; conversation?: ExecutionEvent; validate?(text: string): void };
  directory: string;
  scope: readonly unknown[];
  input: AgentBotRoutingInput;
  attachments?: readonly AgentBotAttachmentMeta[];
  visionImages?: readonly AgentBotVisionImage[];
  visionEnabled?: boolean;
  receipt?: AgentBotReceiptSource;
  quotedMessage?: {
    id: string;
    text: string;
    attachmentNames?: readonly string[];
    sourceActivityId?: string;
    sourceActivityTitle?: string;
    sourceActivityState?: 'open' | 'closing' | 'archived';
  };
  quotedActivityId?: string;
  quotedClosingActivityId?: string;
  quotedArchivedActivityId?: string;
  quotedInputIds?: string[];
  modelIdentity?: string;
  resumable?: boolean;
  legacyScope?: readonly unknown[];
  turns?: readonly AgentBotRoutingTurn[];
  messages?: readonly AgentBotRoutingMessage[];
  legacyVisibleIds?(): Promise<ReadonlySet<string>>;
  watermarks?: ReadonlyMap<string, number>;
  warnInvalidContext?: () => void;
  activities: readonly ActivitySummary[];
  appendableActivityIds?: ReadonlySet<string>;
  pinnedActivityId?: string;
  onDecisionFailure?(details: {
    reason: AgentBotDecisionProblem['reason'];
    stage: 'initial' | 'repair';
    outputChars: number;
    outputShape: 'empty' | 'object' | 'fenced' | 'other';
    errorKind?: string;
    replyChars?: number;
  }): void;
  onRepair?(reason: AgentBotDecisionProblem['reason']): void;
  archived?: readonly { id: string; title: string }[];
  participantModels?: readonly string[];
  closingActivities?: readonly ActivitySummary[];
  compactionObservable?: boolean;
  takeCompaction?(key: string): boolean;
  observeCodexCache?: boolean;
  openTimeoutMs?: number;
  sample?(timing: {
    stage?: 'dialogue' | 'dispatch';
    modelMs: number;
    openMs?: number;
    failure?: string;
    batchSize: number;
    generation: number;
    attempt: number;
    runtime?: string;
    firstTextMs?: number;
    input?: number;
    cached?: number;
    payloadChars: number;
    anchorChars: number;
    windowCount: number;
    floor: number;
    resumed: boolean;
    reanchoring: boolean;
    compacted: boolean;
    upstreamCache?: ReturnType<CacheDiagnostic['sample']>;
  }): void;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  open(durable: { key: string; resume?: string; instructions?: string }, host: HostToolRun): Promise<LocalAgentRuntime>;
}

const EMPTY_SESSION_TOOLS: DirectTools = {
  assistant: { name: '' },
  sessionId: '',
  projects: [],
  tasks: [],
};

function prepareEvent(options: AgentBotRoutingOptions) {
  const openMap = new Map<string, ActivitySummary>();
  for (const activity of options.activities) openMap.set(activity.id, activity);
  for (const closing of options.closingActivities ?? []) {
    if (!openMap.has(closing.id)) openMap.set(closing.id, { ...closing, closeoutInProgress: true });
  }
  const allOpenActivities = [...openMap.values()];
  const closingActivities = allOpenActivities.filter(activity => activity.closeoutInProgress);
  const candidateIds = new Set(allOpenActivities.map(activity => activity.id));
  const locked = options.pinnedActivityId ?? options.input.activityRootId;
  const offeredAppendable = locked
    ? new Set([locked].filter(id => candidateIds.has(id) && !openMap.get(id)?.closeoutInProgress))
    : (options.appendableActivityIds
      ? new Set([...options.appendableActivityIds].filter(id => candidateIds.has(id) && !openMap.get(id)?.closeoutInProgress))
      : new Set(allOpenActivities.filter(activity => !activity.closeoutInProgress).map(activity => activity.id)));
  const receipt = options.receipt;
  const appendableIds = receipt
    ? new Set([...offeredAppendable].filter(id => id !== receipt.rootId && !receipt.observeOnly)) : offeredAppendable;
  const ineligibleActivityIds = allOpenActivities
    .filter(activity => !appendableIds.has(activity.id))
    .map(activity => activity.id);
  const backgroundRootIds = new Set([
    ...candidateIds,
    ...closingActivities.map(activity => activity.id),
    ...(options.quotedClosingActivityId ? [options.quotedClosingActivityId] : []),
    ...(options.quotedArchivedActivityId ? [options.quotedArchivedActivityId] : []),
    ...(options.quotedMessage?.sourceActivityId ? [options.quotedMessage.sourceActivityId] : []),
  ]);
  const quotedInfo = options.quotedMessage ?? (options.input.replyToClientId ? {
    id: options.input.replyToClientId,
    text: '',
    sourceActivityId: options.quotedActivityId ?? options.quotedClosingActivityId ?? options.quotedArchivedActivityId,
    sourceActivityState: options.quotedArchivedActivityId ? 'archived' as const
      : options.quotedClosingActivityId ? 'closing' as const
      : options.quotedActivityId ? 'open' as const : undefined,
  } : undefined);
  const quotedRow = quotedInfo && options.messages?.find(message => message.id === quotedInfo.id);
  const latestReplies = new Map<string, string>();
  if (!receipt && !options.input.systemEvent && !options.pinnedActivityId) {
    for (const message of options.messages ?? []) {
      if (message.role === 'assistant') for (const id of message.rootIds) latestReplies.set(id, message.id);
    }
  }
  const reviewed = options.goalReview?.conversation && openMap.get(options.goalReview.rootId);
  const payload = options.goalReview ? {
    source: options.goalReview.conversation?.source ?? 'goal_review', ...options.goalReview,
    ...(reviewed && { relatedTasks: reviewed.projects, latestGoal: reviewed.description ?? reviewed.goal }),
  } : options.executionResult ? {
    source: 'execution_result', ...options.executionResult,
  } : {
    source: options.input.systemEvent ? 'system' : receipt ? 'activity_receipt' : options.pinnedActivityId ? 'system' : 'user',
    ineligibleActivityIds,
    ...(options.input.systemEvent ? {
      systemEvent: options.input.systemEvent,
    } : receipt ? {
      activityReceipt: { ...receipt, text: options.input.text },
    } : {
      ...(!options.pinnedActivityId && { continuableActivities: Array.from(appendableIds, activityId => ({
        activityId, latestReplyId: latestReplies.get(activityId),
      })) }),
      ...(options.dialogue?.length && { pendingRequests: options.dialogue }),
      ...(options.assistantReply && { assistantReply: options.assistantReply }),
      ownerMessage: {
        clientId: options.input.clientId,
        ...(options.input.referencedGoalId && openMap.has(options.input.referencedGoalId)
          && { referencedGoalId: options.input.referencedGoalId }),
        replyToClientId: options.input.replyToClientId,
        attachmentNames: options.input.attachmentNames,
        attachments: options.attachments?.length ? options.attachments : undefined,
        text: options.input.text,
        ...(options.pinnedActivityId ? { pinnedActivityId: options.pinnedActivityId }
          : locked ? { lockedActivityId: locked } : {}),
        ...(quotedInfo ? {
          quotedReference: {
            id: quotedInfo.id,
            text: (quotedInfo.text || quotedRow?.text || quotedInfo.attachmentNames?.join(', ') || '').slice(0, 1600),
            ...(quotedRow && { rootIds: quotedRow.rootIds, parts: quotedRow.parts?.map(item => ({
              activityId: item.activityId, part: item.part?.slice(0, 1600),
            })) }),
            ...(quotedInfo.attachmentNames?.length ? { attachmentNames: quotedInfo.attachmentNames } : {}),
            ...(quotedInfo.sourceActivityId ? { sourceActivityId: quotedInfo.sourceActivityId } : {}),
            ...(quotedInfo.sourceActivityTitle ? { sourceActivityTitle: quotedInfo.sourceActivityTitle } : {}),
            ...(quotedInfo.sourceActivityState ? { sourceActivityState: quotedInfo.sourceActivityState } : {}),
            ...(options.quotedInputIds?.length ? { quotedInputIds: options.quotedInputIds } : {}),
          },
        } : {}),
      },
    }),
  };
  return { payload, allOpenActivities, closingActivities, candidateIds, backgroundRootIds, appendableIds };
}

function createBufferForEvent(
  options: AgentBotRoutingOptions,
  event: ReturnType<typeof prepareEvent>,
) {
  const attachmentIds = new Set<string>();
  const attachmentSources = new Map<string, string>();
  const unavailableAttachmentIds = new Map<string, string>();
  const quotedMessageId = options.quotedMessage?.id ?? options.input.replyToClientId;

  for (const message of options.messages ?? []) {
    if (message.role !== 'user' || !message.attachments?.length) continue;
    for (const item of message.attachments) {
      if (item.available) {
        attachmentIds.add(item.id);
        unavailableAttachmentIds.delete(item.id);
        if (item.id.startsWith('input:')) attachmentSources.set(item.id, message.id);
      } else {
        attachmentIds.delete(item.id);
        attachmentSources.delete(item.id);
        unavailableAttachmentIds.set(item.id, item.visionUnavailableReason ?? 'blob_missing');
      }
    }
  }

  for (const item of options.attachments ?? []) {
    if (item.available) {
      attachmentIds.add(item.id);
      unavailableAttachmentIds.delete(item.id);
      if (item.id.startsWith('input:')) attachmentSources.set(item.id, options.input.clientId);
      else if (item.id.startsWith('quote:') && quotedMessageId) attachmentSources.set(item.id, quotedMessageId);
    } else {
      attachmentIds.delete(item.id);
      attachmentSources.delete(item.id);
      unavailableAttachmentIds.set(item.id, item.visionUnavailableReason ?? 'blob_missing');
    }
  }

  return createAgentBotTurnProposalBuffer({
    inputId: options.input.clientId,
    inputText: options.input.text,
    lockedGoalId: options.input.activityRootId,
    receipt: Boolean(options.receipt),
    observeOnly: Boolean(options.receipt?.observeOnly),
    quotedMessageId,
    activities: event.allOpenActivities,
    appendableGoalIds: event.appendableIds,
    archivedGoals: options.archived,
    messages: options.messages,
    watermarks: options.watermarks,
    attachmentIds,
    attachmentSources,
    unavailableAttachmentIds,
    hasCurrentAttachments: Boolean(options.attachments?.some(item => item.available)),
    participantModels: options.participantModels,
    sessionTools: options.sessionTools ?? EMPTY_SESSION_TOOLS,
    lookupMessages: options.lookupMessages,
    followUpReceipt: options.receipt,
  });
}

function eventRepairKind(
  requests: readonly AgentBotRoutingOptions[],
  options: AgentBotRoutingOptions,
): AgentBotRepairKind {
  if (requests.length > 1) return 'batch';
  if (options.goalReview) return 'goal_review';
  if (options.executionResult) return 'execution_result';
  if (options.input.systemEvent || options.pinnedActivityId) return 'system';
  if (options.receipt) return 'activity_receipt';
  return 'main_chat';
}

function evaluateGoalReviewOutput(
  output: string,
  goalReview: NonNullable<AgentBotRoutingOptions['goalReview']>,
): Route {
  const parsed = parseEmbeddedActionsPayload(output);
  if (!parsed.hasActionsFence) {
    throw new AgentBotDecisionProblem('format', 'Goal review must return a ```cindy-actions block with submit_review.');
  }
  if (parsed.replyText.trim()) {
    throw new AgentBotDecisionProblem('scope', 'Goal review cannot publish text outside ```cindy-actions.');
  }
  if (parsed.error || !parsed.actions || parsed.actions.length !== 1) {
    throw new AgentBotDecisionProblem('format', parsed.error ?? 'Goal review requires exactly one submit_review action.');
  }
  const entry = parsed.actions[0];
  if (!isRecord(entry) || entry.tool !== 'submit_review') {
    throw new AgentBotDecisionProblem('scope', 'Goal review cannot dispatch work or call write tools.');
  }
  const { tool: _tool, ...rawArgs } = entry;
  const spec = INTERNAL_TOOL_SPEC_MAP.get('submit_review');
  const schemaError = spec ? validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, 'submit_review') : undefined;
  if (schemaError) {
    throw new AgentBotDecisionProblem('format', schemaError);
  }
  if (goalReview.conversation) {
    const decisionPayload = rawArgs.review !== undefined
      ? rawArgs.review
      : rawArgs;
    const serialized = typeof decisionPayload === 'string' ? decisionPayload.trim() : JSON.stringify(decisionPayload);
    if (!serialized || serialized.length > MAX_AGENT_BOT_GOAL_REVIEW_CHARS) {
      throw new AgentBotDecisionProblem('format', 'Invalid goal review.');
    }
    readExecutionDecision(serialized, goalReview.conversation);
    return { targets: [], moveInputIds: [], reply: serialized };
  }
  const reviewValue = rawArgs.review;
  if (typeof reviewValue !== 'string' && !isRecord(reviewValue)) {
    throw new AgentBotDecisionProblem('format', 'Goal review requires a string or object review field.');
  }
  const reply = typeof reviewValue === 'string' ? reviewValue.trim() : JSON.stringify(reviewValue);
  if (!reply || reply.length > MAX_AGENT_BOT_GOAL_REVIEW_CHARS) {
    throw new AgentBotDecisionProblem('format', 'Invalid goal review.');
  }
  goalReview.validate?.(reply);
  return { targets: [], moveInputIds: [], reply };
}

function evaluateExecutionResultOutput(
  output: string,
  executionResult: NonNullable<AgentBotRoutingOptions['executionResult']>,
): Route {
  const parsed = parseEmbeddedActionsPayload(output);
  if (parsed.hasActionsFence) {
    if (parsed.error || !parsed.actions || parsed.actions.length !== 1) {
      throw new AgentBotDecisionProblem('format', parsed.error ?? 'Execution result action block must contain only hold_result.');
    }
    const entry = parsed.actions[0];
    if (!isRecord(entry) || entry.tool !== 'hold_result') {
      throw new AgentBotDecisionProblem('scope', 'A result cannot authorize new actions.');
    }
    const { tool: _tool, ...rawArgs } = entry;
    const spec = INTERNAL_TOOL_SPEC_MAP.get('hold_result');
    const schemaError = spec ? validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, 'hold_result') : undefined;
    if (schemaError) {
      throw new AgentBotDecisionProblem('format', schemaError);
    }
    if (parsed.replyText.trim()) {
      throw new AgentBotDecisionProblem('format', 'hold_result cannot be combined with reply text.');
    }
    if (!executionResult.pending.length) {
      throw new AgentBotDecisionProblem('scope', 'Cannot hold execution result when no sibling results are pending.');
    }
    return { targets: [], moveInputIds: [], hold: true };
  }
  const trimmed = output.trim();
  if (!trimmed) {
    throw new AgentBotDecisionProblem('coverage', 'Expected a natural Markdown reply for the execution result.');
  }
  if (looksLikeRawJsonEnvelope(trimmed)) {
    throw new AgentBotDecisionProblem('format', 'Return execution result directly in natural Markdown text, not a JSON envelope.');
  }
  if (trimmed.length > MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS) {
    throw new AgentBotDecisionProblem('format', `Invalid Agent Bot reply length (exceeds ${MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS} chars).`);
  }
  return { targets: [], moveInputIds: [], reply: trimmed };
}

function evaluateSystemOutput(output: string): Route {
  const parsed = parseEmbeddedActionsPayload(output);
  if (!parsed.hasActionsFence) {
    if (output.trim()) {
      throw new AgentBotDecisionProblem('scope', 'System events cannot reply or execute actions.');
    }
    return { targets: [], moveInputIds: [] };
  }
  if (parsed.error || !parsed.actions) {
    throw new AgentBotDecisionProblem('format', parsed.error ?? 'Invalid system event action block.');
  }
  if (parsed.replyText.trim() || parsed.actions.length > 0) {
    throw new AgentBotDecisionProblem('scope', 'System events cannot reply or execute actions.');
  }
  return { targets: [], moveInputIds: [] };
}

async function evaluateReceiptOutput(
  output: string,
  buffer: ReturnType<typeof createAgentBotTurnProposalBuffer>,
): Promise<Route> {
  const parsed = parseEmbeddedActionsPayload(output);
  if (!parsed.hasActionsFence) {
    if (!output.trim()) return { targets: [], moveInputIds: [] };
    throw new AgentBotDecisionProblem('scope', 'Activity receipts cannot publish a reply.');
  }
  if (parsed.replyText.trim()) {
    throw new AgentBotDecisionProblem('scope', 'Activity receipts cannot publish a reply.');
  }
  if (parsed.error || !parsed.actions) {
    throw new AgentBotDecisionProblem('format', parsed.error ?? 'Invalid activity receipt action block.');
  }
  if (parsed.actions.length === 0) {
    return { targets: [], moveInputIds: [] };
  }
  const evaluated = await evaluateEmbeddedActionList(parsed.actions, '', buffer, {
    allowReply: false,
    requireReply: false,
    allowedTools: RECEIPT_ALLOWED_TOOL_NAME_SET,
  });
  if (evaluated.failures.length > 0) {
    const first = evaluated.failures[0]!;
    throw new AgentBotDecisionProblem(
      first.errorCode === 'TOOL_UNAVAILABLE' || first.errorCode === 'PERMISSION_DENIED' ? 'scope' : 'format',
      first.reason,
    );
  }
  return evaluated.route;
}

function readDialogue(output: string): Route {
  const parsed = parseEmbeddedActionsPayload(output);
  const reply = publicReply(parsed.replyText.trim());
  if (!reply || looksLikeRawJsonEnvelope(reply) || parsed.error) {
    throw new AgentBotDecisionProblem('format', 'Answer in natural language before the optional request_decision marker.');
  }
  if (!parsed.hasActionsFence) return { targets: [], moveInputIds: [], reply };
  const marker = parsed.actions?.[0];
  if (parsed.actions?.length !== 1 || !isRecord(marker) || marker.tool !== 'request_decision' || Object.keys(marker).length !== 1) {
    throw new AgentBotDecisionProblem('format', 'Only request_decision is valid in dialogue. Never propose executable actions here.');
  }
  return { targets: [], moveInputIds: [], reply, needsDecision: true };
}

function requireTaskAssignments(actions: readonly unknown[]) {
  for (const action of actions) {
    if (!isRecord(action) || action.tool !== 'dispatch_task') continue;
    if (typeof action.instruction !== 'string' || !action.instruction.trim()) {
      throw new AgentBotDecisionProblem('assignment', 'Each dispatch_task needs a scoped instruction for the executor.');
    }
    if (action.new_goal && action.project_path === undefined) {
      throw new AgentBotDecisionProblem('assignment', 'Set project_path for each new_goal to the exact registered project path, or null only for non-project work.');
    }
    if (action.after_delivery === undefined && action.collaboration_mode !== 'round_robin' && action.collaboration_mode !== 'compete_and_review') {
      throw new AgentBotDecisionProblem('assignment', 'Set after_delivery per request. Use deliver for read-only work, report for the requested outcome, closeout_and_archive for authorized finish. Preserve explicit lifecycle instructions.');
    }
  }
}

type BatchActionEntry = {
  eventId: number | string;
  reply?: string;
  actions: unknown[];
  supersededBy?: number | string;
};

function readBatchActions(output: string, requests: readonly AgentBotRoutingOptions[]): BatchActionEntry[] {
  const parsed = parseEmbeddedActionsPayload(output);
  if (!parsed.hasActionsFence) {
    throw new AgentBotDecisionProblem('format', 'Batch turn must return a ```cindy-actions block with batch_decision entries.');
  }
  if (parsed.replyText.trim()) {
    throw new AgentBotDecisionProblem('format', 'Batch turn cannot include text outside ```cindy-actions.');
  }
  if (parsed.error || !parsed.actions) {
    throw new AgentBotDecisionProblem('format', parsed.error ?? 'Invalid batch action block.');
  }
  if (parsed.actions.length !== requests.length) {
    throw new AgentBotDecisionProblem('format', 'Each Agent Bot event requires one batch_decision entry in order.');
  }
  const spec = INTERNAL_TOOL_SPEC_MAP.get('batch_decision');
  const entries: BatchActionEntry[] = [];
  for (let i = 0; i < parsed.actions.length; i += 1) {
    const item = parsed.actions[i];
    if (!isRecord(item) || item.tool !== 'batch_decision') {
      throw new AgentBotDecisionProblem('format', 'Each entry in a batch turn must be a batch_decision action.');
    }
    const { tool: _tool, ...rawArgs } = item;
    const schemaError = spec ? validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, `batch_decision[${i}]`) : undefined;
    if (schemaError) {
      throw new AgentBotDecisionProblem('format', schemaError);
    }
    const eventId = rawArgs.event_id as number | string;
    if (eventId !== i + 1 && eventId !== requests[i]!.input.clientId) {
      throw new AgentBotDecisionProblem('format', 'Each Agent Bot event requires a decision in order.');
    }
    entries.push({
      eventId,
      ...(typeof rawArgs.reply === 'string' && { reply: rawArgs.reply }),
      actions: Array.isArray(rawArgs.actions) ? rawArgs.actions : [],
      ...(rawArgs.superseded_by !== undefined && { supersededBy: rawArgs.superseded_by as number | string }),
    });
  }
  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index]!;
    if (row.supersededBy === undefined) continue;
    const later = entries.findIndex(item => item.eventId === row.supersededBy);
    const answer = entries[later];
    const eligible = (event: AgentBotRoutingOptions) =>
      Boolean(event.sessionTools) && !event.receipt && !event.executionResult && !event.goalReview
      && !event.input.systemEvent && !event.pinnedActivityId && !event.input.activityRootId && !event.attachments?.length;
    if (later <= index || !answer || !eligible(requests[index]!) || !eligible(requests[later]!)
      || requests[index]!.sessionTools?.sessionId !== requests[later]!.sessionTools?.sessionId
      || row.actions.length > 0 || row.reply !== undefined
      || answer.actions.length > 0 || typeof answer.reply !== 'string' || !publicReply(answer.reply)) {
      throw new AgentBotDecisionProblem('coverage', 'A replaced question needs a later direct answer in the same chat.');
    }
  }
  return entries;
}

async function evaluateBatchOutput(
  output: string,
  requests: readonly AgentBotRoutingOptions[],
  baseEvents: readonly ReturnType<typeof prepareEvent>[],
): Promise<{ routes: Route[]; saved: SettledDecision[] }> {
  const entries = readBatchActions(output, requests);
  const aliases = new Map<string, string>();
  const created: ActivitySummary[] = [];
  const routes: Route[] = [];
  const saved: SettledDecision[] = [];
  const supersededTargets: { index: number; laterIndex: number; goalId: string; part?: string }[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index]!;
    const request = requests[index]!;
    const baseEvent = baseEvents[index]!;
    const source = baseEvent.payload.source;
    const inputId = request.input.clientId;

    if (row.supersededBy !== undefined) {
      const route: Route = { targets: [], moveInputIds: [] };
      routes.push(route);
      saved.push({ inputId, route, corrected: true });
      continue;
    }

    if (source === 'system') {
      if (row.reply?.trim() || row.actions.length > 0) {
        throw new AgentBotDecisionProblem('scope', 'System events cannot reply or execute actions.');
      }
      const route: Route = { targets: [], moveInputIds: [] };
      routes.push(route);
      saved.push({ inputId, route });
      continue;
    }

    const currentEvent = created.length === 0 || source !== 'user'
      ? baseEvent
      : prepareEvent({
        ...request,
        activities: [...request.activities, ...created],
        appendableActivityIds: new Set([...baseEvent.appendableIds, ...created.map(activity => activity.id)]),
      });
    const buffer = createBufferForEvent(request, currentEvent);

    if (source === 'activity_receipt') {
      if (row.reply?.trim()) {
        throw new AgentBotDecisionProblem('scope', 'Activity receipts cannot publish a reply.');
      }
      if (row.actions.length === 0) {
        const route: Route = { targets: [], moveInputIds: [] };
        routes.push(route);
        saved.push({ inputId, route });
        continue;
      }
      const evaluated = await evaluateEmbeddedActionList(row.actions, '', buffer, {
        allowReply: false,
        requireReply: false,
        allowedTools: RECEIPT_ALLOWED_TOOL_NAME_SET,
      });
      if (evaluated.failures.length > 0) {
        throw new AgentBotDecisionProblem('scope', evaluated.failures[0]!.reason);
      }
      routes.push(evaluated.route);
      saved.push({ inputId, route: evaluated.route });
      continue;
    }

    if (request.assistantReply) {
      if (row.reply?.trim() || (requests.length === 1 && !row.actions.length)) {
        throw new AgentBotDecisionProblem('format', 'Return only the requested decision. Do not repeat the public answer.');
      }
      requireTaskAssignments(row.actions);
      if (row.actions.some(action => isRecord(action) && action.tool === 'dispatch_task'
        && Array.isArray(action.constraints) && action.constraints.length > 0)) {
        throw new AgentBotDecisionProblem('assignment',
          'In a dispatch batch omit constraints. Put all still-applicable task limits directly in instruction, excluding superseded text and coordination requests.');
      }
      if (!row.actions.length) {
        const route: Route = { targets: [], moveInputIds: [] };
        routes.push(route);
        saved.push({ inputId, route });
        continue;
      }
    }
    const sanitizedActions: unknown[] = [];
    for (const rawEntry of row.actions) {
      if (!isRecord(rawEntry)) {
        sanitizedActions.push(rawEntry);
        continue;
      }
      const entry = { ...rawEntry };
      const supersededBy = entry.superseded_by;
      if (supersededBy !== undefined) {
        delete entry.superseded_by;
      }
      if (entry.tool === 'dispatch_task' && typeof entry.goal_id === 'string' && /^@\d+\.\d+$/.test(entry.goal_id)) {
        const resolved = aliases.get(entry.goal_id);
        if (!resolved) {
          throw new AgentBotDecisionProblem('target', 'Unknown Agent Bot batch activity reference.');
        }
        entry.goal_id = resolved;
      }
      if (supersededBy !== undefined) {
        const laterIndex = entries.findIndex(item => item.eventId === supersededBy);
        if (laterIndex <= index || typeof entry.goal_id !== 'string' || entry.tool !== 'dispatch_task') {
          throw new AgentBotDecisionProblem('scope', 'Invalid Agent Bot supersession.');
        }
        const part = typeof entry.instruction === 'string' ? entry.instruction
          : typeof entry.part === 'string' ? entry.part : undefined;
        supersededTargets.push({ index, laterIndex, goalId: entry.goal_id, part });
      }
      sanitizedActions.push(entry);
    }

    const replyText = row.reply ? publicReply(row.reply) : '';
    const evaluated = await evaluateEmbeddedActionList(sanitizedActions, replyText, buffer, {
      allowReply: !request.assistantReply,
      requireReply: !request.assistantReply,
    });
    const route = evaluated.route;
    if (!('targets' in route) || (!route.targets.length && !route.reply && !route.statusActivityIds?.length
      && !route.restoreActivityId && !route.openSessionId && !route.followUps?.length && !route.actionFailures?.length)) {
      throw new AgentBotDecisionProblem('coverage', 'Missing or empty batch event disposition.');
    }

    const newGoalPositions = sanitizedActions.flatMap((entry, actionIdx) =>
      isRecord(entry) && entry.tool === 'dispatch_task' && isRecord(entry.new_goal) ? [actionIdx + 1] : []);
    const newTargets = route.targets.filter((target): target is Extract<RouteTarget, { new: NonNullable<import('../../shared/buddyParallelDm.js').AgentBotInputTarget['new']> }> => 'new' in target);
    for (let offset = 0; offset < newTargets.length; offset += 1) {
      const target = newTargets[offset]!;
      const id = agentBotNewActivityId(inputId, offset);
      const pos = newGoalPositions[offset] ?? (offset + 1);
      aliases.set(`@${index + 1}.${pos}`, id);
      created.push({ ...target.new, id, pendingInputs: [], dispatchPending: true });
    }

    routes.push(route);
    saved.push({ inputId, route });
  }

  for (const item of supersededTargets) {
    const route = routes[item.index]!;
    const laterRoute = routes[item.laterIndex]!;
    if (!('targets' in route) || !('targets' in laterRoute)
      || !laterRoute.targets.some(target => 'activityId' in target && target.activityId === item.goalId && !target.intent)) {
      throw new AgentBotDecisionProblem('scope', 'Invalid Agent Bot supersession.');
    }
    const part = (item.part ?? requests[item.index]!.input.text).trim();
    const start = requests[item.index]!.input.text.indexOf(part);
    if (!part || start < 0) {
      throw new AgentBotDecisionProblem('scope', 'Cannot resolve the corrected Agent Bot request slice.');
    }
    const ref: AgentBotTextRef = { inputId: requests[item.index]!.input.clientId, start, end: start + part.length };
    (saved[item.laterIndex]!.corrections ??= []).push({ activityId: item.goalId, ref });
    routes[item.index] = {
      ...route,
      targets: route.targets.filter(target => !('activityId' in target) || target.activityId !== item.goalId),
      reply: undefined,
    };
    saved[item.index] = { ...saved[item.index]!, route: routes[item.index]!, corrected: true };
  }

  for (let index = 0; index < saved.length; index += 1) {
    const corrections = saved[index]!.corrections;
    const route = routes[index]!;
    if (!corrections?.length || !('targets' in route)) continue;
    for (const { activityId, ref, constraints } of corrections) {
      const target = route.targets.find(entry => 'activityId' in entry && entry.activityId === activityId);
      if (!target || !('activityId' in target) || target.intent) continue;
      target.context ??= { activities: [], inputs: [] };
      (target.context.replaces ??= []).push(ref);
      if (constraints?.length) (target.context.constraints ??= []).push(...constraints);
    }
  }

  return { routes, saved };
}

function dispatchPolicy(target?: RouteTarget) {
  return target?.keepOpen ? 'keep_open' : target?.retainAfterReport ? 'report' : target?.afterDelivery;
}

function assertRepairScope(
  original: string,
  routes: readonly Route[],
  requests: readonly AgentBotRoutingOptions[],
  allowFreshTarget: boolean,
) {
  const parsed = parseEmbeddedActionsPayload(original);
  if (requests.length > 1 || parsed.actions?.some(entry => isRecord(entry) && entry.tool === 'batch_decision')) {
    if (!parsed.actions) return;
    for (let index = 0; index < requests.length; index += 1) {
      const priorEntry = parsed.actions[index];
      const route = routes[index];
      if (!isRecord(priorEntry) || priorEntry.tool !== 'batch_decision' || !Array.isArray(priorEntry.actions) || !route || !('targets' in route)) {
        continue;
      }
      const priorTargets = priorEntry.actions
        .filter((entry): entry is Record<string, unknown> => isRecord(entry) && (entry.tool === 'dispatch_task' || entry.tool === 'control_goal'));
      if (!priorTargets.length) continue;
      const changesNamedTarget = priorTargets.some(prior => {
        if (typeof prior.goal_id === 'string' && !prior.goal_id.startsWith('@')) {
          return !route.targets.some(target => 'activityId' in target && target.activityId === prior.goal_id);
        }
        return false;
      });
      const addsControl = route.targets.some(target =>
        'activityId' in target && Boolean(target.intent)
        && !priorTargets.some(prior => prior.tool === 'control_goal' && prior.goal_id === target.activityId && prior.action === target.intent));
      const changesDelivery = priorTargets.some((prior, i) => prior.tool === 'dispatch_task'
        && prior.after_delivery !== undefined && prior.after_delivery !== dispatchPolicy(route.targets[i]));
      if (changesNamedTarget || changesDelivery || addsControl || route.restoreActivityId || route.moveInputIds.length) {
        throw new AgentBotDecisionProblem('scope', 'A repair cannot change destinations or authorize an operation.');
      }
    }
    return;
  }
  const priorActions = parsed.actions
    ? parsed.actions
      .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.tool === 'string')
      .map(entry => ({
        tool: entry.tool as string,
        afterDelivery: entry.after_delivery,
        ...(typeof entry.goal_id === 'string' && { goalId: entry.goal_id }),
        ...(isRecord(entry.new_goal) && typeof entry.new_goal.kind === 'string' && { kind: entry.new_goal.kind }),
        ...(typeof entry.action === 'string' && { action: entry.action }),
      }))
    : [];
  const route = routes[0];
  if (!route || !('targets' in route)) return;
  const priorTargets = priorActions.filter(item => item.tool === 'dispatch_task' || item.tool === 'control_goal');
  if (!priorTargets.length) return;
  const changesPlan = priorTargets.length !== route.targets.length
    || priorTargets.some((prior, i) => {
      const current = route.targets[i];
      if (!current) return true;
      if (prior.goalId && !prior.goalId.startsWith('@')) {
        return !('activityId' in current) || current.activityId !== prior.goalId;
      }
      if (prior.kind) {
        return !('new' in current) || current.new.kind !== prior.kind;
      }
      return false;
    });
  const preservesOperation = route.targets.every((target, i) => {
    const prior = priorTargets[i];
    if ('activityId' in target && target.intent) return prior?.tool === 'control_goal' && prior.action === target.intent;
    const policy = dispatchPolicy(target);
    if (prior?.tool !== 'dispatch_task') return !policy;
    if (prior.afterDelivery !== undefined) return prior.afterDelivery === policy;
    return !policy || policy === 'report' || policy === 'deliver' || policy === 'keep_open'
      || Boolean(requests[0]?.assistantReply && policy === 'closeout_and_archive');
  });
  const freshTargetFallback = allowFreshTarget
    && !requests[0]?.input.activityRootId
    && Boolean(requests[0]?.input.text.trim())
    && route.targets.length > 0
    && route.targets.every(target => 'new' in target)
    && priorTargets.every(prior => Boolean(prior.goalId));
  if ((!freshTargetFallback && changesPlan)
    || route.restoreActivityId
    || route.moveInputIds.length
    || ((!freshTargetFallback || priorTargets.some(prior => prior.afterDelivery !== undefined)) && !preservesOperation)) {
    throw new AgentBotDecisionProblem('scope', 'A repair cannot change destinations or authorize an operation.');
  }
}

export async function agentBotPreparation(
  directory: string,
  scope: readonly unknown[],
  modelIdentity: string,
  dialogue = false,
) {
  const { instructions, instructionHash } = assembleMainChatRoutingPrompt(dialogue);
  const key = digest(scope);
  const state = await readCheckpoint(path.join(directory, key + '.json'));
  if (state.pending) return;
  if (state.resume && (state.instructionSlot !== 'system' || state.instructionHash !== instructionHash
    || state.modelIdentity !== modelIdentity)) return;
  return { key: state.nativeKey ?? key, resume: state.resume, instructions };
}

export async function routeAgentBotInput(options: AgentBotRoutingOptions): Promise<Route> {
  return (await routeAgentBotBatch([options]))[0]!;
}

export async function routeAgentBotBatch(requests: AgentBotRoutingOptions[]): Promise<Route[]> {
  const options = requests.at(-1);
  if (!options || requests.length > 8) throw new Error('Invalid Agent Bot batch size.');
  const key = digest(options.scope);
  const inputIds = new Set(requests.map(item => item.input.clientId));
  if (inputIds.size !== requests.length || requests.some(item => item.directory !== options.directory
    || digest(item.scope) !== key || item.modelIdentity !== options.modelIdentity)) {
    throw new Error('Incompatible Agent Bot batch.');
  }
  const file = path.join(options.directory, key + '.json');
  let state = await readCheckpoint(file);
  let nativeKey = key;
  if (options.legacyScope && !state.resume && !state.pending && !state.settled) {
    const legacyKey = digest(options.legacyScope);
    const legacy = await readCheckpoint(path.join(options.directory, legacyKey + '.json'));
    if (legacy.resume || legacy.settled || legacy.pending) {
      state = { ...legacy, modelIdentity: options.modelIdentity, nativeKey: legacyKey };
    }
  }
  nativeKey = state.nativeKey ?? key;
  const legacyIds = routingWindowEnabled && state.windowFrom === undefined && state.resume && state.offeredMessages
    ? await options.legacyVisibleIds?.() ?? new Set(options.messages?.map(message => message.id))
    : undefined;
  let compacted = false;
  let lower = 0;
  let upper: number = routingWindowLimit;
  let size = upper;
  for (;;) {
    try {
      return await routeWindow(requests, options, state, file, key, nativeKey, inputIds, size, size < upper, legacyIds, () => {
        compacted ||= Boolean(options.takeCompaction?.(nativeKey));
        return compacted;
      });
    } catch (error) {
      if (error instanceof AnchorFits) lower = size;
      else if (error instanceof AnchorOverflow && size > lower) {
        if (error.limit !== undefined) {
          upper = error.limit;
          size = upper;
          continue;
        }
        upper = Math.min(size - 1, options.messages?.length ?? 0);
      } else throw error;
      size = Math.ceil((lower + upper) / 2);
    }
  }
}

class AnchorFits extends Error {}

class AnchorOverflow extends Error {
  constructor(readonly limit?: number) { super('Agent Bot anchor exceeds the 100k token budget.'); }
}

async function routeWindow(
  requests: AgentBotRoutingOptions[],
  options: AgentBotRoutingOptions,
  state: Checkpoint,
  file: string,
  key: string,
  nativeKey: string,
  inputIds: Set<string>,
  size: number,
  probe: boolean,
  legacyIds: ReadonlySet<string> | undefined,
  takeCompaction: () => boolean,
): Promise<Route[]> {
  const stage = options.dialogue ? 'dialogue' : options.assistantReply ? 'dispatch' : undefined;
  const { instructions, instructionHash: routingInstructionHash } = assembleMainChatRoutingPrompt(stage === 'dialogue');
  const indexedMessages = messageWindow(options.messages ?? [], inputIds, size);
  const windowIds = new Set(indexedMessages.map(message => message.id));
  const windowFrom = routingWindowEnabled && options.messages
    ? size === 0 ? Number.MAX_SAFE_INTEGER : indexedMessages.length === size ? indexedMessages[0]!.position : 0
    : undefined;
  const originals = new Map<string, AgentBotRoutingMessage>();
  const scoped = requests.map(item => {
    const quote = item.quotedMessage?.id ?? item.input.replyToClientId;
    const quoted = quote && item.messages?.find(message => message.id === quote);
    const sources = new Set(item.quotedInputIds);
    if (quoted && quoted.answersUserId) sources.add(quoted.answersUserId);
    const messages = item.messages?.filter(message => {
      if (inputIds.has(message.id)) return false;
      if (windowIds.has(message.id)) return true;
      if (size && message.quotable && (message.id === quote || sources.has(message.id))) {
        const { replyToClientId: _reply, ...source } = message;
        originals.set(message.id, source);
        return true;
      }
      return message.id === quote && !message.quotable;
    });
    const turns = item.turns?.filter(turn => !inputIds.has(turn.inputId)
      && (!windowFrom || windowIds.has(turn.inputId)));
    return { ...item, messages, turns: routingWindowEnabled ? turns?.slice(-30) : turns };
  });
  const events = scoped.map(prepareEvent);
  const { allOpenActivities, closingActivities, candidateIds, backgroundRootIds } = events.at(-1)!;
  await options.assertCurrent();
  const previous = state.instructionHash === routingInstructionHash
    ? state.settledBatch ?? (state.settled ? [state.settled] : [])
    : [];
  const matched = requests.map(request => previous.find(item => item.inputId === request.input.clientId));
  let resetCorruptSettled = false;
  const exactSet = previous.length === requests.length && previous.every((entry, i) => entry.inputId === requests[i]?.input.clientId);
  if (matched.some(Boolean) && (!stage || exactSet)) {
    if (!matched.every(Boolean)) throw new Error('Replay settled Agent Bot decisions separately.');
    const replayRoutes = matched.map(item => item!.route);
    if (replayRoutes.every(route => route && typeof route === 'object'
      && (('targets' in route && Array.isArray(route.targets)) || 'kind' in route))) {
      const replay = replayRoutes[0];
      if (options.goalReview?.validate && replay && 'targets' in replay && replay.reply) {
        try {
          options.goalReview.validate(replay.reply);
          return replayRoutes;
        } catch {
          resetCorruptSettled = true;
        }
      } else return replayRoutes;
    }
    resetCorruptSettled = true;
  }
  const index = (scoped.at(-1)!.turns ?? []).filter(turn => backgroundRootIds.has(turn.rootId) && !inputIds.has(turn.inputId));
  const compactTurns = Boolean(options.messages);
  const indexedTurns = index.map(({ rootId, inputId, answerId, ownerText, answerExcerpt }) => compactTurns
    ? { rootId, inputId, ...(answerId ? { answerId } : {}) }
    : { rootId, inputId, ownerText, answerExcerpt });
  const turnKey = (turn: { rootId: string; inputId: string }) => JSON.stringify([turn.rootId, turn.inputId]);
  const offeredTurns = Object.fromEntries(indexedTurns.map(turn => [turnKey(turn), digest(turn)]));
  const visibleInputIds = options.messages?.filter(message => inputIds.has(message.id)).map(message => message.id);
  const offeredHistory = [...originals.values(), ...indexedMessages];
  const positions = windowFrom === undefined ? undefined : Object.fromEntries([
    ...offeredHistory, ...(options.messages ?? []).filter(message => inputIds.has(message.id)),
  ].map(message => [message.id, message.position]));
  const missing = (id: string) => !Object.hasOwn(offeredMessages, id) && !visibleInputIds?.includes(id)
    && (legacyIds ? !legacyIds.has(id) : windowFrom === undefined || (state.positions?.[id] ?? Infinity) >= windowFrom);
  const offeredMessages = Object.fromEntries(offeredHistory.map(message => [message.id, digest(message)]));
  const participantIndex = digest([options.participantModels]);
  const archived = options.goalReview ? undefined : options.archived;
  const currentArchive = archived && {
    all: digest(archived), prefix: digest(archived.slice(0, -1)), lastId: archived.at(-1)?.id,
  };
  let archiveIndex = state.archiveIndex;
  const offered = Object.fromEntries(allOpenActivities.map(activity => [activity.id, digest(activitySkeleton(activity, allOpenActivities.length))]));
  const offeredCore = Object.fromEntries(allOpenActivities.map(activity => [activity.id, digest({ id: activity.id, kind: activity.kind, goal: activity.goal })]));
  const fields = Object.fromEntries(allOpenActivities.map(activity => [activity.id,
    Object.fromEntries(Object.entries(activitySkeleton(activity, allOpenActivities.length)).map(([field, value]) => [field, digest(value ?? null)]))]));
  const watermarks = Object.fromEntries(options.watermarks ?? []);
  const recentText = Object.fromEntries(requests.map(request => [request.receipt?.messageId ?? request.input.clientId,
    digest(request.input.text)]));
  const systemSlotActive = state.instructionSlot === 'system' && state.instructionHash === routingInstructionHash;
  const resumable = options.resumable !== false;
  let resume = resumable && !resetCorruptSettled && systemSlotActive && state.modelIdentity === options.modelIdentity
    ? state.resume
    : undefined;
  let generation = state.generation ?? 0;
  const generationKey = (value: number) => digest([key, options.modelIdentity, value]);
  const rotate = () => {
    resume = undefined;
    nativeKey = generationKey(++generation);
  };
  const revoked = options.messages && [...Object.keys(state.offeredMessages ?? {}), ...state.visibleInputIds ?? []]
    .some(missing);
  if (state.pending || resetCorruptSettled || (resume && revoked)) rotate();
  else if (!resume) nativeKey = generation ? generationKey(generation) : key;
  let toolIndex = state.toolIndex;
  const store = async (next: Partial<Checkpoint>) => {
    options.signal.throwIfAborted();
    await options.assertCurrent();
    await writeAtomicJsonFile(file, JSON.stringify({
      version: 1, instructionSlot: 'system', resume, nativeKey, modelIdentity: options.modelIdentity,
      generation, fields, watermarks, recentText, visibleInputIds, windowFrom, positions,
      windowSize: routingWindowEnabled ? size : undefined, participantIndex, archiveIndex, instructionHash: routingInstructionHash,
      offered, offeredCore, offeredTurns, offeredMessages, toolIndex, ...next,
    }), { mode: 0o600 });
  };
  const resetCleanCheckpoint = async () => {
    if (options.signal.aborted) return;
    try {
      await options.assertCurrent();
      await writeAtomicJsonFile(file, JSON.stringify({
        version: 1,
        instructionSlot: 'system',
        nativeKey: key,
        modelIdentity: options.modelIdentity,
        instructionHash: routingInstructionHash,
        offered: {},
        offeredCore: {},
        offeredTurns: {},
      }), { mode: 0o600 });
    } catch {
    }
  };
  const repairKind = eventRepairKind(requests, options);
  const singleMainChat = repairKind === 'main_chat';
  let activeProposalBuffer: ReturnType<typeof createAgentBotTurnProposalBuffer> | undefined;
  const previewReplies = new Map<string, string>();
  const preview = options.previewReply && singleMainChat && !options.assistantReply && options.sessionTools
    ? createDirectReplyPreview([options.input.clientId], (inputId, text) => {
      if (text) previewReplies.set(inputId, text);
      else previewReplies.delete(inputId);
      if (text === undefined) options.previewReply!(inputId);
      else options.previewReply!(inputId, text);
    })
    : undefined;
  let sendCheckpointed = false;
  let nextReanchor = false;
  let repair: string | undefined;
  let attempt = 0;

  const run = () => {
    attempt++;
    const reanchoring = Boolean(resume && ((attempt === 1 ? takeCompaction() : options.takeCompaction?.(nativeKey)) || state.reanchorNextTurn));
    activeProposalBuffer = requests.length === 1 && (repairKind === 'main_chat' || repairKind === 'activity_receipt')
      ? createBufferForEvent(options, events[0]!)
      : undefined;
    const fullAnchor = !resume || reanchoring;
    const priorArchive = fullAnchor ? undefined : state.archiveIndex;
    archiveIndex = currentArchive ?? priorArchive;
    const archiveChanged = currentArchive && priorArchive?.all !== currentArchive.all;
    const rollover = archiveChanged && archived && archived.length >= 3 && priorArchive?.lastId
      && priorArchive.prefix === digest(archived.slice(1)) && !archived.some(item => item.id === priorArchive.lastId);
    if (routingWindowEnabled && !fullAnchor && !repair && state.windowSize && size > state.windowSize
      && indexedMessages.length > state.windowSize) throw new AnchorOverflow(state.windowSize);
    const updated: ReturnType<typeof activitySkeleton>[] = [];
    const activityEvents: Record<string, unknown>[] = [];
    for (const activity of allOpenActivities) {
      if (fullAnchor || !state.offered[activity.id] || state.offeredCore?.[activity.id] !== offeredCore[activity.id]) {
        updated.push(activitySkeleton(activity, allOpenActivities.length));
      } else if (state.offered[activity.id] !== offered[activity.id]) {
        const prior = state.fields?.[activity.id] ?? {};
        const patch: Record<string, unknown> = { id: activity.id };
        for (const [field, value] of Object.entries(activitySkeleton(activity, allOpenActivities.length))) {
          if (field !== 'updatedAt' && prior[field] !== fields[activity.id]?.[field]) patch[field] = value ?? null;
        }
        for (const field of Object.keys(prior)) if (!Object.hasOwn(fields[activity.id]!, field)) patch[field] = null;
        if (Object.keys(patch).length > 1) activityEvents.push(patch);
      }
    }
    const removed = resume ? Object.keys(state.offered).filter(id => !candidateIds.has(id)) : [];
    const turnUpdates = indexedTurns.filter(turn => fullAnchor || state.offeredTurns?.[turnKey(turn)] !== offeredTurns[turnKey(turn)]);
    const removedTurns = resume ? Object.keys(state.offeredTurns ?? {}).filter(id => !Object.hasOwn(offeredTurns, id))
      .map(id => JSON.parse(id) as [string, string]).filter(([, id]) => !windowFrom || windowIds.has(id)) : [];
    const fallbackActiveActivities = options.compactionObservable === true
      ? undefined
      : allOpenActivities.map(activity => ({ id: activity.id, goal: activity.goal, status: activity.status }));
    const watermarkChanges = Object.fromEntries([
      ...Object.entries(watermarks).filter(([id, value]) => state.watermarks?.[id] !== value),
      ...Object.keys(state.watermarks ?? {}).filter(id => !Object.hasOwn(watermarks, id)).map(id => [id, null]),
    ]);
    const receipts = new Map(requests.filter(item => item.receipt).map(item =>
      [item.receipt!.messageId, item.input.text]));
    const messageUpdates = offeredHistory
      .filter(message => fullAnchor || state.offeredMessages?.[message.id] !== offeredMessages[message.id])
      .map(message => {
        if ((message.text && receipts.get(message.id) === message.text)
          || (!fullAnchor && state.recentText?.[message.id] === digest(message.text))) {
          return { ...message, text: undefined, textFrom: message.id };
        }
        return message;
      });
    const tools = options.sessionTools && (!repair || fullAnchor)
      ? sessionToolChanges(options.sessionTools, fullAnchor || !options.compactionObservable ? undefined : state.toolIndex,
        events.some(event => event.payload.source === 'user'))
      : undefined;
    if (tools) toolIndex = tools.index;
    const eventRules = assembleEventRules({
      stage,
      sources: events.map(entry => entry.payload.source),
      hasBatch: requests.length > 1,
      hasRepair: Boolean(repair),
      hasConversation: Boolean(options.goalReview?.conversation),
    });
    const payload = JSON.stringify(repair && !fullAnchor ? { repair } : {
      updated,
      ...(eventRules.length && { eventRules }),
      ...(tools && Object.keys(tools.payload).length && { sessionTools: tools.payload }),
      ...((fullAnchor || state.participantIndex !== participantIndex) && { participantModels: options.participantModels }),
      ...(rollover
        ? { restorableActivitiesDelta: { removeId: priorArchive.lastId, prepend: archived[0] } }
        : archiveChanged && { restorableActivities: archived }),
      ...(activityEvents.length > 0 && { activityEvents }),
      removed,
      ...(reanchoring && { reanchoredAfterCompaction: true }),
      ...(fallbackActiveActivities && { activeActivities: fallbackActiveActivities }),
      ...(closingActivities.length > 0 && { closingActivities: closingActivities.map(activity => activity.id) }),
      ...(options.turns && { turnUpdates, removedTurns }),
      ...(options.messages && {
        messageUpdates,
        removedMessages: resume ? Object.keys(state.offeredMessages ?? {}).filter(missing) : [],
        ...(fullAnchor ? { watermarks } : { watermarkChanges }),
      }),
      ...(state.pending && !stage && { priorInputOutcomeUnknown: state.pendingBatch ?? state.pending }),
      ...(requests.length === 1 ? events[0]!.payload : {
        events: events.map((entry, i) => ({ eventId: i + 1, ...entry.payload })),
      }),
      ...(repair && { repair }),
    });
    if (routingWindowEnabled && !withinAnchorBudget(payload)) {
      if (repair) throw new Error('Agent Bot repair exceeds the routing budget.');
      throw new AnchorOverflow();
    }
    if (probe) throw new AnchorFits();
    const metrics = { anchorChars: fullAnchor ? payload.length : 0, windowCount: indexedMessages.length, floor: windowFrom ?? 0 };
    const resumed = Boolean(resume);
    let cacheDiagnostic: CacheDiagnostic | undefined;
    const began = performance.now();
    let openMs: number | undefined;
    let completed = false;
    const visionImages = repair && !fullAnchor
      ? undefined
      : requests.flatMap(request => request.visionImages ?? []).slice(0, MAX_AGENT_BOT_VISION_IMAGES);
    return runAgentBotModel(
      host => openAgentBotRoutingRuntime(owner => options.open({ key: nativeKey, resume, instructions }, owner),
        host, options.openTimeoutMs && options.openTimeoutMs * Math.min(attempt, 2)),
      payload,
      options.signal,
      activeProposalBuffer?.invoke,
      {
        ...(visionImages?.length && { images: visionImages }),
        preview: repair ? undefined : preview,
        onDecision: !stage && requests.length === 1 && !repair && !options.executionResult && !options.goalReview && !options.input.systemEvent
          && !options.input.activityRootId && !options.input.replyToClientId && !options.receipt ? options.onDecision : undefined,
        waitForCompaction: !options.takeCompaction,
        async beforeSend(runtime) {
          openMs = Math.round(performance.now() - began);
          if (resume && !runtime.resumed) throw new RoutingResumeUnavailable();
          if (resumable) resume = runtime.id || resume;
          await store({
            pending: options.input.clientId,
            ...(requests.length > 1 && { pendingBatch: [...inputIds] }),
            ...(state.reanchorNextTurn ? { reanchorNextTurn: true } : {}),
          });
          sendCheckpointed = true;
          if (options.observeCodexCache && resume) {
            const { native } = readLocalAgentResumeId(resume);
            if (native) cacheDiagnostic = beginAgentBotCacheDiagnostic(native);
          }
        },
        async complete(runtime, meta) {
          if (resumable) {
            resume = runtime.id || resume;
            if (!resume) throw new Error('The Agent Bot discriminator has no durable native identity.');
          } else resume = undefined;
          nextReanchor = meta.compacted;
          completed = true;
          options.sample?.({
            ...(stage && { stage }), batchSize: requests.length, generation, attempt, openMs, runtime: meta.runtime, firstTextMs: meta.firstTextMs,
            modelMs: meta.modelMs, ...meta.usage, payloadChars: payload.length, ...metrics, resumed,
            reanchoring, compacted: meta.compacted, upstreamCache: cacheDiagnostic?.sample(),
          });
        },
      },
    ).catch(error => {
      if (error instanceof RebatchOwnerInputs) throw error;
      if (!completed) options.sample?.({
        ...(stage && { stage }), batchSize: requests.length, generation, attempt, openMs, modelMs: Math.round(performance.now() - began),
        failure: error instanceof AgentBotRoutingOpenTimeout ? 'open-timeout' : options.signal.aborted ? 'aborted'
          : openMs === undefined ? 'open' : sendCheckpointed ? 'turn' : 'before-send',
        payloadChars: payload.length, ...metrics, resumed, reanchoring, compacted: false, upstreamCache: cacheDiagnostic?.sample(),
      });
      if (!options.signal.aborted && openMs === undefined && !(error instanceof AgentBotRoutingUnavailable)
        && (error as { code?: unknown } | null)?.code !== 'RESUME_UNAVAILABLE') {
        throw new AgentBotRoutingUnavailable('The Agent Bot routing model could not open.');
      }
      throw error;
    }).finally(() => cacheDiagnostic?.close());
  };

  const runWithResumeFallback = async () => {
    try {
      return await run();
    } catch (error) {
      const unavailable = resume && (error instanceof RoutingResumeUnavailable
        || (error as { code?: string })?.code === 'RESUME_UNAVAILABLE');
      if (options.signal.aborted || sendCheckpointed || (!unavailable && !(error instanceof AgentBotRoutingOpenTimeout))) throw error;
      await options.assertCurrent();
      rotate();
      return run();
    }
  };

  const classifyErrorKind = (error: unknown, reason: AgentBotDecisionProblem['reason']) => {
    if (error instanceof SyntaxError) return 'json_syntax';
    if (error instanceof InvalidSharedRequest) return 'invalid_shared_request';
    const message = error instanceof Error ? error.message : '';
    if (/Invalid Agent Bot reply length/i.test(message)) return 'reply_too_long';
    if (/Invalid Agent Bot reply/i.test(message)) return 'invalid_reply';
    if (/JSON envelope/i.test(message)) return 'json_syntax';
    if (reason === 'coverage') return 'missing_disposition';
    if (reason === 'target') return 'invalid_target';
    if (reason === 'scope') return 'invalid_scope';
    if (reason === 'evidence') return 'invalid_evidence';
    if (reason === 'reference') return 'invalid_reference';
    if (reason === 'assignment') return 'invalid_assignment';
    return 'schema_validation';
  };

  const decisionFailure = (
    error: unknown,
    output: string,
    stage: 'initial' | 'repair',
    fallback: AgentBotDecisionProblem['reason'] = 'format',
  ) => {
    const reason = error instanceof AgentBotDecisionProblem ? error.reason : fallback;
    const errorKind = classifyErrorKind(error, reason);
    const start = output.trimStart();
    options.onDecisionFailure?.({
      reason,
      stage,
      outputChars: output.length,
      errorKind,
      outputShape: !start ? 'empty' : start.startsWith('{') ? 'object' : /^`{3}/.test(start) ? 'fenced' : 'other',
    });
    return error instanceof AgentBotDecisionProblem
      ? error
      : new AgentBotDecisionProblem(
        reason,
        error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Invalid Agent Bot decision.',
      );
  };

  const evaluateTurn = async (output: string): Promise<{ routes: Route[]; saved: SettledDecision[] }> => {
    if (requests.length > 1) {
      return evaluateBatchOutput(output, scoped, events);
    }
    if (options.goalReview) {
      const route = evaluateGoalReviewOutput(output, options.goalReview);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    if (options.executionResult) {
      const route = evaluateExecutionResultOutput(output, options.executionResult);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    if (options.input.systemEvent || options.pinnedActivityId) {
      const route = evaluateSystemOutput(output);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    const buffer = activeProposalBuffer ?? createBufferForEvent(options, events[0]!);
    if (options.receipt) {
      const route = await evaluateReceiptOutput(output, buffer);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    if (stage === 'dialogue') {
      const route = readDialogue(output);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    if (stage === 'dispatch') {
      const parsed = parseEmbeddedActionsPayload(output);
      if (parsed.error || !parsed.actions?.length) {
        throw new AgentBotDecisionProblem('format', 'Already answered. Return only the cindy-actions decision block.');
      }
      if (parsed.actions.some(action => isRecord(action) && action.tool === 'batch_decision')) {
        return evaluateBatchOutput(output, scoped, events);
      }
      requireTaskAssignments(parsed.actions);
      const { route } = await evaluateEmbeddedActionList(parsed.actions, '', buffer, { allowReply: false });
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    if (buffer.hasProposals()) {
      const route = buffer.compile(output);
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    const embedded = await evaluateEmbeddedAgentBotActions(output, buffer, { allowReply: true });
    if (embedded.hasActionsFence && embedded.route) {
      const route = 'targets' in embedded.route && embedded.route.reply
        ? { ...embedded.route, reply: publicReply(embedded.route.reply) }
        : embedded.route;
      return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
    }
    const trimmed = output.trim();
    if (looksLikeRawJsonEnvelope(trimmed)) {
      throw new AgentBotDecisionProblem('format', 'Answer directly in natural Markdown text without a raw JSON envelope.');
    }
    const reply = publicReply(trimmed);
    if (!reply) {
      throw new AgentBotDecisionProblem('coverage', 'Missing or empty Agent Bot disposition.');
    }
    const route: Route = { targets: [], moveInputIds: [], reply };
    return { routes: [route], saved: [{ inputId: options.input.clientId, route }] };
  };

  const evaluateOrRepair = async (output: string) => {
    let reason: AgentBotDecisionProblem['reason'];
    let errorKind: string;
    let invalidShared: boolean;
    let validationError = '';
    try {
      return await evaluateTurn(output);
    } catch (error) {
      options.signal.throwIfAborted();
      invalidShared = error instanceof InvalidSharedRequest;
      validationError = error instanceof Error && !(error instanceof SyntaxError)
        ? error.message.replace(/\s+/g, ' ').trim().slice(0, 240)
        : '';
      reason = error instanceof AgentBotDecisionProblem ? error.reason : 'format';
      errorKind = classifyErrorKind(error, reason);
      if (reason === 'evidence' || reason === 'scope') {
        await resetCleanCheckpoint();
        throw decisionFailure(error, output, 'initial');
      }
    }
    repair = stage === 'dialogue' ? validationError : assembleRepairInstruction({
      kind: repairKind,
      reason,
      errorKind,
      invalidShared,
      validationError,
      rawOutput: output,
    });
    options.onRepair?.(reason);
    sendCheckpointed = false;
    nextReanchor = false;
    let corrected: string | undefined;
    try {
      corrected = await runWithResumeFallback();
      const result = await evaluateTurn(corrected);
      assertRepairScope(output, result.routes, requests, reason === 'target');
      return result;
    } catch (retryError) {
      await resetCleanCheckpoint();
      if (corrected === undefined || options.signal.aborted) throw retryError;
      throw decisionFailure(retryError, corrected, 'repair', reason === 'target' ? 'target' : 'format');
    }
  };

  let committing: Route[] = [];
  try {
    const modelOutput = await runWithResumeFallback();
    const evaluated = await evaluateOrRepair(modelOutput);
    if (evaluated.saved.length) {
      await store({
        settled: evaluated.saved.at(-1),
        ...(evaluated.saved.length > 1 && { settledBatch: evaluated.saved }),
        ...(nextReanchor ? { reanchorNextTurn: true } : {}),
      });
    }
    committing = evaluated.routes;
    return committing;
  } finally {
    preview?.clear(options.signal.aborted ? [] : committing);
  }
}

class RoutingResumeUnavailable extends Error {}
