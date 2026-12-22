import { createHash } from 'node:crypto';
import { bindUserQuotes, InvalidUserQuote } from './agentBotUserQuotesCore.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostToolRun, LocalAgentRuntime } from '../local-agent/server.js';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { AgentBotDecisionProblem, MAX_AGENT_BOT_DIRECT_REPLY_CHARS, agentBotDecisionObject, type AgentBotAction, type AgentBotAuthority, type AgentBotControlGrant } from './agentBotDecision.js';
import { redactLocalPathText } from './coldPiRehydrationFailure.js';
import { AgentBotModelSwitchUnavailable, AgentBotRouterModelUnavailable, AgentBotRoutingUnavailable, type AgentBotRoutingRuntime } from './agentBotRoutingRuntime.js';
import type { AgentBotActivityIdentity, AgentBotCollaborationMode, AgentBotReceiptSource, AgentBotContextTurnRef, AgentBotInputTarget, AgentBotRouteContext, AgentBotRoutingIssue, AgentBotTargetIntent, ParallelBuddyInput, ParallelBuddyMeta } from '../../shared/buddyParallelDm.js';
import type { AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotActivityItem } from '../../shared/agentBotActivities.js';
import type { GoalFollowUp } from './agentBotGoalFollowUpCore.js';

import {
  deriveActivityLifecycleStatus,
  summarizeActivityNote,
  type ActivityLifecycleStatus,
  type ActivityProjectSummary,
} from './agentBotActivityPolicy.js';

export type { ActivityLifecycleStatus, ActivityProjectSummary };
export type ActivityKind = 'question' | 'project';
export type AgentBotRoutingInput = ParallelBuddyInput & {
  receipt?: AgentBotReceiptSource;
  systemEvent?: ParallelBuddyMeta['systemEvent'];
};
type Input = AgentBotRoutingInput;

function agentBotFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return redactLocalPathText(redactSensitiveText(message)).replace(/\s+/g, ' ').trim().slice(0, 800);
}

export function agentBotMergedReplyInstruction(inputs: readonly (Input & { part?: string })[], lastInputId: string): string {
  if (inputs.length < 2 || inputs.at(-1)?.clientId !== lastInputId) return '';
  const earlier = inputs.slice(0, -1).map(({ text, part, attachmentNames }, index) => ({
    request: index + 1, inputId: inputs[index]!.clientId, text: part ?? text, ...(attachmentNames?.length && { attachmentNames }),
  }));
  return [
    'Cindy will publish only the answer to this turn. Give one complete answer that explicitly addresses every earlier request listed below and the current request at the end of this message.',
    'Treat the listed text as earlier owner requests in this unpublished batch. If the owner explicitly corrected or replaced a requirement, follow the correction and say what it supersedes when clarification is needed. Do not assume that an earlier draft was sent.',
    'Before a combined reply, call buddy_activity action=reply_scope. Use message_kind=chat for conversation, delivery for a verified result, progress for an update, question to ask, or attention for a blocker. Set input_ids to every covered input ID including this final input: ' + lastInputId,
    'Earlier requests in order: ' + JSON.stringify(earlier),
  ].join('\n');
}

export interface ActivitySummary {
  followUp?: AgentBotActivityItem['followUp'];
  description?: string;
  dispatchPending?: boolean;
  id: string;
  kind: ActivityKind;
  goal: string;
  status?: ActivityLifecycleStatus;
  pendingInputs: Array<{ id: string; text: string }>;
  pendingQuestions?: string[];
  conclusion?: string;
  projects?: ActivityProjectSummary[];
  closeoutInProgress?: boolean;
  closeoutPhase?: 'working' | 'pending' | 'ready';
  closeoutFailure?: AgentBotActivityCloseout['failure'];
  updatedAt?: number;
  createdAt?: number;
  collaborationId?: string;
}

export interface AgentBotRoutingTurn extends AgentBotContextTurnRef {
  ownerText: string;
  answerExcerpt?: string;
}

export interface AgentBotRoutingMessage {
  id: string;
  role: 'user' | 'assistant';
  position: number;
  text: string;
  rootIds: readonly string[];
  mainChatAnswer?: boolean;
  answersUserId?: string;
  quotable?: true;
  parts?: readonly { activityId: string; part?: string; conditions?: { start: number; end: number }[] }[];
  replyToClientId?: string;
  attachmentNames?: readonly string[];
  confirmations?: readonly { id: string; activityId: string; action: AgentBotTargetIntent; retain?: boolean }[];
}

interface RoutingContextIndex {
  allowDirect?: boolean;
  receiptEvidence?: boolean;
  quotedId?: string;
  turns: readonly AgentBotRoutingTurn[];
  messages?: readonly AgentBotRoutingMessage[];
  watermarks?: ReadonlyMap<string, number>;
  inputId: string;
  backgroundActivityIds?: ReadonlySet<string>;
  appendableActivityIds?: ReadonlySet<string>;
  partialTargets?: boolean;
  archivedIds?: ReadonlySet<string>;
  inputText?: string;
  attachmentIds?: ReadonlySet<string>;
  warn?: () => void;
}

export type RouteTarget = ({ activityId: string; intent?: AgentBotTargetIntent } | { new: NonNullable<AgentBotInputTarget['new']> }) & {
  resumeFrom?: AgentBotInputTarget['resumeFrom'];
  goalUpdate?: AgentBotInputTarget['goalUpdate'];
  directSession?: AgentBotInputTarget['directSession'];
  instruction?: string;
  part?: string;
  sharedRequest?: true;
  assignment?: AgentBotInputTarget['assignment'];
  context?: AgentBotRouteContext;
  attachmentIds?: string[];
  useQuote?: boolean;
  afterDelivery?: AgentBotInputTarget['afterDelivery'];
} & AgentBotActivityIdentity & AgentBotAuthority;

export interface AgentBotActionFailure {
  tool: string;
  goalId?: string;
  taskId?: string;
  errorCode: string;
  reason: string;
}

export interface RouteNotice {
  followUps?: GoalFollowUp[];
  openSessionId?: string;
  hold?: boolean;
  reply?: string;
  statusActivityIds?: string[];
  clarification?: string;
  restoreActivityId?: string;
  restored?: boolean;
  actionFailures?: AgentBotActionFailure[];
  issue?: 'scope' | 'review' | 'unavailable' | 'routerModel' | 'delivery' | 'evidence' | 'unsupportedModel' | 'budget';
}

export interface AgentBotNoticeSources {
  rootId: string;
  inputIds: string[];
  coveredGoals?: ParallelBuddyMeta['coveredGoals'];
  ownerNotice?: boolean;
}

export type Route =
  | ({ targets: RouteTarget[]; moveInputIds: string[] } & RouteNotice)
  | { kind: ActivityKind; goal: string }
  | { kind: 'append'; activityId: string; intent?: AgentBotTargetIntent; moveInputIds: string[] };

function readGoal(value: Record<string, unknown>): NonNullable<AgentBotInputTarget['new']> {
  const goal = typeof value.goal === 'string' ? summarizeActivityNote(value.goal) : undefined;
  if ((value.kind !== 'question' && value.kind !== 'project') || !goal) {
    throw new Error('Invalid Agent Bot activity goal.');
  }
  return { kind: value.kind, goal };
}

function readMoves(value: unknown): string[] {
  const moves = value ?? [];
  if (!Array.isArray(moves) || moves.length > 8 || !moves.every(id => typeof id === 'string')) {
    throw new Error('Invalid Agent Bot routing correction.');
  }
  return [...new Set(moves)];
}

function readAuthority(target: Record<string, unknown>): AgentBotAuthority & Pick<RouteTarget, 'afterDelivery'> {
  const { intent, mode, afterDelivery, confirmationId, retain } = target;
  if (intent === undefined && mode === undefined && afterDelivery === undefined
    && confirmationId === undefined && retain === undefined) return {};
  if ((afterDelivery !== undefined && ((afterDelivery !== 'closeout' && afterDelivery !== 'closeout_and_archive') || intent !== undefined))
    || (intent === undefined && (mode !== undefined || confirmationId !== undefined || retain !== undefined))
    || (intent !== undefined && mode !== 'now' && !(mode === 'if_ready' && (intent === 'closeout' || intent === 'closeout_only' || intent === 'archive_only')))) {
    throw new AgentBotDecisionProblem('format', 'Invalid Agent Bot operation boundary.');
  }
  if ((confirmationId !== undefined && (typeof confirmationId !== 'string' || !confirmationId.trim()))
    || (retain !== undefined && (retain !== true || !confirmationId || intent !== 'closeout'))) {
    throw new AgentBotDecisionProblem('scope', 'Invalid Agent Bot operation boundary.');
  }
  return {
    ...(mode === 'now' || mode === 'if_ready' ? { mode } : {}),
    ...(typeof confirmationId === 'string' && { confirmationId }),
    ...(retain && { retain: true as const }),
    ...(afterDelivery && { afterDelivery: afterDelivery as RouteTarget['afterDelivery'] }),
  };
}

function readIntent(value: unknown): AgentBotTargetIntent | undefined {
  if (value === undefined) return undefined;
  if (value === 'closeout' || value === 'closeout_only' || value === 'archive_only' || value === 'cancel') return value;
  throw new Error('Invalid Agent Bot target intent.');
}

export function agentBotMessageId(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'id' in value
    && Object.keys(value).every(key => key === 'id' || key === 'activityIds')) {
    return value.id;
  }
  return value;
}

function readMessageScopes(references: unknown, messageIds: ReadonlySet<string>, messages: readonly AgentBotRoutingMessage[],
  activities: ReadonlySet<string>) {
  const scoped = new Map<string, Set<string>>();
  const selected = new Map(messages.filter(message => messageIds.has(message.id)).map(message => [message.id, message]));
  if (Array.isArray(references)) for (const ref of references) {
    if (!ref || typeof ref !== 'object' || !('activityIds' in ref)) continue;
    const message = selected.get(ref.id);
    if (!message) continue;
    if (message.role !== 'user' || !Array.isArray(ref.activityIds) || !ref.activityIds.length
      || ref.activityIds.some((id: unknown) => typeof id !== 'string' || !message.rootIds.includes(id))) {
      throw new AgentBotDecisionProblem('evidence', 'Invalid scope for a main chat reference.');
    }
    scoped.set(message.id, new Set([...scoped.get(message.id) ?? [], ...ref.activityIds]));
  }
  for (const message of selected.values()) {
    if (message.role !== 'user' || message.rootIds.length < 2 || scoped.has(message.id)) continue;
    const matches = message.rootIds.filter(id => activities.has(id));
    if (!matches.length) throw new AgentBotDecisionProblem('reference', 'Select the source activities of the split message.');
    scoped.set(message.id, new Set(matches));
  }
  return Array.from(scoped, ([id, ids]) => ({ id, activityIds: [...ids] }));
}

