import { useBotProfiles } from '@/features/bots/botStore';
import { lazy } from 'react';
import { LayoutGrid } from 'lucide-react';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';
import { hydrateBotGlanceTabState, type BotGlanceTabState } from '../../lib/openBotGlanceTab';

const BotGlanceTabBody = lazy(() =>
  import('./BotGlanceTabBody').then((module) => ({ default: module.BotGlanceTabBody })),
);

function BotGlanceTabPillTitle({ state, t }: { state: BotGlanceTabState; t: TFunction }) {
  const hydrated = hydrateBotGlanceTabState(state);
  const profile = useBotProfiles().find(item => item.id === hydrated.botId);
  if (!hydrated.deviceId && profile?.capabilities?.workMode === 'agent-duplex') {
    return <>{profile.name} {t('bots.activity.taskTab')}</>;
  }
  return <>{hydrated.botName || t('bots.glance.tabTitle')}</>;
}

const plugin: TabKindPlugin<BotGlanceTabState> = {
  kind: 'bot-glance',
  menu: {
    kind: 'bot-glance',
    labelKey: 'bots.glance.tabTitle',
    icon: LayoutGrid,
    order: 17,
    enabled: true,
    hiddenFromMenu: true,
    singleton: true,
    detachable: false,
  },
  TabPillTitle: BotGlanceTabPillTitle,
  TabBody: BotGlanceTabBody,
  defaultState: () => ({ botId: '' }),
  hydrateState: hydrateBotGlanceTabState,
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
