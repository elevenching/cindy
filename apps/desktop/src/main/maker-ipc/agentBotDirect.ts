import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import type { AgentBotInputTarget } from '../../shared/buddyParallelDm.js';
import type { Route, RouteTarget } from './agentBotDuplex.js';
import {
  MAX_AGENT_BOT_DIRECT_REPLY_CHARS,
  assembleEventRules,
  assembleMainChatRoutingPrompt,
  legacyJsonAssistantInstructions,
  mainChatAssistantInstructions,
  stripEmbeddedActionsPreview,
} from './agent-bot-rules/index.js';

export type ExecutionEvent = {
  source: 'execution_user_input' | 'execution_result';
  sessionId: string;
  inputId: string;
  text: string;
  attachments: { id: string; name: string }[];
  outcome?: 'completed' | 'failed' | 'interrupted' | 'cancelled';
  answer?: string;
  outputId?: string;
  mixed?: true;
  assessment?: ExecutionAssessment;
  requirements?: { inputId: string; sessionId?: string; text: string; constraints: string[]; originals?: { inputId: string; text: string }[] }[];
};

export type DirectTask = {
  activityId: string;
  revision?: number;
  sessionId: string;
  title: string;
  phase: string;
  projectPath: string | null;
  progress?: string | null;
  result?: string;
  conversation?: ExecutionEvent;
  queued: number;
  archived?: boolean;
  url: string;
};

export type DirectTools = {
  assistant: { name: string; identity?: string | null; memory?: string };
  sessionId: string;
  projects: string[];
  tasks: DirectTask[];
};

const taskLimit = 80;

export function selectDirectTasks<T extends { sessionId: string; rootId: string }>(
  projects: readonly T[],
  status: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, unknown>,
  restorable: ReadonlySet<string>,
  requested: ReadonlySet<string>,
) {
  const seen = new Set<string>();
  const selected: { project: T; archived: boolean }[] = [];
  const active: typeof selected = [];
  const history: typeof selected = [];
  for (let i = projects.length - 1; i >= 0; i--) {
    const project = projects[i]!;
    const { sessionId, rootId } = project;
    if (seen.has(sessionId) || !status.has(sessionId) || !(current.has(rootId) || restorable.has(rootId))) continue;
    seen.add(sessionId);
    const archived = restorable.has(rootId) || status.get(sessionId) === 'archived';
    const group = requested.has(rootId) ? selected : archived ? history : active;
    if (group.length < taskLimit) group.push({ project, archived });
    if (selected.length === taskLimit || !requested.size && active.length === taskLimit) break;
  }
  return selected.concat(active, history).slice(0, taskLimit);
}

export interface DirectResult {
  parent: string;
  rootId: string;
  activityId: string;
  revision: number;
  inputIds: string[];
  sessionId: string;
  title: string;
  failed: boolean;
  idleTimeout?: true;
  unverifiedAnswer?: string;
  conclusion?: string;
  evidence?: string;
}

export function directResultFallbackText(result: Pick<DirectResult, 'conclusion' | 'evidence' | 'unverifiedAnswer'>,
  unconfirmed: string): string {
  const conclusion = result.conclusion?.trim();
  if (conclusion) return conclusion;
  return unconfirmed;
}

export const directInstructions = legacyJsonAssistantInstructions;

export const directToolInstructions = mainChatAssistantInstructions;

export function buildDirectInstructions(useMainChatTools?: boolean): string {
  return assembleMainChatRoutingPrompt({ useMainChatTools }).instructions;
}

export function buildDirectEventRules(input: {
  sources: readonly string[];
  hasBatch: boolean;
  hasRepair: boolean;
  hasQuotableUserHistory: boolean;
  useMainChatTools?: boolean;
  lifecycleRetry?: boolean;
}): string[] {
  return assembleEventRules(input);
}