function readContext(value: unknown, ownActivity: string | undefined, index: RoutingContextIndex | undefined, wholeAssignment: boolean, useQuote: boolean): AgentBotRouteContext {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) index?.warn?.();
  const context = value as Partial<Omit<AgentBotRouteContext, 'constraints'>> & { constraints?: unknown } | undefined;
  const constraints = context?.constraints;
  const refs: AgentBotRouteContext['constraints'] = [];
  if (constraints !== undefined) {
    if (!index?.inputText || !Array.isArray(constraints) || constraints.length > 8) throw new Error('Invalid Agent Bot constraints.');
    const selected = new Set(wholeAssignment && Array.isArray(context?.messages) ? context.messages.map(agentBotMessageId) : []);
    const watermark = ownActivity ? index.watermarks?.get(ownActivity) ?? 0 : 0;
    const hasOriginal = selected.size && index.messages?.some(message => message.role === 'user' && message.id !== index.inputId
      && selected.has(message.id) && message.rootIds.length <= 1 && !message.parts?.length && message.text.trim()
      && (message.position > watermark || (ownActivity && message.rootIds.includes(ownActivity))));
    for (const part of new Set(constraints)) {
      const text = typeof part === 'string' ? part.trim() : '';
      const start = index.inputText.indexOf(text);
      if (text && start < 0 && hasOriginal) continue;
      if (!text || start < 0 || text === index.inputText.trim()) throw new Error('Invalid Agent Bot constraint slice.');
      refs.push({ inputId: index.inputId, start, end: start + text.length });
    }
  }
  const rawUserQuotes: unknown = context?.userQuotes;
  const userQuotes = Array.isArray(rawUserQuotes) && index?.inputId
    ? rawUserQuotes.filter(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const id = (item as Record<string, unknown>).id;
      return id !== index.inputId && id !== 'ownerMessage' && id !== 'ownerMessage.clientId';
    })
    : rawUserQuotes;
  const selfQuotesOnly = Array.isArray(rawUserQuotes) && rawUserQuotes.length > 0
    && Array.isArray(userQuotes) && userQuotes.length === 0;
  const quoteSelectionProvided = userQuotes !== undefined
    && (!Array.isArray(userQuotes) || userQuotes.length > 0);
  const declaredNeedsQuotes = context && 'needsUserQuotes' in context ? context.needsUserQuotes : undefined;
  const needsQuotes = selfQuotesOnly && declaredNeedsQuotes !== false ? undefined : declaredNeedsQuotes;
  if (needsQuotes !== undefined && (typeof needsQuotes !== 'boolean' || !needsQuotes && context?.userQuotes !== undefined)) {
    throw new InvalidUserQuote();
  }
  if ((needsQuotes || quoteSelectionProvided) && (!index?.messages || index.receiptEvidence)) {
    throw new InvalidUserQuote();
  }
  const shared = {
    ...(refs.length && { constraints: refs }),
    ...((needsQuotes || quoteSelectionProvided) && {
      userQuotes: bindUserQuotes(userQuotes, index!.messages!, index!.inputId),
    }),
  };
  const turns = (index?.turns ?? []).filter(turn => turn.inputId !== index?.inputId);
  const readIds = (ids: unknown, valid: ReadonlySet<string>, messages = false) => {
    if (ids === undefined) return [];
    if (!Array.isArray(ids)) {
      index?.warn?.();
      return [];
    }
    return [...new Set(ids.map(value => messages ? agentBotMessageId(value) : value).filter((id): id is string => {
      if (typeof id === 'string' && valid.has(id)) return true;
      index?.warn?.();
      return false;
    }))];
  };
  const validActivityIds = new Set([
    ...turns.map(turn => turn.rootId),
    ...(index?.backgroundActivityIds ?? []),
  ]);
  const activities = readIds(context?.activities, validActivityIds).filter(id => id !== ownActivity);
  const ownInputs = new Set(turns.filter(turn => turn.rootId === ownActivity).map(turn => turn.inputId));
  const inputs = readIds(context?.inputs, new Set(turns.map(turn => turn.inputId))).filter(id => !ownInputs.has(id));
  const selectedActivities = new Set(activities);
  const selectedInputs = new Set(inputs);
  const selected = turns.filter(turn => !ownInputs.has(turn.inputId)
    && (selectedActivities.has(turn.rootId) || selectedInputs.has(turn.inputId)));
  if (index?.messages) {
    const watermark = ownActivity ? index.watermarks?.get(ownActivity) ?? 0 : 0;
    const references = readIds(context?.messages, new Set(index.messages.filter(message => message.id !== index.inputId).map(message => message.id)), true);
    if (!index.receiptEvidence) {
      const quote = useQuote && index.quotedId ? index.messages.find(message => message.id === index.quotedId) : undefined;
      const sourceActivities = quote ? activities.filter(id => quote.rootIds.includes(id)) : activities;
      if (quote?.role === 'user' && quote.rootIds.length > 1 && !sourceActivities.length && !(ownActivity && quote.rootIds.includes(ownActivity))) {
        const scopes = readMessageScopes(context?.messages, new Set([quote.id]), [quote], selectedActivities);
        sourceActivities.push(...(scopes[0]?.activityIds ?? []));
      }
      const allowed = new Set(index.messages.filter(message => message.position > watermark && message.role === 'assistant'
        && !message.rootIds.length && message.mainChatAnswer !== false && message.id !== quote?.id).map(message => message.id));
      const messages = references.filter(id => allowed.has(id));
      return { activities: sourceActivities, inputs: [], ...shared, ...(messages.length && { messages }) };
    }
    const available = new Set(index.messages.filter(message => message.id !== index.inputId
      && message.position > watermark && !(message.role === 'user' && ownActivity && message.rootIds.includes(ownActivity)))
      .map(message => message.id));
    const messageIds = new Set([
      ...references.filter(id => available.has(id)),
      ...selected.flatMap(turn => [turn.inputId, turn.answerId].filter((id): id is string => Boolean(id && available.has(id)))),
    ]);
    const messageScopes = readMessageScopes(context?.messages, messageIds, index.messages, selectedActivities);
    return { activities, inputs, ...shared, ...(messageIds.size && { messages: [...messageIds] }),
      ...(messageScopes.length && { messageScopes }) };
  }
  if (!index?.receiptEvidence) return { activities, inputs: [], ...shared };
  return { activities, inputs, ...shared, turns: selected.map(({ rootId, inputId, answerId }) => ({ rootId, inputId, answerId })) };
}

function readCollaborationMode(value: unknown): AgentBotCollaborationMode | undefined {
  if (value === undefined || value === 'independent' || value === 'round_robin' || value === 'compete_and_review') return value;
  throw new Error('Invalid Agent Bot collaboration mode.');
}

function normalizeAgentBotParticipant(target: Record<string, unknown>) {
  if (!target?.new || typeof target.new !== 'object' || Array.isArray(target.new)) return;
  const goal = target.new as Record<string, unknown>;
  if (['intent', 'mode', 'afterDelivery', 'confirmationId', 'retain', 'activityId'].some(key => Object.hasOwn(goal, key))) {
    throw new AgentBotDecisionProblem('scope', 'An activity goal cannot authorize an operation.');
  }
  for (const field of ['speakerLabel', 'collaborationRole', 'collaborationMode', 'requestedModel', 'allowModelFallback']) {
    if (!Object.hasOwn(goal, field)) continue;
    if (Object.hasOwn(target, field) && target[field] !== goal[field]) {
      throw new AgentBotDecisionProblem('scope', 'Conflicting participant fields.');
    }
    target[field] = goal[field];
  }
}

function normalizeLifecycleTarget(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value as Record<string, unknown>;
  const target = value as Record<string, unknown>;
  const intent = target.intent;
  const after = target.afterDelivery;
  if ((after === 'archive_only' || after === 'closeout') && intent === 'closeout') {
    const { afterDelivery: _afterDelivery, ...explicit } = target;
    return explicit;
  }
  return target;
}

export class InvalidSharedRequest extends Error {}

