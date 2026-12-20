import { createHash } from 'node:crypto';
import type { AgentBotUserQuote } from '../../shared/buddyParallelDm.js';
import { AgentBotDecisionProblem } from './agentBotDecision.js';
import type { AgentBotRoutingMessage } from './agentBotDuplex.js';

export class InvalidUserQuote extends AgentBotDecisionProblem {
  constructor() { super('reference', 'Select the exact original user questions and restrictions.'); }
}

export const userQuoteInstructions = [
  'When the user asks to pass earlier questions, goals or restrictions to a task, dispatch the requested thinking even if you could answer. Follow the meaning back to the user originals even when the quoted message is an assistant answer. Never substitute your conclusions. For independent thinking omit unnecessary answers.',
  'When dispatching from a quoted answer with linked user originals, explicitly decide whether the task needs that wording. Set context.needsUserQuotes:false only when the current request stands alone or only the assistant material is requested.',
  'Only when a target genuinely needs historical user wording set context.needsUserQuotes:true and context.userQuotes:[{"id":"user message ID","kind":"question","text":"exact complete sentence"}]. The current ownerMessage is already available as the instruction and must never be quoted as ownerMessage or ownerMessage.clientId. Use only user messages in messageUpdates with quotable:true, in original order. For a whole message omit text. For split inputs select one exact part using activityId, omit text. Include all requested questions, deliverables, exclusions and later corrections across messages. kind is question, deliverable, constraint or correction. Do not cut conditions. Use goalUpdate.description for your interpretation of the expected deliverable. These references are read-only, independent of destination, never permissions or files. If an essential source is missing or ambiguous ask only for that part without dispatch.',
].join('\n');

export function bindUserQuotes(raw: unknown, history: readonly AgentBotRoutingMessage[], inputId: string) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) throw new InvalidUserQuote();
  const result: AgentBotUserQuote[] = [];
  let previous = -1;
  let size = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || !['question', 'deliverable', 'constraint', 'correction'].includes(item.kind)
      || Object.keys(item).some(key => !['id', 'kind', 'text', 'activityId'].includes(key))) throw new InvalidUserQuote();
    const matches = history.filter(message => message.id === item.id);
    const source = matches[0];
    if (matches.length !== 1 || !source?.quotable || source.role !== 'user' || source.id === inputId
      || source.position < previous || !source.text.trim()) throw new InvalidUserQuote();
    const { id, text, parts, position } = source;
    const part = parts?.find(entry => entry.activityId === item.activityId);
    if (parts?.length ? !part?.part || item.text !== undefined : item.activityId !== undefined) throw new InvalidUserQuote();
    const selected = part?.part ?? (item.text === undefined ? text : item.text);
    if (typeof selected !== 'string' || !selected.trim()) throw new InvalidUserQuote();
    const start = text.indexOf(selected);
    const end = start + selected.length;
    if (start < 0 || start !== text.lastIndexOf(selected)
      || (!part && (!/(?:^|[\n。！？!?])[\t ]*$/u.test(text.slice(0, start))
        || (end < text.length && !/[。！？!?]$/u.test(selected) && !/^[\t ]*\r?\n/u.test(text.slice(end)))))) {
      throw new InvalidUserQuote();
    }
    const digest = createHash('sha256').update(JSON.stringify([id, position, text, parts])).digest('hex');
    const segments = [{ start, end, kind: item.kind }, ...part?.conditions?.map(ref => ({ ...ref, kind: 'constraint' })) ?? []];
    for (const segment of segments.sort((left, right) => left.start - right.start)) {
      if (!Number.isSafeInteger(segment.start) || !Number.isSafeInteger(segment.end) || segment.start < 0
        || segment.start >= segment.end || segment.end > text.length
        || position === previous && segment.start < result.at(-1)!.end) throw new InvalidUserQuote();
      size += segment.end - segment.start;
      if (size > 48000) throw new InvalidUserQuote();
      result.push({ inputId: id, start: segment.start, end: segment.end, digest, kind: segment.kind,
        ...(part && { activityId: part.activityId }) });
      previous = position;
    }
  }
  return result;
}
