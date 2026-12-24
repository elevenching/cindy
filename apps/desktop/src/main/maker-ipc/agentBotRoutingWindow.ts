import { isWithinTokenLimit } from 'gpt-tokenizer/encoding/o200k_base';
import type { AgentBotRoutingMessage } from './agentBotDuplex.js';

export const routingWindowEnabled = true;
export const routingWindowLimit = 30;
export const routingHistoryLimit = routingWindowLimit + 8;
const tokenLimit = 100_000;

export function withinAnchorBudget(payload: string) {
  if (Buffer.byteLength(payload) <= tokenLimit) return true;
  return isWithinTokenLimit(payload, tokenLimit, { disallowedSpecial: new Set() }) !== false;
}

export function messageWindow(messages: readonly AgentBotRoutingMessage[], inputs: ReadonlySet<string>, size: number) {
  const history = messages.filter(message => !inputs.has(message.id));
  if (!routingWindowEnabled) return history;
  return size ? history.slice(-size).map(({ replyToClientId: _reply, ...message }) => message) : [];
}