export function readAgentBotRoute(text: string | Record<string, unknown>, candidates: readonly ActivitySummary[], index?: RoutingContextIndex): Route {
  const parsedRoute = typeof text === 'string' ? agentBotDecisionObject(text) : text;
  const route = Array.isArray(parsedRoute.targets)
    ? { ...parsedRoute, targets: parsedRoute.targets.map(target => normalizeLifecycleTarget(target)) }
    : parsedRoute;
  if (!Object.hasOwn(route, 'targets') && !Object.hasOwn(route, 'kind') && !Object.hasOwn(route, 'activityId')
    && !Object.hasOwn(route, 'intent') && typeof route.reply === 'string') {
    const reply = route.reply.trim();
    if (!reply || reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) {
      throw new Error(reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS
        ? `Invalid Agent Bot reply length (exceeds ${MAX_AGENT_BOT_DIRECT_REPLY_CHARS} chars).`
        : 'Invalid Agent Bot reply.');
    }
    return { targets: [], moveInputIds: [], reply };
  }
  const eligible = (id: string) => candidates.some(activity => activity.id === id && !activity.closeoutInProgress)
    && (index?.appendableActivityIds?.has(id) ?? true);
  if (Object.hasOwn(route, 'targets')) {
    if (!Array.isArray(route.targets) || route.targets.length > 24) {
      throw new Error('Invalid Agent Bot target count.');
    }
    const ids = new Set<string>();
    route.targets.forEach(normalizeAgentBotParticipant);
    const groupMode = readCollaborationMode(route.collaborationMode);
    const multiple = route.targets.length > 1;
    const partial = multiple && index?.partialTargets !== false;
    const existingOnly = route.targets.every(target => target && typeof target === 'object' && !Object.hasOwn(target, 'new'));
    const shared = route.sharedRequest === true && multiple && index?.inputText && route.targets.every(target =>
      target?.new && target.part === undefined && (typeof target.speakerLabel === 'string' || index.allowDirect && target.send_to_session))
      ? index.inputText : undefined;
    if (route.sharedRequest !== undefined && !shared) throw new InvalidSharedRequest('Invalid shared Agent Bot request.');
    if (route.groupScope !== undefined && route.groupScope !== 'all' && route.groupScope !== 'each') {
      throw new Error('Invalid Agent Bot group scope.');
    }
    const groupScope = route.groupScope;
    const targets = route.targets.flatMap((target: Record<string, unknown>): RouteTarget[] => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('Invalid Agent Bot target.');
      const part = shared ?? target.part;
      if (part === undefined ? multiple && (!existingOnly || !partial)
        : typeof part !== 'string' || !part.trim()) {
        throw new Error('Each Agent Bot target must specify a valid part.');
      }
      const wholeAssignment = !multiple && target.intent === undefined && !route.restoreActivityId && !route.moveInputIds
        && (part === undefined || (typeof part === 'string' && part.trim() === index?.inputText?.trim()));
      const attachmentIds = target.attachmentIds;
      if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || attachmentIds.length > 32
        || !attachmentIds.every(id => typeof id === 'string' && index?.attachmentIds?.has(id)))) {
        throw new Error('Invalid Agent Bot attachment reference.');
      }
      if (target.useQuote !== undefined && typeof target.useQuote !== 'boolean') throw new Error('Invalid Agent Bot quote binding.');
      const attachments = {
        ...readAuthority(target),
        ...(attachmentIds !== undefined && { attachmentIds: [...new Set<string>(attachmentIds as string[])] }),
        ...(typeof target.useQuote === 'boolean' && { useQuote: target.useQuote }),
      };
      if (Object.hasOwn(target, 'new')) {
        if (Object.hasOwn(target, 'activityId') || Object.hasOwn(target, 'intent') || !target.new || typeof target.new !== 'object') {
          throw new Error('Invalid new Agent Bot target.');
        }
        const speakerLabel = target.speakerLabel;
        if (speakerLabel !== undefined && (typeof speakerLabel !== 'string' || !speakerLabel.trim() || speakerLabel.length > 80)) {
          throw new Error('Invalid Agent Bot speaker label.');
        }
        const role = target.collaborationRole;
        if (role !== undefined && role !== 'moderator' && role !== 'reviewer' && role !== 'participant') {
          throw new Error('Invalid Agent Bot collaboration role.');
        }
        const model = target.requestedModel;
        if ((model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 160))
          || (target.allowModelFallback !== undefined && (typeof target.allowModelFallback !== 'boolean' || !model))) {
          throw new Error('Invalid requested Agent Bot model.');
        }
        const observedActivityIds = target.observedActivityIds;
        if (observedActivityIds !== undefined && (!Array.isArray(observedActivityIds) || observedActivityIds.length > 24
          || !observedActivityIds.every(id => typeof id === 'string' && candidates.some(activity => activity.id === id)))) {
          throw new Error('Invalid observed Agent Bot activity.');
        }
        return [{ new: readGoal(target.new as Record<string, unknown>), part: part as string | undefined, ...attachments,
          speakerLabel: speakerLabel?.trim(), collaborationMode: readCollaborationMode(target.collaborationMode),
          ...(role && { collaborationRole: role }),
          ...(model && { requestedModel: model.trim(), allowModelFallback: target.allowModelFallback === true }),
          ...(groupScope && { groupScope }),
          observedActivityIds: observedActivityIds && [...new Set(observedActivityIds)],
          context: readContext(target.context, undefined, index, wholeAssignment, target.useQuote === true) }];
      }
      const id = target.activityId;
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || (!partial && (ids.has(id) || !eligible(id)))) {
        throw new AgentBotDecisionProblem('target', 'Agent Bot decision did not name a distinct available activity.');
      }
      const intent = readIntent(target.intent);
      const context = readContext(target.context, id, index, wholeAssignment, target.useQuote === true);
      if (intent && context.userQuotes) {
        throw new AgentBotDecisionProblem('scope', 'Historical user wording cannot authorize a control.');
      }
      if (ids.has(id)) {
        const original = (route.targets as Record<string, unknown>[]).find(item => item.activityId === id);
        if (JSON.stringify(original) !== JSON.stringify(target)) throw new Error('Conflicting assignments for the same activity.');
        return [];
      }
      ids.add(id);
      return [{ activityId: id, ...(intent && { intent }), ...(groupScope && { groupScope }), ...attachments, part: part as string | undefined, context }];
    });
    const moveInputIds = readMoves(route.moveInputIds);
    if (moveInputIds.length && (multiple || targets.length !== 1 || !('activityId' in targets[0]!))) {
      throw new Error('Agent Bot routing corrections need one existing target.');
    }
    const newTargets = targets.filter(target => 'new' in target);
    const firstTargetMode = newTargets.find(target => target.collaborationMode !== undefined)?.collaborationMode;
    const collaborationMode = groupMode ?? firstTargetMode ?? (newTargets.length > 1 && partial ? 'independent' : undefined);
    if ((newTargets.length > 1 && newTargets.some(t => t.speakerLabel) && !groupMode && !firstTargetMode)
      || newTargets.some(target => target.collaborationMode !== undefined && target.collaborationMode !== collaborationMode)
      || (groupMode === undefined && collaborationMode !== undefined && collaborationMode !== 'independent'
        && newTargets.some(target => target.collaborationMode === undefined))) {
      throw new Error('Agent Bot collaboration mode must agree across the group.');
    }
    if (collaborationMode === 'round_robin' || collaborationMode === 'compete_and_review') {
      const lead = collaborationMode === 'round_robin' ? 'moderator' : 'reviewer';
      if (newTargets.length < 2 || newTargets.some(t => !t.speakerLabel || (t.collaborationRole && t.collaborationRole !== lead
        && t.collaborationRole !== 'participant') || (t.observedActivityIds?.length && t.collaborationRole !== 'reviewer'))
        || new Set(newTargets.map(t => t.speakerLabel)).size !== newTargets.length
        || newTargets.filter(t => t.collaborationRole === lead).length !== 1) {
        throw new Error('An Agent Bot group needs distinct roles and one explicit coordinator.');
      }
    } else if (newTargets.some(t => t.collaborationRole && t.collaborationRole !== 'participant')) {
      throw new Error('Independent activities cannot assume group control.');
    }
    const restoreActivityId = route.restoreActivityId;
    if (restoreActivityId !== undefined && (typeof restoreActivityId !== 'string' || !index?.archivedIds?.has(restoreActivityId)
      || route.targets.length || route.statusActivityIds || route.reply || route.clarification)) {
      throw new AgentBotDecisionProblem('target', 'Restoration needs one identified archived activity.');
    }
    const statusIds = route.statusActivityIds;
    if (statusIds !== undefined && (!Array.isArray(statusIds) || statusIds.length > 24
      || !statusIds.every(id => typeof id === 'string' && (index?.backgroundActivityIds?.has(id) || candidates.some(candidate => candidate.id === id))))) {
      throw new AgentBotDecisionProblem('target', 'Invalid Agent Bot status targets.');
    }
    const reply = typeof route.reply === 'number' && Number.isFinite(route.reply) ? String(route.reply) : route.reply;
    const hasAction = targets.length > 0
      || moveInputIds.length > 0
      || (Array.isArray(statusIds) && statusIds.length > 0)
      || restoreActivityId !== undefined
      || route.open_session !== undefined
      || (Array.isArray(route.followUps) && route.followUps.length > 0);
    const replyLimit = hasAction ? 600 : MAX_AGENT_BOT_DIRECT_REPLY_CHARS;
    if (reply !== undefined && (typeof reply !== 'string' || !reply.trim() || reply.length > replyLimit)) {
      throw new Error(typeof reply === 'string' && reply.length > replyLimit
        ? `Invalid Agent Bot reply length (exceeds ${replyLimit} chars).`
        : 'Invalid Agent Bot reply.');
    }
    const clarification = route.clarification;
    if (clarification !== undefined && (typeof clarification !== 'string' || !clarification.trim() || clarification.length > 300)) {
      throw new Error('Invalid Agent Bot clarification.');
    }
    return {
      targets: targets.map(target => 'new' in target ? { ...target, collaborationMode } : target),
      moveInputIds,
      ...(Array.isArray(statusIds) && statusIds.length && { statusActivityIds: [...new Set<string>(statusIds)] }),
      ...(typeof restoreActivityId === 'string' && { restoreActivityId }),
      ...(typeof reply === 'string' && { reply: reply.trim() }),
      ...(typeof clarification === 'string' && { clarification: clarification.trim() }),
    };
  }
  if (route.kind === 'question' || route.kind === 'project') {
    if (Object.hasOwn(route, 'intent')) throw new Error('Invalid new Agent Bot target.');
    return readGoal(route);
  }
  if (route.kind === 'append' && typeof route.activityId === 'string' &&
      eligible(route.activityId)) {
    if (route.intent !== undefined || route.afterDelivery !== undefined) {
      throw new AgentBotDecisionProblem('scope', 'An operation requires a structured target.');
    }
    return { kind: 'append', activityId: route.activityId, moveInputIds: readMoves(route.moveInputIds) };
  }
  throw new Error('Agent Bot decision did not name an available activity.');
}

interface RoutedInput {
  decisionGroup?: symbol;
  input: Input;
  ports: AgentBotDuplexPorts;
  movedInputIds?: string[];
  target?: AgentBotInputTarget;
  grant?: AgentBotControlGrant;
}

interface Activity extends ActivitySummary {
  inputs: RoutedInput[];
  runAbort?: AbortController;
  runCompletion?: Promise<void>;
  running: boolean;
  closing?: boolean;
  sealed: boolean;
  version: number;
  toolStarted: boolean;
  lastOutcome?: 'completed' | 'failed' | 'interrupted';
  project?: { activityId: string; sessionId: string; inputIds: string[] };
}

export interface AgentBotDuplexRun {
  rootId: string;
  kind: ActivityKind;
  goal: string;
  inputs: (Input & { part?: string })[];
  movedInputIds: string[];
  closeoutIntent?: Exclude<AgentBotTargetIntent, 'cancel'>;
  cancelIntent?: true;
  grant?: AgentBotControlGrant;
  promoteControl(): void;
  conclusion?: string;
  project?: { activityId: string; sessionId: string; inputIds: string[] };
  recordProject(project: NonNullable<AgentBotDuplexRun['project']>): void;
  markToolStarted(): void;
}

export interface AgentBotRunReplyObject {
  statusText?: string;
  publicationHandled?: true;
  dispatched?: true;
  outcome?: 'completed' | 'failed';
  archived?: boolean;
  conclusion?: string;
  failureReason?: string;
}

