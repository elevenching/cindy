import { agentBotDecisionObject } from './agentBotDecision.js';

export type GoalCloseoutDecision =
  | { status: 'pending' | 'incomplete'; summary: string }
  | { status: 'continue'; summary: string; execution: string }
  | { status: 'completed'; summary: string };

export function readGoalCloseoutDecision(text: string, continuable: readonly string[]): GoalCloseoutDecision {
  const decision = agentBotDecisionObject(text);
  const { status, execution } = decision;
  const summary = typeof decision.summary === 'string' && decision.summary.trim();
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
