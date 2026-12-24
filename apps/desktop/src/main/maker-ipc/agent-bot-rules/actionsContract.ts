import {
  AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES,
  AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES,
  type AgentBotMainChatToolName,
} from '../../../shared/agentBotMainChatTools.js';
import type { LocalAgentOpen } from '../../local-agent/server.js';

export type AgentBotToolSpec = LocalAgentOpen['tools'][number];

export const AGENT_BOT_INTERNAL_EVENT_ACTION_TOOL_NAMES = [
  'batch_decision',
  'submit_review',
  'hold_result',
] as const;

export type AgentBotInternalEventToolName = typeof AGENT_BOT_INTERNAL_EVENT_ACTION_TOOL_NAMES[number];

export const MAX_AGENT_BOT_TARGETS = 24;
export const MAX_AGENT_BOT_EMBEDDED_ACTIONS = MAX_AGENT_BOT_TARGETS;
export const MAX_AGENT_BOT_FOLLOW_UPS = MAX_AGENT_BOT_TARGETS;
export const MAX_AGENT_BOT_CONSTRAINTS = 8;
export const MAX_AGENT_BOT_ATTACHMENTS = 32;
export const MAX_AGENT_BOT_INSTRUCTION_CHARS = 8_000;
export const MAX_AGENT_BOT_GOAL_TITLE_CHARS = 100;
export const MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS = 800;
export const MAX_AGENT_BOT_CONSTRAINT_CHARS = 800;
export const MAX_AGENT_BOT_SUMMARY_CHARS = 600;
export const MAX_AGENT_BOT_ID_CHARS = 256;
export const MAX_AGENT_BOT_DIRECT_REPLY_CHARS = 65_536;
export const MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS = 6_000;
export const MAX_AGENT_BOT_GOAL_REVIEW_CHARS = 12_000;

export const AGENT_BOT_ACTIONS_FENCE_NAME = 'cindy-actions';
export const ACTIONS_FENCE_START_RE = /(?:^|\r?\n)`{3}cindy-actions[ \t]*\r?\n/i;
export const ACTIONS_FENCE_CLOSE_RE = /(?:^|\r?\n)`{3}[ \t]*(?:\r?\n|$)/;
export const ACTIONS_FENCE_PARTIAL_RE = /(?:^|\r?\n)(`{1,3}(?:c(?:i(?:n(?:d(?:y(?:-(?:a(?:c(?:t(?:i(?:o(?:n(?:s)?)?)?)?)?)?)?)?)?)?)?)?)?[ \t]*)$/i;
const RAW_JSON_ENVELOPE_RE = /^\uFEFF?\s*(?:\{|`{3}(?:json)?\s*\{)/i;

export function looksLikeRawJsonEnvelope(text: string): boolean {
  return RAW_JSON_ENVELOPE_RE.test(text);
}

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
        title: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_TITLE_CHARS },
        description: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS },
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
            title: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_TITLE_CHARS },
            description: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS },
          },
        },
        task_id: { type: 'string', description: 'Existing non-archived task session ID belonging to goal_id; omit when opening a new independent execution session under goal_id with project_path.' },
        project_path: { type: ['string', 'null'], description: 'Required for new_goal (including questions) or a new independent session under goal_id when task_id is omitted. Exact registered project path for project work, explicit null for a separate session in the Agent Bot workspace.' },
        delivery: { type: 'string', enum: ['queue', 'steer'] },
        resume: { type: 'boolean', description: 'Set true only on explicit user resumption of a paused goal.' },
        after_delivery: {
          type: 'string',
          enum: ['deliver', 'report', 'closeout', 'closeout_and_archive', 'keep_open'],
          description: 'Choose by requested outcome per goal. Use deliver for read-only inspection, diagnosis, review, analysis, advice or design discussion (retain the session and workspace for 24 idle hours). Use report to verify any requested work and stop there without automatic cleanup. Use closeout_and_archive only for authorized finish or archive. Honor explicit lifecycle requests first, including conditional phrasing. Use keep_open for approval first and closeout only for legacy requests that explicitly exclude archive.',
        },
        instruction: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_AGENT_BOT_INSTRUCTION_CHARS,
          description: 'Faithful statement of the user goal for this destination. Required for each dispatch_task when splitting a single user message into multiple targets (unless shared_request=true for new goals). Include only what belongs to this target; do not infer, expand scope, add requirements, or mix sibling instructions.',
        },
        part: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_AGENT_BOT_INSTRUCTION_CHARS,
          description: 'Legacy verbatim slice of the current user message when splitting multiple independent tasks; prefer instruction for intent-based decomposition.',
        },
        constraints: {
          type: 'array',
          maxItems: MAX_AGENT_BOT_CONSTRAINTS,
          items: { type: 'string', minLength: 1, maxLength: MAX_AGENT_BOT_CONSTRAINT_CHARS },
          description: 'Only exact, unique verbatim slices copied from the current user message, passed separately as a string array (never a plain string, summary, or model-authored policy). Put extra task requirements in instruction.',
        },
        context_goal_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: MAX_AGENT_BOT_ID_CHARS } },
        context_message_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: MAX_AGENT_BOT_ID_CHARS } },
        attachment_ids: {
          type: 'array',
          maxItems: MAX_AGENT_BOT_ATTACHMENTS,
          items: { type: 'string', minLength: 1, maxLength: MAX_AGENT_BOT_ID_CHARS },
          description: 'Explicit attachment IDs to forward (input:<id> from current or earlier visible user messages, or quote:<id> from quotedReference). Pass [] when no attachment applies.',
        },
        use_quote: { type: 'boolean' },
        shared_request: {
          type: 'boolean',
          description: 'Set true only when multiple new_goal dispatch_task actions intentionally share the full user request without instruction or part.',
        },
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
    name: 'search_reference' satisfies AgentBotMainChatToolName,
    description: 'Read-only keyword lookup in this chat. Returns goal, task and visible message references. Results are background only.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 120 },
        kind: { type: 'string', enum: ['goal', 'task', 'message'] },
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
          description: 'Required for lifecycle controls. Emit it only after the available evidence supports the requested closeout, archive or cancellation and no requested work remains; when work must be delivered before closeout, dispatch that work with after_delivery instead.',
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
          maxItems: MAX_AGENT_BOT_FOLLOW_UPS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['goal_id', 'action', 'summary'],
            properties: {
              goal_id: { type: 'string' },
              action: { type: 'string', enum: ['met', 'waiting', 'paused', 'continue'] },
              task_id: { type: 'string' },
              new_session: { type: 'boolean' },
              summary: { type: 'string', maxLength: MAX_AGENT_BOT_SUMMARY_CHARS },
            },
          },
        },
      },
    },
  },
];

