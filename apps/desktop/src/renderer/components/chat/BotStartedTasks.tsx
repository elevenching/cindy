import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, CornerDownLeft, CornerDownRight } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { useRemoteSessionTitle } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { makerChatStore } from '@/lib/makerChatStore';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type { AgentIslandSessionPhase } from '../../../shared/agentIsland';
import { cn } from '@/lib/utils';
import { isSharedTaskPeer } from '@cindy/device-link';
import { collectOrcaDispatchEvidence, projectOrcaDispatchReceipt, resolveOrcaDispatchTargets, orcaDispatchToolFromCall, ORCA_DISPATCH_NAME_LIMIT, truncateOrcaDispatchName } from '@cindy/maker-shared/orca-team';
import { buildSessionDeepLink, buildSessionMessageDeepLink, parseSessionDeepLinkHref } from '@/lib/deepLink';
import { toast } from '@/lib/toast';
import { useSessionLinkTarget } from './SessionLinkChip';
import { readBuddyDispatchReceipt } from '@cindy/maker-shared/message-window';
import {
  BUDDY_ACTIVITY_MISSING_RECEIPT_PREFIX,
  isBuddyActivityCheckpoint,
  isBuddyDispatchCall,
} from '../../../shared/buddyActivity';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { canonicalBotSessionId, useBotProfiles } from '@/features/bots/botStore';

import { CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { useSessionNavigationMode } from '@/features/cc-agent/embeddedSessionNavigation';
import { revalidateWorkersProjection, useWorkerProjection } from '@/features/cc-agent/hooks/workerProjectionStore';
import { switchOrcaWorkerFocus } from '@/features/cc-agent/lib/workerSelectionActions';
import { isCompletedAssistantMessage, type RenderItem } from './messageWorkGroups';

export interface BotStartedTask {
  sessionId: string;
  title: string | null;
  created: boolean;
  orcaDispatch?: true;
  orcaWorkerRef?: true;
  orcaWorkerId?: string;
}

function isSendToSession(message: ChatMessage): boolean {
  const name = message.toolName ?? '';
  if (/send_to_session$/.test(name)) return true;
  if (!/call_tool$/.test(name)) return false;
  let input = message.toolInput as { name?: unknown } | string | null | undefined;
  if (typeof input === 'string') { try { input = JSON.parse(input) as { name?: unknown }; } catch { return false; } }
  return typeof input === 'object' && input?.name === 'send_to_session';
}

function receiptOf(content: unknown): Record<string, unknown> | null {
  const read = (value: unknown): Record<string, unknown> | null => {
    if (typeof value === 'string') {
      try { return read(JSON.parse(value)); } catch { return null; }
    }
    if (Array.isArray(value)) {
      for (const part of value) {
        const found = read((part as { text?: unknown } | null)?.text ?? part);
        if (found) return found;
      }
      return null;
    }
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  };
  const receipt = read(content);
  return receipt?.ok === true && typeof receipt.target_session_id === 'string' ? receipt : null;
}

const NON_DISPATCH_REPLY_PREFIXES = [
  'buddy-activity:result:',
  BUDDY_ACTIVITY_MISSING_RECEIPT_PREFIX,
  'buddy-parallel-progress:',
  'buddy-parallel-dispatch:',
  'buddy-parallel-answer:',
  'schedule-result:',
  'bot-opening:',
] as const;

export function isIndependentHostBuddyMessage(message: ChatMessage): boolean {
  if (message.role !== 'assistant') return false;
  if (message.buddyParallel) return true;
  if (message.sourceGroup) return true;
  return NON_DISPATCH_REPLY_PREFIXES.some((prefix) => message.clientId.startsWith(prefix));
}

export function isEligibleBotStartedTasksReply(message: ChatMessage): boolean {
  return (
    message.role === 'assistant' &&
    !message.systemCardType &&
    !message.botPrivateReply &&
    !message.failedSamplingAttempt &&
    !isIndependentHostBuddyMessage(message) &&
    message.content.trim().length > 0
  );
}

export interface BotStartedTaskBatch {
  tasks: BotStartedTask[];
  replyToClientId?: string;
}

function parseLinkedSessionTarget(sessionId: string | undefined): { sessionId: string; deviceId?: string } | null {
  if (!sessionId) return null;
  const link = parseSessionDeepLinkHref(sessionId);
  if (link) return { sessionId: link.sessionId, ...(link.deviceId ? { deviceId: link.deviceId } : {}) };
  return parseSourceSessionTarget(sessionId);
}

export function collectBotStartedTaskBatch(
  turn: readonly ChatMessage[],
  externalResults?: ReadonlyMap<string, string>,
): BotStartedTaskBatch {
  const calls = new Map<string, { kind: 'dispatch' | 'handoff'; replyToClientId?: string }>();
  const orcaCalls = new Map<string, NonNullable<ReturnType<typeof orcaDispatchToolFromCall>>>();
  const callOrder: string[] = [];
  for (const message of turn) {
    if (message.role !== 'tool_use' || !message.toolUseId) continue;
    const tool = orcaDispatchToolFromCall(message.mcpToolName ?? message.toolName ?? '', message.toolInput);
    if (tool) {
      orcaCalls.set(message.toolUseId, tool);
      continue;
    }
    const kind = isBuddyDispatchCall(message) ? 'dispatch' : isSendToSession(message) ? 'handoff' : null;
    if (!kind) continue;
    if (!calls.has(message.toolUseId)) callOrder.push(message.toolUseId);
    calls.set(message.toolUseId, { kind, replyToClientId: message.replyToClientId });
  }
  const tasks = new Map<string, BotStartedTask>();
  const localResults = new Map<string, unknown>();
  const localResultOrder: string[] = [];
  const workers = new Map<string, BotStartedTask>();
  const orcaResults = new Map<string, unknown>();
  for (const message of turn) {
    if (message.role !== 'tool_result' || !message.toolUseId) continue;
    if (orcaCalls.has(message.toolUseId)) {
      orcaResults.set(message.toolUseId, message.content);
      continue;
    }
    if (!calls.has(message.toolUseId)) continue;
    localResults.set(message.toolUseId, message.content);
    localResultOrder.push(message.toolUseId);
  }
  let sharedReplyTo: string | null | undefined;
  const noteReplyTo = (replyToClientId: string | undefined) => {
    if (!replyToClientId || isBuddyActivityCheckpoint(replyToClientId)) {
      sharedReplyTo = null;
      return;
    }
    if (sharedReplyTo === undefined) sharedReplyTo = replyToClientId;
    else if (sharedReplyTo !== replyToClientId) sharedReplyTo = null;
  };
  const consumeResult = (toolUseId: string, content: unknown) => {
    const call = calls.get(toolUseId);
    if (!call) return;
    if (call.kind === 'dispatch') {
      const receipt = readBuddyDispatchReceipt(content);
      if (!receipt) return;
      noteReplyTo(call.replyToClientId);
      const previous = tasks.get(receipt.sessionId);
      tasks.set(receipt.sessionId, {
        sessionId: receipt.sessionId,
        title: receipt.title ?? previous?.title ?? null,
        created: previous?.created ?? false,
      });
    } else {
      const receipt = receiptOf(content);
      if (!receipt) return;
      noteReplyTo(call.replyToClientId);
      const taskLink = typeof receipt.task_link === 'string' && parseSessionDeepLinkHref(receipt.task_link.trim())
        ? receipt.task_link.trim()
        : null;
      const sessionId = taskLink ?? (receipt.target_session_id as string);
      const previous = tasks.get(sessionId);
      tasks.set(sessionId, {
        sessionId,
        title: typeof receipt.target_title === 'string' && receipt.target_title.trim()
          ? receipt.target_title.trim() : previous?.title ?? null,
        created: previous?.created === true || receipt.wake_kind === 'created' || receipt.wake_kind === 'provisioning',
      });
    }
  };
  for (const toolUseId of localResultOrder) {
    consumeResult(toolUseId, localResults.get(toolUseId));
  }
  if (externalResults) {
    for (const toolUseId of callOrder) {
      if (localResults.has(toolUseId)) continue;
      const content = externalResults.get(toolUseId);
      if (content !== undefined) consumeResult(toolUseId, content);
    }
  }
  const pendingBatches = new Set<string>();
  for (const [id, call] of orcaCalls) {
    for (const task of collectOrcaDispatchEvidence(projectOrcaDispatchReceipt(call, orcaResults.get(id)), pendingBatches)) {
      const key = task.orcaWorkerRef ? `ref:${task.sessionId}` : task.sessionId;
      workers.set(key, { ...task, title: task.title ?? workers.get(key)?.title ?? null });
    }
  }
  return {
    tasks: [...tasks.values(), ...workers.values()],
    ...(typeof sharedReplyTo === 'string' ? { replyToClientId: sharedReplyTo } : {}),
  };
}

export function collectBotStartedTasks(
  turn: readonly ChatMessage[],
  externalResults?: ReadonlyMap<string, string>,
): BotStartedTask[] {
  return collectBotStartedTaskBatch(turn, externalResults).tasks;
}

export function currentBuddyName(
  sessionId: string | undefined,
  onThisComputer: boolean,
  bots: ReturnType<typeof useBotProfiles>,
): string | null {
  if (!sessionId || !onThisComputer) return null;
  const bare = sessionId.includes('::') ? sessionId.slice(sessionId.lastIndexOf('::') + 2) : sessionId;
  const name = bots.find((bot) => {
    const canonical = canonicalBotSessionId(bot);
    return canonical === sessionId || canonical === bare;
  })?.name.trim();
  return name || null;
}

export function useLinkedTaskTitle(sessionId: string | undefined, hostSessionId: string | undefined, fallback: string | null): string | null {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const resolvedId = target?.sessionId ?? sessionId;
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
  const deviceId = target?.deviceId ?? hostDeviceId ?? getStickySessionDeviceId(resolvedId);
  const onThisComputer = !deviceId || deviceId === selfDeviceId || deviceId === 'local';
  const buddyName = currentBuddyName(resolvedId, onThisComputer, useBotProfiles());
  const localTitle = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (onThisComputer && resolvedId ? sessionsStore.getTitleById(resolvedId) : null),
  );
  const remoteTitle = useRemoteSessionTitle(onThisComputer ? undefined : resolvedId, deviceId ?? undefined);
  return buddyName || (onThisComputer ? localTitle : remoteTitle) || fallback;
}

