// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BotChatQuoteComposerPreview } from '../BotChatQuoteViews';
import { getPendingBotReplyQuote, setPendingBotReplyQuote, usePendingBotReplyQuote } from '../botDmQuote';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { title?: string }) => options?.title ? `${key} ${options.title}` : key }),
}));
vi.mock('../useAgentBotActivities', () => ({
  useAgentBotActivities: (_bot: string, _session: string, rootId: string | undefined, enabled: boolean) => ({
    rows: !enabled ? []
      : rootId === 'older-root' ? [{ rootId, title: 'Earlier investigation', canSupplement: true }]
      : rootId === 'archived-root' ? [{ rootId, title: 'Archived investigation', canSupplement: false, archivedAt: 100 }]
      : [],
  }),
}));

const composerKey = 'agent-bot-quote-preview';
const agentBot = { botId: 'agent-bot', sessionId: 'agent-chat' };
const quote = { clientId: 'older-reply', role: 'assistant', excerpt: 'Original reply text', activityRootId: 'older-root' } as const;
const getMessage = () => undefined;

function ComposerPreview({ supplementing }: { supplementing?: boolean }) {
  const pending = usePendingBotReplyQuote(composerKey);
  return pending ? <BotChatQuoteComposerPreview composerKey={composerKey} quote={pending}
    getMessage={getMessage} names={{ companion: 'Cindy', owner: 'You' }} agentBot={agentBot} supplementing={supplementing} /> : null;
}

afterEach(() => {
  cleanup();
  setPendingBotReplyQuote(composerKey, null);
});

// Unit, production preview with a stored quote whose source has scrolled out
// of history. Detaching must change the send draft while retaining the reply.
it('detaches an older activity without removing the quoted message', () => {
  setPendingBotReplyQuote(composerKey, quote);
  render(<ComposerPreview />);
  expect(screen.getByText('bots.duplex.quoteSource Earlier investigation')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.detachActivity' }));
  expect(getPendingBotReplyQuote(composerKey)).toEqual({ ...quote, detachActivity: true });
  expect(screen.queryByText('bots.duplex.quoteSource Earlier investigation')).toBeNull();
  expect(screen.getByText(quote.excerpt)).toBeTruthy();
});

it('keeps the quote visible when an explicit supplement takes precedence', () => {
  setPendingBotReplyQuote(composerKey, quote);
  render(<ComposerPreview supplementing />);
  expect(screen.getByText(quote.excerpt)).toBeTruthy();
  expect(screen.queryByText('bots.duplex.quoteSource Earlier investigation')).toBeNull();
  expect(getPendingBotReplyQuote(composerKey)).toEqual(quote);
});

it('hides activity attachment banner when quoting an archived activity', () => {
  const archivedQuote = { clientId: 'archived-reply', role: 'assistant', excerpt: 'Archived reply', activityRootId: 'archived-root' } as const;
  setPendingBotReplyQuote(composerKey, archivedQuote);
  render(<ComposerPreview />);
  expect(screen.getByText('Archived reply')).toBeTruthy();
  expect(screen.queryByText(/bots\.duplex\.quoteSource/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.duplex.detachActivity' })).toBeNull();
});
