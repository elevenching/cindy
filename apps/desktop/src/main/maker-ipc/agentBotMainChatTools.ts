import type { AgentBotInputTarget, AgentBotTargetIntent, AgentBotTextRef } from '../../shared/buddyParallelDm.js';
import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES,
  type AgentBotMainChatToolName,
} from '../../shared/agentBotMainChatTools.js';
import type { LocalAgentOpen } from '../local-agent/server.js';
import type { ActivitySummary, AgentBotActionFailure, AgentBotRoutingMessage, Route, RouteTarget } from './agentBotDuplex.js';
import { publicReply } from './agentBotDirect.js';
import type { DirectTools } from './agentBotDirect.js';
import { agentBotDecisionObject, isJsonObjectOutput, isUnconditionalCloseoutBlocked } from './agentBotDecision.js';
import { losesInstructionBoundary } from './agentBotAssignment.js';
import { readGoalFollowUps, type GoalFollowUp } from './agentBotGoalFollowUpCore.js';

export type AgentBotToolSpec = LocalAgentOpen['tools'][number];

export const AGENT_BOT_MAIN_CHAT_TOOL_SPECS: readonly AgentBotToolSpec[] = [
  {
    name: 'manage_goal' satisfies AgentBotMainChatToolName,
    description: 'Stage creating or updating a goal definition (title, description, kind). Host enforces ownership and commits only after the turn completes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'title', 'description'],
      properties: {
        action: { type: 'string', enum: ['create', 'update'] },
        goal_id: { type: 'string', description: 'Existing goal ID when action is update.' },
        kind: { type: 'string', enum: ['question', 'project'], description: 'Required for create.' },
        title: { type: 'string', maxLength: 100 },
        description: { type: 'string', maxLength: 800 },
      },
    },
  },
  {
    name: 'dispatch_task' satisfies AgentBotMainChatToolName,
    description: 'Stage starting a new execution task or continuing an existing task under a goal. Host checks project allowlist, task ownership, and paused-goal resume requirement, and commits atomically on turn completion; execution sessions query in the project workspace and switch to a managed worktree before persistent writes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal_id: { type: 'string', description: 'Existing goal ID to continue or attach to.' },
        new_goal: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'title'],
          properties: {
            kind: { type: 'string', enum: ['question', 'project'] },
            title: { type: 'string', maxLength: 100 },
            description: { type: 'string', maxLength: 800 },
          },
        },
        task_id: { type: 'string', description: 'Existing non-archived task session ID belonging to goal_id; omit when opening a new independent execution session under goal_id with project_path.' },
        project_path: { type: ['string', 'null'], description: 'Registered project path for new execution (under new_goal or as a new independent session under goal_id when task_id is omitted), or null for standalone.' },
        delivery: { type: 'string', enum: ['queue', 'steer'] },
        resume: { type: 'boolean', description: 'Set true only on explicit user resumption of a paused goal.' },
        after_delivery: {
          type: 'string',
          enum: ['closeout', 'closeout_and_archive'],
          description: 'Set only for an unambiguous, unconditional owner instruction to close out after delivery. Omit for questions, negations, or conditional phrasing.',
        },
        instruction: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
          description: 'Faithful task-specific instruction decomposed from the user intent. Required for each dispatch_task when splitting a single user message into multiple targets (unless shared_request=true for new goals). Include only what belongs to this target; do not infer, expand scope, add requirements, or mix sibling instructions.',
        },
        part: { type: 'string', minLength: 1, maxLength: 8000, description: 'Legacy verbatim slice of the current user message when splitting multiple independent tasks; prefer instruction for intent-based decomposition.' },
        constraints: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 800 }, description: 'Exact unique verbatim shared constraints from the current user message, passed separately as a string array (never a plain string or paraphrased summary).' },
        context_goal_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 } },
        context_message_ids: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 256 },
          description: 'Public referencable assistant message IDs from referencableAssistantMessages only (never user, private, or unrelated goal messages).',
        },
        context_excerpts: {
          type: 'array',
          maxItems: 8,
          description: 'Required per-target exact verbatim excerpts when referencing a multi-goal assistant message (requiresExcerpt:true) or when multiple dispatch_task actions reference the same assistant message.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['message_id', 'excerpt'],
            properties: {
              message_id: { type: 'string', minLength: 1, maxLength: 256 },
              excerpt: { type: 'string', minLength: 1, maxLength: 2000 },
            },
          },
        },
        attachment_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 } },
        use_quote: { type: 'boolean' },
        shared_request: { type: 'boolean', description: 'Set true only when multiple new_goal dispatch_task actions intentionally share the full user request without instruction or part.' },
        collaboration_mode: { type: 'string', enum: ['independent', 'round_robin', 'compete_and_review'] },
        collaboration_role: { type: 'string', enum: ['participant', 'moderator', 'reviewer'] },
        speaker_label: { type: 'string' },
        requested_model: { type: 'string' },
        allow_model_fallback: { type: 'boolean' },
      },
    },
  },
  {
    name: 'read_reference' satisfies AgentBotMainChatToolName,
    description: 'Read-only lookup of a goal summary, task status, message text or quoted reference by exact ID.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'id'],
      properties: {
        kind: { type: 'string', enum: ['goal', 'task', 'message'] },
        id: { type: 'string' },
      },
    },
  },
  {
    name: 'control_goal' satisfies AgentBotMainChatToolName,
    description: 'Stage an explicit goal lifecycle control (closeout_only, closeout, archive_only, cancel, restore or status lookup). Requires explicit user authorization and commits only after the turn completes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'goal_id'],
      properties: {
        action: { type: 'string', enum: ['closeout_only', 'closeout', 'archive_only', 'cancel', 'restore', 'status'] },
        goal_id: { type: 'string' },
        mode: {
          type: 'string',
          enum: ['now'],
          description: 'Required for lifecycle controls. Emit it only after the available evidence supports the requested closeout, archive or cancellation.',
        },
        group_scope: { type: 'string', enum: ['all', 'each'] },
        confirmation_id: { type: 'string' },
        retain: { type: 'boolean' },
        part: { type: 'string' },
      },
    },
  },
  {
    name: 'open_task' satisfies AgentBotMainChatToolName,
    description: 'Stage opening an existing task session in the UI.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
    },
  },
  {
    name: 'submit_follow_ups' satisfies AgentBotMainChatToolName,
    description: 'Stage post-delivery goal follow-up statuses (met, waiting, paused, continue) for covered goals. Enforces paused-goal protection and task ownership.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['follow_ups'],
      properties: {
        follow_ups: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['goal_id', 'action', 'summary'],
            properties: {
              goal_id: { type: 'string' },
              action: { type: 'string', enum: ['met', 'waiting', 'paused', 'continue'] },
              task_id: { type: 'string' },
              new_session: { type: 'boolean' },
              summary: { type: 'string', maxLength: 600 },
            },
          },
        },
      },
    },
  },
];

