import { useEffect, useId, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { preloadLocalCatalogSnapshot, refreshLocalCatalogSnapshot, startLocalCatalogRecovery } from '@/lib/localCatalogSnapshot';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { BotModelChainEditor } from './BotModelChainEditor';
import { getBotRouterModel, resetBotRouterModel, setBotRouterModel } from './botStore';
import type { BotModelRoute } from '../../../shared/botModelChain';

export function AgentBotMainChatModelControl({ botId, disabled, composer }: {
  botId: string;
  disabled?: boolean;
  composer?: ComponentProps<typeof BotModelChainEditor>['composer'];
}) {
  const { t } = useTranslation();
  const scopeId = useId();
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const [route, setRoute] = useState<BotModelRoute | null>(null);
  const [loaded, setLoaded] = useState(false);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const saveSeq = useRef(0);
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
  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    void getBotRouterModel(botId).then((next) => {
      if (cancelled) return;
      setRoute(next);
      setLoaded(true);
    }, () => {
      if (!cancelled) setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [botId, ownerGeneration]);
  const save = (next: BotModelRoute | null) => {
    const seq = ++saveSeq.current;
    setRoute(next);
    saveQueue.current = saveQueue.current.then(async () => {
      if (next) await setBotRouterModel(botId, next);
      else await resetBotRouterModel(botId);
    }).catch(async () => {
      if (seq !== saveSeq.current) return;
      toast.error(t('newChat.pluginEngines.modelChangeFailed'));
      try {
        const saved = await getBotRouterModel(botId);
        if (seq === saveSeq.current) setRoute(saved);
      } catch {
      }
    });
  };
  const control = <BotModelChainEditor
    localOnly
    allowPluginEngines={false}
    allowModelGroups={false}
    allowFastMode={false}
    disabled={disabled || !loaded}
    composer={composer}
    value={route ? [route] : []}
    onChange={routes => save(routes[0] ?? null)}
    followOption={{
      active: !route,
      label: t('bots.model.followsDefault'),
      onSelect: () => save(null),
    }}
  />;
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-0" role="group" aria-labelledby={scopeId}>
      <span id={scopeId} className="shrink-0 text-10 text-[var(--text-secondary)]">{t('bots.model.mainChat')}</span>
      <div className="min-w-0">{control}</div>
    </div>
  );
}
