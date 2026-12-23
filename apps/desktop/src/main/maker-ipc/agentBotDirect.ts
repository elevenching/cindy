import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import type { AgentBotInputTarget } from '../../shared/buddyParallelDm.js';
import type { Route } from './agentBotDuplex.js';
import {
  MAX_AGENT_BOT_DIRECT_REPLY_CHARS,
  MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS,
  assembleEventRules,
  looksLikeRawJsonEnvelope,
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
  const conclusion = result.conclusion?.trim() || result.unverifiedAnswer?.trim();
  if (conclusion) return conclusion;
  return unconfirmed;
}

export const directToolInstructions = mainChatAssistantInstructions;

export function buildDirectEventRules(input: {
  sources: readonly string[];
  hasBatch: boolean;
  hasRepair: boolean;
  hasConversation?: boolean;
}): string[] {
  return assembleEventRules(input);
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

export function mainChatNotice(reply: string | undefined, details: readonly (string | undefined)[]) {
  const lines = [...new Set([reply, ...details].map(line => line?.trim()).filter(Boolean))];
  return lines.join('\n\n');
}

export function createDirectReplyPreview(
  ids: string[],
  push: (inputId: string, text?: string) => void,
) {
  const single = ids.length === 1;
  let shown = false;
  let finished = false;
  return {
    update(text: string) {
      if (finished || !single || text.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return;
      if (!text.trim() || looksLikeRawJsonEnvelope(text)) return;
      const stripped = stripEmbeddedActionsPreview(text);
      if (!stripped) return;
      const reply = publicReply(stripped);
      if (!reply || reply.length > MAX_AGENT_BOT_DIRECT_REPLY_CHARS) return;
      shown = true;
      push(ids[0]!, reply);
    },
    clear(committing: Route[] = []) {
      finished = true;
      if (shown && single) {
        const route = committing[0];
        if (!route || !('targets' in route) || !route.reply || !publicReply(route.reply)) push(ids[0]!);
      }
      shown = false;
    },
  };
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
    || (value.disposition === 'publish' ? !valid(value.reply, MAX_AGENT_BOT_EXECUTION_RESULT_REPLY_CHARS) : value.reply !== undefined)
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
