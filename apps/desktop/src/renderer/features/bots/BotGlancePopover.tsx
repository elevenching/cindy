import { beginSidebarSelection } from '@/features/right-sidebar/lib/sidebarSelection';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Check, ChevronDown, ListTree, Monitor, MessageCircle, GitPullRequest } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isCloudDeviceId } from '@cindy/device-link';
import {
  useRightSidebarCollapsed,
  useRightSidebarDetached,
  useRightSidebarHost,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { ensureBotGlanceOverviewTab, hydrateBotGlanceTabState, openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { getBucket as getSidebarTabBucket, subscribe as subscribeSidebarTabs } from '@/features/right-sidebar/store';

import { useBotWorkspaceData } from './useBotWorkspaceData';
import { GlanceChoices, GlancePopover } from './GlancePicker';
import { hydrateDmThreadTabState } from './botGroupSidebarSession';
import { CountBadge } from '@/components/ui/badge';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Tip } from '@/components/ui/tooltip';
import '@/components/ui/button.css';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { useCCSessions } from '@/hooks/useCCSessions';
import { usePrActions, usePrRefsForSessions, usePrRefsForTarget, usePrStatuses } from '@/contexts/PrRefsContext';
import { prStatusKey, sessionPrUrl, type SessionPrRef } from '@cindy/maker-shared';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import { AutomationTimerIcon } from '@/features/cc-agent/sidebar/AutomationTimerIcon';
import { SidebarRightStatusIndicator } from '@/features/cc-agent/sidebar/SidebarRightStatusIndicator';
import { useActiveSessionPrFollowKeys } from '@/features/scheduler/lib/scheduleSessionBinding';
import { matchesBotDispatchCreator, matchesTaskCreators, useTaskCreatorIndex } from './botFollowScopes';
import { openDispatchedTaskIfKnown } from '@/features/right-sidebar/lib/openDispatchedTaskTab';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { getRemoteSessionActivity, subscribeRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import { AgentBotCloseoutProgress, agentBotActivityPhase, openActivity, useAgentBotActivityActions, useEarlierAgentBotActivities } from './AgentBotActivityWorkspace';
import { setAgentBotActivityTarget } from './agentBotActivityTarget';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { BotAvatar } from './BotAvatar';
import { LiveCompanionAvatar } from './LiveCompanionAvatar';
import { isBotKnownOffline } from './BotConnectionStatus';
import { HomeSwitchConfirm, useCompanionHomeSwitch, type HomeSwitch } from './BotHomeComputerSetting';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotDelegationRecords } from './botDelegationHistory';
import { isBotPrimaryGeneratedFile } from './botGeneratedArtifacts';
import { useBotProfiles, useBotUnreadCounts } from './botStore';
import { cloudRemoteBots, withoutCloudCompanions, withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { cindyDeviceKey, cindyDeviceOptions, isCindyDeviceBot, taskCreatorFilterKey } from './cindyDeviceRoster';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';
import { useAgentBotActivities } from './useAgentBotActivities';

const TASK_PREVIEW = 5;
const TASK_LIMIT = 30;
const OUTPUT_PREVIEW = 3;
const OUTPUT_LIMIT = 30;
const ACTIVITY_PAGE_SIZE = 5;
const ACTIVITY_UNSCROLLED_PAGES = 2;
const ROW_BUTTON_CLASS = 'select-none outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

function useToggle(): [boolean, () => void] {
  const [open, setOpen] = useState(false);
  return [open, () => setOpen((value) => !value)];
}

function Section({ label, children, divided = true, action, minimumHeight }: {
  label: string; children: ReactNode; divided?: boolean; action?: ReactNode; minimumHeight?: string;
}) {
  return (
    <section style={minimumHeight ? { minHeight: minimumHeight } : undefined}
      className={cn('px-2 py-1.5', divided && 'border-t border-[var(--border-default)]', minimumHeight ? 'flex flex-col' : 'shrink-0')}>
      <div className="flex shrink-0 items-center justify-between px-2 pb-1 pt-0.5"><h3 className="text-12 font-normal text-[var(--text-tertiary)]">{label}</h3>{action}</div>
      <div className="flex min-h-0 flex-col">{children}</div>
    </section>
  );
}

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

const Computers = BotGlanceComputers;

interface OutputFile {
  key: string;
  name: string;
  absolutePath?: string;
  childSessionId: string | null;
  taskTitle: string;
  at: number;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function useOutputs(sessionId: string, botId: string): OutputFile[] {
  const delegations = useBotDelegationRecords(sessionId);
  return useMemo(() => {
    const files: OutputFile[] = [];
    for (const delegation of delegations) {
      if (delegation.requestingBotId !== botId || delegation.status !== 'completed') continue;
      for (const artifact of delegation.artifacts) {
        if (artifact.status === 'deleted') continue;
        const name = basename(artifact.path);
        if (!isBotPrimaryGeneratedFile({ path: artifact.absolutePath ?? artifact.path, name, source: 'tool' })) continue;
        files.push({
          key: `${delegation.id}:${artifact.path}`,
          name,
          absolutePath: artifact.absolutePath,
          childSessionId: delegation.childSessionId,
          taskTitle: delegation.title,
          at: delegation.completedAt ?? delegation.updatedAt,
        });
      }
    }
    return files.sort((a, b) => b.at - a.at).slice(0, OUTPUT_LIMIT);
  }, [botId, delegations]);
}


function Outputs({ sessionId, botId, onClose, prs }: { sessionId: string; botId: string; onClose: () => void; prs: SessionPrRef[] }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [showAll, toggleAll] = useToggle();
  const files = useOutputs(sessionId, botId);
  const outputs = [
    ...files.map(file => ({ kind: 'file' as const, key: `file:${file.key}`, at: file.at, file })),
    ...prs.map(pr => ({ kind: 'pr' as const, key: `pr:${prStatusKey(pr)}`, at: pr.lastSeenAt, pr })),
  ].sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
  if (outputs.length === 0) return null;
  const open = async (file: OutputFile) => {
    const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
    if (file.absolutePath && !deviceId) {
      const result = await window.electronAPI.openPath(file.absolutePath);
      if (shouldShowOpenPathError(result)) toast.error(t('bots.glance.openFailed'));
      return;
    }
    const childId = file.childSessionId;
    if (!childId) return;
    if (deviceId) {
      const origin = remoteProjectsStore.getSessionDeviceId(childId);
      if (origin && origin !== deviceId) return;
      remoteProjectsStore.pinSessionOrigin(deviceId, childId);
    }
    onClose();
    navigate(await resolveSessionRoute(childId));
  };
  const visible = showAll ? outputs : outputs.slice(0, OUTPUT_PREVIEW);
  return (
    <Section label={t('bots.glance.outputs')}>
      {visible.map(output => output.kind === 'pr' ? <PrOutput key={output.key} pr={output.pr} /> : (
        <Row
          key={output.key}
          testId="bot-glance-output"
          icon={<FileTypeIcon name={output.file.name} />}
          title={output.file.name}
          onClick={() => void open(output.file)}
        />
      ))}
      {outputs.length > OUTPUT_PREVIEW ? (
        <FoldRow indent={false} open={showAll} onClick={toggleAll} label={showAll ? t('bots.glance.showLess') : t('bots.glance.showMore')} />
      ) : null}
    </Section>
  );
}

function subscribeGlanceTaskActivity(notify: () => void): () => void {
  const stopLocal = makerChatStore.subscribeAll(notify);
  const stopRemote = subscribeRemoteSessionActivity(notify);
  return () => {
    stopLocal();
    stopRemote();
  };
}

function Activity({ bot, onClose, activityProjectIds }: {
  bot: BotChatIdentity; onClose(): void; activityProjectIds?: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { sessions: local } = useCCSessions({ includeArchived: 'active' });
  const { sessions: archived } = useCCSessions({ includeArchived: 'archived' });
  const remote = useRemoteProjectSessions();
  const creators = useTaskCreatorIndex();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const key = taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud);
  const remoteBots = useRemoteBots();
  const hostsKey = JSON.stringify([...new Map(remoteBots.filter(row => row.online &&
    taskCreatorFilterKey(cindyIds.has(row.id) ? { ...row, templateId: 'cindy' } : row, cloud) === key)
    .map(row => [row.deviceId, row.deviceName])).entries()]);
  useEffect(() => {
    for (const [id, name] of JSON.parse(hostsKey) as Array<[string, string]>) {
      for (const status of ['active', 'archived'] as const)
        void refreshRemoteDeviceSessions(id, name, { status, coalescingMode: 'weak' });
    }
  }, [hostsKey]);
  const attributed = useMemo(() => [...new Map([...archived, ...local, ...remote]
    .map(task => [JSON.stringify([task.deviceLinkDeviceId ?? null, task.id]), task])).values()]
    .filter(task => task.id !== bot.sessionId && task.orcaRole !== 'worker'
      && (task.status === 'active' || task.status === 'archived'))
    .map(task => ({ task, dispatched: matchesBotDispatchCreator(task, bot, key, creators) }))
    .filter(({ task, dispatched }) => dispatched || matchesTaskCreators(task, [key], creators))
    .sort((a, b) => sessionActivityMs(b.task) - sessionActivityMs(a.task)), [archived, local, remote, creators, key, bot.id, bot.deviceId, bot.sessionId]);
  const tasks = useMemo(() => attributed.filter(({ task }) => task.status === 'active'), [attributed]);
  const archivedTasks = useMemo(() => attributed.filter(({ task }) => task.status === 'archived').slice(0, TASK_LIMIT), [attributed]);
  const hostActivity = useAgentIslandActivityMap();
  const readRunning = () => {
    const localStatus = makerChatStore.getRunningSnapshot();
    return tasks.map(({ task, dispatched }) => {
      if (!dispatched) return '0';
      if (task.deviceLinkDeviceId) {
        return task.deviceLinkConnectionStatus === 'connected'
          && getRemoteSessionActivity(task.id, task.deviceLinkDeviceId)?.phase === 'running' ? '1' : '0';
      }

      const status = localStatus.get(task.id);
      const phase = hostActivity.get(task.id)?.phase;
      const waiting = phase === 'needs-interaction' || status?.hasPendingAskUser
        || status?.hasPendingPermission || status?.hasPendingPlanReview || status?.hasPendingPluginSetup
        || status?.hasPendingInputHandoff;
      return (status?.isRunning === true || phase === 'running')
        && !waiting
        && !makerChatStore.hasPausedQueue(task.id)
        && !makerChatStore.hasSessionRecoveryPending(task.id) ? '1' : '0';
    }).join('');
  };
  const runningFlags = useSyncExternalStore(subscribeGlanceTaskActivity, readRunning, readRunning);
  const recentTasks = useMemo(() => {
    const running: { task: Session; dispatched: boolean; isRunning: boolean }[] = [];
    const other: typeof running = [];
    for (const [index, { task, dispatched }] of tasks.entries()) {
      const isRunning = runningFlags[index] === '1';
      (isRunning ? running : other).push({ task, dispatched, isRunning });
    }
    return [...running, ...other];
  }, [tasks, runningFlags]);
  const visibleTasks = recentTasks
    .filter(({ task }) => task.deviceLinkDeviceId || !activityProjectIds?.has(task.id))
    .slice(0, TASK_LIMIT);
  const prTargetKey = JSON.stringify(recentTasks.slice(0, TASK_LIMIT).map(({ task }) => [task.id, task.deviceLinkDeviceId ?? null]).sort());
  const prTargets = useMemo(() => JSON.parse(prTargetKey) as [string, string | null][], [prTargetKey]);
  const ids = useMemo(() => prTargets.map(([id]) => id), [prTargets]);
  const { registerPrConsumer } = usePrActions();
  useEffect(() => {
    const stops = prTargets.map(([id, deviceId]) => registerPrConsumer(id, deviceId ?? undefined));
    return () => stops.forEach(stop => stop());
  }, [prTargets, registerPrConsumer]);
  const refs = usePrRefsForSessions(ids);
  const prs = useMemo(() => {
    const unique = new Map<string, SessionPrRef>();
    for (const ref of [...refs].sort((a, b) => b.lastSeenAt - a.lastSeenAt)) {
      if (!unique.has(prStatusKey(ref))) unique.set(prStatusKey(ref), ref);
    }
    return [...unique.values()];
  }, [refs]);
  const [allTasks, toggleTasks] = useToggle();
  const [showHistory, toggleHistory] = useToggle();
  const openTask = async (task: Session, dispatched: boolean) => {
    const path = window.location.hash;
    const selected = beginSidebarSelection();
    const current = () => selected() && path === window.location.hash;
    onClose();
    try {
      if (dispatched && await openDispatchedTaskIfKnown({
        task,
        sessionId: task.id,
        deviceId: task.deviceLinkDeviceId,
        confirmed: true,
        preferBotGlance: bot.workMode === 'agent-duplex',
        fallbackHostSessionId: bot.sessionId ?? undefined,
      }, navigate, current)) return;
      if (task.deviceLinkDeviceId) remoteProjectsStore.pinSessionOrigin(task.deviceLinkDeviceId, task.id);
      const route = await resolveSessionRoute(task.id);
      if (current()) navigate(route);
    } catch {
      if (current()) toast.error(t('bots.glance.openFailed'));
    }
  };
  return <>
    {visibleTasks.length > 0 ? <Section label={t('bots.glance.recentTasks')}>
      {(allTasks ? visibleTasks : visibleTasks.slice(0, TASK_PREVIEW)).map(({ task, dispatched, isRunning }) =>
        <RecentTask key={`task:${task.deviceLinkDeviceId ?? ''}:${task.id}`} task={task} isRunning={isRunning} onOpen={() => void openTask(task, dispatched)} />)}
      {visibleTasks.length > TASK_PREVIEW ? <FoldRow indent open={allTasks} onClick={toggleTasks} label={t(allTasks ? 'bots.glance.showLess' : 'bots.glance.showMore')} /> : null}
    </Section> : null}
    {archivedTasks.length > 0 ? <div className="shrink-0 border-t border-[var(--border-default)] px-2 py-1.5">
      <FoldRow indent={false} open={showHistory} onClick={toggleHistory} label={t('bots.historyTitle')} />
      {showHistory && archivedTasks.map(({ task, dispatched }) => <RecentTask key={`task:${task.deviceLinkDeviceId ?? ''}:${task.id}`}
        task={task} isRunning={false} onOpen={() => void openTask(task, dispatched)} />)}
    </div> : null}
    <Outputs sessionId={bot.sessionId ?? ''} botId={bot.id} onClose={onClose} prs={prs} />
  </>;
}

function RecentTask({ task, isRunning, onOpen }: { task: Session; isRunning: boolean; onOpen(): void }) {
  const attention = useSessionAttentionKind(task.id);
  const { t } = useTranslation();
  const prRefs = usePrRefsForTarget(task.id, task.deviceLinkDeviceId);
  const followKeys = useActiveSessionPrFollowKeys(task.id, task.deviceLinkDeviceId);
  const followingPr = task.status === 'active' && (!task.deviceLinkDeviceId || task.deviceLinkConnectionStatus === 'connected') &&
    prRefs.some(ref => followKeys.includes(prStatusKey(ref)));
  const automatic = task.companion?.role === 'routine' || task.source === 'scheduler';
  return <Row testId="bot-glance-task" icon={automatic
    ? <span role="img" aria-label={t('scheduler.page.title')}>
        <AutomationTimerIcon size={16} className="size-5" />
      </span>
    : <MessageCircle size={16} />} title={task.title}
    onClick={onOpen}
    trailing={(isRunning || followingPr || attention === 'done') ? <>
      {isRunning && <SidebarRightStatusIndicator kind="running" isActive={false} />}
      {followingPr && <span>{t('bots.glance.followingPr')}</span>}
      {attention === 'done' && (
        <span className="flex items-center" role="img" aria-label={t('bots.glance.unread')}><AttentionDot tone="done" /></span>
      )}
    </> : undefined} />;
}

function PrOutput({ pr }: { pr: SessionPrRef }) {
  const { statuses, successfulStatuses } = usePrStatuses(pr.sessionId);
  const result = statuses.get(prStatusKey(pr));
  const status = result?.ok ? result : successfulStatuses.get(prStatusKey(pr));
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  return (
    <Row
      testId="bot-glance-pr"
      title={(status?.ok ? status.title?.trim() : undefined) || `${pr.owner}/${pr.repo}`}
      icon={
        <Icon
          size={16}
          style={{ color: prStatusColor(kind, status?.ok ? status.conflicts : null) }}
        />
      }
      onClick={() => void window.electronAPI.openExternal(sessionPrUrl(pr))}
    />
  );
}

function AgentBotGlanceActivities({ bot, sessionId, rows, failed, retry, showArchive, toggleArchive, onClose, onSupplement }: {
  bot: BotChatIdentity;
  sessionId: string;
  rows?: AgentBotActivityItem[];
  failed?: boolean;
  retry(): void;
  showArchive: boolean;
  toggleArchive(): void;
  onClose(): void;
  onSupplement(item: AgentBotActivityItem, title: string): void;
}) {
  const { t } = useTranslation();
  const [pages, setPages] = useState(1);
  const [historyLimit, setHistoryLimit] = useState(ACTIVITY_PAGE_SIZE);
  const activityActions = useAgentBotActivityActions(sessionId, retry);
  const activityList = useRef<HTMLDivElement>(null);
  const pageRequest = useRef(0);
  const { items, finished, canLoad, loading, loadOlder } = useEarlierAgentBotActivities(sessionId, rows ?? []);
  const archived = useAgentBotActivities(bot.id, sessionId, undefined, true, false, true);
  const history = useEarlierAgentBotActivities(sessionId, archived.rows ?? [], true);
  const active = items.filter(row => row.state === 'waiting' || row.state === 'running' || row.state === 'reviewing')
    .sort((a, b) => Number(b.state === 'waiting') - Number(a.state === 'waiting'));
  const firstPageSize = Math.max(ACTIVITY_PAGE_SIZE, active.length);
  const finishedSlots = firstPageSize + (pages - 1) * ACTIVITY_PAGE_SIZE - active.length;
  const visible = [...active, ...finished.slice(0, finishedSlots)];
  const more = finished.length > finishedSlots || canLoad;
  const expanded = visible.length > firstPageSize;
  const scrolling = visible.length > ACTIVITY_UNSCROLLED_PAGES * ACTIVITY_PAGE_SIZE;
  const projectIds = new Set([...items, ...history.items].flatMap(row =>
    row.projects.flatMap(project => project.sessionId ? [project.sessionId] : [])));
  const showMore = async () => {
    const nextCount = finishedSlots + ACTIVITY_PAGE_SIZE;
    const request = pageRequest.current;
    const available = finished.length < nextCount && canLoad ? await loadOlder(nextCount) : finished.length;
    if (request === pageRequest.current && available !== undefined && available > finishedSlots) setPages(pages + 1);
  };
  const collapse = () => {
    pageRequest.current += 1;
    if (activityList.current) activityList.current.scrollTop = 0;
    setPages(1);
  };
  const showMoreHistory = async () => {
    const limit = historyLimit + ACTIVITY_PAGE_SIZE;
    if (history.items.length < limit && history.canLoad) await history.loadOlder(limit);
    setHistoryLimit(limit);
  };
  const renderActivity = (item: AgentBotActivityItem) => {
    const title = item.title || t('bots.activity.title');
    const executionCount = item.executionSessionCount ?? item.projects.length;
    const isArchived = item.archivedAt !== undefined;
    const phaseLabel = t(`bots.activity.phase.${agentBotActivityPhase[item.state]}`);
    const statusLabel = isArchived ? t('bots.activity.archived') : phaseLabel;
    const statusTitle = isArchived ? t('bots.activity.archivedStatusDetail', { phase: phaseLabel }) : undefined;
    const archiveLabel = t(isArchived ? 'bots.activity.restore' : 'bots.activity.archive');
    const canClose = !isArchived && item.canSupplement
      && (item.state === 'completed' || item.state === 'failed' || executionCount > 0);
    return (
      <div
        key={item.rootId}
        className="col-span-full grid grid-cols-subgrid items-center"
        data-agent-activity-state={item.state}
        data-agent-activity-archived={isArchived ? 'true' : undefined}
      >
        <button
          type="button"
          className={cn('col-span-3 grid min-h-8 min-w-0 grid-cols-subgrid max-[520px]:col-span-full max-[520px]:grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-1.5 rounded-lg px-2 py-1 text-left', ROW_BUTTON_CLASS)}
          onClick={() => {
            onClose();
            void openActivity({ botId: bot.id, sessionId }, item.rootId, title)
              .catch(() => toast.error(t('bots.dmThread.openFailed')));
          }}
        >
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex w-5 shrink-0 justify-center text-[var(--text-secondary)]"><ListTree size={16} aria-hidden /></span>
            <span title={title} className="truncate text-13 leading-5 text-[var(--text-primary)]">{title}</span>
          </span>
          <Tip text={statusTitle ?? ''}>
            <span aria-label={statusTitle} className="justify-self-end whitespace-nowrap text-12 leading-4 text-[var(--text-tertiary)]">
              {statusLabel}
            </span>
          </Tip>
          {executionCount > 0 && (
            <CountBadge
              count={executionCount}
              max={executionCount}
              label={t('bots.activity.executionSessionCount', { count: executionCount })}
              className="justify-self-end"
            />
          )}
        </button>
        {(isArchived || canClose) && (
          <Tip text={archiveLabel}>
            <button type="button" aria-label={archiveLabel} disabled={Boolean(activityActions.pending || item.closeoutInProgress)}
              className={cn(isArchived ? 'col-start-6 justify-self-end' : 'col-start-4',
                'grid size-8 place-items-center rounded-lg text-[var(--text-secondary)] enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]')}
              onClick={() => void activityActions.change(item, isArchived ? 'restore' : 'archive')}>
              {isArchived ? <ArchiveRestore size={15} aria-hidden /> : <Archive size={15} aria-hidden />}
            </button>
          </Tip>
        )}
        {canClose && <button type="button" disabled={Boolean(activityActions.pending || item.closeoutInProgress)}
          className="col-start-5 min-h-8 max-w-32 break-words rounded-lg px-2 text-12 font-medium text-foreground enabled:hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
          onClick={() => void activityActions.change(item, 'closeout')}>
          {t(item.closeout ? 'bots.activity.closeoutRetry' : 'bots.activity.closeout')}
        </button>}
        {item.canSupplement && !isArchived && (
          <button type="button" aria-label={t('bots.duplex.supplementTo', { title })}
            className="col-start-6 min-h-8 max-w-28 break-words rounded-lg px-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
            onClick={() => onSupplement(item, title)}>
            {t('bots.duplex.supplement')}
          </button>
        )}
        <div className="col-span-full empty:hidden">
          <AgentBotCloseoutProgress item={item} working={activityActions.pending === item.rootId} />
        </div>
      </div>
    );
  };
  return <>
    <Section label={t('bots.activity.title')} minimumHeight={scrolling ? '6.25rem' : undefined}>
      <div ref={activityList} data-testid="bot-glance-activity-list"
        className={cn('grid grid-cols-[minmax(0,1fr)_auto_auto_auto_auto_auto] content-start', scrolling && 'min-h-0 max-h-80 overflow-y-auto overscroll-contain')}>
        {visible.map(renderActivity)}
      </div>
      {(more || expanded) && <div className="flex shrink-0 justify-between">
        {more && <FoldRow indent={false} open={false} className="w-auto" disabled={loading}
          onClick={() => void showMore()} label={t(loading ? 'bots.activity.loading' : 'bots.glance.showMore')} />}
        {expanded && <FoldRow indent={false} open className="ml-auto w-auto" onClick={collapse} label={t('bots.glance.showLess')} />}
      </div>}
      {failed ? <Row title={t('bots.activity.loadFailed')} trailing={t('bots.activity.retry')} onClick={retry} />
        : !rows?.length ? <Row title={t(rows ? 'bots.activity.empty' : 'bots.activity.loading')} muted /> : null}
      <FoldRow indent={false} open={showArchive} onClick={toggleArchive} label={t('bots.activity.archiveHistory')} />
      {showArchive && <>
        <div data-testid="bot-glance-archived-activity-list" className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto_auto_auto] content-start">
          {history.items.slice(0, historyLimit).map(renderActivity)}
        </div>
        {(history.items.length > historyLimit || history.canLoad) && <FoldRow indent={false} open={false}
          disabled={history.loading} onClick={() => void showMoreHistory()}
          label={t(history.loading ? 'bots.activity.loading' : 'bots.glance.showMore')} />}
        {archived.failed ? <Row title={t('bots.activity.loadFailed')} trailing={t('bots.activity.retry')} onClick={archived.retry} />
          : !history.items.length ? <Row title={t(archived.rows ? 'bots.activity.archiveEmpty' : 'bots.activity.loading')} muted /> : null}
      </>}
    </Section>
    <Activity bot={bot} onClose={onClose} activityProjectIds={projectIds} />
  </>;
}

function ActivityPicker({ bot, sessionId, activities, onClose, onAll }: {
  bot: BotChatIdentity;
  sessionId: string;
  activities: ReturnType<typeof useAgentBotActivities>;
  onClose(): void;
  onAll(): void;
}) {
  const { t } = useTranslation();
  const selected = useSyncExternalStore(
    notify => subscribeSidebarTabs(id => { if (id === sessionId) notify(); }),
    () => getSidebarTabBucket(sessionId).tabs.find(tab =>
      tab.kind === 'dm-thread' && hydrateDmThreadTabState(tab.state).activity),
  );
  const current = hydrateDmThreadTabState(selected?.state).rootClientId;
  const { items, canLoad, loading, loadOlder, finished } = useEarlierAgentBotActivities(sessionId, activities.rows ?? []);
  return <GlanceChoices heading={bot.name + ' · ' + t('bots.activity.title')}
    empty={activities.failed ? <button type="button" onClick={activities.retry}>{t('bots.activity.retry')}</button>
      : t(activities.rows ? 'bots.activity.empty' : 'bots.activity.loading')}
    more={canLoad && <FoldRow indent={false} open={false} disabled={loading}
      onClick={() => void loadOlder(finished.length + ACTIVITY_PAGE_SIZE)}
      label={t(loading ? 'bots.activity.loading' : 'bots.glance.showMore')} />}
    choices={items.map(item => ({
      id: item.rootId,
      label: item.title || t('bots.activity.title'),
      phase: agentBotActivityPhase[item.state],
      selected: current === item.rootId,
      onSelect: () => {
        onClose();
        void openActivity({ botId: bot.id, sessionId }, item.rootId, item.title)
          .catch(() => toast.error(t('bots.dmThread.openFailed')));
      },
    }))}
    onAll={onAll} />;
}

function PartnerTaskPicker({ bot, sessionId, cloudHome, close }: {
  bot: BotChatIdentity;
  sessionId: string;
  cloudHome: boolean;
  close(): void;
}) {
  const { t } = useTranslation();
  const tasks = useBotWorkspaceData(bot, { subscribePrs: false });
  const selected = hydrateBotGlanceTabState(useSyncExternalStore(
    notify => subscribeSidebarTabs(id => { if (id === sessionId) notify(); }),
    () => getSidebarTabBucket(sessionId).tabs.find(tab => tab.kind === 'bot-glance')?.state,
  ));
  const open = (task?: Session) => {
    close();
    void openBotGlanceTab({ sessionId, bot, cloudHome, selectedTaskId: task?.id ?? null,
      selectedTaskDeviceId: task?.deviceLinkDeviceId ?? null })
      .catch(() => toast.error(t('bots.glance.openFailed')));
  };
  return <GlanceChoices heading={t('bots.glance.open', { name: bot.name })}
    empty={t('bots.workspace.emptyTitle')} onAll={() => open()}
    choices={tasks.allTasks.flatMap(({ session, bucket }) => bucket ? [{
      id: JSON.stringify([session.deviceLinkDeviceId, session.id]),
      label: session.title || t('bots.collab.backgroundTask'),
      detail: session.deviceLinkDeviceName ?? undefined,
      phase: bucket,
      selected: session.id === selected.selectedTaskId &&
        (session.deviceLinkDeviceId ?? null) === (selected.selectedTaskDeviceId ?? null),
      onSelect: () => open(session),
    }] : [])} />;
}

function GlanceContents({ bot, sessionId, cloudHome, homeSwitch, activities, showActivities, close, pin, showArchive, toggleArchive }: {
  bot: BotChatIdentity;
  sessionId: string;
  cloudHome: boolean;
  homeSwitch: HomeSwitch;
  activities: ReturnType<typeof useAgentBotActivities>;
  showActivities: boolean;
  close(): void;
  pin(): void;
  showArchive: boolean;
  toggleArchive(): void;
}) {
  const { t } = useTranslation();
  const [manage, setManage] = useState(false);
  if (showActivities && !manage) return <ActivityPicker key={activities.archiveRevision}
    bot={bot} sessionId={sessionId} activities={activities} onClose={close}
    onAll={() => {
      beginSidebarSelection();
      pin();
      setManage(true);
    }} />;
  return <>
    <div data-glance-management={showActivities || undefined} className="flex shrink-0 items-center gap-3 px-4 pb-1 pt-3">
      <BotAvatar bot={bot} size="md" />
      <span className="min-w-0 truncate text-15 font-medium text-[var(--text-primary)]">{bot.name}</span>
    </div>
    <Section label={t('bots.glance.computers')} divided={false}>
      <Computers bot={bot} open cloudHome={cloudHome} homeSwitch={homeSwitch} onClose={close} />
    </Section>
    {showActivities ? (
      <AgentBotGlanceActivities key={activities.archiveRevision} bot={bot} sessionId={sessionId}
        rows={activities.rows} failed={activities.failed} retry={activities.retry} onClose={close}
        showArchive={showArchive} toggleArchive={toggleArchive}
        onSupplement={(item, title) => {
          setAgentBotActivityTarget(sessionId, item.rootId, title);
          close();
        }} />
    ) : <Activity bot={bot} onClose={close} />}
  </>;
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
  const homeSwitch = useCompanionHomeSwitch({ id: bot.id, name: bot.name }, 'toast');
  const contextHost = useRightSidebarHost();
  const rightSidebarHost = hostProp ?? contextHost;
  const rightSidebarDetached = useRightSidebarDetached(rightSidebarHost);
  const sessionId = bot.sessionId ?? '';
  const showActivities = Boolean(sessionId && bot.canonicalChat && bot.workMode === 'agent-duplex' && !bot.deviceId && !activitiesUnavailable);
  const activities = useAgentBotActivities(bot.id, sessionId, undefined, showActivities);
  const [archiveOpenKey, setArchiveOpenKey] = useState<string>();
  const waiting = activities.rows?.filter(row => row.state === 'waiting').length ?? 0;
  const activeCount = waiting + (activities.rows?.filter(row => row.state === 'running').length ?? 0);
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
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
  const label = t('bots.glance.open', { name: bot.name });
  return <>
    <GlancePopover key={activities.key} testId="bot-glance"
      label={activeCount ? `${label} · ${t('bots.duplex.active', { count: activeCount })}` : label}
      badge={activeCount > 0 && <span aria-hidden data-agent-activity-badge={waiting ? 'waiting' : 'running'}
        className={cn('absolute -right-1 -top-1 min-w-3.5 rounded-full px-0.5 text-center text-10 tabular-nums',
          waiting ? 'bg-[var(--card-status-awaiting)] text-[var(--surface-on-card)]'
            : 'bg-[var(--surface-chip)] text-[var(--text-primary)]')}>
        {activeCount}
      </span>}>
      {(close, pin) => bot.workMode !== 'agent-duplex' && rightSidebarHost && !rightSidebarDetached
        ? <PartnerTaskPicker bot={bot} sessionId={sessionId} cloudHome={cloudHome} close={close} />
        : <GlanceContents bot={bot} sessionId={sessionId} cloudHome={cloudHome} homeSwitch={homeSwitch}
        activities={activities} showActivities={showActivities} close={close} pin={pin}
        showArchive={archiveOpenKey === activities.key}
        toggleArchive={() => setArchiveOpenKey(key => key === activities.key ? undefined : activities.key)}
        />}
    </GlancePopover>
    {cloudHome && <HomeSwitchConfirm bot={{ id: bot.id, name: bot.name }} state={homeSwitch} />}
  </>;
}
