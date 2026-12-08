/**
 * 伙伴私聊的引用块（docs/product-rules/cindy-bots-runtime.md「私聊引用回复」「回复对应的消息」），
 * 与群聊引用回复同一组件：用户消息里的引用、伙伴回复上方「回复对应的消息」、输入框上方等待发出的引用。
 */
import { useTranslation } from 'react-i18next';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { ChatReplyQuote } from '../../../shared/chatReplyQuote';
import { BotGroupQuoteBlock, BotGroupQuotePreview } from './BotGroupQuote';
import type { BotChatQuoteValue } from './botChatQuoteContext';
import { botReplyQuoteDisplay, botReplyQuoteFor, quotedBotActivityRoot, setPendingBotReplyQuote, type PendingBotReplyQuote } from './botDmQuote';
import { useAgentBotActivities } from './useAgentBotActivities';

/** The quote an owner message carries, above its text; clicking goes to the original. */
export function BotChatQuoteInBubble({ quote, context, align = 'right' }: {
  quote: ChatReplyQuote;
  context: BotChatQuoteValue;
  align?: 'left' | 'right';
}) {
  const display = botReplyQuoteDisplay(quote, context.getMessage(quote.clientId), context.names);
  return <BotGroupQuoteBlock display={display} align={align} onLocate={() => context.locate(quote.clientId)} />;
}

/** A message the companion's reply can point back to: a visible message the owner typed. */
function isOwnerMessage(message: ChatMessage | undefined): message is ChatMessage {
  return !!message && message.role === 'user' && !message.isSyntheticTrigger && !message.automationOrigin
    && !message.hookSource && !message.blockedByGhost;
}

/**
 * 「回复对应的消息」: above the first reply of a turn, the owner message that turn answers.
 * Only with the setting on, only when that message is loaded here; nothing for older replies
 * that never recorded it.
 */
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
      const quote = isOwnerMessage(original) ? botReplyQuoteFor(original) : undefined;
      return quote ? [{ target, display: botReplyQuoteDisplay(quote, original, context.names) }] : [];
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

/** The quote waiting above the composer; removing it keeps whatever was typed. */
export function BotChatQuoteComposerPreview({ composerKey, quote, getMessage, names, agentBot, supplementing }: {
  composerKey: string;
  quote: PendingBotReplyQuote;
  getMessage: (clientId: string) => ChatMessage | undefined;
  names: BotChatQuoteValue['names'];
  agentBot?: { botId: string; sessionId: string };
  supplementing?: boolean;
}) {
  const { t } = useTranslation();
  const rootId = agentBot && !quote.detachActivity && !supplementing ? quotedBotActivityRoot(quote, getMessage) : undefined;
  const { rows } = useAgentBotActivities(agentBot?.botId ?? '', agentBot?.sessionId ?? '', rootId, Boolean(rootId));
  const activity = rootId ? rows?.find(row => row.rootId === rootId && row.canSupplement) : undefined;
  return (
    <div className="px-3 py-2">
      {activity && (
        <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 text-12 text-[var(--text-secondary)]">
          <span className="min-w-0 truncate" title={activity.title}>
            {t('bots.duplex.quoteSource', { title: activity.title || t('bots.activity.title') })}
          </span>
          <button type="button" className="shrink-0 rounded px-1.5 py-0.5 underline hover:bg-[var(--surface-hover)]"
            onClick={() => setPendingBotReplyQuote(composerKey, { ...quote, detachActivity: true })}>
            {t('bots.duplex.detachActivity')}
          </button>
        </div>
      )}
      <BotGroupQuotePreview display={botReplyQuoteDisplay(quote, getMessage(quote.clientId), names)}
        onRemove={() => setPendingBotReplyQuote(composerKey, null)} />
    </div>
  );
}
