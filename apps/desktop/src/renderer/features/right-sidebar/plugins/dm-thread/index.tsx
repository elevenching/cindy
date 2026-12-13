import { lazy } from 'react';
import { useBotProfiles } from '@/features/bots/botStore';
import { MessagesSquare } from 'lucide-react';
import {
  hydrateDmThreadTabState,
  type DmThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const DmThreadTabBody = lazy(() =>
  import('./DmThreadTabBody').then((module) => ({ default: module.DmThreadTabBody })),
);

const dmThreadPlugin: TabKindPlugin<DmThreadTabState> = {
  kind: 'dm-thread',
  menu: {
    kind: 'dm-thread',
    labelKey: 'bots.groupChat.server.topic',
    icon: MessagesSquare,
    order: 22,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: ({ state, t }) => {
    const bot = useBotProfiles().find(item => item.id === state.botId);
    if (state.activity) return bot?.name
      ? <>{bot.name} {t('bots.activity.title')}</>
      : <>{t('bots.activity.title')}</>;
    return <>{state.title || t('bots.groupChat.server.topic')}</>;
  },
  TabPillIcon: () => <MessagesSquare size={13} />,
  TabBody: DmThreadTabBody,
  defaultState: () => ({ botId: '', rootSessionId: '', rootClientId: '' }),
  hydrateState: hydrateDmThreadTabState,
  serializeState: hydrateDmThreadTabState,
};

registerTabKind(dmThreadPlugin as unknown as TabKindPlugin, import.meta.hot);