export function useOpenLinkedTask(
  sessionId: string | undefined,
  hostSessionId: string | undefined,
  checkDispatch = false,
  messageClientId?: string,
): (() => void) | null {
  const { t } = useTranslation();
  const target = parseLinkedSessionTarget(sessionId);
  const deviceId = target?.deviceId ?? getStickySessionDeviceId(hostSessionId);
  const { openTarget, navigationMode } = useSessionLinkTarget(
    target
      ? messageClientId
        ? buildSessionMessageDeepLink(target.sessionId, messageClientId, { deviceId })
        : buildSessionDeepLink(target.sessionId, { deviceId })
      : '',
    undefined,
    checkDispatch,
  );
  if (!target || navigationMode === 'sidebar-embedded') return null;
  return () => {
    void openTarget(false).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
}

export type LinkedTaskStatus = 'running' | 'needs-action' | 'error' | 'idle';

export function resolveLinkedTaskStatus({ run, livePhase, attention, known }: {
  run: SessionStatusInfo | undefined;
  livePhase: AgentIslandSessionPhase | undefined;
  attention: AttentionKind | undefined;
  known: boolean;
}): LinkedTaskStatus | null {
  const pending = run !== undefined && (run.hasPendingPermission || run.hasPendingAskUser || run.hasPendingPlanReview
    || run.hasPendingPluginSetup || run.hasActionableInputHandoff === true);
  if (pending || livePhase === 'needs-interaction' || attention === 'awaiting') return 'needs-action';
  if (run?.isRunning || livePhase === 'running') return 'running';
  if (run?.hasError || livePhase === 'error' || attention === 'error') return 'error';
  return known || livePhase === 'completed' ? 'idle' : null;
}

export function useLinkedTaskStatus(sessionId: string, hostSessionId: string | undefined): LinkedTaskStatus | null {
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = parseLinkedSessionTarget(sessionId);
  const id = target?.sessionId ?? sessionId;
  const targetDevice = target?.deviceId ?? getStickySessionDeviceId(hostSessionId);
  const deviceId = targetDevice && targetDevice !== selfDeviceId ? targetDevice : undefined;
  const run = useSyncExternalStore(makerChatStore.subscribeAll,
    () => (deviceId ? undefined : makerChatStore.getRunningSnapshot().get(id)));
  const localLive = useAgentIslandActivity(deviceId ? '' : id);
  const remoteLive = useRemoteSessionActivity(deviceId ? id : '', deviceId);
  const attention = useSessionAttentionKind(deviceId ? '' : id);
  const record = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (deviceId ? undefined : sessionsStore.findById(id)?.status),
  );
  if (record === 'archived' || record === 'deleted') return null;
  return resolveLinkedTaskStatus({
    run,
    livePhase: deviceId ? remoteLive?.phase : localLive?.phase,
    attention: deviceId ? undefined : attention,
    known: record === 'active',
  });
}