export function normalizeDirectConstraints(raw: Record<string, unknown>, source: string) {
  const targets = raw.targets;
  if (raw.sharedRequest || !Array.isArray(targets) || targets.length < 2 || targets.length > 24) return;
  const shared = targets[0]?.context?.constraints;
  if (!shared || typeof shared !== 'string') return;
  const parts: string[] = [];
  let offset = 0;
  for (const target of targets) {
    if (!target?.send_to_session || !target.new || target.context?.constraints !== shared
      || typeof target.part !== 'string' || !target.part.trim()) return;
    const start = source.indexOf(target.part);
    if (start < offset || start !== source.lastIndexOf(target.part)) return;
    if (start > offset) parts.push(source.slice(offset, start));
    offset = start + target.part.length;
  }
  if (offset < source.length) parts.push(source.slice(offset));
  if (parts.join('') !== shared) return;
  for (const target of targets) target.context.constraints = parts;
}

const replyMarkdown = unified().use(remarkParse);

export function publicReply(text: string) {
  const brackets = new Set<number>();
  if (text.includes('](')) {
    visit(replyMarkdown.parse(text), 'link', node => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined || !node.url) return;
      const raw = text.slice(start, end);
      const label = /^\[([^\[\]<>\r\n]+)\]\(/.exec(raw)?.[1];
      if (!label || /^(?:UI_ACTION_TRIGGER|SILENT|Input handoff ended)$/i.test(label.trim())) return;
      const href = node.url.trim();
      if (!href || href.startsWith('//')) return;
      const localFile = href.startsWith('file:///') && !/^(?:[\\/]|%2f|%5c|$)/i.test(href.slice('file:///'.length));
      if (!localFile && /^[a-z][\w+.-]*:/i.test(href) && !/^(?:https?:\/\/|[a-z]:[\\/](?![\\/]))/i.test(href)) return;
      brackets.add(start);
      brackets.add(start + label.length + 1);
    });
  }
  return text.replace(/[\[\]<>]/g, (char, offset) => brackets.has(offset) ? char : ' ').trim();
}

