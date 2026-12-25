import type { ChatMessage } from '@/lib/makerChatStore';
import { parallelBuddyTarget } from '../../../shared/buddyParallelDm';
import type { ChatReplyQuote } from '../../../shared/chatReplyQuote';
import { BotGroupQuoteBlock, BotGroupQuotePreview } from './BotGroupQuote';
import type { BotChatQuoteValue } from './botChatQuoteContext';
import { botReplyQuoteDisplay, botReplyQuoteFor, setPendingBotReplyQuote, type PendingBotReplyQuote } from './botDmQuote';

export function BotChatQuoteInBubble({ quote, context, align = 'right' }: {
  quote: ChatReplyQuote;
  context: BotChatQuoteValue;
  align?: 'left' | 'right';
}) {
  const display = botReplyQuoteDisplay(quote, context.getMessage(quote.clientId), context.names);
  return <BotGroupQuoteBlock display={display} align={align} onLocate={() => context.locate(quote.clientId)} />;
}

function isOwnerMessage(message: ChatMessage | undefined): message is ChatMessage {
  return !!message && message.role === 'user' && !message.isSyntheticTrigger && !message.automationOrigin
    && !message.hookSource && !message.blockedByGhost;
}

export function BotChatReplyTarget({ message, context, agentBotReplySourceIds, agentBotActivityId }: {
  message: Pick<ChatMessage, 'clientId' | 'replyToClientId'>;
  agentBotReplySourceIds?: readonly string[];
  agentBotActivityId?: string;
  context: BotChatQuoteValue;
}) {
  const sourceIds = agentBotReplySourceIds ?? (agentBotActivityId && message.replyToClientId ? [message.replyToClientId] : []);
  if (sourceIds.length) {
    const quotes = [...new Set(sourceIds)].flatMap(target => {
      if (agentBotActivityId && context.isFirstAgentBotReplyFor
        && !context.isFirstAgentBotReplyFor(message.clientId, agentBotActivityId, target)) return [];
      const original = context.getMessage(target);
      const slicedPart = agentBotActivityId && original?.role === 'user'
        ? parallelBuddyTarget(original.buddyParallel, agentBotActivityId)?.assignment?.text
          ?? parallelBuddyTarget(original.buddyParallel, agentBotActivityId)?.part?.trim()
        : undefined;
      const source = original && slicedPart ? { ...original, content: slicedPart } : original;
      const quote = isOwnerMessage(source) ? botReplyQuoteFor(source) : undefined;
      return quote ? [{ target, display: botReplyQuoteDisplay(quote, source, context.names) }] : [];
    });
    if (!quotes.length) return null;
    return <div className="mb-1.5 flex min-w-0 max-w-full flex-col">
      {quotes.map(({ target, display }) => (
        <div key={target} data-bot-reply-target={target} className="min-w-0">
          <BotGroupQuoteBlock display={display} compact={quotes.length > 1} onLocate={() => context.locate(target)} />
        </div>
      ))}
    </div>;
  }
  if (agentBotActivityId) return null;
  const target = message.replyToClientId;
  if (!target || (!context.showReplyTargets && !target.startsWith('buddy-parallel:'))) return null;
  const original = context.getMessage(target);
  if (!isOwnerMessage(original) || !context.isFirstReplyFor(message.clientId, target)) return null;
  const quote = botReplyQuoteFor(original);
  if (!quote) return null;
  return (
    <div data-bot-reply-target={target} className="mb-1.5 flex min-w-0 max-w-full">
      <BotGroupQuoteBlock display={botReplyQuoteDisplay(quote, original, context.names)}
        onLocate={() => context.locate(target)} />
    </div>
  );
}

export function BotChatQuoteComposerPreview({ composerKey, quote, getMessage, names, onLocate }: {
  composerKey: string;
  quote: PendingBotReplyQuote;
  getMessage: (clientId: string) => ChatMessage | undefined;
  names: BotChatQuoteValue['names'];
  onLocate?: () => void;
}) {
  return (
    <div className="px-3 py-2">
      <BotGroupQuotePreview display={botReplyQuoteDisplay(quote, getMessage(quote.clientId), names)}
        onLocate={onLocate}
        onRemove={() => setPendingBotReplyQuote(composerKey, null)} />
    </div>
  );
}