const STATUS_DOT: Partial<Record<LinkedTaskStatus, 'awaiting' | 'error'>> = { 'needs-action': 'awaiting', error: 'error' };
const STATUS_LABEL = {
  running: 'chat.botStartedTasks.status.running',
  'needs-action': 'chat.botStartedTasks.status.needsAction',
  error: 'chat.botStartedTasks.status.error',
  idle: 'chat.botStartedTasks.status.idle',
} as const satisfies Record<LinkedTaskStatus, string>;

function LinkedTaskStatusLabel({ sessionId, hostSessionId }: { sessionId: string; hostSessionId?: string }) {
  return <LinkedTaskStatusText status={useLinkedTaskStatus(sessionId, hostSessionId)} />;
}

function LinkedTaskStatusText({ status, id }: { status: LinkedTaskStatus | null; id?: string }) {
  const { t } = useTranslation();
  if (!status) return null;
  const dot = STATUS_DOT[status];
  return (
    <span id={id} className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]" data-testid="bot-started-task-status" data-status={status}>
      <span aria-hidden>·</span>
      {dot ? <AttentionDot tone={dot} /> : null}
      <span>{t(STATUS_LABEL[status])}</span>
    </span>
  );
}

export const BOT_TASK_PILL_CLASS = 'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--msg-md-inline-code-bg)] px-2.5 text-13 text-[var(--msg-assistant-text)]';

function TaskChip({ task, hostSessionId }: { task: BotStartedTask; hostSessionId?: string }) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(task.sessionId, hostSessionId, task.title) || t('chat.botStartedTasks.untitled');
  const open = useOpenLinkedTask(task.sessionId, hostSessionId, true);
  const status = useLinkedTaskStatus(task.sessionId, hostSessionId);
  const statusId = useId();
  const content = (
    <>
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0 truncate font-medium">{title}</span>
      <LinkedTaskStatusText status={status} id={statusId} />
      {open ? <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> : null}
    </>
  );
  if (!open) return <span className={cn(BOT_TASK_PILL_CLASS, 'max-w-[320px]')} title={title}>{content}</span>;
  return (
    <button
      type="button"
      data-split-pane-route-action=""
      title={t('chat.botStartedTasks.open', { title })}
      aria-label={t('chat.botStartedTasks.open', { title })}
      aria-describedby={status ? statusId : undefined}
      onClick={open}
      className={cn(BOT_TASK_PILL_CLASS, 'max-w-[320px]', CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
    >
      {content}
    </button>
  );
}

function TaskLink({ task, hostSessionId }: { task: BotStartedTask; hostSessionId?: string }) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(task.sessionId, hostSessionId, task.title) || t('chat.botStartedTasks.untitled');
  const open = useOpenLinkedTask(task.sessionId, hostSessionId, true);
  const label = t(task.created ? 'chat.botStartedTasks.startedOne' : 'chat.botStartedTasks.handedToOne');
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-13 leading-5 text-[var(--text-secondary)]">
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span className="shrink-0">{label}</span>
      {open ? (
        <button type="button" data-split-pane-route-action="" onClick={open} title={t('chat.botStartedTasks.open', { title })}
          className={cn('inline-flex min-w-0 items-center gap-0.5 rounded-[4px] font-medium text-[var(--msg-assistant-text)] hover:underline', CHAT_FOCUS_CLASS)}>
          <span className="min-w-0 truncate">{title}</span>
          <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        </button>
      ) : <span className="min-w-0 truncate font-medium text-[var(--msg-assistant-text)]">{title}</span>}
      <LinkedTaskStatusLabel sessionId={task.sessionId} hostSessionId={hostSessionId} />
    </div>
  );
}

