import type { BuddyActivityCallback, BuddyActivityCommand } from '@cindy/mcps';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import type { CloseoutWorktreeInspection } from './agentBotActivityCloseout.js';
import type { AgentBotTemporaryInspection } from './agentBotActivityTemporary.js';

export type CloseoutCommand = Extract<BuddyActivityCommand, {
  action: 'inspect_closeout' | 'archive_execution' | 'recycle_temporary' | 'commit_closeout';
}>;

export function isCloseoutCommand(command: BuddyActivityCommand): command is CloseoutCommand {
  return command.action === 'inspect_closeout' || command.action === 'archive_execution'
    || command.action === 'recycle_temporary' || command.action === 'commit_closeout';
}

export function ownerApprovedWorktreeRetention(text: string | undefined) {
  return /^(保留工作树并继续收尾|keep the worktrees and finish the activity)[。.!！]?$/iu.test(text?.trim() ?? '');
}

export interface CloseoutExecution {
  sessionId: string;
  title: string;
  activities: { id: string; kind: string; phase: string; revision: number; deliveryId?: string; deliveryVisible: boolean }[];
  status: string | null;
  busy: boolean;
  protected: boolean;
  worktree: CloseoutWorktreeInspection | { status: 'none' | 'removed' | 'recycling' | 'unverified' };
  result: AgentBotCloseoutItem;
}

export interface CloseoutTemporary extends AgentBotTemporaryInspection {
  sessionId: string;
}

export interface CloseoutInventory {
  executions: CloseoutExecution[];
  temporary: CloseoutTemporary[];
}

function blockersFor(inventory: CloseoutInventory, items: AgentBotCloseoutItem[]) {
  const blockers = inventory.executions.flatMap(({ result, sessionId, busy }) =>
    busy || result.state === 'pending' ? [{ sessionId, reason: busy ? 'busy' : result.reason ?? 'unverified' }] : []);
  for (const temporary of inventory.temporary) {
    if (temporary.hasRegistered && !items.some(item => item.resource === 'temporary'
      && item.sessionId === temporary.sessionId && item.state === 'retained')) {
      blockers.push({ sessionId: temporary.sessionId, reason: 'recycle' });
    }
  }
  return blockers;
}

export function createAgentBotCloseoutRuntime(input: {
  receipt: AgentBotActivityCloseout;
  allowRetain: boolean;
  list(): Promise<CloseoutInventory>;
  archive(sessionId: string, retain: boolean): Promise<AgentBotCloseoutItem>;
  recycle(sessionId: string): Promise<AgentBotCloseoutItem[]>;
  persist(receipt: AgentBotActivityCloseout): Promise<void>;
}) {
  let receipt = input.receipt;
  let staged = false;
  let operations = Promise.resolve<unknown>(undefined);

  async function save(phase: AgentBotActivityCloseout['phase'], inventory: CloseoutInventory) {
    const items = [...inventory.executions.map(execution => execution.result),
      ...receipt.items.filter(item => item.resource === 'temporary')];
    receipt = { ...receipt, phase, items };
    await input.persist(receipt);
  }

  function exclusive<T>(perform: () => Promise<T>) {
    const next = operations.catch(() => undefined).then(perform);
    operations = next;
    return next;
  }

  function invoke(command: CloseoutCommand, assertCaller: () => void): ReturnType<BuddyActivityCallback> {
    return exclusive(async () => {
      assertCaller();
      const inventory = await input.list();
      assertCaller();
      if (command.action === 'inspect_closeout') return { ok: true, closeout: inventory };
      if (staged) return { ok: false, errorCode: 'CONFLICT', message: 'The closeout is awaiting the final reply.' };
      if (command.action === 'commit_closeout') {
        const blockers = blockersFor(inventory, receipt.items);
        if (blockers.length) return { ok: false, errorCode: 'CLOSEOUT_BLOCKED', blockers };
        await save('ready', inventory);
        assertCaller();
        staged = true;
        return { ok: true, staged: true };
      }
      if (command.action === 'archive_execution') {
        if (command.preserve_dirty_worktree && !input.allowRetain) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'The owner must explicitly approve retaining the worktrees.' };
        }
        const scope = new Set(inventory.executions.map(execution => execution.sessionId));
        const ids = new Set([...(command.session_ids ?? []), ...(command.session_id ? [command.session_id] : [])]);
        if ([...ids].some(id => !scope.has(id))) return { ok: false, errorCode: 'NOT_FOUND', message: 'The execution is outside this activity.' };
        const results = [];
        for (const id of ids.size ? ids : scope) {
          assertCaller();
          results.push(await input.archive(id, command.preserve_dirty_worktree === true));
        }
        await save('working', await input.list());
        return { ok: true, closeout: results };
      }
      const ids = inventory.temporary.map(entry => entry.sessionId);
      if (command.session_id && !ids.includes(command.session_id)) {
        return { ok: false, errorCode: 'NOT_FOUND', message: 'The temporary directory is outside this activity.' };
      }
      const results: AgentBotCloseoutItem[] = [];
      for (const id of command.session_id ? [command.session_id] : ids) {
        assertCaller();
        const next = await input.recycle(id);
        receipt = { ...receipt, items: [...receipt.items.filter(item => item.resource !== 'temporary' || item.sessionId !== id), ...next] };
        results.push(...next);
      }
      await save('working', await input.list());
      return { ok: true, closeout: results };
    });
  }

  return {
    invoke,
    async canFinalize() {
      return staged && !blockersFor(await input.list(), receipt.items).length;
    },
    receipt: () => receipt,
  };
}
