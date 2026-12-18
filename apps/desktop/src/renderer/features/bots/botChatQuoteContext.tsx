import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

import type { ChatMessage } from '@/lib/makerChatStore';
import type { ChatReplyQuote } from '../../../shared/chatReplyQuote';

export interface BotChatQuoteValue {
  sessionId: string;
  messageSessionId?: string;
  agentBotId?: string;
  names: { owner: string; companion: string };
  getMessage: (clientId: string) => ChatMessage | undefined;
  isFirstAgentBotReplyFor?: (assistantClientId: string, rootId: string, inputId: string) => boolean;
  isFirstReplyFor: (assistantClientId: string, replyToClientId: string) => boolean;
  showReplyTargets: boolean;
  quote?: (quote: ChatReplyQuote) => void;
  locate: (clientId: string) => void;
  locateGoalReference?: (goalId: string) => void;
}

const BotChatQuoteContext = createContext<BotChatQuoteValue | null>(null);

export function BotChatQuoteProvider({ value, children }: { value: BotChatQuoteValue | null; children: ReactNode }) {
  return <BotChatQuoteContext.Provider value={value}>{children}</BotChatQuoteContext.Provider>;
}

export function useBotChatQuote(sessionId: string | undefined): BotChatQuoteValue | null {
  const value = useContext(BotChatQuoteContext);
  return value && sessionId && (value.sessionId === sessionId || value.messageSessionId === sessionId) ? value : null;
}
