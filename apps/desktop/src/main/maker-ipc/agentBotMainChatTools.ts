import type { AgentBotInputTarget, AgentBotTargetIntent, AgentBotTextRef } from '../../shared/buddyParallelDm.js';
import type { ActivitySummary, AgentBotActionFailure, AgentBotRoutingMessage, Route, RouteTarget } from './agentBotDuplex.js';
import { publicReply } from './agentBotDirect.js';
import type { DirectTools } from './agentBotDirect.js';
import { losesInstructionBoundary } from './agentBotAssignment.js';
import { readGoalFollowUps, type GoalFollowUp } from './agentBotGoalFollowUpCore.js';
import {
  ACTION_TOOL_NAME_SET,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS,
  MAX_AGENT_BOT_ATTACHMENTS,
  MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS,
  MAX_AGENT_BOT_GOAL_TITLE_CHARS,
  MAX_AGENT_BOT_ID_CHARS,
  MAX_AGENT_BOT_INSTRUCTION_CHARS,
  TOOL_SPEC_MAP,
  parseEmbeddedActionsPayload,
  looksLikeRawJsonEnvelope,
  splitEmbeddedAgentBotActions,
  stripEmbeddedActionsPreview,
  type AgentBotToolSpec,
  type JsonSchemaObject,
  type SplitEmbeddedActionsResult,
} from './agent-bot-rules/index.js';

export {
  AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS,
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS,
  splitEmbeddedAgentBotActions,
  stripEmbeddedActionsPreview,
  type AgentBotToolSpec,
  type SplitEmbeddedActionsResult,
};

const ACTION_FAILURE_REASON_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['Unknown goal_id', 'bots.activity.actionFailure.reasons.goalNotFound'],
  ['Goal ID not found.', 'bots.activity.actionFailure.reasons.goalNotFound'],
  ['Goal is unavailable or currently closing out.', 'bots.activity.actionFailure.reasons.goalUnavailable'],
  ['Goal closeout is already in progress.', 'bots.activity.actionFailure.reasons.goalClosing'],
  ['Goal is paused.', 'bots.activity.actionFailure.reasons.goalPaused'],
  ['Goal ID is not in restorable archived goals.', 'bots.activity.actionFailure.reasons.goalNotRestorable'],
  ['Task ID', 'bots.activity.actionFailure.reasons.taskNotFound'],
  ['task_id is not an active task owned by goal_id.', 'bots.activity.actionFailure.reasons.taskNotFound'],
];

const ACTION_FAILURE_CODE_KEYS: Readonly<Record<string, string>> = {
  NOT_FOUND: 'bots.activity.actionFailure.codes.NOT_FOUND',
  CONFLICT: 'bots.activity.actionFailure.codes.CONFLICT',
  PAUSED_GOAL: 'bots.activity.actionFailure.codes.PAUSED_GOAL',
  INVALID_ARGS: 'bots.activity.actionFailure.codes.INVALID_ARGS',
  PERMISSION_DENIED: 'bots.activity.actionFailure.codes.PERMISSION_DENIED',
  TOOL_UNAVAILABLE: 'bots.activity.actionFailure.codes.TOOL_UNAVAILABLE',
};

function translateKeyOrFallback(t: (key: string) => string, key: string | undefined): string | undefined {
  if (!key) return undefined;
  const translated = t(key);
  return translated === key ? undefined : translated;
}

export function formatAgentBotActionFailureLine(
  failure: AgentBotActionFailure,
  t: (key: string) => string,
): string {
  const toolLabel = translateKeyOrFallback(t, `bots.activity.actionFailure.tools.${failure.tool}`) ?? failure.tool;
  const sanitized = failure.reason.replace(/[\[\]<>\r\n]/g, ' ').trim().slice(0, 240);
  const matchedReasonKey = ACTION_FAILURE_REASON_KEYS.find(([prefix]) => sanitized.startsWith(prefix))?.[1];
  const matchedReason = translateKeyOrFallback(t, matchedReasonKey);
  const codeReason = translateKeyOrFallback(t, ACTION_FAILURE_CODE_KEYS[failure.errorCode]);
  const reason = matchedReason
    ?? (codeReason && sanitized ? `${codeReason}：${sanitized}` : codeReason)
    ?? sanitized;
  return `- ${toolLabel} · ${reason}`;
}

function matchesJsonSchemaType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return isRecord(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return typeof value === expected;
}

export function validateJsonSchema(value: unknown, schema: JsonSchemaObject, label: string): string | undefined {
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some(expected => matchesJsonSchemaType(value, expected))) {
      return `${label} must be of type ${allowed.join('|')}.`;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return `${label} must be one of: ${schema.enum.map(item => JSON.stringify(item)).join(', ')}.`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return `${label} must be at least ${schema.minLength} characters.`;
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      return `${label} must be at most ${schema.maxLength} characters.`;
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `${label} must contain at least ${schema.minItems} item(s).`;
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return `${label} must contain at most ${schema.maxItems} item(s).`;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        const error = validateJsonSchema(value[i], schema.items, `${label}[${i}]`);
        if (error) return error;
      }
    }
  }
  if (isRecord(value)) {
    if (schema.required) {
      for (const field of schema.required) {
        if (!Object.hasOwn(value, field) || value[field] === undefined) {
          return `${label}.${field} is required.`;
        }
      }
    }
    if (schema.properties) {
      for (const [key, propValue] of Object.entries(value)) {
        if (propValue === undefined) continue;
        const propSchema = schema.properties[key];
        if (!propSchema) {
          if (schema.additionalProperties === false) {
            return `Unexpected property "${label}.${key}".`;
          }
          continue;
        }
        const error = validateJsonSchema(propValue, propSchema, `${label}.${key}`);
        if (error) return error;
      }
    }
  }
  return undefined;
}

