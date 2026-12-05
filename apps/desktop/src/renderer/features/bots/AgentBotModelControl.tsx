import { useEffect, useMemo, useSyncExternalStore, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { BotModelChainEditor } from './BotModelChainEditor';
import { getBotProfiles, getEffectiveBotModelChain, subscribeBotGlobalModel, updateBotProfile, useBotProfiles } from './botStore';
import {
  capabilitiesFollowingDefault,
  capabilitiesWithModelChain,
  createBuddyModelSaveQueue,
  displayedModelChain,
  modelSelectionPatch,
} from './botModelChainPatch';

export function AgentBotModelControl({ botId, disabled, composer }: {
  botId: string;
  disabled?: boolean;
  composer?: ComponentProps<typeof BotModelChainEditor>['composer'];
}) {
  const { t } = useTranslation();
  const bot = useBotProfiles().find(profile => profile.id === botId);
  useSyncExternalStore(subscribeBotGlobalModel, () => JSON.stringify(getEffectiveBotModelChain()));
  const queue = useMemo(() => createBuddyModelSaveQueue({
    async save(id, chain) {
      const current = getBotProfiles().find(profile => profile.id === id);
      if (!current) return;
      const next = chain
        ? capabilitiesWithModelChain(current.capabilities, chain)
        : capabilitiesFollowingDefault(current.capabilities, getEffectiveBotModelChain());
      if (next) await updateBotProfile(id, {
        capabilities: modelSelectionPatch(current.capabilities, next),
        acceptModelSelection: true,
      });
    },
    onError: () => toast.error(t('newChat.pluginEngines.modelChangeFailed')),
  }), [t]);
  useEffect(() => () => queue.dispose(), [queue]);
  if (!bot) return null;
  return <BotModelChainEditor localOnly disabled={disabled} closeOnGroupSelect composer={composer}
    value={displayedModelChain(bot.capabilities, getEffectiveBotModelChain()).slice(0, 1)}
    onChange={routes => queue.enqueue(botId, routes.slice(0, 1))}
    onRestoreDefault={bot.capabilities.modelChainOverride === null ? undefined : () => queue.enqueue(botId, null)} />;
}
