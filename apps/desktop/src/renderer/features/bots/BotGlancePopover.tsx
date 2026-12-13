import { beginSidebarSelection } from '@/features/right-sidebar/lib/sidebarSelection';
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Check, ChevronDown, LayoutGrid, Monitor } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isCloudDeviceId } from '@cindy/device-link';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  useRightSidebarCollapsed,
  useRightSidebarDetached,
  useRightSidebarHost,
  useRightSidebarVisibleTabId,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { ensureBotGlanceOverviewTab, toggleBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { toggleBotActivityTab } from '@/features/right-sidebar/lib/openTopicTab';
import { getBucket as getSidebarTabBucket, subscribe as subscribeSidebarTabs } from '@/features/right-sidebar/store';
import { Tip } from '@/components/ui/tooltip';
import '@/components/ui/button.css';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { cn } from '@/lib/utils';
import { hydrateDmThreadTabState } from './botGroupSidebarSession';
import { isBotKnownOffline } from './BotConnectionStatus';
import type { HomeSwitch } from './BotHomeComputerSetting';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotProfiles, useBotUnreadCounts } from './botStore';
import { cloudRemoteBots, withoutCloudCompanions, withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { cindyDeviceKey, cindyDeviceOptions, isCindyDeviceBot } from './cindyDeviceRoster';
import { useRemoteBots } from './useRemoteBots';
import { useAgentBotActivities } from './useAgentBotActivities';

function useToggle(): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  return [open, () => setOpen((value) => !value)];
}

const ROW_BUTTON_CLASS = 'select-none outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

function Row({
  icon,
  title,
  meta,
  inlineMeta = false,
  trailing,
  muted = false,
  onClick,
  onContextMenu,
  onKeyDown,
  testId,
}: {
  icon?: ReactNode;
  title: string;
  meta?: string;
  inlineMeta?: boolean;
  trailing?: ReactNode;
  muted?: boolean;
  onClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  testId?: string;
}) {
  const body = (
    <>
      {icon ? (
        <span className="flex w-5 shrink-0 justify-center text-[var(--text-secondary)]">{icon}</span>
      ) : null}
      <span className={cn('min-w-0 flex-1', inlineMeta && 'flex items-baseline gap-2')}>
        <span
          title={title}
          className={cn(
            'block min-w-0 truncate text-13 leading-5',
            inlineMeta && 'flex-1',
            muted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
          )}
        >
          {title}
        </span>
        {meta ? <span title={meta} className={cn('block truncate text-12 leading-4 text-[var(--text-tertiary)]', inlineMeta && 'max-w-[40%] shrink-0')}>{meta}</span> : null}
      </span>
      {trailing ? <span className="flex shrink-0 items-center gap-1.5 pl-2 text-12 text-[var(--text-secondary)]">{trailing}</span> : null}
    </>
  );
  const className = 'flex min-h-8 w-full items-center gap-3 rounded-lg px-2 py-1 text-left';
  if (!onClick)
    return (
      <div data-testid={testId} className={className}>
        {body}
      </div>
    );
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      aria-haspopup={onContextMenu ? 'menu' : undefined}
      className={cn(className, ROW_BUTTON_CLASS)}
    >
      {body}
    </button>
  );
}

function FoldRow({ label, open, onClick, indent, disabled, className }: {
  label: string; open: boolean; onClick: () => void; indent: boolean; disabled?: boolean; className?: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex min-h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-12 text-[var(--text-tertiary)] outline-none',
        'hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
        indent && 'pl-10',
        className,
      )}
    >
      <span>{label}</span>
      <ChevronDown size={12} className={cn('shrink-0 transition-transform duration-150', open && 'rotate-180')} />
    </button>
  );
}

interface ComputerRowModel {
  key: string;
  name: string;
  current: boolean;
  online: boolean;
  unread?: boolean;
  outdated?: boolean;
  onSelect?: () => void;
}

