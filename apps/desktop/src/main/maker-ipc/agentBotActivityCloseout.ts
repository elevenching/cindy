import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import type { AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import { gitExec, GitExecError } from '../worktree/gitExec.js';
import type { WorktreeRecycleRecord } from '../worktree/recycleJournal.js';
import type { WorktreeMeta } from '../worktree/types.js';

interface CloseoutPorts {
  persist(receipt: AgentBotActivityCloseout): Promise<void>;
  inspect(): Promise<AgentBotCloseoutItem[]>;
  publish(receipt: AgentBotActivityCloseout): Promise<boolean>;
}

/** Retry only from a new explicit request. The caller holds the activity input boundary. */
export async function finishAgentBotActivity(
  activity: Pick<AgentBotActivityCloseout, 'updatedAt' | 'inputRevision'>,
  previous: AgentBotActivityCloseout | undefined, ports: CloseoutPorts,
): Promise<AgentBotActivityArchiveResult> {
  const prior = previous?.updatedAt === activity.updatedAt && previous.inputRevision === activity.inputRevision ? previous : undefined;
  if (prior?.phase === 'completed') return 'ok';
  let receipt: AgentBotActivityCloseout = { ...activity, id: prior?.id ?? randomUUID(), phase: 'working', items: prior?.items ?? [] };
  if (prior?.phase !== 'ready') await ports.persist(receipt);
  const items = await ports.inspect();
  if (prior?.phase === 'ready' && JSON.stringify(prior.items) !== JSON.stringify(items)) receipt.id = randomUUID();
  receipt = { ...receipt, items, phase: items.some(item => item.state === 'pending') ? 'pending' : 'ready' };
  await ports.persist(receipt);
  if (receipt.phase !== 'ready' || !await ports.publish(receipt)) return 'pending';
  await ports.persist({ ...receipt, phase: 'completed' });
  return 'ok';
}

const readGit = { timeoutMs: 8_000, repairSafeDirectory: false, disableAutoMaintenance: true };

export async function keepCloseoutWorktree(
  meta: WorktreeMeta, deliverables: readonly string[],
): Promise<AgentBotCloseoutItem['reason'] | undefined> {
  if (meta.ephemeral || meta.multibox || meta.pendingSessionTransfer || meta.backgroundCheckoutPending || !meta.ownerStamp) return 'protected';
  if (deliverables.some(path => {
    const offset = relative(meta.path, path);
    return !offset || (!offset.startsWith('..') && !isAbsolute(offset));
  })) return 'files';
  try {
    const status = await gitExec(['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], meta.path, readGit);
    if (status.stdout.trim()) return 'files';
    // A source branch is resolved to a commit by Git. An unresolved source keeps the checkout.
    await gitExec(['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/' + meta.sourceBranch], meta.path, readGit);
    return undefined;
  } catch {
    return 'unverified';
  }
}

/** A journal transition alone cannot prove the live worktree and its branch were removed. */
export async function verifyCloseoutRecycle(record: WorktreeRecycleRecord): Promise<boolean> {
  if (record.phase !== 'removed') return false;
  const absent = (path: string) => lstat(path).then(() => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  if (!await absent(record.meta.path) || (record.meta.quarantinePath && !await absent(record.meta.quarantinePath))) return false;
  try {
    await gitExec(['show-ref', '--verify', '--quiet', 'refs/heads/' + record.meta.branch], record.meta.baseRepo, readGit);
    return false;
  } catch (error) {
    return error instanceof GitExecError && error.exitCode === 1 && !error.timedOut && !error.aborted;
  }
}