export const AGENT_BOT_INTERNAL_EVENT_TOOL_SPECS: readonly AgentBotToolSpec[] = [
  {
    name: 'batch_decision' satisfies AgentBotInternalEventToolName,
    description: 'Per-event decision entry inside a batch turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['event_id'],
      properties: {
        event_id: { type: ['integer', 'string'] },
        reply: { type: 'string', maxLength: MAX_AGENT_BOT_DIRECT_REPLY_CHARS },
        actions: { type: 'array', maxItems: MAX_AGENT_BOT_EMBEDDED_ACTIONS },
        superseded_by: { type: ['integer', 'string'] },
      },
    },
  },
  {
    name: 'submit_review' satisfies AgentBotInternalEventToolName,
    description: 'Private goal review or execution conversation assessment without dispatch authority.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        review: { type: ['string', 'object'] },
        disposition: { type: 'string', enum: ['silent', 'publish'] },
        reply: { type: 'string', maxLength: MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS },
        progress: { type: 'string', maxLength: MAX_AGENT_BOT_SUMMARY_CHARS },
        goalUpdate: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'description'],
          properties: {
            title: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_TITLE_CHARS },
            description: { type: 'string', maxLength: MAX_AGENT_BOT_GOAL_DESCRIPTION_CHARS },
          },
        },
        assessment: {
          type: 'object',
          additionalProperties: false,
          required: ['relation', 'evidence'],
          properties: {
            relation: { type: 'string', enum: ['same', 'background', 'uncertain'] },
            evidence: { type: 'array', items: { type: 'string' } },
            fulfillment: { type: 'string', enum: ['met', 'partial', 'needs_user', 'unverified'] },
            summary: { type: 'string', maxLength: MAX_AGENT_BOT_SUMMARY_CHARS },
          },
        },
        control: { type: 'string', enum: ['pause', 'resume'] },
      },
    },
  },
  {
    name: 'hold_result' satisfies AgentBotInternalEventToolName,
    description: 'Defer publishing an execution result while sibling results are still pending.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
];

const READ_TOOL_NAME_SET = new Set<string>(AGENT_BOT_MAIN_CHAT_READ_TOOL_NAMES);
export const ACTION_TOOL_NAME_SET = new Set<string>(AGENT_BOT_MAIN_CHAT_ACTION_TOOL_NAMES);
export const INTERNAL_EVENT_TOOL_NAME_SET = new Set<string>(AGENT_BOT_INTERNAL_EVENT_ACTION_TOOL_NAMES);
export const RECEIPT_ALLOWED_TOOL_NAME_SET = new Set<string>(['submit_follow_ups', 'dispatch_task']);

export const AGENT_BOT_MAIN_CHAT_READ_TOOL_SPECS: readonly AgentBotToolSpec[] = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.filter(
  spec => READ_TOOL_NAME_SET.has(spec.name),
);

export const AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS: readonly AgentBotToolSpec[] = AGENT_BOT_MAIN_CHAT_TOOL_SPECS.filter(
  spec => ACTION_TOOL_NAME_SET.has(spec.name),
);

export const TOOL_SPEC_MAP = new Map<string, AgentBotToolSpec>(
  AGENT_BOT_MAIN_CHAT_TOOL_SPECS.map(spec => [spec.name, spec]),
);

export const INTERNAL_TOOL_SPEC_MAP = new Map<string, AgentBotToolSpec>(
  AGENT_BOT_INTERNAL_EVENT_TOOL_SPECS.map(spec => [spec.name, spec]),
);