export const AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS: readonly AgentBotToolSpec[] = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.filter(
  spec => spec.name === 'read_reference',
);

const ACTION_TOOL_NAME_SET = new Set<string>(AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES);
const TOOL_SPEC_MAP = new Map<string, AgentBotToolSpec>(
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS.map(spec => [spec.name, spec]),
);
const ACTIONS_FENCE_START_RE = /(?:^|\r?\n)`{3}cindy-actions[ \t]*\r?\n/i;
const MAX_EMBEDDED_ACTIONS = 24;

type JsonSchemaObject = {
  type?: string | readonly string[];
  enum?: readonly unknown[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: JsonSchemaObject;
  required?: readonly string[];
  properties?: Readonly<Record<string, JsonSchemaObject>>;
  additionalProperties?: boolean;
};

function matchesJsonSchemaType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return isRecord(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return typeof value === expected;
}

function validateJsonSchema(value: unknown, schema: JsonSchemaObject, label: string): string | undefined {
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

export interface SplitEmbeddedActionsResult {
  replyText: string;
  actionsJson?: string;
  hasActionsFence: boolean;
  malformedFence?: boolean;
}

export function splitEmbeddedAgentBotActions(text: string): SplitEmbeddedActionsResult {
  const source = text.replace(/^\uFEFF/u, '');
  const match = ACTIONS_FENCE_START_RE.exec(source);
  if (!match) {
    return { replyText: source.trim(), hasActionsFence: false };
  }
  const replyText = source.slice(0, match.index).trim();
  const afterOpen = source.slice(match.index + match[0].length);
  const closeMatch = /(?:^|\r?\n)`{3}[ \t]*(?:\r?\n|$)/.exec(afterOpen);
  if (!closeMatch) {
    return { replyText, hasActionsFence: true, malformedFence: true };
  }
  const trailing = afterOpen.slice(closeMatch.index + closeMatch[0].length).trim();
  if (trailing) {
    return { replyText, hasActionsFence: true, malformedFence: true };
  }
  return {
    replyText,
    actionsJson: afterOpen.slice(0, closeMatch.index).trim(),
    hasActionsFence: true,
  };
}