function echoedGoalTitle(input: string, reply: string): string | undefined {
  const titles = new Set<string>();
  for (const match of input.matchAll(/「([^「」\r\n]+)」|“([^“”\r\n]+)”|"([^"\r\n]+)"/gu)) {
    const title = trimText(match[1] ?? match[2] ?? match[3], MAX_AGENT_BOT_GOAL_TITLE_CHARS);
    if (title && reply.includes(match[0])) titles.add(title);
  }
  return titles.size === 1 ? [...titles][0] : undefined;
}

export async function evaluateEmbeddedActionList(
  actions: readonly unknown[],
  replyText: string,
  buffer: ReturnType<typeof createAgentBotTurnProposalBuffer>,
  options?: { allowReply?: boolean; requireReply?: boolean; allowedTools?: ReadonlySet<string> },
): Promise<{
  replyText: string;
  failures: AgentBotActionFailure[];
  route: Route;
}> {
  const allowReply = options?.allowReply !== false;
  const requireReply = options?.requireReply ?? allowReply;
  const allowedTools = options?.allowedTools ?? ACTION_TOOL_NAME_SET;
  const failures: AgentBotActionFailure[] = [];
  const dispatchEntries = actions.filter((entry): entry is Record<string, unknown> =>
    isRecord(entry) && entry.tool === 'dispatch_task');
  const multiDispatch = dispatchEntries.length > 1;
  const inputTextTrimmed = buffer.inputText.trim();
  const isReceipt = buffer.isReceipt();
  const hasAttachments = buffer.hasAttachments();
  const allSharedNew = multiDispatch && !isReceipt && dispatchEntries.every(entry =>
    entry.shared_request === true
    && isRecord(entry.new_goal)
    && entry.goal_id === undefined
    && entry.instruction === undefined
    && entry.part === undefined);
  const hasAnyScopedDispatch = multiDispatch && !isReceipt && dispatchEntries.some(entry => {
    const chosen = trimText(entry.instruction, MAX_AGENT_BOT_INSTRUCTION_CHARS) ?? trimText(entry.part, MAX_AGENT_BOT_INSTRUCTION_CHARS);
    return Boolean(chosen && chosen !== inputTextTrimmed);
  });
  const visibleReply = allowReply ? extractCompiledReply(replyText) : undefined;
  if (requireReply && (!visibleReply || !publicReply(visibleReply)) && actions.some(entry =>
    isRecord(entry) && typeof entry.tool === 'string' && allowedTools.has(entry.tool))) {
    failures.push({
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: 'Write actions require a non-empty natural-language reply.',
    });
    const compiled = buffer.compile('');
    return {
      replyText,
      failures,
      route: { ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }), actionFailures: failures },
    };
  }

  for (const entry of actions) {
    if (!isRecord(entry) || typeof entry.tool !== 'string') {
      failures.push({
        tool: 'unknown',
        errorCode: 'INVALID_ARGS',
        reason: 'Each action must be an object with a tool field.',
      });
      continue;
    }
    let { tool, ...rawArgs } = entry;
    if (!allowedTools.has(tool) || !ACTION_TOOL_NAME_SET.has(tool)) {
      failures.push({
        tool,
        errorCode: 'TOOL_UNAVAILABLE',
        reason: `Action tool "${tool}" is not allowed in the embedded action block.`,
      });
      continue;
    }
    const goalId = trimText(rawArgs.goal_id, MAX_AGENT_BOT_ID_CHARS);
    const taskId = trimText(rawArgs.task_id, MAX_AGENT_BOT_ID_CHARS);
    if (tool === 'dispatch_task' && actions.length === 1 && !isReceipt && visibleReply
      && rawArgs.goal_id === undefined && rawArgs.task_id === undefined
      && isRecord(rawArgs.new_goal) && rawArgs.new_goal.title === undefined) {
      const title = echoedGoalTitle(inputTextTrimmed, visibleReply);
      if (title) rawArgs = { ...rawArgs, new_goal: { ...rawArgs.new_goal, title } };
    }
    const spec = TOOL_SPEC_MAP.get(tool);
    const schemaError = spec ? validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, tool) : undefined;
    if (schemaError) {
      failures.push({
        tool,
        ...(goalId && { goalId }),
        ...(taskId && { taskId }),
        errorCode: 'INVALID_ARGS',
        reason: schemaError,
      });
      continue;
    }
    if (tool === 'dispatch_task' && !isReceipt) {
      if (rawArgs.shared_request === true && !allSharedNew) {
        failures.push({
          tool,
          ...(goalId && { goalId }),
          ...(taskId && { taskId }),
          errorCode: 'INVALID_ARGS',
          reason: 'shared_request=true is only allowed when multiple dispatch_task actions all create new goals without instruction or part.',
        });
        continue;
      }
      if (multiDispatch) {
        if (hasAttachments && rawArgs.attachment_ids === undefined) {
          failures.push({
            tool,
            ...(goalId && { goalId }),
            ...(taskId && { taskId }),
            errorCode: 'INVALID_ARGS',
            reason: 'Split dispatch_task actions on a message with attachments must explicitly specify attachment_ids (use [] if none are needed).',
          });
          continue;
        }
        if (!allSharedNew) {
          const instructionText = trimText(rawArgs.instruction, MAX_AGENT_BOT_INSTRUCTION_CHARS);
          const partText = trimText(rawArgs.part, MAX_AGENT_BOT_INSTRUCTION_CHARS);
          const chosen = instructionText ?? partText;
          if (!chosen) {
            failures.push({
              tool,
              ...(goalId && { goalId }),
              ...(taskId && { taskId }),
              errorCode: 'INVALID_ARGS',
              reason: 'Multiple dispatch_task actions in one message require each action to supply its own instruction (or verbatim part), unless shared_request=true for new goals.',
            });
            continue;
          }
          if (isRecord(rawArgs.new_goal) && chosen === inputTextTrimmed) {
            failures.push({
              tool,
              ...(goalId && { goalId }),
              ...(taskId && { taskId }),
              errorCode: 'INVALID_ARGS',
              reason: 'New goals in a multi-target message must supply a task-specific instruction or set shared_request=true.',
            });
            continue;
          }
          if (!isRecord(rawArgs.new_goal) && hasAnyScopedDispatch && chosen === inputTextTrimmed) {
            failures.push({
              tool,
              ...(goalId && { goalId }),
              ...(taskId && { taskId }),
              errorCode: 'INVALID_ARGS',
              reason: 'Each task in a split multi-target message must supply its own instruction instead of the full original message.',
            });
            continue;
          }
        }
      }
    }
    const result = await buffer.invoke(tool, rawArgs, {
      schemaValidated: true,
      ...(allSharedNew && tool === 'dispatch_task' ? { sharedRequestValidated: true } : {}),
    });
    if (!result.ok) {
      failures.push({
        tool,
        ...(goalId && { goalId }),
        ...(taskId && { taskId }),
        errorCode: result.error_code,
        reason: result.reason,
      });
    }
  }
  const compiled = buffer.compile(allowReply ? replyText : '');
  const route: Route = {
    ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }),
    ...(failures.length > 0 && { actionFailures: failures }),
  };
  return { replyText, failures, route };
}