export interface AgentBotDuplexPorts {
  sessionId: string;
  restorePending?(): Promise<{ input: Input; rootId?: string; targets?: AgentBotInputTarget[] }[]>;
  restoreActivities?(): Promise<{
    id: string;
    goal: string;
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
    createdAt?: number;
    collaborationId?: string;
  }[]>;
  restoreProjects?(): Promise<{ rootId: string; goal: string; activityId: string; sessionId: string; inputIds: string[]; conclusion?: string }[]>;
  receive(input: Input): Promise<'accepted' | 'duplicate'>;
  waitUntilReady(signal: AbortSignal): Promise<void>;
  resolveTarget?(rootId: string): Promise<{ goal: string; project?: AgentBotDuplexRun['project']; conclusion?: string }>;
  resolveQuotedActivity?(input: Input): Promise<{
    id: string;
    goal: string;
    archived?: boolean;
    conclusion?: string;
    status?: ActivityLifecycleStatus;
    projects?: ActivityProjectSummary[];
  } | undefined>;
  decide(
    input: Input,
    activities: readonly ActivitySummary[],
    signal: AbortSignal,
    quotedActivityId?: string,
    quotedContext?: {
      archivedActivityId?: string;
      archivedActivityTitle?: string;
      closingActivityId?: string;
      closingActivities?: readonly ActivitySummary[];
      quotedActivityState?: 'open' | 'closing' | 'archived';
      quotedActivityId?: string;
      appendableActivityIds?: ReadonlySet<string>;
      pinnedActivityId?: string;
    },
  ): Promise<Route>;
  observeRouting?(metrics: {
    queueMs: number; elapsedMs: number; combined: boolean; fallback: boolean; failed: boolean; batchSize: number; source: string;
  }): void;
  decideBatch?(requests: AgentBotDecisionRequest[]): Promise<Route[]>;
  beginDecision?(input: Input): Promise<void>;
  authorize?(input: Input, actions: AgentBotAction[], signal: AbortSignal, mixed: boolean): Promise<AgentBotControlGrant[]>;
  restore?(input: Input, grant: AgentBotControlGrant): Promise<boolean>;
  current?(input: Input, grant: AgentBotControlGrant): Promise<boolean>;
  restoreCloseout?(input: Input, rootId: string): Promise<AgentBotControlGrant | undefined>;
  notice?(input: Input, notice: RouteNotice, sources?: AgentBotNoticeSources): Promise<void>;
  archivedNotice?(input: Input, rootId: string): Promise<void>;
  duplicateLifecycleNotice?(input: Input, rootId: string): Promise<void>;
  skip?(input: Input, outcome?: 'displayed' | 'clarifying'): Promise<void>;
  reserveReceipt?(input: Input, targets: readonly AgentBotInputTarget[]): Promise<boolean | AgentBotInputTarget[]>;
  followUp?(input: Input, decisions: GoalFollowUp[], current: () => boolean): Promise<void>;
  bind(input: Input, rootId: string, targets?: AgentBotInputTarget[], batchCandidates?: ReadonlyMap<string, 'available' | 'closing'>): Promise<void | AgentBotInputTarget[]>;
  run(batch: AgentBotDuplexRun, signal: AbortSignal): Promise<string | AgentBotRunReplyObject>;
  publish(rootId: string, inputs: Input[], text: string, statusOnly?: true): Promise<{
    published: boolean; delegated: boolean; delivered: boolean; uncovered?: readonly string[];
  }>;
  failRouting?(input: Input, issue: AgentBotRoutingIssue): Promise<boolean>;
  settle(input: Input, rootId: string, result: 'completed' | 'failed' | 'interrupted', delegated?: boolean,
    retryFrom?: 'failed' | 'interrupted', failureReason?: string): Promise<void>;
  afterPublishSettle?(
    rootId: string,
    inputs: Input[],
    result: 'completed' | 'failed' | 'interrupted',
    delegated: boolean,
    idle: () => boolean,
  ): Promise<{ archived?: boolean } | void>;
  warn(error?: unknown): void;
}

export type AgentBotDecisionRequest = Parameters<AgentBotDuplexPorts['decide']>;
interface QueuedDecision {
  input: Input;
  ports: AgentBotDuplexPorts;
  rootId?: string;
  targets?: AgentBotInputTarget[];
  observeOnly: boolean;
  ownerDecision: boolean;
  queuedAt: number;
  retryAlone?: boolean;
  retriedBackground?: boolean;
}

export function agentBotNewActivityId(inputId: string, index: number) {
  return index === 0 ? inputId : 'activity-' + createHash('sha256').update(JSON.stringify([inputId, index])).digest('hex').slice(0, 40);
}

function canBatch(job: QueuedDecision) {
  return !job.retryAlone && !job.input.replyToClientId && !job.input.referencedGoalId && job.ports.decideBatch && !job.rootId && !job.targets
    && (!job.input.activityRootId || job.observeOnly);
}

const decisionCharBudget = 48_000;

function takeDecisions(queue: QueuedDecision[]) {
  const first = queue[0]!;
  const boundary = queue.findIndex(job => !canBatch(job));
  const user = queue.findIndex(job => job.ownerDecision);
  if (user >= 0 && (first.retryAlone || boundary === user || (first.retriedBackground && !canBatch(first)))
    && !queue.slice(0, user).some(job => job.rootId || job.targets)) {
    return queue.splice(user, 1);
  }
  if (!canBatch(first)) return queue.splice(0, 1);
  const waiting = boundary < 0 ? queue : queue.slice(0, boundary);
  const picked = new Set<QueuedDecision>();
  let chars = 0;
  const add = (job: QueuedDecision) => {
    const length = job.input.text.length;
    if (picked.size && (picked.size >= 8 || chars + length > decisionCharBudget)) return false;
    chars += length;
    picked.add(job);
    return true;
  };
  const oldest = waiting.find(job => !job.ownerDecision && performance.now() - job.queuedAt >= BACKGROUND_FAIRNESS_MS);
  const priority = waiting.find(job => job.ownerDecision);
  if (priority && oldest) {
    add(priority);
    add(oldest);
  }
  for (const job of waiting) if (job.ownerDecision && !picked.has(job) && !add(job)) break;
  for (const job of waiting) if (!job.ownerDecision && !picked.has(job) && !add(job)) break;
  const batch = waiting.filter(job => picked.has(job));
  for (const job of batch) queue.splice(queue.indexOf(job), 1);
  return batch;
}

interface Chat {
  activeOwner?: QueuedDecision;
  steer?: () => void;
  decisions: QueuedDecision[];
  yieldBackground?: () => void;
  applying?: symbol;
  admission: Promise<void>;
  routing: Promise<void>;
  controller: AbortController;
  activities: Map<string, Activity>;
  running: number;
  routingCount: number;
  restoring?: Promise<void>;
  restored?: boolean;
  restoredPending?: boolean;
}

const MAX_ACTIVE = 4;
const BACKGROUND_FAIRNESS_MS = 10_000;
const BACKGROUND_DECISION_TIMEOUT_MS = 45_000;
const BACKGROUND_USER_GRACE_MS = 1_500;

function routingFailureIssue(error: unknown): AgentBotRoutingIssue {
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof AgentBotModelSwitchUnavailable) return 'modelSwitch';
  if (error instanceof AgentBotRouterModelUnavailable || error instanceof AgentBotRoutingUnavailable
    || code === 'AGENT_BOT_AUXILIARY_UNAVAILABLE') return 'routerModel';
  if (code === 'PERMISSION_DENIED') return 'scope';
  if (!(error instanceof AgentBotDecisionProblem)) return 'unavailable';
  if (error.reason === 'scope') return 'scope';
  if (error.reason === 'target' || error.reason === 'reference' || error.reason === 'evidence') return 'target';
  return 'format';
}

class DeferredObservation extends Error {}
export class RebatchOwnerInputs extends Error {}

function steerPendingOwner(chat: Chat) {
  const next = chat.decisions[0];
  if (!chat.applying && chat.activeOwner && next?.ownerDecision && canBatch(next)
    && chat.activeOwner.input.text.length + next.input.text.length <= decisionCharBudget) chat.steer?.();
}

async function observeBackground<T>(chat: Chat, decide: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const signal = AbortSignal.any([chat.controller.signal, controller.signal, AbortSignal.timeout(BACKGROUND_DECISION_TIMEOUT_MS)]);
  let grace: ReturnType<typeof setTimeout> | undefined;
  chat.yieldBackground = () => {
    grace ??= setTimeout(() => controller.abort(), BACKGROUND_USER_GRACE_MS);
  };
  if (chat.decisions.some(job => job.ownerDecision)) chat.yieldBackground();
  try {
    return await decide(signal);
  } catch (error) {
    if (signal.aborted && !chat.controller.signal.aborted) throw new DeferredObservation();
    throw error;
  } finally {
    if (grace) clearTimeout(grace);
    chat.yieldBackground = undefined;
  }
}

function isClosing(activity: Activity): boolean {
  return Boolean(activity.closing) || activity.inputs.some(entry => Boolean(entry.target?.intent));
}

function summarizeActivity(activity: Activity): ActivitySummary {
  const note = summarizeActivityNote(activity.conclusion);
  return {
    id: activity.id,
    kind: activity.kind,
    goal: activity.goal,
    status: deriveActivityLifecycleStatus({
      running: activity.running,
      hasPendingInputs: activity.inputs.length > 0,
      hasConclusion: Boolean(note),
      lastOutcome: activity.lastOutcome,
      projects: activity.projects,
    }),
    ...(activity.inputs.some(entry => entry.target?.directSession && entry.target.new) && { dispatchPending: true }),
    pendingInputs: activity.sealed || activity.toolStarted ? [] : activity.inputs.filter(entry => !entry.target?.instruction && !entry.target?.part && !entry.target?.assignment).map(({ input }) => ({
      id: input.clientId, text: input.text || input.attachmentNames?.join(', ') || '',
    })),
    conclusion: note,
    createdAt: activity.createdAt,
    collaborationId: activity.collaborationId,
    ...(activity.projects?.length ? { projects: activity.projects } : {}),
    ...(isClosing(activity) ? { closeoutInProgress: true } : {}),
  };
}


async function drainRouting(chat: Chat): Promise<void> {
  let routing: Promise<void>;
  do {
    routing = chat.routing;
    await routing;
    chat.controller.signal.throwIfAborted();
  } while (routing !== chat.routing);
}

