import { useEffect, useId, useMemo, useSyncExternalStore, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { preloadLocalCatalogSnapshot, refreshLocalCatalogSnapshot, startLocalCatalogRecovery } from '@/lib/localCatalogSnapshot';
import { isSidebarWindow } from '@/lib/sidebarWindow';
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

export function AgentBotModelControl({ botId, disabled, composer, showScope }: {
  botId: string;
  disabled?: boolean;
  showScope?: boolean;
  composer?: ComponentProps<typeof BotModelChainEditor>['composer'];
}) {
  const { t } = useTranslation();
  const scopeId = useId();
  const bot = useBotProfiles().find(profile => profile.id === botId);
  const ownerGeneration = useOptionalDataOwnerGeneration();
  useEffect(() => {
    if (!isSidebarWindow()) return;
    const maker = window.electronAPI.maker;
    const refresh = () => { void refreshLocalCatalogSnapshot(); };
    const stopRecovery = startLocalCatalogRecovery();
    const stopProviders = maker.onProvidersChanged(refresh);
    const stopAgents = maker.onAgentsChanged(refresh);
    void preloadLocalCatalogSnapshot();
    return () => {
      stopRecovery();
      stopProviders();
      stopAgents();
    };
  }, [ownerGeneration]);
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
  const control = <BotModelChainEditor localOnly disabled={disabled} closeOnGroupSelect composer={composer}
    value={displayedModelChain(bot.capabilities, getEffectiveBotModelChain()).slice(0, 1)}
    onChange={routes => queue.enqueue(botId, routes.slice(0, 1))}
    onRestoreDefault={bot.capabilities.modelChainOverride === null ? undefined : () => queue.enqueue(botId, null)} />;
  if (!showScope) return control;
  return <div className="flex min-w-0 items-center gap-1" role="group" aria-labelledby={scopeId} title={t('bots.activity.modelScopeHint')}>
    {control}
    <span id={scopeId} className="shrink-0 text-10 text-[var(--text-secondary)]">{t('bots.activity.modelScope')}</span>
  </div>;
}