function OrcaDispatchLine({ tasks, hostSessionId, messageClientId }: {
  tasks: readonly BotStartedTask[]; hostSessionId?: string; messageClientId?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const { workers } = useWorkerProjection(hostSessionId);
  const deviceId = getStickySessionDeviceId(hostSessionId);
  const clickVersion = useRef(0);
  useEffect(() => () => { clickVersion.current += 1; }, [hostSessionId, deviceId]);
  const id = useId();
  const { expanded, setExpanded } = useExpandedBlockMemory(
    `orca-dispatch:${JSON.stringify([deviceId, hostSessionId, messageClientId ?? id])}`,
  );
  const targets = resolveOrcaDispatchTargets(tasks, workers);
  const named = targets.flatMap(target => target.title ? [{ ...target, title: target.title }] : []);
  const unnamed = targets.length - named.length;
  const canExpand = named.length > ORCA_DISPATCH_NAME_LIMIT;
  const visible = expanded ? named : named.slice(0, ORCA_DISPATCH_NAME_LIMIT);
  const showUnnamed = unnamed > 0 && (!canExpand || expanded);
  const buttonLabel = expanded ? t('chat.botStartedTasks.orcaCollapse') : t('chat.botStartedTasks.orcaMore', { count: targets.length });
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 text-13 leading-[1.54] text-[var(--text-secondary)]" data-testid="orca-dispatch-line">
      <CornerDownRight size={14} strokeWidth={1.75} aria-hidden className="relative top-0.5 shrink-0 self-start" />
      <span className="min-w-0 break-words">
        {t('chat.botStartedTasks.orcaHandedTo')}{' '}
        <span id={id}>
          {visible.map(({ key, title, sessionId }, index) => {
            const worker = workers.find(item => item.sessionId === sessionId);
            const canOpen = hostSessionId && worker && navigationMode !== 'sidebar-embedded';
            const open = () => {
              if (!hostSessionId || !worker) return;
              const version = ++clickVersion.current;
              const owner = getDataOwnerGeneration();
              const isCurrent = () => clickVersion.current === version && isDataOwnerGenerationCurrent(owner);
              void switchOrcaWorkerFocus(hostSessionId, worker.workerId, {
                isDone: worker.status === 'done',
                refresh: async () => {
                  const result = await revalidateWorkersProjection(hostSessionId);
                  if (result.status !== 'applied' || !result.workers.some(item => item.workerId === worker.workerId && item.focused)) {
                    throw new Error(t('chat.markdownRenderer.openLinkFailed'));
                  }
                },
              }).then(() => {
                if (isCurrent()) {
                  navigate(standardSessionRoute(hostSessionId, deviceId), {
                    state: { orcaWorkersReveal: { leadSessionId: hostSessionId, focusWorkerSessionId: null } },
                  });
                }
              }).catch((err: unknown) => {
                if (isCurrent()) toast.error(err instanceof Error ? err.message : String(err));
              });
            };
            return <span key={key} className="inline-block whitespace-nowrap">
              {canOpen ? <button type="button" data-split-pane-route-action=""
                className={cn('font-medium text-[var(--text-primary)] hover:underline', CHAT_FOCUS_CLASS)}
                title={title} aria-label={t('chat.botStartedTasks.open', { title })}
                onClick={open}>
                {truncateOrcaDispatchName(title)}
              </button> : <span title={title} className="font-medium text-[var(--text-primary)]">
                {truncateOrcaDispatchName(title)}
              </span>}
              {index < visible.length - 1 && t('chat.botStartedTasks.orcaSeparator')}
            </span>;
          })}
          {showUnnamed && <>{visible.length > 0 && t('chat.botStartedTasks.orcaAnd')}{t('chat.botStartedTasks.orcaUnnamed', { count: unnamed })}</>}
        </span>
        {canExpand && <> <button type="button" aria-expanded={expanded} aria-controls={id} aria-label={buttonLabel}
          onClick={() => setExpanded(value => !value)}
          className={cn('inline-flex items-center gap-0.5 hover:underline', CHAT_FOCUS_CLASS)}>
          {buttonLabel}
          {!expanded && <ChevronRight size={14} aria-hidden />}
        </button></>}
      </span>
    </div>
  );
}