export function createAgentBotDuplex(ownerBurstMs = 0) {
  const chats = new Map<string, Chat>();

  function chatFor(sessionId: string): Chat {
    const existing = chats.get(sessionId);
    if (existing) return existing;
    const chat: Chat = { decisions: [], admission: Promise.resolve(), routing: Promise.resolve(), activities: new Map<string, Activity>(),
      controller: new AbortController(), running: 0, routingCount: 0 };
    chats.set(sessionId, chat);
    return chat;
  }

  function admit<T>(chat: Chat, operation: () => Promise<T>): Promise<T> {
    const next = chat.admission.then(() => {
      chat.controller.signal.throwIfAborted();
      return operation();
    });
    chat.admission = next.then(() => {}, () => {});
    return next;
  }

  function enqueueRoute(chat: Chat, input: Input, ports: AgentBotDuplexPorts,
    rootId?: string, targets?: AgentBotInputTarget[], observeOnly = false) {
    const ownerDecision = !input.receipt && !input.systemEvent && !observeOnly;
    if (ownerDecision) {
      chat.routingCount++;
      chat.yieldBackground?.();
    }
    chat.decisions.push({ input, ports, rootId, targets, observeOnly, ownerDecision, queuedAt: performance.now() });
    if (chat.decisions.length === 1) steerPendingOwner(chat);
    scheduleDecision(chat, ports);
  }

  function scheduleDecision(chat: Chat, ports: AgentBotDuplexPorts) {
    chat.routing = chat.routing.then(async () => {
      if (!chat.decisions.length || chat.controller.signal.aborted) return;
      const first = chat.decisions[0]!;
      if (ownerBurstMs && chat.decisions.length === 1 && first.ownerDecision && canBatch(first)) {
        const remaining = ownerBurstMs - (performance.now() - first.queuedAt);
        if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining));
        if (!chat.decisions.length || chat.controller.signal.aborted) return;
      }
      const batch = takeDecisions(chat.decisions);
      if (batch.length === 1 && batch[0]?.ownerDecision && canBatch(batch[0])) chat.activeOwner = batch[0];
      try {
        await processDecisions(chat, batch);
      } catch (error) {
        if (error instanceof RebatchOwnerInputs && batch.length === 1 && !chat.controller.signal.aborted) {
          chat.decisions.unshift(...batch);
          chat.routingCount++;
          scheduleDecision(chat, ports);
          return;
        }
        if (!(error instanceof DeferredObservation) || batch.some(job => job.ownerDecision)) throw error;
        for (const job of batch) job.retriedBackground = true;
        chat.decisions.unshift(...batch);
        scheduleDecision(chat, ports);
      } finally {
        chat.activeOwner = undefined;
        for (const job of batch) if (job.ownerDecision) chat.routingCount--;
      }
    }).catch(ports.warn);
  }

  async function processDecisions(chat: Chat, batch: QueuedDecision[]) {
    const first = batch[0]!;
    let began = performance.now();
    const signal = chat.controller.signal;
    let decisions: Route[] | undefined;
    if (batch.length > 1 && first.ports.decideBatch) {
      const decide = async (stop: AbortSignal) => {
        await first.ports.waitUntilReady(stop);
        await restoreActivities(chat, first.ports, stop);
        const requests: AgentBotDecisionRequest[] = [];
        for (const job of batch) {
          const { ports, input } = job;
          if (job.ownerDecision) await ports.beginDecision?.(input);
          const { allOpenSummaries, quotedContext } = selectCandidates(chat.activities, input);
          requests.push([input, allOpenSummaries, stop, undefined,
            job.observeOnly ? { pinnedActivityId: input.activityRootId } : quotedContext]);
        }
        return first.ports.decideBatch!(requests);
      };
      try {
        const results = batch.some(job => job.ownerDecision) ? await decide(signal) : await observeBackground(chat, decide);
        if (results.length !== batch.length) throw new Error('Incomplete Agent Bot batch.');
        const userTargets = new Set<string>();
        const latest = new Map<string, GoalFollowUp>();
        for (const [index, result] of results.entries()) {
          if (!('targets' in result)) continue;
          if (batch[index]?.ownerDecision) {
            for (const target of result.targets) if ('activityId' in target) userTargets.add(target.activityId);
          }
          for (const change of result.followUps ?? []) {
            if (latest.get(change.rootId)?.action !== 'paused') latest.set(change.rootId, change);
          }
        }
        decisions = results.map(result => 'targets' in result && result.followUps ? {
          ...result, followUps: result.followUps.filter(change => latest.get(change.rootId) === change
            && (change.action === 'paused' || !userTargets.has(change.rootId))),
        } : result);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof DeferredObservation && !batch.some(job => job.retriedBackground)) throw error;
        first.ports.warn(error);
        for (const job of batch) job.retryAlone = true;
        began = performance.now();
        const owners = batch.filter(job => job.ownerDecision);
        if (owners.length > 1) {
          chat.decisions.unshift(...batch.filter(job => !job.ownerDecision));
          batch.splice(0, batch.length, ...owners);
        } else {
          chat.decisions.unshift(...batch);
          batch.splice(0, batch.length, ...takeDecisions(chat.decisions));
        }
      }
    }
    const decisionGroup = batch.length > 1 ? Symbol() : undefined;
    chat.applying = decisionGroup;
    try {
      for (const [index, job] of batch.entries()) {
        if (signal.aborted) return;
        const { input, ports, observeOnly, rootId, targets } = job;
        let failed = false;
        if (observeOnly) {
          if (!decisions) {
            await observeBackground(chat, stop => ports.decide(input, [...chat.activities.values()].map(summarizeActivity), stop, undefined,
              { pinnedActivityId: input.activityRootId })).catch(error => {
                if (error instanceof DeferredObservation && !job.retriedBackground) throw error;
                failed = true;
                ports.warn(error);
              });
          }
        } else {
          failed = !await route(chat, input, ports, rootId, targets, false, decisions?.[index], decisionGroup, job.retriedBackground, job.retryAlone);
        }
        ports.observeRouting?.({ queueMs: Math.round(began - job.queuedAt), failed, fallback: Boolean(job.retryAlone),
          elapsedMs: Math.round(performance.now() - job.queuedAt), combined: Boolean(decisions), batchSize: batch.length,
          source: job.ownerDecision ? 'user' : input.receipt ? 'activity_receipt' : 'system' });
      }
    } finally {
      chat.applying = undefined;
      pump(chat);
    }
  }

  const pump = (chat: Chat) => {
    for (const activity of chat.activities.values()) {
      if (chat.controller.signal.aborted || chat.running >= MAX_ACTIVE) return;
      if (activity.running || !activity.inputs.length || (chat.applying && activity.inputs[0]?.decisionGroup === chat.applying)) continue;
      activity.running = true;
      chat.running++;
      activity.runCompletion = execute(chat, activity).finally(() => {
        activity.running = false;
        activity.closing = false;
        activity.sealed = false;
        chat.running--;
        if (chat.activities.get(activity.id) === activity) {
          chat.activities.delete(activity.id);
          chat.activities.set(activity.id, activity);
        }
        pump(chat);
      }).catch(activity.inputs[0]?.ports.warn ?? (() => {}));
    }
  };

  async function execute(chat: Chat, activity: Activity) {
    while (activity.inputs.length && !chat.controller.signal.aborted) {
      const group = activity.inputs[0]?.decisionGroup;
      if (group && group === chat.applying) return;
      const headIntent = activity.inputs[0]?.target?.intent;
      const split = headIntent || activity.inputs[0]?.target?.directSession || activity.inputs[0]?.input.receipt
        ? 1
        : activity.inputs.findIndex(entry => Boolean(entry.input.receipt || entry.target?.directSession || entry.target?.intent || entry.target?.afterDelivery
          || entry.decisionGroup !== group || entry.target?.assignment || (!group && (entry.target?.instruction || entry.target?.part))));
      const batch = activity.inputs.slice(0, activity.inputs[0]?.target?.afterDelivery || activity.inputs[0]?.target?.assignment ? 1 : split === -1 ? undefined : Math.max(1, split));
      const { ports } = batch[batch.length - 1]!;
      const inputs = batch.map(({ input, target }) => {
        const text = target?.instruction?.trim() || target?.part;
        return text ? { ...input, part: text } : input;
      });
      const version = activity.version;
      activity.toolStarted = false;
      if (headIntent) activity.closing = true;
      const runAbort = new AbortController();
      const executionSignal = AbortSignal.any([chat.controller.signal, runAbort.signal]);
      activity.runAbort = runAbort;
      let result: 'completed' | 'failed' | 'interrupted' = 'failed';
      let delegated = false;
      let uncovered: readonly string[] = [];
      let failureReason: string | undefined;
      let handledArchive = false;
      try {
        if (batch[0]?.input.receipt && chat.routingCount) await chat.routing;
        await ports.waitUntilReady(executionSignal);
        if (activity.version !== version) continue;
        const reply = await ports.run({
          rootId: activity.id, kind: activity.kind, goal: activity.goal, inputs,
          movedInputIds: batch.flatMap(entry => entry.movedInputIds ?? []),
          grant: batch[0]?.grant,
          promoteControl: () => {
            executionSignal.throwIfAborted();
            if (activity.version !== version || activity.sealed || activity.inputs.length !== 1 || headIntent
              || inputs[0]?.receipt || inputs[0]?.systemEvent || inputs[0]?.activityRootId !== activity.id) {
              throw new Error('The activity changed before the requested operation.');
            }
            activity.closing = true;
            activity.toolStarted = true;
          },
          ...(headIntent === 'cancel' ? { cancelIntent: true as const } : headIntent ? { closeoutIntent: headIntent } : {}),
          conclusion: activity.conclusion, project: activity.project,
          recordProject: project => { activity.project = project; },
          markToolStarted: () => {
            executionSignal.throwIfAborted();
            if (activity.version !== version || activity.sealed) throw new Error('The Agent Bot draft changed.');
            activity.toolStarted = true;
            if (headIntent) activity.sealed = true;
          },
        }, executionSignal);
        executionSignal.throwIfAborted();
        if (activity.version !== version) continue;
        activity.sealed = true;
        const text = typeof reply === 'string' ? reply : reply.statusText ?? '';
        if (typeof reply === 'object' && reply.publicationHandled) {
          handledArchive = reply.archived === true;
          result = reply.outcome === 'failed' ? 'failed' : 'completed';
          if (result === 'failed') failureReason = reply.failureReason;
          if (reply.conclusion) activity.conclusion = reply.conclusion;
          delegated = reply.dispatched === true;
        } else {
          const published = typeof reply === 'string'
            ? await ports.publish(activity.id, inputs, text)
            : await ports.publish(activity.id, inputs, text, true);
          delegated = published.delegated;
          uncovered = published.uncovered ?? [];
          if (published.delivered) {
            activity.conclusion = text;
          }
          result = uncovered.length ? 'failed' : 'completed';
        }
      } catch (error) {
        if (activity.version !== version && !activity.sealed && !chat.controller.signal.aborted) continue;
        if (!executionSignal.aborted) {
          const source = inputs.at(-1);
          ports.warn(error);
          if (source?.activityRootId && !source.receipt && !source.systemEvent) {
            await ports.notice?.(source, { issue: 'delivery' }).catch(ports.warn);
          }
        }
        result = executionSignal.aborted ? 'interrupted' : 'failed';
        failureReason = result === 'failed' ? agentBotFailureReason(error) : undefined;
      } finally {
        if (activity.runAbort === runAbort) activity.runAbort = undefined;
      }
      activity.lastOutcome = result;
      const settled = new Set(inputs.map(input => input.clientId));
      activity.inputs = activity.inputs.filter(({ input }) => !settled.has(input.clientId));
      for (const { input, ports: source } of batch) {
        const state = uncovered.length && !uncovered.includes(input.clientId) ? 'completed' : result;
        if (failureReason && state === 'failed') {
          await source.settle(input, activity.id, state, delegated, undefined, failureReason).catch(source.warn);
        } else {
          await source.settle(input, activity.id, state, delegated).catch(source.warn);
        }
      }
      if (ports.afterPublishSettle) {
        if (activity.closing && result === 'completed' && !delegated && chat.routingCount) {
          await drainRouting(chat).catch(() => undefined);
        }
        const idle = () => !activity.inputs.length && !chat.routingCount && !chat.controller.signal.aborted;
        const after = handledArchive ? { archived: true } : await ports.afterPublishSettle(activity.id, inputs, result, delegated, idle).catch(error => {
          ports.warn(error);
          return undefined;
        });
        if (after?.archived) {
          const trailing = activity.inputs.splice(0);
          for (const entry of trailing) {
            if (!entry.input.receipt && !entry.input.systemEvent) {
              await ports.archivedNotice?.(entry.input, activity.id).catch(ports.warn);
            }
            await entry.ports.settle(entry.input, activity.id, 'completed').catch(entry.ports.warn);
          }
          chat.activities.delete(activity.id);
        }
      }
      activity.closing = false;
      activity.sealed = false;
    }
  }

  async function restoreActivities(chat: Chat, ports: AgentBotDuplexPorts, signal: AbortSignal) {
    if (!chat.restored) {
      chat.restoring ??= (async () => {
        const restored = await ports.restoreActivities?.() ?? [];
        const projects = await ports.restoreProjects?.() ?? [];
        signal.throwIfAborted();
        for (const activity of restored) {
          if (!chat.activities.has(activity.id)) chat.activities.set(activity.id, {
            id: activity.id, createdAt: activity.createdAt, collaborationId: activity.collaborationId,
            goal: activity.goal,
            conclusion: activity.conclusion,
            ...(activity.status === 'failed' ? { lastOutcome: 'failed' as const } : {}),
            ...(activity.projects?.length ? { projects: activity.projects } : {}),
            kind: activity.projects?.length ? 'project' : 'question',
            pendingInputs: [], inputs: [], running: false,
            sealed: false, version: 0, toolStarted: false,
          });
        }
        for (const project of projects) {
          if (!chat.activities.has(project.rootId)) chat.activities.set(project.rootId, {
            id: project.rootId, kind: 'project', goal: project.goal, conclusion: project.conclusion, project,
            inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          });
        }
        chat.restored = true;
      })().finally(() => { chat.restoring = undefined; });
      await chat.restoring;
    }
  }

  function selectCandidates(candidates: Map<string, Activity>, input: Input,
    quoted?: Awaited<ReturnType<NonNullable<AgentBotDuplexPorts['resolveQuotedActivity']>>>) {
    const closingCandidates = new Map<string, Activity>();
    const appendableCandidates = new Map<string, Activity>();
    for (const [id, activity] of candidates) {
      if (isClosing(activity)) closingCandidates.set(id, activity);
      else if (!input.receipt || (id !== input.receipt.rootId && !input.receipt.observeOnly
        && (!activity.collaborationId || activity.collaborationId !== candidates.get(input.receipt.rootId)?.collaborationId))) {
        appendableCandidates.set(id, activity);
      }
    }
    const quotedIsClosing = Boolean(quoted && !quoted.archived && closingCandidates.has(quoted.id));
    const activeQuoted = quoted && !quoted.archived && !quotedIsClosing ? quoted : undefined;
    const archivedQuotedId = quoted?.archived ? quoted.id : undefined;
    const closingQuotedId = quotedIsClosing ? quoted?.id : undefined;
    const closingSummaries = [...closingCandidates.values()].map(summarizeActivity);
    const allOpenSummaries = [...candidates.values()].map(summarizeActivity);
    const quotedActivityState: 'open' | 'closing' | 'archived' | undefined = quoted
      ? (quoted.archived ? 'archived' : quotedIsClosing ? 'closing' : 'open')
      : undefined;
    const appendableActivityIds = new Set(appendableCandidates.keys());
    const quotedContext = quoted || closingSummaries.length > 0 || appendableActivityIds.size < allOpenSummaries.length
      ? {
        ...(archivedQuotedId ? { archivedActivityId: archivedQuotedId } : {}),
        ...(quoted?.archived && quoted.goal ? { archivedActivityTitle: quoted.goal } : {}),
        ...(closingQuotedId ? { closingActivityId: closingQuotedId } : {}),
        ...(closingSummaries.length > 0 ? { closingActivities: closingSummaries } : {}),
        ...(quotedActivityState ? { quotedActivityState } : {}),
        ...(quoted?.id ? { quotedActivityId: quoted.id } : {}),
        appendableActivityIds,
      }
      : { appendableActivityIds };
    return { appendableCandidates, activeQuoted, allOpenSummaries, quotedContext };
  }

  async function route(chat: Chat, input: Input, ports: AgentBotDuplexPorts, alreadyBound?: string, restoredTargets?: AgentBotInputTarget[], direct = false, prepared?: Route, decisionGroup?: symbol, retriedBackground = false, retryAlone = false) {
    let boundRoots = [input.clientId];
    let canRetryRouting = !alreadyBound && !restoredTargets && !direct
      && !input.activityRootId && !input.receipt && !input.systemEvent;
    try {
      const { signal } = chat.controller;
      await ports.waitUntilReady(signal);
      await restoreActivities(chat, ports, signal);
      if (alreadyBound && !input.activityRootId && !chat.activities.has(alreadyBound)) chat.activities.set(alreadyBound, {
        id: alreadyBound, kind: 'question', goal: (input.text || input.attachmentNames?.join(', ') || '').slice(0, 240), pendingInputs: [],
        inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
      });
      const candidates = new Map(chat.activities);
      const selectedId = input.activityRootId ?? input.referencedGoalId;
      if (!restoredTargets && !alreadyBound && selectedId && (input.activityRootId || !candidates.has(selectedId))) {
        if (!ports.resolveTarget) throw new Error('The Agent Bot target is unavailable.');
        const resolved = await ports.resolveTarget(selectedId);
        if (!candidates.has(selectedId)) candidates.set(selectedId, {
          id: selectedId, goal: resolved.goal, project: resolved.project, conclusion: resolved.conclusion,
          kind: resolved.project ? 'project' : 'question', pendingInputs: [], inputs: [],
          running: false, sealed: false, version: 0, toolStarted: false,
        });
      }
      const explicitRoot = alreadyBound ?? input.activityRootId;
      const quoted = !restoredTargets && !explicitRoot && input.replyToClientId
        ? await ports.resolveQuotedActivity?.(input)
        : undefined;
      if (quoted?.archived) {
        candidates.delete(quoted.id);
      } else if (quoted) {
        const existingQuoted = chat.activities.get(quoted.id);
        if (!existingQuoted) {
          const activity: Activity = {
            id: quoted.id,
            goal: quoted.goal,
            conclusion: quoted.conclusion,
            ...(quoted.status === 'failed' ? { lastOutcome: 'failed' as const } : {}),
            ...(quoted.projects?.length ? { projects: quoted.projects } : {}),
            kind: quoted.projects?.length ? 'project' : 'question',
            pendingInputs: [], inputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          };
          candidates.set(quoted.id, activity);
          chat.activities.set(quoted.id, activity);
        } else {
          if (!existingQuoted.conclusion && quoted.conclusion) existingQuoted.conclusion = quoted.conclusion;
          if (!existingQuoted.projects?.length && quoted.projects?.length) existingQuoted.projects = quoted.projects;
        }
      }
      let targets = restoredTargets;
      const grants = new Map<string, AgentBotControlGrant>();
      let moves: string[] = [];
      if (!targets) {
        const { appendableCandidates, activeQuoted, allOpenSummaries, quotedContext } = selectCandidates(candidates, input, quoted);
        const pinnedRoot = alreadyBound ?? (direct ? explicitRoot : undefined);
        if (!prepared && !pinnedRoot && !input.receipt && !input.systemEvent) await ports.beginDecision?.(input);
        const decide = (stop: AbortSignal) => ports.decide(input, allOpenSummaries, stop, activeQuoted?.id, quotedContext);
        const decision: Route = pinnedRoot ? { targets: [{ activityId: pinnedRoot, useQuote: Boolean(input.replyToClientId) }], moveInputIds: [] }
          : prepared ?? (input.receipt || input.systemEvent ? await observeBackground(chat, decide) : await decide(signal));
        let routes: RouteTarget[] = 'targets' in decision ? decision.targets
          : decision.kind === 'append' ? [{ activityId: decision.activityId, ...(decision.intent && { intent: decision.intent }) }] : [{ new: decision }];
        moves = 'moveInputIds' in decision ? decision.moveInputIds : [];
        let notice: RouteNotice | undefined;
        if (input.receipt || input.systemEvent) {
          routes = input.receipt && !input.receipt.observeOnly && !moves.length
            ? routes.filter(target => 'activityId' in target && !target.intent && !target.afterDelivery && appendableCandidates.has(target.activityId))
            : [];
          moves = [];
        } else if ('targets' in decision && (decision.statusActivityIds || decision.clarification || decision.reply || decision.actionFailures?.length)) {
          notice = decision;
        }
        const batchCandidates = !pinnedRoot && routes.length > 1
          ? new Map([...candidates.keys()].map(id => [id, appendableCandidates.has(id) ? 'available' : 'closing'] as const))
          : undefined;
        if (input.activityRootId && (moves.length || routes.some(target => !('activityId' in target) || target.activityId !== input.activityRootId)
          || notice?.statusActivityIds?.some(id => id !== input.activityRootId))) {
          throw new Error('The selected Agent Bot activity cannot be reassigned.');
        }
        const restore = 'targets' in decision && decision.restoreActivityId;
        if (retryAlone && (restore || moves.length || routes.some(target =>
          target.afterDelivery || ('activityId' in target && target.intent)))) {
          throw new AgentBotDecisionProblem('scope', 'A batch retry cannot authorize a new operation.');
        }
        if (restore && !input.receipt && !input.systemEvent) {
          if (explicitRoot || routes.length || moves.length) throw new Error('Invalid Agent Bot restore request.');
          const approved = await ports.authorize?.(input, [{ id: restore, action: 'restore' }], signal, false);
          canRetryRouting = false;
          const restored = approved?.length === 1 && approved[0]?.action === 'restore' && approved[0].id === restore
            && await ports.restore?.(input, approved[0]);
          notice = restored
            ? { ...notice, statusActivityIds: [restore], restored: true }
            : { ...notice, issue: 'scope' };
        }
        const actions = routes.flatMap((target): AgentBotAction[] => 'activityId' in target && target.intent
          ? [{ action: target.intent, id: target.activityId, part: target.part, mode: target.mode,
            confirmationId: target.confirmationId, retain: target.retain, groupScope: target.groupScope,
            conditions: target.context?.constraints?.map(ref => input.text.slice(ref.start, ref.end)) }] : []);
        if (actions.length) {
          const mixed = routes.length > actions.length;
          const approved = input.receipt || input.systemEvent || moves.length ? []
            : await ports.authorize?.(input, actions, signal, mixed) ?? [];
          const archivedGrants = new Set(approved.filter(grant => grant.alreadyArchived).map(grant => grant.id));
          const all = routes.some(target => target.groupScope === 'all')
            || approved.some(grant => !grant.alreadyArchived && grant.scope === 'all');
          if (approved.length !== actions.length || actions.some(action => !approved.some(grant =>
            grant.id === action.id && grant.action === action.action && !grant.executionId))
            || (all && actions.some(action => !archivedGrants.has(action.id) && !appendableCandidates.has(action.id)))) {
            routes = routes.filter(target => !('activityId' in target) || !target.intent);
            notice = { ...notice, issue: 'scope' };
            moves = [];
          } else {
            if (archivedGrants.size) await ports.archivedNotice?.(input, [...archivedGrants][0]!).catch(ports.warn);
            for (const grant of approved) {
              if (!grant.alreadyArchived) grants.set(grant.id, { ...grant, scope: all ? 'all' : 'each' });
            }
            routes = routes.filter(target => !('activityId' in target) || !archivedGrants.has(target.activityId));
          }
        }
        if (notice && !routes.length) {
          canRetryRouting = false;
          const statusSources: AgentBotNoticeSources | undefined = notice.statusActivityIds?.length
            ? {
              rootId: notice.statusActivityIds[0]!, inputIds: [input.clientId], ownerNotice: true,
              ...(notice.statusActivityIds.length > 1 && {
                coveredGoals: notice.statusActivityIds.slice(1).map(rootId => ({ rootId, inputIds: [input.clientId] })),
              }),
            }
            : undefined;
          const deliver = (statusSources
            ? ports.notice?.(input, notice, statusSources)
            : ports.notice?.(input, notice)) ?? Promise.resolve();
          await deliver.catch(error => {
            if (!routes.length) throw error;
            ports.warn(error);
          });
        }
        const newRoutes = routes.filter(target => 'new' in target);
        const correlationId = newRoutes.length > 1 ? input.clientId : undefined;
        const rootIds = newRoutes.map((_, index) => agentBotNewActivityId(input.clientId, index));
        targets = routes.map(target => {
          const index = 'new' in target ? newRoutes.indexOf(target) : -1;
          const rootId = 'activityId' in target ? target.activityId : rootIds[index]!;
          return {
          rootId,
          ...('new' in target && {
            new: target.new, ...(rootId !== input.clientId && { rootInputId: input.clientId }), speakerLabel: target.speakerLabel,
            correlationId, collaborationMode: target.collaborationMode, collaborationRole: target.collaborationRole,
            requestedModel: target.requestedModel, allowModelFallback: target.allowModelFallback,
            observedActivityIds: target.collaborationMode === 'compete_and_review' && target.collaborationRole === 'reviewer'
              ? [...new Set([...rootIds.filter(id => id !== rootId), ...target.observedActivityIds ?? []])]
              : target.observedActivityIds,
          }),
          ...('intent' in target && target.intent && { intent: target.intent }),
          ...(target.afterDelivery && { afterDelivery: target.afterDelivery }),
          ...(target.assignment && { assignment: target.assignment }),
          ...(target.directSession && { directSession: target.directSession }),
          ...(target.resumeFrom && { resumeFrom: target.resumeFrom }),
          ...(target.goalUpdate && { goalUpdate: target.goalUpdate }),
          ...(target.instruction && { instruction: target.instruction }),
          ...(target.sharedRequest && { sharedRequest: true }),
          part: target.part, context: target.context, attachmentIds: target.attachmentIds, useQuote: target.useQuote,
          groupScope: grants.get(rootId)?.scope ?? target.groupScope,
          state: 'running',
          };
        });
        const allowed = pinnedRoot || input.activityRootId ? candidates : appendableCandidates;
        const lifecycleTarget = (target: RouteTarget) => 'activityId' in target
          && (target.intent === 'closeout' || target.intent === 'archive_only');
        if (!batchCandidates && routes.some(target => 'activityId' in target
          && !allowed.has(target.activityId)
          && !(lifecycleTarget(target) && candidates.has(target.activityId)))) {
          throw new AgentBotDecisionProblem('target', 'The selected activity is no longer available.');
        }
        await ports.waitUntilReady(signal);
        signal.throwIfAborted();
        if ('targets' in decision && decision.followUps?.length && !input.systemEvent && !pinnedRoot) {
          const changes = decision.followUps.filter(change => !routes.some(route =>
            'activityId' in route && route.activityId === change.rootId) && (!retryAlone || change.action !== 'continue'));
          if (changes.length) await ports.followUp?.(input, changes, () => !signal.aborted
            && !chat.decisions.some(job => job.ownerDecision)).catch(ports.warn);
        }
        if (input.receipt && targets.length) {
          const reserved = await ports.reserveReceipt?.(input, targets);
          targets = Array.isArray(reserved) ? reserved : reserved ? targets : [];
        }
        canRetryRouting = false;
        if (!targets.length) {
          if (!ports.skip) throw new Error('Agent Bot cannot persist an empty decision.');
          await ports.skip(input, notice?.issue || notice?.clarification !== undefined ? 'clarifying' : notice?.statusActivityIds?.length || notice?.reply ? 'displayed' : undefined);
          return true;
        }
        if (!alreadyBound) {
          const selected = targets;
          const bind = () => batchCandidates
            ? ports.bind(input, selected[0]!.rootId, selected, batchCandidates)
            : ports.bind(input, selected[0]!.rootId, selected);
          const bound = direct ? await bind() : await admit(chat, bind);
          targets = bound ?? selected.filter(target => target.new || allowed.has(target.rootId));
          if (notice) {
            const reply = notice.reply;
            if (reply || notice.issue || notice.statusActivityIds || notice.clarification !== undefined) {
              const sources: AgentBotNoticeSources | undefined = targets[0] ? {
                rootId: targets[0].rootId,
                inputIds: [input.clientId],
                ...(targets.length > 1 && {
                  coveredGoals: targets.slice(1).map(target => ({ rootId: target.rootId, inputIds: [input.clientId] })),
                }),
              } : undefined;
              const payload = { reply, statusActivityIds: notice.statusActivityIds, clarification: notice.clarification,
                ...(notice.openSessionId && { openSessionId: notice.openSessionId }),
                ...(notice.actionFailures?.length && { actionFailures: notice.actionFailures }),
                ...(notice.issue && { issue: notice.issue }) };
              const deliver = (sources ? ports.notice?.(input, payload, sources) : ports.notice?.(input, payload)) ?? Promise.resolve();
              await deliver.catch(ports.warn);
            }
          }
        }
      }
      boundRoots = targets.map(target => target.rootId);
      signal.throwIfAborted();
      const group = targets.filter(binding => binding.intent && binding.groupScope === 'all');
      if (group.length) {
        const snapshots = group.map(binding => {
          const target = chat.activities.get(binding.rootId);
          return { binding, target, version: target?.version, lastInput: target?.inputs.at(-1) };
        });
        const authorized = group.length === grants.size && (await Promise.all(group.map(binding => {
          const grant = grants.get(binding.rootId);
          return grant?.scope === 'all' && grant.action === binding.intent && ports.current?.(input, grant);
        }))).every(Boolean);
        signal.throwIfAborted();
        const current = authorized && snapshots.every(({ binding, target, version, lastInput }) =>
          target && target === chat.activities.get(binding.rootId) && !target.closing && target.version === version
          && target.inputs.at(-1) === lastInput && !target.inputs.some(entry => entry.input.clientId === input.clientId)
          && (!input.activityRootId || input.activityRootId === target.id));
        if (!current) {
          if (!input.receipt) await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          for (const binding of group) await ports.settle(input, binding.rootId, 'failed');
        }
        const rest = targets.filter(binding => !group.includes(binding));
        targets = current ? [...group, ...rest] : rest;
      }
      const withdrawals: Promise<void>[] = [];
      for (const binding of targets) {
        const target: Activity = chat.activities.get(binding.rootId) ?? candidates.get(binding.rootId) ?? {
          id: binding.rootId, kind: binding.new?.kind ?? 'question',
          goal: binding.new?.goal ?? (binding.part?.trim() || input.text || input.attachmentNames?.join(', ') || '').slice(0, 240),
          inputs: [], pendingInputs: [], running: false, sealed: false, version: 0, toolStarted: false,
          collaborationId: binding.correlationId, createdAt: Date.now(),
        };
        if (target.inputs.some(entry => entry.input.clientId === input.clientId)) continue;
        const version = target.version;
        const lastInput = target.inputs.at(-1);
        const grant = grants.get(binding.rootId) ?? (restoredTargets && (binding.intent === 'closeout' || binding.intent === 'closeout_only')
          ? await ports.restoreCloseout?.(input, binding.rootId) : undefined);
        if ((input.activityRootId && input.activityRootId !== binding.rootId)
          || (binding.intent && (!grant || grant.action !== binding.intent
            || (binding.groupScope !== 'all' && !await ports.current?.(input, grant))
            || version !== target.version || lastInput !== target.inputs.at(-1)))
          || (input.receipt && (binding.new || binding.intent || binding.afterDelivery || binding.rootId === input.receipt.rootId))) {
          if (!input.receipt) await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          await ports.settle(input, binding.rootId, 'failed');
          continue;
        }
        if (isClosing(target) && !binding.intent) {
          await ports.notice?.(input, { issue: 'scope' }).catch(ports.warn);
          await ports.settle(input, binding.rootId, 'failed');
          continue;
        }
        if (binding.goalUpdate) target.goal = binding.goalUpdate.title;
        const currentHead = target.inputs[0];
        const incomingLifecycle = binding.intent === 'closeout' || binding.intent === 'archive_only';
        if (incomingLifecycle && !grant?.ifReady && !binding.context?.constraints?.length
          && currentHead?.grant && !currentHead.grant.ifReady
          && !currentHead.target?.context?.constraints?.length
          && (currentHead.target?.intent === 'closeout' || currentHead.target?.intent === binding.intent)) {
          await ports.duplicateLifecycleNotice?.(input, target.id).catch(ports.warn);
          await ports.settle(input, target.id, 'completed');
          continue;
        }
        if (binding.intent === 'cancel' || (binding.intent === 'archive_only' && !grant?.ifReady && !binding.context?.constraints?.length)) {
          target.runAbort?.abort();
          const withdrawn = target.inputs.splice(0);
          target.version++;
          target.inputs.unshift({ input, ports, target: binding, grant });
          chat.activities.set(target.id, target);
          for (const entry of withdrawn) {
            withdrawals.push(entry.ports.settle(entry.input, target.id, 'interrupted').catch(entry.ports.warn));
          }
          continue;
        }
        const movedInputIds: string[] = [];
        if (moves.length) {
          for (const activity of chat.activities.values()) {
            if (activity === target || activity.sealed || activity.toolStarted || activity.project) continue;
            const movable = activity.inputs.filter(entry => !entry.input.receipt && !entry.input.activityRootId
              && !entry.input.replyToClientId && !entry.input.attachmentNames?.length && !entry.target?.instruction && !entry.target?.part && !entry.target?.assignment
              && !entry.target?.directSession && !entry.target?.intent && !entry.target?.afterDelivery && !entry.target?.correlationId && !entry.target?.attachmentIds
              && !entry.target?.context?.constraints?.length && !entry.target?.context?.messages?.length && !entry.target?.context?.userQuotes?.length
              && moves.includes(entry.input.clientId));
            for (const entry of movable) {
              activity.inputs = activity.inputs.filter(value => value !== entry);
              activity.version++;
              try {
                await entry.ports.bind(entry.input, target.id);
                target.inputs.push(entry);
                movedInputIds.push(entry.input.clientId);
                if (!target.sealed && !target.toolStarted) target.version++;
              } catch {
                activity.inputs.unshift(entry);
                ports.warn(new Error('Could not update the Agent Bot input binding.'));
              }
            }
          }
        }
        if (!target.sealed && !target.toolStarted) target.version++;
        target.inputs.push({ input, ports, movedInputIds, target: binding, grant,
          decisionGroup: input.receipt || binding.intent || input.attachmentNames?.length || moves.length ? undefined : decisionGroup });
        chat.activities.set(target.id, target);
      }
      if (withdrawals.length) await Promise.all(withdrawals);
      pump(chat);
    } catch (error) {
      if (error instanceof RebatchOwnerInputs || error instanceof DeferredObservation && !retriedBackground) throw error;
      if (!chat.controller.signal.aborted) {
        ports.warn(error);
        if (canRetryRouting && await ports.failRouting?.(input, routingFailureIssue(error)).catch(failure => {
          ports.warn(failure);
          return false;
        })) {
          pump(chat);
          return false;
        }
        if (!input.receipt && !input.systemEvent && !alreadyBound && !restoredTargets) {
          const issue = error instanceof AgentBotRouterModelUnavailable ? 'routerModel'
            : error instanceof AgentBotRoutingUnavailable || error instanceof AgentBotModelSwitchUnavailable ? 'unavailable' : 'review';
          await ports.notice?.(input, {
            issue,
            ...(error instanceof AgentBotRouterModelUnavailable && error.clarification
              ? { clarification: error.clarification } : {}),
          }).catch(ports.warn);
        }
      }
      const failureReason = chat.controller.signal.aborted ? undefined : agentBotFailureReason(error);
      for (const root of boundRoots) {
        const state = chat.controller.signal.aborted ? 'interrupted' : 'failed';
        if (failureReason) {
          await ports.settle(input, root, state, undefined, undefined, failureReason).catch(ports.warn);
        } else {
          await ports.settle(input, root, state).catch(ports.warn);
        }
      }
      pump(chat);
      return false;
    }
    return true;
  }

  return {
    onDecision(sessionId: string, steer: () => void) {
      const chat = chatFor(sessionId);
      chat.steer = steer;
      steerPendingOwner(chat);
      return () => { if (chat.steer === steer) chat.steer = undefined; };
    },
    async review(sessionId: string, run: (signal: AbortSignal, activities: ActivitySummary[]) => Promise<void>, inputIds: readonly string[] = []) {
      const chat = chatFor(sessionId);
      while (!chat.controller.signal.aborted) {
        const activities = [...chat.activities.values()];
        const dispatching = activities.filter(activity => activity.inputs.some(entry =>
          entry.target?.directSession && inputIds.includes(entry.input.clientId)));
        if (dispatching.length) {
          const running = dispatching.some(activity => activity.running) ? dispatching : activities;
          const completions = running.flatMap(activity => activity.running && activity.runCompletion ? [activity.runCompletion] : []);
          if (completions.length) {
            await Promise.race(completions);
            continue;
          }
        }
        const result = chat.routing.then(async () => {
          chat.controller.signal.throwIfAborted();
          if (chat.routingCount) return false;
          const controller = new AbortController();
          chat.yieldBackground = () => controller.abort();
          try {
            await run(AbortSignal.any([controller.signal, chat.controller.signal]), [...chat.activities.values()].map(summarizeActivity));
            return !controller.signal.aborted;
          } catch (error) {
            if (!controller.signal.aborted) throw error;
            return false;
          } finally {
            chat.yieldBackground = undefined;
          }
        });
        chat.routing = result.then(() => {}, () => {});
        if (await result) return;
      }
    },
    async submit(input: Input | undefined, ports: AgentBotDuplexPorts, restoreSelection = false) {
      const scope = chatFor(ports.sessionId);
      await admit(scope, async () => {
        const received = input ? await ports.receive(input) : undefined;
        if (!scope.restoredPending || restoreSelection) {
          const pending = await ports.restorePending?.() ?? [];
          scope.restoredPending = true;
          for (const entry of pending) {
            if (entry.input.clientId === input?.clientId && received !== 'duplicate') continue;
            enqueueRoute(scope, entry.input, ports, entry.rootId, entry.targets);
          }
        }
        if (input && received !== 'duplicate') {
          enqueueRoute(scope, input, ports);
        }
      });
    },
    changeArchive(sessionId: string, rootId: string, archive: boolean,
      write: () => Promise<AgentBotActivityArchiveResult>, automatic = false, retainActivity = false, finish = false) {
      const chat = chatFor(sessionId);
      return admit(chat, async () => {
        const activity = chat.activities.get(rootId);
        if (archive && finish && !automatic && activity) {
          activity.runAbort?.abort();
          activity.version++;
          for (const entry of activity.inputs.splice(0)) {
            await entry.ports.settle(entry.input, rootId, 'interrupted').catch(entry.ports.warn);
          }
        } else if (archive && ((automatic && chat.routingCount) || activity?.running || activity?.inputs.length)) return 'busy';
        const result = await write();
        if (archive && !retainActivity && result === 'ok') chat.activities.delete(rootId);
        if (!archive && result === 'ok') chat.restored = false;
        return result;
      });
    },
    async dispatchCloseout(
      sessionId: string,
      rootId: string,
      prepare: (signal: AbortSignal) => Promise<
        | { mode: 'done'; result: AgentBotActivityArchiveResult }
        | { mode: 'agent'; goal?: string; start: (signal: AbortSignal, waitForRouting: () => Promise<void>) => Promise<{ archived: boolean }> }
      >,
      resume?: true,
    ): Promise<AgentBotActivityArchiveResult> {
      const chat = chatFor(sessionId);
      if (resume) {
        const ongoing = chat.activities.get(rootId);
        if (ongoing?.running) await ongoing.runCompletion;
        await drainRouting(chat);
      }
      return admit(chat, async () => {
        const existing = chat.activities.get(rootId);
        if (existing?.running || existing?.inputs.length) return 'busy';
        const prepared = await prepare(chat.controller.signal);
        if (prepared.mode === 'done') {
          if (prepared.result === 'ok') chat.activities.delete(rootId);
          return prepared.result;
        }
        const activity: Activity = existing ?? {
          id: rootId,
          kind: 'project',
          goal: prepared.goal ?? rootId,
          pendingInputs: [],
          inputs: [],
          running: false,
          sealed: false,
          version: 0,
          toolStarted: false,
        };
        activity.running = true;
        activity.sealed = true;
        activity.closing = true;
        chat.running++;
        chat.activities.set(rootId, activity);
        let archived = false;
        activity.runCompletion = prepared.start(chat.controller.signal, () => drainRouting(chat)).then(outcome => {
          archived = outcome.archived;
        }, () => {
          archived = false;
        }).finally(() => {
          activity.running = false;
          activity.sealed = false;
          activity.closing = false;
          chat.running--;
          if (chat.activities.get(rootId) === activity) {
            if (archived && !activity.inputs.length) {
              chat.activities.delete(rootId);
            } else {
              chat.activities.delete(rootId);
              chat.activities.set(rootId, activity);
            }
          }
          pump(chat);
        });
        return 'pending';
      });
    },
    abortAll() {
      for (const chat of chats.values()) chat.controller.abort();
      chats.clear();
    },
  };
}

