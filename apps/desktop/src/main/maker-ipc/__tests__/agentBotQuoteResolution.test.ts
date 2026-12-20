import { expect, it } from 'vitest';
import { resolveAgentBotQuoteChain } from '../agentBotLedger.js';

it('follows assistant replies through user quotes to the original activity message', async () => {
  const rows = new Map([
    ['clarification', { role: 'assistant', replyId: 'clarifying-input' }],
    ['clarifying-input', { role: 'user', quoteId: 'activity-result' }],
    ['activity-result', { role: 'assistant' }],
  ]);

  await expect(resolveAgentBotQuoteChain('clarification', async id => rows.get(id))).resolves.toEqual([
    'clarification',
    'clarifying-input',
    'activity-result',
  ]);
});

it('does not loop when reply and quote links form a cycle', async () => {
  const rows = new Map([
    ['first', { role: 'assistant', replyId: 'second' }],
    ['second', { role: 'user', quoteId: 'first' }],
  ]);

  await expect(resolveAgentBotQuoteChain('first', async id => rows.get(id))).resolves.toEqual([
    'first',
    'second',
  ]);
});