export function BotStartedTasksFooter({ tasks, hostSessionId, messageClientId }: { tasks: readonly BotStartedTask[]; hostSessionId?: string; messageClientId?: string }) {
  if (tasks.length === 0 || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  const workers = tasks.filter(task => task.orcaDispatch);
  return (
    <div className="mt-2 flex flex-col gap-1" data-testid="bot-started-tasks">
      {tasks.filter(task => !task.orcaDispatch).map((task) => <TaskLink key={task.sessionId} task={task} hostSessionId={hostSessionId} />)}
      {workers.length > 0 && <OrcaDispatchLine tasks={workers} hostSessionId={hostSessionId} messageClientId={messageClientId} />}
    </div>
  );
}

function mergeBotStartedTasks(
  existing: readonly BotStartedTask[] | undefined,
  incoming: readonly BotStartedTask[],
): BotStartedTask[] {
  if (!existing?.length) return [...incoming];
  const merged = new Map<string, BotStartedTask>();
  const keyOf = (task: BotStartedTask) => task.orcaWorkerRef ? `ref:${task.sessionId}` : task.sessionId;
  for (const task of existing) merged.set(keyOf(task), task);
  for (const task of incoming) {
    const key = keyOf(task);
    const previous = merged.get(key);
    merged.set(key, {
      ...previous,
      ...task,
      sessionId: task.sessionId,
      title: task.title ?? previous?.title ?? null,
      created: previous?.created === true || task.created,
    });
  }
  return [...merged.values()];
}

export function attachBotStartedTasks(items: RenderItem[]): RenderItem[] {
  const result: RenderItem[] = [];
  const deferredByClientId = new Map<string, BotStartedTask[]>();
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    const item = items[itemIndex]!;
    if (item.type !== 'bot_started_tasks') {
      if (item.type === 'message') {
        const deferred = deferredByClientId.get(item.message.clientId);
        if (deferred) {
          deferredByClientId.delete(item.message.clientId);
          result.push({
            ...item,
            message: {
              ...item.message,
              botStartedTasks: mergeBotStartedTasks(item.message.botStartedTasks, deferred),
            },
          });
          continue;
        }
      }
      result.push(item);
      continue;
    }

    const allowedIds = item.candidateReplyIds !== undefined ? new Set(item.candidateReplyIds) : null;
    let reply = -1;
    if (allowedIds === null || allowedIds.size > 0) {
      for (let index = result.length - 1; index >= 0; index -= 1) {
        const candidate = result[index]!;
        if (candidate.type === 'message' && candidate.message.role === 'user' && candidate.message.delivery !== 'steer') break;
        if (
          candidate.type === 'message' &&
          isEligibleBotStartedTasksReply(candidate.message) &&
          (allowedIds === null || allowedIds.has(candidate.message.clientId))
        ) {
          reply = index;
          break;
        }
      }
    }
    if (reply >= 0) {
      const target = result[reply] as Extract<RenderItem, { type: 'message' }>;
      result[reply] = {
        ...target,
        message: {
          ...target.message,
          botStartedTasks: mergeBotStartedTasks(target.message.botStartedTasks, item.tasks),
        },
      };
      continue;
    }

    if (item.replyToClientId && !isBuddyActivityCheckpoint(item.replyToClientId)) {
      let forwardTargetClientId: string | null = null;
      for (let forward = itemIndex + 1; forward < items.length; forward += 1) {
        const candidate = items[forward]!;
        if (
          candidate.type === 'message' &&
          isEligibleBotStartedTasksReply(candidate.message) &&
          candidate.message.replyToClientId === item.replyToClientId
        ) {
          forwardTargetClientId = candidate.message.clientId;
          if (isCompletedAssistantMessage(candidate.message)) break;
        }
      }
      if (forwardTargetClientId) {
        deferredByClientId.set(
          forwardTargetClientId,
          mergeBotStartedTasks(deferredByClientId.get(forwardTargetClientId), item.tasks),
        );
        continue;
      }
    }

    let insertAt = result.length;
    while (
      insertAt > 0 &&
      result[insertAt - 1]?.type === 'message' &&
      isIndependentHostBuddyMessage((result[insertAt - 1] as Extract<RenderItem, { type: 'message' }>).message)
    ) {
      insertAt -= 1;
    }
    const tasks = item.tasks.filter(task => !task.orcaDispatch);
    if (tasks.length) result.splice(insertAt, 0, tasks.length === item.tasks.length ? item : { ...item, tasks });
  }
  return result;
}