export async function runAgentBotModel(
  open: (host: HostToolRun) => Promise<LocalAgentRuntime>,
  prompt: string,
  signal: AbortSignal,
  invoke?: HostToolRun['invoke'],
  observe?: {
    preview?: { update(text: string): void; clear(): void };
    onDecision?(steer: () => void): () => void;
    beforeSend(runtime: LocalAgentRuntime): Promise<void>;
    complete(runtime: LocalAgentRuntime, meta: { compacted: boolean; usage?: { input: number; cached: number }; modelMs: number; firstTextMs?: number; runtime?: string }): Promise<void>;
    waitForCompaction?: boolean;
  },
): Promise<string> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  stop.throwIfAborted();
  let runtime: AgentBotRoutingRuntime | undefined;
  let text = '';
  let ended = false;
  let releaseDecision: (() => void) | undefined;
  let rebatch = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let compacted = false;
  let usage: { input: number; cached: number } | undefined;
  const beganAt = performance.now();
  let firstTextMs: number | undefined;
  let settle!: (value: boolean) => void;
  const terminal = new Promise<boolean>(resolve => { settle = resolve; });
  const abort = () => settle(false);
  stop.addEventListener('abort', abort, { once: true });
  try {
    runtime = await open({
      signal: stop,
      emit: event => {
        if (!event || typeof event !== 'object' || stop.aborted) return;
        const { type, data } = event as { type?: string; data?: unknown };
        if (type === 'compacted') {
          compacted = true;
          return;
        }
        if (type === 'usage' && data && typeof data === 'object' && 'input' in data && 'cached' in data
          && typeof data.input === 'number' && typeof data.cached === 'number') usage = { input: data.input, cached: data.cached };
        if (ended) return;
        if (type === 'tool_started') {
          observe?.preview?.clear();
          text = '';
        }
        if (type === 'text' && typeof data === 'string') {
          if (data) firstTextMs ??= Math.round(performance.now() - beganAt);
          text += data;
          if (!rebatch) observe?.preview?.update(text);
        }
        if (type === 'turn_end') {
          ended = true;
          settle((data as { status?: string } | null)?.status === 'completed');
        }
      },
      invoke: invoke ?? (() => Promise.reject(new Error('The Agent Bot discriminator has no tools.'))),
    });
    stop.throwIfAborted();
    let sent = false;
    releaseDecision = observe?.onDecision?.(() => {
      if (ended || rebatch || stop.aborted || !runtime) return;
      rebatch = true;
      if (!sent) return runtime.prepareNextBatch?.();
      observe?.preview?.clear();
      grace = setTimeout(abort, BACKGROUND_USER_GRACE_MS);
      const text = JSON.stringify({ source: 'inbox', instruction: 'A new user message arrived. End this draft now with {}. Both inputs will follow together for one decision.' });
      void runtime.call('steer', { parts: [{ type: 'text', text }] }).catch(abort);
    });
    if (rebatch) throw new RebatchOwnerInputs();
    await observe?.beforeSend(runtime);
    stop.throwIfAborted();
    if (rebatch) throw new RebatchOwnerInputs();
    sent = true;
    void runtime.call('send', { parts: [{ type: 'text', text: prompt }] }).catch(() => settle(false));
    const success = await terminal;
    if (rebatch && !signal.aborted) throw new RebatchOwnerInputs();
    if (!success) throw new AgentBotRoutingUnavailable('Agent Bot model did not finish.');
    stop.throwIfAborted();
    if (observe) {
      const modelMs = Math.round(performance.now() - beganAt);
      const postTurnCompacted = observe.waitForCompaction === false ? false : await runtime.waitForCompaction?.(stop);
      stop.throwIfAborted();
      await observe.complete(runtime, { compacted: compacted || postTurnCompacted === true, usage, modelMs, firstTextMs,
        runtime: runtime.routingRuntime ?? (runtime.resumed ? 'resumed' : 'fresh') });
    }
    return text.trim();
  } finally {
    ended = true;
    releaseDecision?.();
    if (grace) clearTimeout(grace);
    stop.removeEventListener('abort', abort);
    await runtime?.close();
  }
}

export async function waitForAgentBotBarrier(isBlocked: () => boolean, signal: AbortSignal) {
  const timeout = Date.now() + 180_000;
  while (isBlocked()) {
    if (Date.now() >= timeout) throw new Error('Agent Bot system wait timed out.');
    await delay(250, undefined, { signal, ref: false });
  }
  signal.throwIfAborted();
}