function ComputerRows({ rows }: { rows: ComputerRowModel[] }) {
  const { t } = useTranslation();
  const [showOffline, toggleOffline] = useToggle();
  const current = rows.filter((row) => row.current);
  const online = rows.filter((row) => !row.current && row.online);
  const offline = rows.filter((row) => !row.current && !row.online);
  const render = (row: ComputerRowModel) => (
    <Row
      key={row.key}
      testId="bot-glance-computer"
      icon={<Monitor size={16} />}
      title={row.name}
      muted={!row.current && !row.online}
      meta={row.current ? t('bots.glance.runningHere')
        : row.outdated ? t(isCloudDeviceId(row.key) ? 'bots.cloud.projectUnavailableMeta' : 'bots.cloud.targetOutdatedMeta')
        : row.online ? t('bots.glance.online') : t('bots.glance.offline')}
      inlineMeta={!row.outdated}
      trailing={
        row.current ? (
          <Check size={14} className="text-[var(--text-primary)]" aria-label={t('bots.glance.current')} />
        ) : row.unread ? (
          <span aria-label={t('bots.devicePicker.unread')} className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />
        ) : null
      }
      onClick={!row.current && row.online ? row.onSelect : undefined}
    />
  );
  return (
    <>
      {current.map(render)}
      {online.map(render)}
      {offline.length > 0 ? (
        <FoldRow
          indent
          open={showOffline}
          onClick={toggleOffline}
          label={t('bots.glance.offlineCount', { count: offline.length })}
        />
      ) : null}
      {showOffline ? offline.map(render) : null}
    </>
  );
}