export function BotStartedTasks({ tasks, hostSessionId }: { tasks: readonly BotStartedTask[]; hostSessionId?: string }) {
  const { t } = useTranslation();
  if (tasks.length === 0 || isSharedTaskPeer(getStickySessionDeviceId(hostSessionId) ?? '')) return null;
  return (
    <div className="my-1 flex max-w-[680px] flex-col gap-2" data-testid="bot-started-tasks">
      <span className="text-12 font-medium text-[var(--text-secondary)]">
        {t(tasks.some((task) => task.created) ? 'chat.botStartedTasks.started' : 'chat.botStartedTasks.handedTo')}
      </span>
      <div className="flex flex-wrap gap-2">
        {tasks.map((task) => <TaskChip key={task.sessionId} task={task} hostSessionId={hostSessionId} />)}
      </div>
    </div>
  );
}

export function BotTaskLetterPill({ senderSessionId, senderTitle, hostSessionId, preview, expanded, onToggle }: {
  senderSessionId?: string;
  senderTitle: string | null;
  hostSessionId?: string;
  preview: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(senderSessionId, hostSessionId, senderTitle) || t('chat.botStartedTasks.untitled');
  return (
    <button
      type="button"
      aria-expanded={expanded}
      title={t('chat.botTaskLetter.toggle', { title })}
      onClick={onToggle}
      className={cn(BOT_TASK_PILL_CLASS, CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS, 'hover:bg-[var(--cmd-palette-item-hover)]')}
    >
      <CornerDownLeft size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0 max-w-[45%] shrink-0 truncate font-medium">{title}</span>
      <span className="shrink-0 text-[var(--text-secondary)]">{t('chat.botTaskLetter.replied')}</span>
      {!expanded && preview ? <span className="min-w-0 truncate text-[var(--text-secondary)]">{preview}</span> : null}
      {expanded
        ? <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        : <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />}
    </button>
  );
}

export function BotTaskLetterOpen({
  senderSessionId,
  senderMessageClientId,
  hostSessionId,
}: {
  senderSessionId?: string;
  senderMessageClientId?: string;
  hostSessionId?: string;
}) {
  const { t } = useTranslation();
  const open = useOpenLinkedTask(senderSessionId, hostSessionId, true, senderMessageClientId);
  if (!open) return null;
  return (
    <button type="button" data-split-pane-route-action="" onClick={open}
      className={cn('inline-flex items-center gap-0.5 rounded-[4px] text-13 text-[var(--text-secondary)] hover:text-[var(--msg-assistant-text)]', CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS)}>
      {t('chat.botTaskLetter.openTask')}
      <ChevronRight size={14} aria-hidden className="shrink-0" />
    </button>
  );
}
