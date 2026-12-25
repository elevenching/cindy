import { agentBotDecisionObject } from './agentBotDecision.js';

export type GoalCloseoutDecision =
  | { status: 'pending' | 'incomplete'; summary: string }
  | { status: 'continue'; summary: string; execution: string }
  | { status: 'abandoned'; outcome: string; summary: string }
  | { status: 'completed'; summary: string };

export class MissingAbandonmentDecision extends Error {}

function namedAbandonment(request: string, outcome: string) {
  if (!outcome || outcome !== outcome.trim() || outcome.length > 120
    || !/^[\p{L}\p{N}_][\p{L}\p{N} ._\/-]*$/u.test(outcome)
    || /^(?:all|everything|it|this|that|全部|所有|一切|全部成果|所有成果|成果|它|这个|这些)$/iu.test(outcome)) return false;
  const command = request.trim().replace(/[。.!！]$/u, '');
  const zh = command.replace(/^(?:请|我确认|确认|明确)?放弃\s*/u, '').replace(/\s*[，,]?\s*(?:并|然后|并且)?(?:收尾归档|收尾|归档)$/u, '');
  if (/^(?:请|我确认|确认|明确)?放弃/u.test(command) && zh === outcome) return true;
  const en = /^(?:please )?(?:abandon|discard) (?:the )?(.+?)(?: and (?:finish|close|close out))?$/iu.exec(command);
  return en?.[1] === outcome;
}

export function readGoalCloseoutDecision(text: string, continuable: readonly string[], directRequest?: string): GoalCloseoutDecision {
  const decision = agentBotDecisionObject(text);
  const { status, execution } = decision;
  const summary = typeof decision.summary === 'string' && decision.summary.trim();
  if (status === 'abandoned') {
    const { outcome, instruction } = decision;
    if (!summary || summary.length > 300 || typeof outcome !== 'string' || !outcome.trim() || !summary.includes(outcome)
      || typeof instruction !== 'string' || !instruction.trim() || directRequest?.trim() !== instruction.trim()
      || !namedAbandonment(instruction, outcome)
      || Object.keys(decision).some(key => !['status', 'summary', 'instruction', 'outcome'].includes(key))) {
      throw new MissingAbandonmentDecision('Missing scoped abandonment evidence.');
    }
    return { status, outcome, summary };
  }
  if (!summary || summary.length > 300 || Object.keys(decision).some(key => !['status', 'execution', 'summary'].includes(key))) {
    throw new Error('Invalid closeout review.');
  }
  if (status === 'continue' && typeof execution === 'string' && continuable.includes(execution)) {
    return { status, execution, summary };
  }
  if (execution == null && (status === 'completed' || status === 'incomplete' || status === 'pending')) {
    return { status, summary };
  }
  throw new Error('Invalid closeout disposition.');
}

export { goalCloseoutReview } from './agent-bot-rules/goalRules.js';