function CloudComputers({
  bot,
  open,
  state,
  onClose,
}: {
  bot: BotChatIdentity;
  open: boolean;
  state: HomeSwitch;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const loaded = useRef(false);
  useEffect(() => {
    if (open && !loaded.current) {
      loaded.current = true;
      state.load();
    }
    if (!open) loaded.current = false;
  }, [open]);
  const targets = state.choices && state.choices.mode !== 'unavailable' ? state.choices.targets : [];
  const rows: ComputerRowModel[] = [
    { key: `home:${state.home ?? ''}`, name: state.homeName, current: true, online: true },
    ...targets
      .filter((target) => target.deviceId !== state.home)
      .map((target) => ({
        key: target.deviceId,
        name: state.targetName(target),
        current: false,
        online: target.online,
        ...(target.outdated ? { outdated: true } : {}),
        onSelect: () => {
          onClose();
          state.setError(null);
          state.setPending(target);
        },
      })),
  ];
  return (
    <>
      <ComputerRows rows={rows} />
      {state.choicesFailed ? (
        <p className="px-2 pb-1 text-12 text-[var(--text-tertiary)]">{t('bots.cloud.devicesFailed')}</p>
      ) : !state.movable ? (
        <p className="px-2 pb-1 text-12 text-[var(--text-tertiary)]">{t('bots.cloud.resumeToMove', { name: bot.name })}</p>
      ) : null}
    </>
  );
}

function useCindyComputerRows(bot: BotChatIdentity, enabled: boolean): ComputerRowModel[] | null {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloud = useCompanionCloud();
  const bots = withoutCloudCompanions(withoutShadowedBots(useBotProfiles(), cloud), cloud);
  const remoteBots = withoutCloudCompanions(cloudRemoteBots(cloud, useRemoteBots()), cloud);
  const devices = useDeviceLinkDeviceList();
  const unread = useBotUnreadCounts();
  if (!enabled) return null;
  const options = cindyDeviceOptions(bots, remoteBots, devices ?? [], unread, t('bots.cloud.thisComputer'));
  const currentKey = cindyDeviceKey(bot);
  if (options.length < 2 || !options.some((option) => option.key === currentKey)) return null;
  return options.map((option) => ({
    key: option.key,
    name: option.deviceName || option.label,
    current: option.key === currentKey,
    online: !isBotKnownOffline(option.online, 'deviceId' in option.bot ? option.bot.connectionKnown : undefined),
    unread: option.unread,
    onSelect: () => {
      beginSidebarSelection();
      navigate(option.route);
    },
  }));
}

export function BotGlanceComputers({
  bot,
  open,
  cloudHome,
  homeSwitch,
  onClose,
}: {
  bot: BotChatIdentity;
  open: boolean;
  cloudHome: boolean;
  homeSwitch: HomeSwitch;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const cindyRows = useCindyComputerRows(bot, !cloudHome && isCindyDeviceBot(bot));
  if (cloudHome) return <CloudComputers bot={bot} open={open} state={homeSwitch} onClose={onClose} />;
  if (cindyRows) return <ComputerRows rows={cindyRows} />;
  const selfName = devices?.find((device) => device.isSelf)?.name?.trim();
  const name = bot.deviceId
    ? bot.deviceName?.trim() || t('bots.cloud.unknownDevice')
    : selfName || t('bots.cloud.thisComputer');
  return <ComputerRows rows={[{ key: bot.deviceId ?? 'local', name, current: true, online: true }]} />;
}

export function BotGlanceButton({
  bot,
  cloudHome,
  rightSidebarHost: hostProp,
  activitiesUnavailable,
}: {
  bot: BotChatIdentity;
  cloudHome: boolean;
  rightSidebarHost?: RightSidebarHostBridge | null;
  activitiesUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  const contextHost = useRightSidebarHost();
  const rightSidebarHost = hostProp ?? contextHost;
  const rightSidebarDetached = useRightSidebarDetached(rightSidebarHost);
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
  const sessionId = bot.sessionId ?? '';
  const isAgentBot = Boolean(sessionId && bot.canonicalChat && bot.workMode === 'agent-duplex'
    && !bot.deviceId && !activitiesUnavailable);
  const activities = useAgentBotActivities(bot.id, sessionId, undefined, isAgentBot);
  const waiting = activities.rows?.filter(row => row.state === 'waiting').length ?? 0;
  const activeCount = waiting + (activities.rows?.filter(row => row.state === 'running').length ?? 0);
  const visibleTabId = useRightSidebarVisibleTabId(rightSidebarHost, sessionId);
  const sidebarBucket = useSyncExternalStore(
    (listener) =>
      rightSidebarHost && sessionId
        ? subscribeSidebarTabs((changedId) => {
            if (changedId === sessionId) listener();
          })
        : () => {},
    () => (rightSidebarHost && sessionId ? getSidebarTabBucket(sessionId) : null),
    () => null,
  );
  const ensuredSessionRef = useRef<string | null>(null);
  const botIdentityRef = useRef(bot);
  botIdentityRef.current = bot;
  useEffect(() => {
    if (!rightSidebarHost || rightSidebarDetached || rightSidebarCollapsed || !sessionId) {
      if (rightSidebarCollapsed || rightSidebarDetached) ensuredSessionRef.current = null;
      return;
    }
    if (ensuredSessionRef.current === sessionId) return;
    ensuredSessionRef.current = sessionId;
    const currentBot = botIdentityRef.current;
    const availabilityInput = rightSidebarHost.getTabAvailabilityInput?.(sessionId) ?? undefined;
    void ensureBotGlanceOverviewTab({
      sessionId,
      bot: currentBot,
      ...(availabilityInput ? { availabilityInput } : {}),
    });
  }, [rightSidebarCollapsed, rightSidebarDetached, rightSidebarHost, sessionId]);
  if (!sessionId) return null;
  const label = activeCount
    ? `${t('bots.glance.open', { name: bot.name })} · ${t('bots.duplex.active', { count: activeCount })}`
    : t('bots.glance.open', { name: bot.name });
  const activeTabId = visibleTabId === undefined ? sidebarBucket?.activeTabId : visibleTabId;
  const activeTab = sidebarBucket?.tabs.find((tab) => tab.id === activeTabId);
  const panelActive = !rightSidebarDetached && !rightSidebarCollapsed && (isAgentBot
    ? activeTab?.kind === 'dm-thread' && hydrateDmThreadTabState(activeTab.state).activity === true
    : activeTab?.kind === 'bot-glance');
  return (
    <Tip text={label}>
      <button
        type="button"
        data-testid="bot-glance-button"
        aria-label={label}
        aria-pressed={panelActive}
        onClick={() => {
          if (isAgentBot) {
            void toggleBotActivityTab({
              botId: bot.id,
              rootSessionId: sessionId,
              rightSidebarCollapsed,
              visibleTabId,
            });
            return;
          }
          void toggleBotGlanceTab({
            sessionId,
            bot,
            cloudHome,
            rightSidebarCollapsed,
            visibleTabId,
          });
        }}
        style={WINDOW_NO_DRAG_STYLE}
        className={cn(
          'cindy-button-frame relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          panelActive && '[--button-face-bg:var(--surface-hover)] text-[var(--text-primary)]',
        )}
      >
        <LayoutGrid size={15} aria-hidden />
        {activeCount > 0 && (
          <span
            aria-hidden
            data-agent-activity-badge={waiting ? 'waiting' : 'running'}
            className={cn('absolute -right-1 -top-1 min-w-3.5 rounded-full px-0.5 text-center text-10 tabular-nums',
              waiting ? 'bg-[var(--card-status-awaiting)] text-[var(--surface-on-card)]'
                : 'bg-[var(--surface-chip)] text-[var(--text-primary)]')}
          >
            {activeCount}
          </span>
        )}
      </button>
    </Tip>
  );
}