export async function evaluateEmbeddedAgentBotActions(
  text: string,
  buffer: ReturnType<typeof createAgentBotTurnProposalBuffer>,
  options?: { allowReply?: boolean; requireReply?: boolean; allowedTools?: ReadonlySet<string> },
): Promise<{
  hasActionsFence: boolean;
  replyText: string;
  failures: AgentBotActionFailure[];
  route?: Route;
}> {
  const parsed = parseEmbeddedActionsPayload(text);
  if (!parsed.hasActionsFence) {
    return { hasActionsFence: false, replyText: parsed.replyText, failures: [] };
  }
  const allowReply = options?.allowReply !== false;
  if (parsed.error || !parsed.actions) {
    const failures: AgentBotActionFailure[] = [{
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: parsed.error ?? 'The embedded action block could not be parsed.',
    }];
    const compiled = buffer.compile(allowReply ? parsed.replyText : '');
    return {
      hasActionsFence: true,
      replyText: parsed.replyText,
      failures,
      route: { ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }), actionFailures: failures },
    };
  }
  const evaluated = await evaluateEmbeddedActionList(parsed.actions, parsed.replyText, buffer, options);
  return { hasActionsFence: true, ...evaluated };
}

export type LookupChatMessages = (filter: { id: string } | { query: string }) =>
  Promise<{ message_id: string; text: string; goal_ids: string[]; role: string; created_at: number }[]>;

export interface MainChatToolContext {
  lookupMessages?: LookupChatMessages;
  inputId: string;
  inputText: string;
  lockedGoalId?: string;
  receipt?: boolean;
  observeOnly?: boolean;
  quotedMessageId?: string;
  activities: readonly ActivitySummary[];
  appendableGoalIds: ReadonlySet<string>;
  archivedGoals?: readonly { id: string; title: string }[];
  messages?: readonly AgentBotRoutingMessage[];
  watermarks?: ReadonlyMap<string, number>;
  attachmentIds?: ReadonlySet<string>;
  attachmentSources?: ReadonlyMap<string, string>;
  unavailableAttachmentIds?: ReadonlyMap<string, string>;
  hasCurrentAttachments?: boolean;
  participantModels?: readonly string[];
  sessionTools: DirectTools;
  followUpReceipt?: import('../../shared/buddyParallelDm.js').AgentBotReceiptSource;
}

type ToolResult =
  | { ok: true; staged?: true; duplicate?: true; proposal_id?: string; data?: Record<string, unknown> }
  | { ok: false; error_code: string; reason: string };