export function stripEmbeddedActionsPreview(text: string): string {
  const source = text.replace(/^\uFEFF/u, '');
  const match = ACTIONS_FENCE_START_RE.exec(source);
  if (match) return source.slice(0, match.index).trim();
  const trailingPartial = /(?:^|\r?\n)(`{1,3}(?:c(?:i(?:n(?:d(?:y(?:-(?:a(?:c(?:t(?:i(?:o(?:n(?:s)?)?)?)?)?)?)?)?)?)?)?)?)?[ \t]*)$/i.exec(source);
  if (trailingPartial) return source.slice(0, trailingPartial.index).trim();
  return source.trim();
}

export async function evaluateEmbeddedAgentBotActions(
  text: string,
  buffer: ReturnType<typeof createAgentBotTurnProposalBuffer>,
  options?: { allowReply?: boolean },
): Promise<{
  hasActionsFence: boolean;
  replyText: string;
  failures: AgentBotActionFailure[];
  route?: Route;
}> {
  const split = splitEmbeddedAgentBotActions(text);
  if (!split.hasActionsFence) {
    return { hasActionsFence: false, replyText: split.replyText, failures: [] };
  }
  const allowReply = options?.allowReply !== false;
  const failures: AgentBotActionFailure[] = [];
  if (split.malformedFence || !split.actionsJson) {
    failures.push({
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: 'The embedded action block could not be parsed.',
    });
    const compiled = buffer.compile(allowReply ? split.replyText : '');
    return {
      hasActionsFence: true,
      replyText: split.replyText,
      failures,
      route: { ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }), actionFailures: failures },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(split.actionsJson);
  } catch {
    failures.push({
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: 'The embedded action block is not valid JSON.',
    });
    const compiled = buffer.compile(allowReply ? split.replyText : '');
    return {
      hasActionsFence: true,
      replyText: split.replyText,
      failures,
      route: { ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }), actionFailures: failures },
    };
  }
  const actions = isRecord(parsed) && Array.isArray(parsed.actions) ? parsed.actions : undefined;
  if (!actions || actions.length > MAX_EMBEDDED_ACTIONS) {
    failures.push({
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: actions ? `Too many actions (max ${MAX_EMBEDDED_ACTIONS}).` : 'Expected an object with an actions array.',
    });
    const compiled = buffer.compile(allowReply ? split.replyText : '');
    return {
      hasActionsFence: true,
      replyText: split.replyText,
      failures,
      route: { ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }), actionFailures: failures },
    };
  }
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
    const chosen = trimText(entry.instruction, 8000) ?? trimText(entry.part, 8000);
    return Boolean(chosen && chosen !== inputTextTrimmed);
  });
  const sharedContextRefs = new Map<string, { entry: Record<string, unknown>; excerpt?: string }[]>();
  if (multiDispatch && !isReceipt) {
    for (const entry of dispatchEntries) {
      if (!Array.isArray(entry.context_message_ids)) continue;
      const excerptRows = Array.isArray(entry.context_excerpts) ? entry.context_excerpts : [];
      const excerptMap = new Map<string, string>();
      for (const row of excerptRows) {
        if (isRecord(row) && typeof row.message_id === 'string' && typeof row.excerpt === 'string') {
          excerptMap.set(row.message_id, row.excerpt.trim());
        }
      }
      for (const rawId of entry.context_message_ids) {
        if (typeof rawId !== 'string') continue;
        const list = sharedContextRefs.get(rawId) ?? [];
        list.push({ entry, excerpt: excerptMap.get(rawId) });
        sharedContextRefs.set(rawId, list);
      }
    }
  }
  const visibleReply = allowReply ? extractCompiledReply(split.replyText) : undefined;
  if (allowReply && (!visibleReply || !publicReply(visibleReply)) && actions.some(entry =>
    isRecord(entry) && typeof entry.tool === 'string' && ACTION_TOOL_NAME_SET.has(entry.tool))) {
    failures.push({
      tool: 'actions',
      errorCode: 'INVALID_ARGS',
      reason: 'Write actions require a non-empty natural-language reply.',
    });
    const compiled = buffer.compile('');
    return {
      hasActionsFence: true,
      replyText: split.replyText,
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
    const { tool, ...rawArgs } = entry;
    if (!ACTION_TOOL_NAME_SET.has(tool)) {
      failures.push({
        tool,
        errorCode: 'TOOL_UNAVAILABLE',
        reason: `Action tool "${tool}" is not allowed in the embedded action block.`,
      });
      continue;
    }
    const goalId = trimText(rawArgs.goal_id, 256);
    const taskId = trimText(rawArgs.task_id, 256);
    if (tool === 'dispatch_task' && !isReceipt) {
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
          const instructionText = trimText(rawArgs.instruction, 8000);
          const partText = trimText(rawArgs.part, 8000);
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
        if (Array.isArray(rawArgs.context_message_ids)) {
          let sharedError: string | undefined;
          for (const rawId of rawArgs.context_message_ids) {
            if (typeof rawId !== 'string') continue;
            const refs = sharedContextRefs.get(rawId);
            if (!refs || refs.length < 2) continue;
            const own = refs.find(item => item.entry === entry);
            if (!own?.excerpt) {
              sharedError = `Shared context_message_ids "${rawId}" across multiple dispatch_task actions requires a target-specific excerpt in context_excerpts.`;
              break;
            }
            if (refs.some(item => item.entry !== entry && item.excerpt === own.excerpt)) {
              sharedError = `Shared context_message_ids "${rawId}" across multiple dispatch_task actions requires distinct target-specific excerpts in context_excerpts.`;
              break;
            }
          }
          if (sharedError) {
            failures.push({
              tool,
              ...(goalId && { goalId }),
              ...(taskId && { taskId }),
              errorCode: 'INVALID_ARGS',
              reason: sharedError,
            });
            continue;
          }
        }
      }
    }
    const result = await buffer.invoke(tool, rawArgs, allSharedNew && tool === 'dispatch_task' ? { sharedRequestValidated: true } : undefined);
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
  const compiled = buffer.compile(allowReply ? split.replyText : '');
  const route: Route = {
    ...('targets' in compiled ? compiled : { targets: [], moveInputIds: [] }),
    ...(failures.length > 0 && { actionFailures: failures }),
  };
  return { hasActionsFence: true, replyText: split.replyText, failures, route };
}

export interface MainChatToolContext {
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
  attachmentIds?: ReadonlySet<string>;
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
  if (!trimmed) return undefined;
  if (!isJsonObjectOutput(trimmed)) return trimmed;
  try {
    const parsed = agentBotDecisionObject(trimmed);
    return typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim() : undefined;
  } catch {
    return undefined;
  }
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
    invokeOptions?: { sharedRequestValidated?: boolean },
  ): Promise<ToolResult> => {
    if (!isRecord(rawArgs)) return reject('INVALID_ARGS', 'Arguments must be an object.');
    const spec = TOOL_SPEC_MAP.get(name);
    if (spec) {
      const schemaError = validateJsonSchema(rawArgs, spec.parameters as JsonSchemaObject, name);
      if (schemaError) return reject('INVALID_ARGS', schemaError);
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
      const title = trimText(rawArgs.title, 100);
      const description = trimText(rawArgs.description, 800);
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
      if (!goal || !context.appendableGoalIds.has(goalId)) {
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
      const controlText = part ?? context.inputText;
      const includesArchive = action === 'archive_only' || action === 'closeout';
      if (isUnconditionalCloseoutBlocked(controlText, includesArchive)) {
        return reject('INVALID_ARGS', 'Conditional, questioning, or negated phrasing cannot trigger this control. Clarify with the user or verify the goal first.');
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
        return stage(`relay:${goalId}:${ctxGoalIds.join(',')}:${ctxMsgIds.join(',')}`, () => {
          targets.push({ activityId: goalId, context: { activities: ctxGoalIds, inputs: [], ...(ctxMsgIds.length && { messages: ctxMsgIds }) } });
        });
      }
      if (restoreGoalId) return reject('CONFLICT', 'Cannot dispatch while restoring a goal.');
      if (goalId && context.lockedGoalId && goalId !== context.lockedGoalId) {
        return reject('PERMISSION_DENIED', 'Locked to a different goal.');
      }
      if (newGoal && context.lockedGoalId) {
        return reject('PERMISSION_DENIED', 'Cannot create a new goal on a locked turn.');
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
      const attachmentIds = rawArgs.attachment_ids as string[] | undefined;
      if (attachmentIds?.some(id => !context.attachmentIds?.has(id))) {
        return reject('INVALID_ARGS', 'Attachment ID is not available for this message.');
      }
      const requestedModel = trimText(rawArgs.requested_model, 160);
      if (requestedModel && context.participantModels && !context.participantModels.includes(requestedModel)) {
        return reject('INVALID_ARGS', 'Requested model is not in the available participantModels list.');
      }
      if (rawArgs.after_delivery !== undefined && rawArgs.after_delivery !== 'closeout' && rawArgs.after_delivery !== 'closeout_and_archive') {
        return reject('INVALID_ARGS', 'after_delivery must be "closeout" or "closeout_and_archive".');
      }
      const afterDelivery = rawArgs.after_delivery === 'closeout' || rawArgs.after_delivery === 'closeout_and_archive'
        ? rawArgs.after_delivery : undefined;
      if (afterDelivery && (isUnconditionalCloseoutBlocked(part ?? context.inputText, afterDelivery === 'closeout_and_archive')
        || (instruction && isUnconditionalCloseoutBlocked(instruction, afterDelivery === 'closeout_and_archive')))) {
        return reject('INVALID_ARGS', 'Conditional, questioning, or negated phrasing cannot set after_delivery. Omit after_delivery or ask for confirmation first.');
      }
      const ctxGoalIds = (rawArgs.context_goal_ids as string[] | undefined) ?? [];
      const ctxMsgIds = (rawArgs.context_message_ids as string[] | undefined) ?? [];
      if (ctxGoalIds.some(id => !goalMap.has(id) && !archivedMap.has(id))) {
        return reject('NOT_FOUND', 'One or more context_goal_ids are unavailable.');
      }
      const rawExcerpts = (rawArgs.context_excerpts as { message_id: string; excerpt: string }[] | undefined) ?? [];
      const excerptById = new Map<string, string>();
      for (const item of rawExcerpts) {
        if (!ctxMsgIds.includes(item.message_id)) {
          return reject('INVALID_ARGS', `context_excerpts message_id "${item.message_id}" must also appear in context_message_ids.`);
        }
        if (excerptById.has(item.message_id)) {
          return reject('INVALID_ARGS', `Duplicate context_excerpts entry for message_id "${item.message_id}".`);
        }
        const trimmed = item.excerpt.trim();
        if (!trimmed) {
          return reject('INVALID_ARGS', `context_excerpts excerpt for "${item.message_id}" must be non-empty.`);
        }
        excerptById.set(item.message_id, trimmed);
      }
      const messageExcerpts: { id: string; start: number; end: number }[] = [];
      for (const id of ctxMsgIds) {
        const msg = messageMap.get(id);
        if (!msg) {
          return reject('NOT_FOUND', `context_message_ids entry "${id}" does not exist.`);
        }
        if (msg.role !== 'assistant') {
          return reject('INVALID_ARGS', `context_message_ids entry "${id}" is a user message; reference a public assistant message from referencableAssistantMessages instead.`);
        }
        if (msg.isPrivate) {
          return reject('PERMISSION_DENIED', `context_message_ids entry "${id}" is a private message and cannot be passed as context.`);
        }
        if (msg.mainChatAnswer === false) {
          return reject('INVALID_ARGS', `context_message_ids entry "${id}" is not a public referencable assistant message.`);
        }
        const goalRelevant = msg.rootIds.length === 0
          || (newGoal ? msg.rootIds.some(rid => ctxGoalIds.includes(rid)) : Boolean(goalId && msg.rootIds.includes(goalId)));
        if (!goalRelevant) {
          return reject('PERMISSION_DENIED', `context_message_ids entry "${id}" belongs to an unrelated goal.`);
        }
        const chosenExcerpt = excerptById.get(id);
        if (msg.rootIds.length > 1 && !chosenExcerpt) {
          return reject('INVALID_ARGS', `Multi-goal assistant message "${id}" requires a target-specific verbatim excerpt in context_excerpts.`);
        }
        if (chosenExcerpt) {
          const start = msg.text.indexOf(chosenExcerpt);
          if (start < 0) {
            return reject('INVALID_ARGS', `context_excerpts excerpt for "${id}" must appear verbatim in that assistant message.`);
          }
          messageExcerpts.push({ id, start, end: start + chosenExcerpt.length });
        }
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
        const projectPath = rawArgs.project_path === undefined ? (kind === 'question' ? null : undefined) : rawArgs.project_path;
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
          ...(rawArgs.use_quote === true && context.quotedMessageId && { useQuote: true }),
          ...(afterDelivery && { afterDelivery }),
          ...((ctxGoalIds.length || ctxMsgIds.length || constraintRefs?.length) && {
            context: {
              activities: ctxGoalIds,
              inputs: [],
              ...(ctxMsgIds.length && { messages: ctxMsgIds }),
              ...(messageExcerpts.length && { messageExcerpts }),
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
      if (!goal || !context.appendableGoalIds.has(goalId!)) {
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
      const target: RouteTarget = {
        activityId: goal.id,
        directSession,
        ...(resumeFrom && { resumeFrom }),
        ...(goalUpdate && { goalUpdate }),
        ...(instruction && { instruction }),
        ...(part && { part }),
        ...(attachmentIds !== undefined && { attachmentIds }),
        ...(rawArgs.use_quote === true && context.quotedMessageId && { useQuote: true }),
        ...(afterDelivery && { afterDelivery }),
        ...((ctxGoalIds.length || ctxMsgIds.length || constraintRefs?.length) && {
          context: {
            activities: ctxGoalIds,
            inputs: [],
            ...(ctxMsgIds.length && { messages: ctxMsgIds }),
            ...(messageExcerpts.length && { messageExcerpts }),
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
    hasAttachments: () => Boolean(context.attachmentIds?.size),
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
