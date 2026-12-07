/**
 * 伙伴私聊的引用回复（docs/product-rules/cindy-bots-runtime.md「私聊引用回复」）：输入框上方等待发出的
 * 引用，以及把引用落成与群聊同一个引用块的显示数据。
 */
import { useCallback, useSyncExternalStore } from 'react';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';

import { isFeishuIm, resolveUserDisplayText } from '@/components/chat/userMessageDisplayText';
import type { ChatMessage } from '@/lib/makerChatStore';
import { clearDraft, getDraft, saveDraft, subscribeDraftContent, type ComposerDraft } from '@/lib/composerDraftStore';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { BotGroupQuoteDisplay } from '../../../shared/botGroupChat';
import { chatReplyQuoteExcerpt, type ChatReplyQuote } from '../../../shared/chatReplyQuote';

// The quote has an independent lifetime: the text editor can clear its
// optimistic snapshot before the accepted reply consumes this reference.
const quoteDraftKey = (composerKey: string) => `${composerKey}:bot-reply-quote`;
export type PendingBotReplyQuote = NonNullable<ComposerDraft['botReplyQuote']>;

export function setPendingBotReplyQuote(composerKey: string, quote: PendingBotReplyQuote | null): void {
  const key = quoteDraftKey(composerKey);
  if (quote) saveDraft(key, { text: null, attachments: [], botReplyQuote: quote });
  else if (getDraft(key)) clearDraft(key);
}

export function getPendingBotReplyQuote(composerKey: string | null | undefined): PendingBotReplyQuote | null {
  return composerKey ? getDraft(quoteDraftKey(composerKey))?.botReplyQuote ?? null : null;
}

/** Drop the quote that was just sent, unless another one replaced it meanwhile. */
export function clearSentBotReplyQuote(composerKey: string, sent: ChatReplyQuote): void {
  if (getPendingBotReplyQuote(composerKey) === sent) setPendingBotReplyQuote(composerKey, null);
}

export function usePendingBotReplyQuote(composerKey: string | null | undefined): PendingBotReplyQuote | null {
  const { dataOwnerId } = getDataOwnerGeneration();
  const subscribe = useCallback((listener: () => void) =>
    composerKey ? subscribeDraftContent(quoteDraftKey(composerKey), listener) : () => {}, [composerKey, dataOwnerId]);
  return useSyncExternalStore(subscribe, () => getPendingBotReplyQuote(composerKey), () => null);
}

export function quotedBotActivityRoot(quote: PendingBotReplyQuote, getMessage: (id: string) => ChatMessage | undefined) {
  const message = getMessage(quote.clientId);
  const binding = message?.buddyParallel
    ?? (message?.replyToClientId ? getMessage(message.replyToClientId)?.buddyParallel : undefined);
  return binding?.surface === 'agent-duplex' ? binding.rootId : quote.activityRootId;
}

type QuotableMessage = Pick<ChatMessage, 'clientId' | 'role' | 'content' | 'images' | 'files' | 'automationOrigin' | 'hookSource'>;

/** The text the user reads: a companion reply's components as their visible text, not their source. */
function readableText(message: QuotableMessage): string {
  if (message.role === 'assistant') return richAnswerText(message.content);
  if (isFeishuIm(message.hookSource?.im)) return resolveUserDisplayText(message);
  return message.automationOrigin?.kind === 'session' && !message.hookSource
    ? forwardedRequestDisplayText(message.content) : message.content;
}

function attachmentSummary(message: QuotableMessage | undefined): { count: number; name: string | null } {
  const names = [
    ...(message?.images ?? []).map((image) => ('originalName' in image ? image.originalName : undefined)),
    ...(message?.files ?? []).map((file) => file.name),
  ].filter((name): name is string => typeof name === 'string' && name.length > 0);
  return { count: names.length, name: names[0] ?? null };
}

/** The quote a reply on `message` carries; only user and companion messages can be quoted. */
export function botReplyQuoteFor(message: QuotableMessage): ChatReplyQuote | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const excerpt = chatReplyQuoteExcerpt(readableText(message));
  const attachments = attachmentSummary(message);
  return { clientId: message.clientId, role: message.role, excerpt: excerpt || attachments.name || '' };
}

/**
 * How a private-chat quote reads now: from the original while it is loaded in this chat,
 * otherwise from the snapshot taken when the quote was sent.
 */
export function botReplyQuoteDisplay(
  quote: ChatReplyQuote,
  original: QuotableMessage | undefined,
  names: { owner: string; companion: string },
): BotGroupQuoteDisplay {
  const authorName = quote.role === 'assistant' ? names.companion : names.owner;
  if (!original) {
    return { state: 'snapshot', authorName, excerpt: quote.excerpt, attachmentCount: 0, attachmentName: null };
  }
  const attachments = attachmentSummary(original);
  return {
    state: 'live',
    authorName,
    excerpt: chatReplyQuoteExcerpt(readableText(original)),
    attachmentCount: attachments.count,
    attachmentName: attachments.name,
  };
}
