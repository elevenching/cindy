// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BotChatQuoteComposerPreview } from '../BotChatQuoteViews';
import { getPendingBotReplyQuote, setPendingBotReplyQuote, usePendingBotReplyQuote } from '../botDmQuote';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, options?: { title?: string }) => options?.title ? `${key} ${options.title}` : key }),
}));
const composerKey = 'agent-bot-quote-preview';
const quote = { clientId: 'older-reply', role: 'assistant', excerpt: 'Original reply text', activityRootId: 'older-root' } as const;
const getMessage = () => undefined;

function ComposerPreview() {
  const pending = usePendingBotReplyQuote(composerKey);
  return pending ? <BotChatQuoteComposerPreview composerKey={composerKey} quote={pending}
    getMessage={getMessage} names={{ companion: 'Cindy', owner: 'You' }} /> : null;
}

afterEach(() => {
  cleanup();
  setPendingBotReplyQuote(composerKey, null);
});

it('shows the quote without binding it to the original activity and allows removing it', () => {
  setPendingBotReplyQuote(composerKey, quote);
  render(<ComposerPreview />);
  expect(screen.getByText(quote.excerpt)).toBeTruthy();
  expect(screen.queryByText(/bots\.duplex\.quoteSource/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.duplex.detachActivity' })).toBeNull();
  expect(getPendingBotReplyQuote(composerKey)).toEqual(quote);
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.quote.remove' }));
  expect(getPendingBotReplyQuote(composerKey)).toBeNull();
});

it('hides activity attachment banner when quoting an archived activity', () => {
  const archivedQuote = { clientId: 'archived-reply', role: 'assistant', excerpt: 'Archived reply', activityRootId: 'archived-root' } as const;
  setPendingBotReplyQuote(composerKey, archivedQuote);
  render(<ComposerPreview />);
  expect(screen.getByText('Archived reply')).toBeTruthy();
  expect(screen.queryByText(/bots\.duplex\.quoteSource/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.duplex.detachActivity' })).toBeNull();
});