type StagedGoalUpdate = { title: string; description: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function extractCompiledReply(replyText: string): string | undefined {
  const trimmed = replyText.trim();
  if (!trimmed || looksLikeRawJsonEnvelope(trimmed)) return undefined;
  return trimmed;
}

function exactRefs(source: string, clauses: readonly string[] | undefined): AgentBotTextRef[] | undefined {
  if (!clauses?.length) return undefined;
  const refs: AgentBotTextRef[] = [];
  for (const clause of clauses) {
    const text = clause.trim();
    const start = source.indexOf(text);
    if (!text || start < 0 || start !== source.lastIndexOf(text)) return undefined;
    refs.push({ inputId: '', start, end: start + text.length });
  }
  return refs;
}

export function createAgentBotTurnProposalBuffer(context: MainChatToolContext) {
  const goalMap = new Map(context.activities.map(item => [item.id, item]));
  const archivedMap = new Map((context.archivedGoals ?? []).map(item => [item.id, item]));
  const messageMap = new Map((context.messages ?? []).map(item => [item.id, item]));
  const targets: RouteTarget[] = [];
  const statusGoalIds = new Set<string>();
  const stagedGoalUpdates = new Map<string, StagedGoalUpdate>();
  const stagedFollowUps: GoalFollowUp[] = [];
  const dedupKeys = new Set<string>();
  let restoreGoalId: string | undefined;
  let openTaskId: string | undefined;
  let proposalCount = 0;

  const reject = (error_code: string, reason: string): ToolResult => ({ ok: false, error_code, reason });
  const stage = (key: string, apply: () => void): ToolResult => {
    if (dedupKeys.has(key)) return { ok: true, staged: true, duplicate: true };
    dedupKeys.add(key);
    proposalCount++;
    const proposal_id = `proposal-${proposalCount}`;
    apply();
    return { ok: true, staged: true, proposal_id };
  };

  const invoke = async (
    name: string,
    rawArgs: Record<string, unknown>,
    invokeOptions?: { sharedRequestValidated?: boolean; schemaValidated?: boolean },
  ): Promise<ToolResult> => {
    if (!isRecord(rawArgs)) return reject('INVALID_ARGS', 'Arguments must be an object.');
    if (!invokeOptions?.schemaValidated) {
      const spec = TOOL_SPEC_MAP.get(name);
      if (spec) {
        const schemaError = validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, name);
        if (schemaError) return reject('INVALID_ARGS', schemaError);
      }
    }

    if (name === 'search_reference') {
      const query = trimText(rawArgs.query, 120)?.toLowerCase();
      if (!query || context.receipt || context.observeOnly) return reject('INVALID_ARGS', 'Search requires a user query.');
      const kind = rawArgs.kind;
      const matches = (text: string) => text.toLowerCase().includes(query);
      const goals = !kind || kind === 'goal' ? [
        ...context.activities.filter(item => matches(item.goal)).map(item => ({ goal_id: item.id, title: item.goal })),
        ...(context.archivedGoals ?? []).filter(item => matches(item.title)).map(item =>
          ({ goal_id: item.id, title: item.title, archived: true })),
      ].slice(0, 8) : [];
      const tasks = !kind || kind === 'task' ? context.sessionTools.tasks.filter(item =>
        matches(item.title) || matches(item.projectPath ?? '') || matches(item.phase)).slice(0, 8).map(item =>
        ({ task_id: item.sessionId, goal_id: item.activityId, title: item.title, phase: item.phase })) : [];
      const messages = (!kind || kind === 'message') && context.lookupMessages
        ? await context.lookupMessages({ query }) : [];
      return { ok: true, data: { goals, tasks, messages } };
    }

    if (name === 'read_reference') {
      const kind = rawArgs.kind;
      const id = trimText(rawArgs.id, 256);
      if (!id || (kind !== 'goal' && kind !== 'task' && kind !== 'message')) {
        return reject('INVALID_ARGS', 'Provide kind (goal|task|message) and id.');
      }
      if (kind === 'goal') {
        const goal = goalMap.get(id);
        if (goal) {
          return {
            ok: true,
            data: {
              goal_id: goal.id,
              kind: goal.kind,
              title: goal.goal,
              status: goal.status ?? 'open',
              conclusion: goal.conclusion,
              paused: goal.followUp?.state === 'paused',
              pending_questions: goal.pendingQuestions,
              tasks: context.sessionTools.tasks
                .filter(task => task.activityId === goal.id)
                .map(task => ({ task_id: task.sessionId, title: task.title, phase: task.phase, project_path: task.projectPath, archived: Boolean(task.archived) })),
            },
          };
        }
        const archived = archivedMap.get(id);
        if (archived) return { ok: true, data: { goal_id: archived.id, title: archived.title, status: 'archived' } };
        return reject('NOT_FOUND', 'Goal ID not found.');
      }
      if (kind === 'task') {
        const task = context.sessionTools.tasks.find(entry => entry.sessionId === id);
        if (!task) return reject('NOT_FOUND', 'Task ID not found.');
        return {
          ok: true,
          data: {
            task_id: task.sessionId,
            goal_id: task.activityId,
            title: task.title,
            phase: task.phase,
            project_path: task.projectPath,
            progress: task.progress,
            result: task.result,
            queued: task.queued,
            archived: Boolean(task.archived),
          },
        };
      }
      const message = messageMap.get(id);
      if (!message && context.lookupMessages && !context.receipt && !context.observeOnly) {
        const [older] = await context.lookupMessages({ id });
        if (older) return { ok: true, data: { ...older, quotable: false } };
      }
      if (!message) return reject('NOT_FOUND', 'Message ID not found.');
      return {
        ok: true,
        data: {
          message_id: message.id,
          role: message.role,
          text: message.text,
          goal_ids: message.rootIds,
          quotable: Boolean(message.quotable),
        },
      };
    }

    if (context.observeOnly) {
      return reject('PERMISSION_DENIED', 'Observe-only events cannot stage state changes.');
    }

    if (name === 'manage_goal') {
      if (context.receipt) return reject('PERMISSION_DENIED', 'Receipts cannot create or edit goals.');
      const action = rawArgs.action;
      const title = trimText(rawArgs.title, MAX_AGENT_BOT_GOAL_TITLE_CHARS);
      const description = trimText(rawArgs.description, MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS);
      if (!title || !description || (action !== 'create' && action !== 'update')) {
        return reject('INVALID_ARGS', 'Provide action (create|update), title and description.');
      }
      if (action === 'update') {
        const goalId = trimText(rawArgs.goal_id, 256);
        if (!goalId || !goalMap.has(goalId)) return reject('NOT_FOUND', 'Unknown goal_id for update.');
        if (context.lockedGoalId && goalId !== context.lockedGoalId) {
          return reject('PERMISSION_DENIED', 'Locked to a different goal.');
        }
        return stage(`goal:update:${goalId}:${title}:${description}`, () => {
          stagedGoalUpdates.set(goalId, { title, description });
        });
      }
      const kind = rawArgs.kind;
      if (kind !== 'question' && kind !== 'project') {
        return reject('INVALID_ARGS', 'Provide kind (question|project) when creating a goal.');
      }
      if (context.lockedGoalId) return reject('PERMISSION_DENIED', 'Cannot create a new goal on a locked turn.');
      return stage(`goal:create:${kind}:${title}`, () => {
        stagedGoalUpdates.set(`__new__:${title}`, { title, description });
      });
    }

    if (name === 'open_task') {
      if (context.receipt) return reject('PERMISSION_DENIED', 'Receipts cannot open tasks.');
      const taskId = trimText(rawArgs.task_id, 256);
      const task = taskId ? context.sessionTools.tasks.find(entry => entry.sessionId === taskId) : undefined;
      if (!task || (context.lockedGoalId && task.activityId !== context.lockedGoalId)) {
        return reject('NOT_FOUND', 'Task ID is unavailable in this scope.');
      }
      if (restoreGoalId) return reject('CONFLICT', 'Cannot open a task while restoring a goal.');
      return stage(`open:${task.sessionId}`, () => {
        openTaskId = task.sessionId;
      });
    }

    if (name === 'control_goal') {
      if (context.receipt) return reject('PERMISSION_DENIED', 'Receipts cannot issue lifecycle controls.');
      const action = rawArgs.action;
      const goalId = trimText(rawArgs.goal_id, 256);
      if (!goalId) return reject('INVALID_ARGS', 'Provide goal_id.');
      if (context.lockedGoalId && goalId !== context.lockedGoalId) {
        return reject('PERMISSION_DENIED', 'Locked to a different goal.');
      }
      if (action === 'status') {
        if (!goalMap.has(goalId)) return reject('NOT_FOUND', 'Goal ID not found.');
        return stage(`status:${goalId}`, () => {
          statusGoalIds.add(goalId);
        });
      }
      if (action === 'restore') {
        if (!archivedMap.has(goalId)) return reject('NOT_FOUND', 'Goal ID is not in restorable archived goals.');
        if (targets.length || openTaskId) return reject('CONFLICT', 'Restore must be the sole action in this turn.');
        return stage(`restore:${goalId}`, () => {
          restoreGoalId = goalId;
        });
      }
      if (action !== 'closeout_only' && action !== 'closeout' && action !== 'archive_only' && action !== 'cancel') {
        return reject('INVALID_ARGS', 'Unsupported control action.');
      }
      const goal = goalMap.get(goalId);
      if (!goal) {
        return reject('NOT_FOUND', `Unknown goal_id: ${goalId}. Verify the exact goal_id from the current list or read_reference.`);
      }
      if (!context.appendableGoalIds.has(goalId)) {
        return reject('CONFLICT', 'Goal is unavailable or currently closing out.');
      }
      if (goal.closeoutInProgress) {
        return reject('CONFLICT', 'Goal closeout is already in progress.');
      }
      if (rawArgs.mode !== 'now') {
        return reject('INVALID_ARGS', 'Explicitly specify mode: "now" after the available evidence supports this lifecycle action.');
      }
      const mode = rawArgs.mode;
      const retain = rawArgs.retain === true;
      const confirmationId = trimText(rawArgs.confirmation_id, 256);
      if (retain && !confirmationId) {
        return reject('INVALID_ARGS', 'retain=true requires a matching confirmation_id.');
      }
      const intent: AgentBotTargetIntent = action;
      const part = trimText(rawArgs.part, 4000);
      if (part && !context.inputText.includes(part)) {
        return reject('INVALID_ARGS', 'part must appear verbatim in the current user message.');
      }
      const target: RouteTarget = {
        activityId: goalId,
        intent,
        mode,
        ...(rawArgs.group_scope === 'all' || rawArgs.group_scope === 'each' ? { groupScope: rawArgs.group_scope } : {}),
        ...(confirmationId && { confirmationId }),
        ...(retain && { retain: true }),
        ...(part && { part }),
      };
      return stage(`control:${goalId}:${action}:${mode}:${part ?? ''}`, () => {
        targets.push(target);
      });
    }

    if (name === 'dispatch_task') {
      const goalId = trimText(rawArgs.goal_id, 256);
      const newGoal = isRecord(rawArgs.new_goal) ? rawArgs.new_goal : undefined;
      if (Boolean(goalId) === Boolean(newGoal)) {
        return reject('INVALID_ARGS', 'Provide either goal_id or new_goal, not both.');
      }
      if (context.receipt) {
        if (!goalId || newGoal || rawArgs.after_delivery !== undefined || rawArgs.task_id !== undefined
          || rawArgs.project_path !== undefined || !context.appendableGoalIds.has(goalId)) {
          return reject('PERMISSION_DENIED', 'Receipts can only relay read-only context to a different eligible goal.');
        }
        const ctxGoalIds = Array.isArray(rawArgs.context_goal_ids) ? rawArgs.context_goal_ids.filter((v): v is string => typeof v === 'string') : [];
        const ctxMsgIds = Array.isArray(rawArgs.context_message_ids) ? rawArgs.context_message_ids.filter((v): v is string => typeof v === 'string') : [];
        const watermark = context.watermarks?.get(goalId);
        const filteredMsgIds = watermark !== undefined
          ? ctxMsgIds.filter(id => (messageMap.get(id)?.position ?? Infinity) > watermark)
          : ctxMsgIds;
        return stage(`relay:${goalId}:${ctxGoalIds.join(',')}:${filteredMsgIds.join(',')}`, () => {
          targets.push({ activityId: goalId, context: { activities: ctxGoalIds, inputs: [], ...(filteredMsgIds.length && { messages: filteredMsgIds }) } });
        });
      }
      if (restoreGoalId) return reject('CONFLICT', 'Cannot dispatch while restoring a goal.');
      if (goalId && context.lockedGoalId && goalId !== context.lockedGoalId) {
        return reject('PERMISSION_DENIED', 'Locked to a different goal.');
      }
      if (newGoal && context.lockedGoalId) {
        return reject('PERMISSION_DENIED', 'Cannot create a new goal on a locked turn.');
      }
      const currentConstraints = rawArgs.constraints;
      if (!goalId && newGoal && Array.isArray(currentConstraints) && currentConstraints.length > 0
        && currentConstraints.every((item): item is string => typeof item === 'string')
        && !exactRefs(context.inputText, currentConstraints)) {
        const clauses = currentConstraints.map(item => item.trim()).filter(Boolean);
        const base = typeof rawArgs.instruction === 'string' ? rawArgs.instruction.trim()
          : typeof rawArgs.part === 'string' ? rawArgs.part.trim() : '';
        const merged = [base, ...clauses].filter(Boolean).join('\n\n');
        if (!merged || merged.length > 8000) {
          return reject('INVALID_ARGS', 'instruction merged with constraints must be a non-empty string up to 8000 characters.');
        }
        const { constraints: _constraints, ...rest } = rawArgs;
        rawArgs = { ...rest, instruction: merged };
      }
      const instruction = trimText(rawArgs.instruction, 8000);
      if (rawArgs.instruction !== undefined && !instruction) {
        return reject('INVALID_ARGS', 'instruction must be a non-empty string.');
      }
      const part = trimText(rawArgs.part, 8000);
      if (rawArgs.part !== undefined && !part) {
        return reject('INVALID_ARGS', 'part must be a non-empty verbatim slice of the current user message.');
      }
      if (part && (!context.inputText.includes(part) || losesInstructionBoundary(context.inputText, part))) {
        return reject('INVALID_ARGS', 'part must appear verbatim in the current user message without breaking its instruction boundary.');
      }
      if (rawArgs.shared_request === true && !invokeOptions?.sharedRequestValidated) {
        return reject('INVALID_ARGS', 'shared_request=true is only allowed when multiple dispatch_task actions all create new goals without instruction or part.');
      }
      const sharedRequest = rawArgs.shared_request === true && invokeOptions?.sharedRequestValidated ? true : undefined;
      const constraintsRaw = rawArgs.constraints as string[] | undefined;
      const constraintRefs = exactRefs(context.inputText, constraintsRaw)?.map(ref => ({ ...ref, inputId: context.inputId }));
      if (constraintsRaw?.length && !constraintRefs) {
        return reject('INVALID_ARGS', 'Each constraint must be a unique verbatim slice of the current user message.');
      }
      const rawAttachmentIds = rawArgs.attachment_ids as string[] | undefined;
      const attachmentIds = rawAttachmentIds !== undefined ? [...new Set(rawAttachmentIds)] : undefined;
      if (attachmentIds) {
        if (attachmentIds.length > MAX_AGENT_BOT_ATTACHMENTS) {
          return reject('INVALID_ARGS', `Too many attachment_ids (max ${MAX_AGENT_BOT_ATTACHMENTS}, got ${attachmentIds.length}).`);
        }
        const invalidIds = attachmentIds.filter(id => !context.attachmentIds?.has(id));
        if (invalidIds.length > 0) {
          const details = invalidIds.map(id => {
            const reason = context.unavailableAttachmentIds?.get(id);
            return reason ? `${id} (${reason})` : id;
          }).join(', ');
          return reject('INVALID_ARGS', `Attachment ID is not available for this dispatch: ${details}.`);
        }
      }
      const attachmentSourceEntries = attachmentIds?.flatMap(id => {
        if (!id.startsWith('input:')) return [];
        const sourceId = context.attachmentSources?.get(id);
        return sourceId && sourceId !== context.inputId ? [[id, sourceId] as const] : [];
      }) ?? [];
      const attachmentSources = attachmentSourceEntries.length > 0
        ? Object.fromEntries(attachmentSourceEntries)
        : undefined;
      const requestedModel = trimText(rawArgs.requested_model, 160);
      if (requestedModel && context.participantModels && !context.participantModels.includes(requestedModel)) {
        return reject('INVALID_ARGS', 'Requested model is not in the available participantModels list.');
      }
      if (rawArgs.after_delivery !== undefined && rawArgs.after_delivery !== 'deliver'
        && rawArgs.after_delivery !== 'closeout' && rawArgs.after_delivery !== 'closeout_and_archive' && rawArgs.after_delivery !== 'keep_open') {
        return reject('INVALID_ARGS', 'after_delivery must be "deliver", "closeout", "closeout_and_archive" or "keep_open".');
      }
      const afterDelivery = rawArgs.after_delivery === 'deliver' || rawArgs.after_delivery === 'closeout' || rawArgs.after_delivery === 'closeout_and_archive'
        ? rawArgs.after_delivery : undefined;
      const ctxGoalIds = (rawArgs.context_goal_ids as string[] | undefined) ?? [];
      const ctxMsgIds = (rawArgs.context_message_ids as string[] | undefined) ?? [];
      if (ctxMsgIds.some(id => !messageMap.has(id))) {
        return reject('NOT_FOUND', 'One or more context_message_ids are unavailable.');
      }
      if (ctxGoalIds.some(id => !goalMap.has(id) && !archivedMap.has(id))) {
        return reject('NOT_FOUND', 'One or more context_goal_ids are unavailable.');
      }
      const collaborationMode: 'independent' | 'round_robin' | 'compete_and_review' | undefined =
        rawArgs.collaboration_mode === 'independent'
        || rawArgs.collaboration_mode === 'round_robin'
        || rawArgs.collaboration_mode === 'compete_and_review'
          ? rawArgs.collaboration_mode : undefined;
      const collaborationRole: 'participant' | 'moderator' | 'reviewer' | undefined =
        rawArgs.collaboration_role === 'participant'
        || rawArgs.collaboration_role === 'moderator'
        || rawArgs.collaboration_role === 'reviewer'
          ? rawArgs.collaboration_role : undefined;
      const speakerLabel = trimText(rawArgs.speaker_label, 64);
      const identity: {
        collaborationMode?: 'independent' | 'round_robin' | 'compete_and_review';
        collaborationRole?: 'participant' | 'moderator' | 'reviewer';
        speakerLabel?: string;
        requestedModel?: string;
        allowModelFallback?: true;
      } = {
        ...(collaborationMode && { collaborationMode }),
        ...(collaborationRole && { collaborationRole }),
        ...(speakerLabel && { speakerLabel }),
        ...(requestedModel && { requestedModel }),
        ...(rawArgs.allow_model_fallback === true && { allowModelFallback: true }),
      };

      let directSession: AgentBotInputTarget['directSession'];
      let goalUpdate: AgentBotInputTarget['goalUpdate'];
      let resumeFrom: AgentBotInputTarget['resumeFrom'];

      if (newGoal) {
        const kind = newGoal.kind;
        const title = trimText(newGoal.title, 100);
        if ((kind !== 'question' && kind !== 'project') || !title) {
          return reject('INVALID_ARGS', 'new_goal requires kind (question|project) and title.');
        }
        const projectPath = rawArgs.project_path;
        if (projectPath === undefined || (projectPath !== null && (typeof projectPath !== 'string' || !context.sessionTools.projects.includes(projectPath)))) {
          return reject('INVALID_ARGS', 'New work requires project_path=null or an exact listed registered project path.');
        }
        directSession = { projectPath };
        const staged = stagedGoalUpdates.get(`__new__:${title}`);
        const desc = trimText(newGoal.description, 800) ?? staged?.description ?? title;
        goalUpdate = { title: staged?.title ?? title, description: desc };
        const target: RouteTarget = {
          new: { kind, goal: title },
          directSession,
          goalUpdate,
          ...(instruction && { instruction }),
          ...(part && { part }),
          ...(sharedRequest && { sharedRequest: true }),
          ...(attachmentIds !== undefined && { attachmentIds }),
          ...(attachmentSources && { attachmentSources }),
          ...(rawArgs.use_quote === true && context.quotedMessageId && { useQuote: true }),
          ...(rawArgs.after_delivery === 'keep_open' ? { keepOpen: true as const } : afterDelivery && { afterDelivery }),
          ...((ctxGoalIds.length || ctxMsgIds.length || constraintRefs?.length) && {
            context: {
              activities: ctxGoalIds,
              inputs: [],
              ...(ctxMsgIds.length && { messages: ctxMsgIds }),
              ...(constraintRefs?.length && { constraints: constraintRefs }),
            },
          }),
          ...identity,
        };
        return stage(`dispatch:new:${kind}:${title}:${instruction ?? part ?? ''}:${projectPath ?? 'standalone'}`, () => {
          targets.push(target);
        });
      }

      const goal = goalMap.get(goalId!);
      if (!goal) {
        return reject('NOT_FOUND', `Unknown goal_id: ${goalId}. Verify the exact goal_id from the current list or read_reference.`);
      }
      if (!context.appendableGoalIds.has(goalId!)) {
        return reject('CONFLICT', 'Goal is unavailable or currently closing out.');
      }
      if (goal.followUp?.state === 'paused') {
        if (rawArgs.resume !== true) {
          return reject('PAUSED_GOAL', 'Goal is paused. Set resume=true only for an explicit user resumption request.');
        }
        resumeFrom = { anchor: goal.followUp.anchor, revision: goal.followUp.revision };
      }
      const taskId = trimText(rawArgs.task_id, 256);
      const delivery = rawArgs.delivery === 'steer' ? 'steer' : undefined;
      if (taskId) {
        const task = context.sessionTools.tasks.find(entry => !entry.archived && entry.activityId === goal.id && entry.sessionId === taskId);
        if (!task) return reject('NOT_FOUND', 'task_id is not an active task owned by goal_id.');
        directSession = { sessionId: task.sessionId, ...(delivery && { delivery }) };
      } else if (rawArgs.project_path !== undefined) {
        const projectPath = rawArgs.project_path;
        if (projectPath !== null && (typeof projectPath !== 'string' || !context.sessionTools.projects.includes(projectPath))) {
          return reject('INVALID_ARGS', 'project_path must be null or an exact listed registered project path.');
        }
        directSession = { projectPath };
      } else {
        const matches = context.sessionTools.tasks.filter(entry => entry.activityId === goal.id && !entry.archived);
        if (matches.length === 1) {
          directSession = { sessionId: matches[0]!.sessionId, ...(delivery && { delivery }) };
        } else if (goal.dispatchPending && !afterDelivery) {
          directSession = { current: true };
        } else {
          return reject('INVALID_ARGS', 'Specify task_id or an explicit project_path for this goal.');
        }
      }
      goalUpdate = stagedGoalUpdates.get(goal.id);
      const watermark = context.watermarks?.get(goal.id);
      const filteredCtxMsgIds = watermark !== undefined
        ? ctxMsgIds.filter(id => (messageMap.get(id)?.position ?? Infinity) > watermark)
        : ctxMsgIds;
      const target: RouteTarget = {
        activityId: goal.id,
        directSession,
        ...(resumeFrom && { resumeFrom }),
        ...(goalUpdate && { goalUpdate }),
        ...(instruction && { instruction }),
        ...(part && { part }),
        ...(attachmentIds !== undefined && { attachmentIds }),
        ...(attachmentSources && { attachmentSources }),
        ...(rawArgs.use_quote === true && context.quotedMessageId && { useQuote: true }),
        ...(rawArgs.after_delivery === 'keep_open' ? { keepOpen: true as const } : afterDelivery && { afterDelivery }),
        ...((ctxGoalIds.length || filteredCtxMsgIds.length || constraintRefs?.length) && {
          context: {
            activities: ctxGoalIds,
            inputs: [],
            ...(filteredCtxMsgIds.length && { messages: filteredCtxMsgIds }),
            ...(constraintRefs?.length && { constraints: constraintRefs }),
          },
        }),
        ...identity,
      };
      return stage(`dispatch:goal:${goal.id}:${taskId ?? ''}:${instruction ?? part ?? ''}:${afterDelivery ?? ''}`, () => {
        targets.push(target);
      });
    }

    if (name === 'submit_follow_ups') {
      if (context.lockedGoalId || restoreGoalId) {
        return reject('PERMISSION_DENIED', 'Follow-ups cannot run on locked or restore turns.');
      }
      const rows = Array.isArray(rawArgs.follow_ups) ? rawArgs.follow_ups : undefined;
      if (!rows?.length) return reject('INVALID_ARGS', 'Provide a non-empty follow_ups array.');
      const mapped = rows.map(row => isRecord(row) ? {
        goalId: row.goal_id,
        action: row.action,
        sessionId: row.task_id,
        newSession: row.new_session,
        summary: row.summary,
      } : row);
      const accepted = readGoalFollowUps(mapped, goalMap, context.sessionTools, context.followUpReceipt);
      if (!accepted.length) {
        return reject('CONFLICT', 'No follow-up entries passed goal state, pause or task ownership checks.');
      }
      if (accepted.some(change => change.action === 'paused' && targets.some(target =>
        'activityId' in target && !target.intent && target.activityId === change.rootId))) {
        return reject('CONFLICT', 'Cannot both pause and dispatch the same goal.');
      }
      return stage(`follow_ups:${accepted.map(item => `${item.rootId}:${item.action}:${item.sessionId ?? ''}`).join('|')}`, () => {
        for (const item of accepted) {
          if (!stagedFollowUps.some(existing => existing.rootId === item.rootId)) stagedFollowUps.push(item);
        }
      });
    }

    return reject('TOOL_UNAVAILABLE', `Unknown Agent Bot main-chat tool: ${name}`);
  };

  return {
    invoke,
    inputText: context.inputText,
    isReceipt: () => Boolean(context.receipt),
    hasAttachments: () => context.hasCurrentAttachments ?? Boolean(context.attachmentIds?.size),
    hasProposals: () => proposalCount > 0,
    compile(replyText: string): Route {
      const reply = extractCompiledReply(replyText);
      for (const target of targets) {
        if ('activityId' in target && !target.goalUpdate && stagedGoalUpdates.has(target.activityId)) {
          target.goalUpdate = stagedGoalUpdates.get(target.activityId);
        }
      }
      return {
        targets: [...targets],
        moveInputIds: [],
        ...(reply && !context.receipt && { reply }),
        ...(statusGoalIds.size > 0 && { statusActivityIds: [...statusGoalIds] }),
        ...(restoreGoalId && { restoreActivityId: restoreGoalId }),
        ...(openTaskId && { openSessionId: openTaskId }),
        ...(stagedFollowUps.length > 0 && { followUps: [...stagedFollowUps] }),
      };
    },
  };
}
