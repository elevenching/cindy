import type { BuddyActivityCallback, BuddyActivityCommand } from '@cindy/mcps';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import type { CloseoutWorktreeInspection } from './agentBotActivityCloseout.js';
import type { AgentBotTemporaryInspection } from './agentBotActivityTemporary.js';
import type { DuplexCloseoutCheckpoint } from './buddyActivity.js';

export type CloseoutCommand = Extract<BuddyActivityCommand, {
  action: 'inspect_closeout' | 'archive_execution' | 'recycle_temporary' | 'commit_closeout';
}>;

export function isCloseoutCommand(command: BuddyActivityCommand): command is CloseoutCommand {
  return command.action === 'inspect_closeout' || command.action === 'archive_execution'
    || command.action === 'recycle_temporary' || command.action === 'commit_closeout';
}

export function readCloseoutResumeReceipt(
  activity: { sessionId: string | null; closeout?: AgentBotActivityCloseout },
  authorization: DuplexCloseoutCheckpoint['authorization'], permissionMode: string,
) {
  const { closeout, sessionId } = activity;
  if (closeout?.id === authorization.closeoutId && closeout.mode === 'agent'
    && (closeout.phase === 'working' || closeout.phase === 'pending')
    && sessionId === authorization.laneSessionId && permissionMode === authorization.permissionMode) return closeout;
}

export function recoverStagedActivityCloseout(
  receipt: AgentBotActivityCloseout | undefined, inputId: string, permissionMode: string | null,
  fingerprint: string,
) {
  if (receipt?.mode === 'agent' && receipt.stagedInputId === inputId
    && receipt.stagedPermissionMode === permissionMode && receipt.cleanupFingerprint === fingerprint
    && (receipt.phase === 'ready' || receipt.phase === 'pending')) return receipt;
}

export function canRetryWindowBlockedCloseout(
  receipt: AgentBotActivityCloseout | undefined, sourceId: string, inputRevision: string | undefined,
) {
  return receipt?.mode === 'agent' && receipt.phase === 'pending' && receipt.resultSourceId === sourceId
    && receipt.inputRevision === inputRevision && !receipt.stagedInputId
    && receipt.items.some(item => !item.resource && item.state === 'pending' && item.reason === 'window_unready')
    && receipt.items.every(item => item.state !== 'pending' || item.reason === 'window_unready');
}

export interface CloseoutExecution {
  sessionId: string;
  title: string;
  activities: { id: string; kind: string; phase: string; revision: number; deliveryId?: string; deliveryVisible: boolean }[];
  status: string | null;
  busy: boolean;
  protected: boolean;
  worktree: CloseoutWorktreeInspection | { status: 'none' | 'removed' | 'recycling' | 'unverified' | 'protected' };
  result: AgentBotCloseoutItem;
}

export interface CloseoutTemporary extends AgentBotTemporaryInspection {
  sessionId: string;
}

export interface CloseoutInventory {
  executions: CloseoutExecution[];
  temporary: CloseoutTemporary[];
}

export function closeoutProjectsForRoot<T extends { rootId: string }>(projects: readonly T[], rootId: string): T[] {
  return projects.filter(project => project.rootId === rootId);
}

export function closeoutInventoryBlockers(inventory: CloseoutInventory, items: AgentBotCloseoutItem[], hostWillRecycle = false) {
  const blockers = inventory.executions.flatMap(({ result, sessionId, busy }) =>
    busy || result.state === 'pending'
      ? (hostWillRecycle && !busy && result.reason === 'recycle' ? []
        : [{ sessionId, reason: busy ? 'busy' : result.reason ?? 'unverified' }])
      : []);
  if (!hostWillRecycle) {
    for (const item of items.filter(item => item.resource === 'temporary' && item.state === 'pending')) {
      blockers.push({ sessionId: item.sessionId, reason: item.reason ?? 'recycle' });
    }
  }
  for (const temporary of inventory.temporary) {
    if (!hostWillRecycle && temporary.hasRegistered && !items.some(item => item.resource === 'temporary'
      && item.sessionId === temporary.sessionId && item.state === 'retained')) {
      blockers.push({ sessionId: temporary.sessionId, reason: 'recycle' });
    }
  }
  return blockers;
}