export function createDirectReplyPreview(
  ids: string[],
  push: (inputId: string, text?: string) => void,
  options?: { stripEmbeddedActions?: boolean },
) {
  const stripEmbeddedActions = Boolean(options?.stripEmbeddedActions && ids.length === 1);
  const shown = new Set<number>();
  let index = 0;
  let offset = 0;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let finished = false;
  return {
    update(text: string) {
      if (finished || text.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return;
      if (stripEmbeddedActions) {
        const leading = text.trimStart().replace(/^\uFEFF/u, '');
        if (!leading || leading.startsWith('{') || /^`{3}(?:json)?\s*\{/i.test(leading)) return;
        const stripped = stripEmbeddedActionsPreview(text);
        if (!stripped) return;
        const reply = publicReply(stripped);
        if (!reply || reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return;
        shown.add(0);
        push(ids[0]!, reply);
        return;
      }
      if (ids.length > 1 && !offset) {
        const head = /^\s*\{\s*"decisions"\s*:\s*\[\s*/.exec(text);
        if (!head) return;
        offset = head[0].length;
      }
      while (index < ids.length) {
        if (!depth) {
          const part = text.slice(offset);
          const prefix = index ? /^\s*,\s*/.exec(part)?.[0] : '';
          if (prefix === undefined) return;
          const row = ids.length > 1
            ? /^\s*\{\s*"eventId"\s*:\s*(\d+)\s*,\s*/.exec(part.slice(prefix.length))
            : /^\s*\{\s*/.exec(part);
          if (!row || ids.length > 1 && row[1] !== String(index + 1)) return;
          const field = /^"reply"\s*:\s*("(?:[^"\\]|\\.)*")\s*(?=[,}]|$)/.exec(part.slice(prefix.length + row[0].length));
          if (!field) return;
          let reply: string;
          try { reply = publicReply(JSON.parse(field[1]!)); } catch { return; }
          if (!reply || reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return;
          shown.add(index);
          push(ids[index]!, reply);
          if (index + 1 === ids.length) {
            finished = true;
            return;
          }
          offset += prefix.length + row[0].length + field[0].length;
          depth = 1;
        }
        while (offset < text.length && depth) {
          const char = text[offset++]!;
          if (escaped) escaped = false;
          else if (quoted && char === '\\') escaped = true;
          else if (char === '"') quoted = !quoted;
          else if (!quoted && char === '{') depth++;
          else if (!quoted && char === '}') depth--;
        }
        if (depth) return;
        index++;
      }
    },
    clear(committing: Route[] = []) {
      finished = true;
      for (const position of shown) {
        const route = committing[position];
        if (!route || !('targets' in route) || !route.reply || !publicReply(route.reply)) push(ids[position]!);
      }
      shown.clear();
    },
  };
}

export function readSessionToOpen(action: unknown, tools: DirectTools, locked?: string) {
  if (!action || typeof action !== 'object' || !('session_id' in action) || typeof action.session_id !== 'string'
    || Object.keys(action).length !== 1 || !tools.tasks.some(task => task.sessionId === action.session_id
      && (!locked || task.activityId === locked))) throw new Error('Invalid task to open.');
  return action.session_id;
}

export function readDirectAction(raw: unknown, target: RouteTarget, tools: DirectTools, unassigned = false): AgentBotInputTarget['directSession'] {
  if ('activityId' in target && target.intent) {
    if (raw !== undefined) throw new Error('Session dispatch cannot include a control.');
    return;
  }
  if (raw === undefined) {
    if ('new' in target && target.new.kind === 'question' && (target.speakerLabel || target.requestedModel || target.afterDelivery)) {
      return { projectPath: null };
    }
    if ('new' in target) throw new Error('Choose a session for ordinary work.');
    const matches = tools.tasks.filter(task => task.activityId === target.activityId && !task.archived);
    if (matches.length === 1) return { sessionId: matches[0]!.sessionId };
    if (matches.length > 1) throw new Error('Choose one assigned session.');
    throw new Error('An unassigned goal needs an explicit project scope.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid session action.');
  const supplied = raw as Record<string, unknown>;
  if ('project_path' in raw && Object.keys(raw).length === 1) {
    const path = raw.project_path;
    if ((path === null || typeof path === 'string' && tools.projects.includes(path))
      && ('new' in target || (unassigned && !tools.tasks.some(task => task.activityId === target.activityId))
        || tools.tasks.some(task => task.activityId === target.activityId && task.projectPath === path))) {
      return { projectPath: path };
    }
  }
  if ('activityId' in target && 'target_session_id' in supplied && typeof supplied.target_session_id === 'string'
    && Object.keys(supplied).every(key => key === 'target_session_id' || key === 'delivery' || key === 'resume')
    && (!('delivery' in supplied) || supplied.delivery === 'steer' || supplied.delivery === 'queue')
    && tools.tasks.some(task => !task.archived && task.activityId === target.activityId && task.sessionId === supplied.target_session_id))
    return { sessionId: supplied.target_session_id, ...('delivery' in supplied && supplied.delivery === 'steer' && { delivery: 'steer' }) };
  throw new Error('Choose a listed project or the assigned execution session.');
}

export type ExecutionAssessment = {
  relation: 'same' | 'background' | 'uncertain';
  evidence: string[];
  fulfillment?: 'met' | 'partial' | 'needs_user' | 'unverified';
  summary?: string;
};

export type ExecutionDecision = {
  control?: 'pause' | 'resume';
  disposition: 'silent' | 'publish';
  reply?: string;
  progress?: string;
  goalUpdate?: AgentBotInputTarget['goalUpdate'];
  assessment?: ExecutionAssessment;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function hasOnlyKnownKeys(record: Record<string, unknown>, keys: readonly string[]) {
  const allowed = new Set(keys);
  return Object.keys(record).every(key => allowed.has(key));
}

export function readExecutionDecision(raw: string, event?: ExecutionEvent): ExecutionDecision {
  const parsed = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error('Invalid execution chat decision.');
  const source = parsed;
  const nested = hasOwn(source, 'review')
    ? Object.keys(source).length === 1 && isRecord(source.review) ? source.review : undefined
    : source;
  if (!nested || !hasOnlyKnownKeys(nested, [
    'action', 'assessment', 'control', 'disposition', 'goalUpdate', 'progress', 'reply', 'text',
  ])) throw new Error('Invalid execution chat decision.');

  const action = nested.action;
  const declaredDisposition = nested.disposition;
  if (action !== undefined && action !== 'silent' && action !== 'publish'
    || declaredDisposition !== undefined && declaredDisposition !== 'silent' && declaredDisposition !== 'publish'
    || action !== undefined && declaredDisposition !== undefined && action !== declaredDisposition) {
    throw new Error('Invalid execution chat decision.');
  }
  const hasReply = hasOwn(nested, 'reply');
  const hasText = hasOwn(nested, 'text');
  if (hasReply && hasText) throw new Error('Invalid execution chat decision.');
  const replyValue = hasReply ? nested.reply : hasText ? nested.text : undefined;
  const disposition = action ?? declaredDisposition ?? (hasReply || hasText ? 'publish' : 'silent');
  const output = disposition === 'publish' && replyValue === undefined && event?.answer
    ? event.answer : replyValue;

  const rawAssessment = nested.assessment;
  if (rawAssessment !== undefined && !isRecord(rawAssessment)) throw new Error('Invalid execution evidence.');
  const assessmentSource = rawAssessment;
  if (assessmentSource && !hasOnlyKnownKeys(assessmentSource, ['evidence', 'fulfillment', 'relation', 'summary'])) {
    throw new Error('Invalid execution evidence.');
  }
  const relation = assessmentSource?.relation === 'same' || assessmentSource?.relation === 'background'
    || assessmentSource?.relation === 'uncertain' ? assessmentSource.relation : undefined;
  if (assessmentSource && relation === undefined) throw new Error('Invalid execution evidence.');
  const evidence = assessmentSource && Array.isArray(assessmentSource.evidence)
    && assessmentSource.evidence.every((id): id is string => typeof id === 'string')
    ? assessmentSource.evidence : undefined;
  const fulfillment = assessmentSource?.fulfillment === 'met' || assessmentSource?.fulfillment === 'partial'
    || assessmentSource?.fulfillment === 'needs_user' || assessmentSource?.fulfillment === 'unverified'
    ? assessmentSource.fulfillment : undefined;
  if (assessmentSource && (!evidence || assessmentSource.fulfillment !== undefined && fulfillment === undefined
    || assessmentSource.summary !== undefined && typeof assessmentSource.summary !== 'string')) {
    throw new Error('Invalid execution evidence.');
  }
  const assessment = assessmentSource && relation && evidence ? {
    relation,
    evidence,
    ...(fulfillment && { fulfillment }),
    ...(typeof assessmentSource.summary === 'string' && assessmentSource.summary.trim()
      && { summary: assessmentSource.summary.trim().slice(0, 600) }),
  } : undefined;

  const rawGoalUpdate = nested.goalUpdate;
  if (rawGoalUpdate !== undefined && (!isRecord(rawGoalUpdate)
    || !hasOnlyKnownKeys(rawGoalUpdate, ['description', 'title'])
    || typeof rawGoalUpdate.title !== 'string' || typeof rawGoalUpdate.description !== 'string')) {
    throw new Error('Invalid execution chat decision.');
  }
  const goalUpdate = rawGoalUpdate as AgentBotInputTarget['goalUpdate'] | undefined;
  const control = nested.control;
  if (control !== undefined && control !== 'pause' && control !== 'resume') {
    throw new Error('Invalid execution chat decision.');
  }
  const value = {
    disposition,
    ...(output !== undefined && { reply: output }),
    ...(typeof nested.progress === 'string' && nested.progress.trim() && { progress: nested.progress }),
    ...(goalUpdate && { goalUpdate }),
    ...(assessment && { assessment }),
    ...(control && { control }),
  };
  const valid = (text: unknown, max: number) => typeof text === 'string' && text.trim() && text.length <= max;
  if (!['silent', 'publish'].includes(value.disposition)
    || (value.control !== undefined && (event?.source !== 'execution_user_input' || value.assessment?.relation !== 'same'))
    || (value.disposition === 'publish' ? !valid(value.reply, 6000) : value.reply !== undefined)
    || (value.progress !== undefined && !valid(value.progress, 600))
    || (value.goalUpdate !== undefined && (!valid(value.goalUpdate?.title, 100)
      || !valid(value.goalUpdate?.description, 800) || Object.keys(value.goalUpdate).length !== 2))) {
    throw new Error('Invalid execution chat decision.');
  }
  if (assessment !== undefined) {
    const result = event?.source === 'execution_result' && assessment?.relation === 'same';
    const outputId = event?.outputId;
    if (!event || !['same', 'background', 'uncertain'].includes(assessment.relation)
      || !assessment.evidence.includes(event.inputId)
      || assessment.evidence.length !== new Set(assessment.evidence).size
      || assessment.evidence.some((id: string) => id !== event.inputId && (!outputId || id !== outputId))
      || (assessment.relation !== 'same' && (value.goalUpdate || value.progress))
      || (result ? !['met', 'partial', 'needs_user', 'unverified'].includes(assessment.fulfillment ?? '') || !valid(assessment.summary, 600)
        : assessment.fulfillment !== undefined || assessment.summary !== undefined)
      || (assessment.fulfillment === 'met' && (event.outcome !== 'completed' || !event.answer || !outputId
        || !assessment.evidence.includes(outputId)))) throw new Error('Invalid execution evidence.');
  }
  return value as ExecutionDecision;
}

export function readGoalReview(value: Record<string, unknown>, conversation?: ExecutionEvent) {
  const review = value.review;
  if (!Array.isArray(value.targets) || value.targets.length || Object.keys(value).some(key => key !== 'targets' && key !== 'review')
    || !(typeof review === 'string' || review && typeof review === 'object' && !Array.isArray(review))) {
    throw new Error('Goal review cannot dispatch work.');
  }
  const reply = typeof review === 'string' ? review.trim() : JSON.stringify(review);
  if (!reply || reply.length > 12000) throw new Error('Invalid goal review.');
  if (conversation) readExecutionDecision(reply, conversation);
  return { targets: [], moveInputIds: [], reply };
}

export function readDirectReply(value: Record<string, unknown>, execution: { pending: string[]; results: DirectResult[] }) {
  if (!hasOnlyKnownKeys(value, ['hold', 'reply', 'targets', 'text'])
    || value.targets !== undefined && !Array.isArray(value.targets)
    || value.hold !== undefined && typeof value.hold !== 'boolean'
    || hasOwn(value, 'reply') && hasOwn(value, 'text')) {
    throw new Error('A result cannot authorize new actions.');
  }
  const targets = Array.isArray(value.targets) ? value.targets : [];
  const replyValue = hasOwn(value, 'reply') ? value.reply : value.text;
  if (targets.length) throw new Error('A result cannot authorize new actions.');
  if (value.hold === true && execution.pending.length && replyValue === undefined) return { targets: [], moveInputIds: [], hold: true };
  if (value.hold !== undefined && value.hold !== false || typeof replyValue !== 'string' || !replyValue.trim() || replyValue.length > 6000)
    throw new Error('Expected a concise assistant reply.');
  return { targets: [], moveInputIds: [], reply: replyValue.trim() };
}
