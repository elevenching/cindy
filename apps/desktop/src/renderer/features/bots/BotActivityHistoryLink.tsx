import { History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toggleBotActivityTab } from '@/features/right-sidebar/lib/openTopicTab';

export function BotActivityHistoryLink({ botId, sessionId, onClose }: {
  botId: string;
  sessionId: string;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-testid="bot-glance-activity-history"
      className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      onClick={() => {
        onClose?.();
        void toggleBotActivityTab({ botId, rootSessionId: sessionId, rightSidebarCollapsed: false, visibleTabId: null });
      }}
    >
      <History size={14} aria-hidden />
      {t('bots.activity.title')}
    </button>
  );
}