export function createAgentBotCloseoutRuntime(input: {
  receipt: AgentBotActivityCloseout;
  readOnlyInspection?: boolean;
  hostWillRecycle?: boolean;
  requireGoalStatus?: boolean;
  request: { inputId: string; permissionMode: string | null };
  list(): Promise<CloseoutInventory>;
  recycle(sessionId: string, assertCaller: () => void): Promise<AgentBotCloseoutItem[]>;
  persist(receipt: AgentBotActivityCloseout): Promise<void>;
}) {
  let receipt = input.receipt;
  let staged = false;
  let continued = false;
  let operations = Promise.resolve<unknown>(undefined);

  async function save(phase: AgentBotActivityCloseout['phase'], inventory: CloseoutInventory, write = true) {
    const items = [...inventory.executions.map(execution => execution.result),
      ...receipt.items.filter(item => item.resource === 'temporary')];
    receipt = { ...receipt, phase, items };
    if (write) await input.persist(receipt);
  }

  function exclusive<T>(perform: () => Promise<T>) {
    const next = operations.catch(() => undefined).then(perform);
    operations = next;
    return next;
  }

  function invoke(command: CloseoutCommand, assertCaller: () => void): ReturnType<BuddyActivityCallback> {
    return exclusive(async () => {
      assertCaller();
      if (continued) return { ok: false, errorCode: 'CONFLICT', message: 'Wait for the execution report to resume closeout.' };
      if (command.action === 'archive_execution') {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Archive the activity separately after closeout.' };
      }
      const inventory = await input.list();
      assertCaller();
      if (command.action === 'inspect_closeout') {
        if (!staged) await save('working', inventory, !input.readOnlyInspection);
        return { ok: true, closeout: inventory };
      }
      if (staged) return { ok: false, errorCode: 'CONFLICT', message: 'The closeout is awaiting the final reply.' };
      if (command.action === 'commit_closeout') {
        if (input.requireGoalStatus && !command.goal_status) {
          return { ok: false, errorCode: 'INVALID_ARGS',
            message: 'Review the original user goal and pass goal_status=completed or goal_status=incomplete.' };
        }
        if (command.goal_status !== 'incomplete') {
          const blockers = closeoutInventoryBlockers(inventory, receipt.items, input.hostWillRecycle);
          if (blockers.length) return { ok: false, errorCode: 'CLOSEOUT_BLOCKED', blockers };
        }
        receipt = { ...receipt, summary: command.summary, retainedNote: command.retained_note,
          ...(command.goal_status ? { goalStatus: command.goal_status } : {}),
          stagedInputId: input.request.inputId, stagedPermissionMode: input.request.permissionMode };
        await save('ready', inventory);
        assertCaller();
        staged = true;
        return { ok: true, staged: true };
      }
      const ids = inventory.temporary.map(entry => entry.sessionId);
      if (command.session_id && !ids.includes(command.session_id)) {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'The temporary directory is outside this activity.' };
      }
      if (input.readOnlyInspection) await input.persist(receipt);
      const results: AgentBotCloseoutItem[] = [];
      for (const id of command.session_id ? [command.session_id] : ids) {
        assertCaller();
        const next = await input.recycle(id, assertCaller);
        receipt = { ...receipt, items: [...receipt.items.filter(item => item.resource !== 'temporary' || item.sessionId !== id), ...next] };
        results.push(...next);
      }
      await save('working', await input.list());
      return { ok: true, closeout: results };
    });
  }

  return {
    invoke,
    continueExecution(perform: (markDispatched: () => void) => ReturnType<BuddyActivityCallback>): ReturnType<BuddyActivityCallback> {
      return exclusive(async () => {
        if (staged || continued) return { ok: false, errorCode: 'CONFLICT', message: 'Finish this turn before continuing another execution.' };
        return perform(() => { continued = true; });
      });
    },
    async canFinalize() {
      return staged && (receipt.goalStatus === 'incomplete'
        || !closeoutInventoryBlockers(await input.list(), receipt.items, input.hostWillRecycle).length);
    },
    hasContinued: () => continued,
    receipt: () => receipt,
  };
}