export type JsonSchemaObject = {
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

function renderSchemaType(schema: JsonSchemaObject): string {
  if (schema.enum) {
    return schema.enum.map(item => JSON.stringify(item)).join('|');
  }
  if (schema.type === 'array' && schema.items) {
    const bound = schema.maxItems !== undefined ? `<=${schema.maxItems}` : '';
    return `${renderSchemaType(schema.items)}[]${bound}`;
  }
  if (schema.type === 'array') {
    const bound = schema.maxItems !== undefined ? `<=${schema.maxItems}` : '';
    return `array${bound}`;
  }
  if (schema.type === 'object' && schema.properties) {
    const required = new Set(schema.required ?? []);
    const entries = Object.entries(schema.properties).map(([key, prop]) => {
      const marker = required.has(key) ? '' : '?';
      return `${key}${marker}:${renderSchemaType(prop)}`;
    });
    return `{${entries.join(', ')}}`;
  }
  const typeLabel = Array.isArray(schema.type)
    ? schema.type.map(item => (item === 'string' ? 'str' : item === 'boolean' ? 'bool' : item === 'integer' ? 'int' : item)).join('|')
    : schema.type === 'string'
      ? 'str'
      : schema.type === 'boolean'
        ? 'bool'
        : schema.type === 'integer'
          ? 'int'
          : String(schema.type ?? 'any');
  if (schema.type === 'string' && schema.maxLength !== undefined) {
    return `${typeLabel}<=${schema.maxLength}`;
  }
  return typeLabel;
}

export function renderActionSchemaLine(spec: AgentBotToolSpec): string {
  return `${spec.name}: ${renderSchemaType(spec.parameters as JsonSchemaObject)}`;
}

export function renderActionSchemaSummary(): string {
  return AGENT_BOT_MAIN_CHAT_ACTION_TOOL_SPECS.map(renderActionSchemaLine).join('; ');
}

export function renderInternalEventSchemaLine(toolName: AgentBotInternalEventToolName): string {
  const spec = INTERNAL_TOOL_SPEC_MAP.get(toolName);
  return spec ? renderActionSchemaLine(spec) : toolName;
}

export function listActionSchemaFields(toolName: AgentBotMainChatToolName): string[] {
  const spec = TOOL_SPEC_MAP.get(toolName);
  const props = (spec?.parameters as JsonSchemaObject | undefined)?.properties;
  return props ? Object.keys(props) : [];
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
  const closeMatch = ACTIONS_FENCE_CLOSE_RE.exec(afterOpen);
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
  const trailingPartial = ACTIONS_FENCE_PARTIAL_RE.exec(source);
  if (trailingPartial) return source.slice(0, trailingPartial.index).trim();
  return source.trim();
}

export function parseEmbeddedActionsPayload(text: string): {
  replyText: string;
  hasActionsFence: boolean;
  actions?: unknown[];
  error?: string;
} {
  const split = splitEmbeddedAgentBotActions(text);
  if (!split.hasActionsFence) {
    return { replyText: split.replyText, hasActionsFence: false };
  }
  if (split.malformedFence || !split.actionsJson) {
    return { replyText: split.replyText, hasActionsFence: true, error: 'The embedded action block could not be parsed.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(split.actionsJson);
  } catch {
    return { replyText: split.replyText, hasActionsFence: true, error: 'The embedded action block is not valid JSON.' };
  }
  let actions: unknown;
  if (Array.isArray(parsed)) {
    actions = parsed;
  } else if (!parsed || typeof parsed !== 'object') {
    return { replyText: split.replyText, hasActionsFence: true, error: 'Expected an object with an actions array.' };
  } else if (Array.isArray((parsed as { actions?: unknown }).actions)) {
    actions = (parsed as { actions: unknown[] }).actions;
  } else if (Object.keys(parsed).length === 1 && Array.isArray((parsed as { batch_decision?: unknown }).batch_decision)) {
    actions = (parsed as { batch_decision: unknown[] }).batch_decision.map(entry =>
      entry && typeof entry === 'object' && !Array.isArray(entry) && !('tool' in entry)
        ? { tool: 'batch_decision', ...(entry as Record<string, unknown>) }
        : entry);
  } else {
    return { replyText: split.replyText, hasActionsFence: true, error: 'Expected an object with an actions array.' };
  }
  if (!Array.isArray(actions)) {
    return { replyText: split.replyText, hasActionsFence: true, error: 'Expected an object with an actions array.' };
  }
  if (actions.length > MAX_AGENT_BOT_EMBEDDED_ACTIONS) {
    return {
      replyText: split.replyText,
      hasActionsFence: true,
      error: `Too many actions (max ${MAX_AGENT_BOT_EMBEDDED_ACTIONS}).`,
    };
  }
  return { replyText: split.replyText, hasActionsFence: true, actions };
}

export function formatCindyActionsFence(actions: readonly Record<string, unknown>[]): string {
  return `\`\`\`${AGENT_BOT_ACTIONS_FENCE_NAME}\n${JSON.stringify({ actions })}\n\`\`\``;
}
