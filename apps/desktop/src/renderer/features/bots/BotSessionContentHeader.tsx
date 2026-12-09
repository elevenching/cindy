import { useMemo } from 'react';
import { Settings2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import {
  useRightSidebarHost,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { useRegisterContentHeader } from '../feature-context';
import { BotAddToGroupMenu } from './BotAddToGroupMenu';
import { BotAvatar } from './BotAvatar';
import { BotChatContentActions } from './BotChatContentActions';
import { BotGlanceButton } from './BotGlancePopover';
import { preloadBotSettingsDrawer } from './botRoutePreload';
import { useCompanionCloud } from './companionCloudStore';

export interface BotChatIdentity {
  id: string;
  templateId?: string;
  deviceId?: string;
  deviceName?: string;
  sessionId?: string | null;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
  canonicalChat?: boolean;
  workMode?: 'agent-duplex';
}

function useOpenBotSettings() {
  const navigate = useNavigate();
  const location = useLocation();
  return () => {
    const search = new URLSearchParams(location.search);
    search.set('settings', '1');
    navigate(`${location.pathname}?${search.toString()}`);
  };
}

function BotSessionActions({
  bot,
  rightSidebarHost,
  activitiesUnavailable,
}: {
  bot: BotChatIdentity;
  rightSidebarHost?: RightSidebarHostBridge | null;
  activitiesUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  const cloud = useCompanionCloud();
  const homeKnown =
    cloud.enabled &&
    cloud.actors.some((actor) => actor.externalId === bot.id && !!actor.homeDeviceId);
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 text-[hsl(var(--titlebar-icon))]">
      {bot.canonicalChat && !bot.deviceId ? <BotAddToGroupMenu botId={bot.id} /> : null}
      {bot.sessionId ? (
        <BotGlanceButton bot={bot} cloudHome={homeKnown} rightSidebarHost={rightSidebarHost} activitiesUnavailable={activitiesUnavailable} />
      ) : null}
      <ChromeIconButton
        tooltip={t('bots.settings')}
        onClick={openSettings}
        onMouseEnter={preloadBotSettingsDrawer}
        onFocus={preloadBotSettingsDrawer}
        aria-label={t('bots.settings')}
        className="shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        style={WINDOW_NO_DRAG_STYLE}
      >
        <Settings2 size={15} aria-hidden />
      </ChromeIconButton>
    </div>
  );
}

export function BotSessionContentHeader({
  bot,
  showActions = true,
  rightSidebarHost,
  activitiesUnavailable,
}: {
  bot: BotChatIdentity;
  showActions?: boolean;
  rightSidebarHost?: RightSidebarHostBridge | null;
  activitiesUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  const openSettings = useOpenBotSettings();
  return (
    <div
      data-testid="bot-session-content-header"
      className="flex h-full w-full min-w-0 items-center gap-2 pr-2"
    >
      <button
        type="button"
        onClick={openSettings}
        onMouseEnter={preloadBotSettingsDrawer}
        onFocus={preloadBotSettingsDrawer}
        title={bot.deviceName || t('bots.settings')}
        className="flex min-w-0 items-center gap-2 rounded-full px-2 py-1 text-13 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
        style={WINDOW_NO_DRAG_STYLE}
      >
        <BotAvatar bot={bot} size="xs" />
        <span className="min-w-0 truncate">{bot.name}</span>
      </button>
      {showActions && <BotSessionActions bot={bot} rightSidebarHost={rightSidebarHost} activitiesUnavailable={activitiesUnavailable} />}
    </div>
  );
}

export function BotSessionContentHeaderRegistration(props: { bot: BotChatIdentity; activitiesUnavailable?: boolean }) {
  const { bot, activitiesUnavailable } = props;
  const rightSidebarHost = useRightSidebarHost();
  const actionsInContent = window.electronAPI?.platform === 'win32';
  useRegisterContentHeader(useMemo(
    () => (
      <BotSessionContentHeader
        bot={bot}
        showActions={!actionsInContent}
        rightSidebarHost={rightSidebarHost}
        activitiesUnavailable={activitiesUnavailable}
      />
    ),
    [bot, actionsInContent, rightSidebarHost, activitiesUnavailable],
  ));
  return actionsInContent ? (
    <BotChatContentActions>
      <BotSessionActions bot={bot} rightSidebarHost={rightSidebarHost} activitiesUnavailable={activitiesUnavailable} />
    </BotChatContentActions>
  ) : null;
}
