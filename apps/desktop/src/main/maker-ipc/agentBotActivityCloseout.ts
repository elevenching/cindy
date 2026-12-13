import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import type { Maker, Session } from '@cindy/maker-core';
import type { AgentBotActivityItem, AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import { gitExec, GitExecError } from '../worktree/gitExec.js';
import type { WorktreeRecycleRecord } from '../worktree/recycleJournal.js';
import type { WorktreeMeta } from '../worktree/types.js';
import { hasSendToSessionLock, isSendToSessionLockHeldByCurrentCall } from './sendToSessionLock.js';

export function hasExternalCloseoutSend(sessionId: string): boolean {
  return hasSendToSessionLock(sessionId) && !isSendToSessionLockHeldByCurrentCall(sessionId);
}

export class AgentBotCloseoutBlocked extends Error {
  constructor(readonly reason: 'busy' | 'changed') {
    super(reason === 'busy' ? 'The activity is in use' : 'The activity or execution changed during closeout');
  }
}

interface CloseoutPorts {
  persist(receipt: AgentBotActivityCloseout): Promise<void>;
  persistFailure?(receipt: AgentBotActivityCloseout): Promise<void>;
  inspect(): Promise<AgentBotCloseoutItem[]>;
  publish(receipt: AgentBotActivityCloseout): Promise<boolean>;
  reportFailure?(stage: NonNullable<AgentBotActivityCloseout['failure']>, error: unknown): void;
}

export async function finishAgentBotActivity(
  activity: Pick<AgentBotActivityCloseout, 'updatedAt' | 'inputRevision'>,
  previous: AgentBotActivityCloseout | undefined, ports: CloseoutPorts,
): Promise<AgentBotActivityArchiveResult> {
  const prior = previous?.updatedAt === activity.updatedAt && previous.inputRevision === activity.inputRevision ? previous : undefined;
  if (prior?.phase === 'completed') return 'ok';
  let receipt: AgentBotActivityCloseout = { ...activity, id: prior?.id ?? randomUUID(), phase: 'working', items: prior?.items ?? [] };
  if (prior?.phase !== 'ready') await ports.persist(receipt);
  let stage: NonNullable<AgentBotActivityCloseout['failure']> = 'inspection';
  try {
    const items = await ports.inspect();
    if (prior?.phase === 'ready' && JSON.stringify(prior.items) !== JSON.stringify(items)) receipt.id = randomUUID();
    receipt = { ...receipt, items, phase: items.some(item => item.state === 'pending') ? 'pending' : 'ready' };
    await ports.persist(receipt);
    if (receipt.phase !== 'ready') return 'pending';
    stage = 'publication';
    if (!await ports.publish(receipt)) {
      await ports.persist({ ...receipt, failure: stage });
      return 'pending';
    }
    stage = 'archiving';
    await ports.persist({ ...receipt, phase: 'completed' });
    return 'ok';
  } catch (error) {
    const failure = error instanceof AgentBotCloseoutBlocked ? error.reason : stage;
    ports.reportFailure?.(failure, error);
    const last = receipt.phase === 'working' && prior?.phase === 'ready' ? prior : receipt;
    await (ports.persistFailure ?? ports.persist)({
      ...last, phase: last.phase === 'ready' ? 'ready' : 'pending', failure,
    });
    return 'pending';
  }
}

const readGit = { timeoutMs: 8_000, repairSafeDirectory: false, disableAutoMaintenance: true };

export type AgentBotCloseoutPath = 'fast' | 'agent';

export interface AgentBotCloseoutPathInput {
  projectCount: number;
  provenPlainChat: boolean;
  state: AgentBotActivityItem['state'];
  hasUnresolvedCloseout: boolean;
  hasPendingInteraction: boolean;
  hasExtraInstruction?: boolean;
}

export function selectAgentBotCloseoutPath(input: AgentBotCloseoutPathInput): AgentBotCloseoutPath {
  if (
    !input.provenPlainChat
    || input.projectCount > 0
    || input.state !== 'completed'
    || input.hasUnresolvedCloseout
    || input.hasPendingInteraction
    || input.hasExtraInstruction
  ) {
    return 'agent';
  }
  return 'fast';
}

export function isPlainAgentBotActivityHistory(
  turns: readonly { role: string; clientId: string | null; replyTo: string | null; completed: number | null }[],
) {
  const inputs = new Set<string>();
  const answers = new Set<string>();
  const replies = new Set<string>();
  for (const turn of turns) {
    if (turn.role === 'user' && turn.clientId?.startsWith('agent-bot-activity-input:')) {
      inputs.add(turn.clientId);
    } else if ((turn.role === 'assistant' || turn.role === 'thinking') && turn.replyTo) {
      replies.add(turn.replyTo);
      if (turn.role === 'assistant' && turn.completed === 1) answers.add(turn.replyTo);
    } else {
      return false;
    }
  }
  return inputs.size > 0 && inputs.size === answers.size && [...inputs].every(id => answers.has(id))
    && [...replies].every(id => inputs.has(id));
}

export async function reconcileAgentBotCloseoutTemporaries(
  items: AgentBotCloseoutItem[],
  ids: readonly string[],
  recycle: (id: string) => Promise<AgentBotCloseoutItem[]>,
): Promise<AgentBotCloseoutItem[]> {
  let current = items;
  for (const id of ids) {
    const results = await recycle(id);
    if (results.length) {
      const recycled = results.some(item => item.state === 'recycled');
      current = [...current.filter(item => item.sessionId !== id || item.resource !== 'temporary'
        || (item.state === 'recycled' && !recycled)), ...results];
    } else {
      current = current.map(item => item.sessionId === id && item.resource === 'temporary' && item.state === 'pending'
        ? { ...item, state: 'recycled', reason: undefined } : item);
    }
  }
  return current;
}

export async function releaseAgentBotActivityRuntime(
  maker: Pick<Maker, 'getSession' | 'closeSessionIfCurrent'>,
  live: Session,
  suppressRehydrate: <T>(id: string, run: () => Promise<T>) => Promise<T>,
  retry: boolean,
): Promise<'busy' | 'runtime' | undefined> {
  return suppressRehydrate(live.id, async () => {
    const closed = await maker.closeSessionIfCurrent(live, 'runtime-refresh', {
      onlyIfIdle: !(retry && live.getStatus() === 'error'),
      teardown: { reason: 'navigation', requireRuntimeExit: true },
    });
    const remaining = maker.getSession(live.id);
    if (closed === 'closed') return remaining ? 'runtime' : undefined;
    return remaining ? 'busy' : undefined;
  });
}

export interface CloseoutWorktreeInspection {
  status: 'clean_merged' | 'dirty_files' | 'unmerged_branch' | 'deliverable_inside' | 'protected' | 'unverified';
  keepReason?: AgentBotCloseoutItem['reason'];
  branch: string;
  sourceBranch: string;
  dirtyCount?: number;
  dirtySample?: string[];
}

export async function inspectCloseoutWorktree(
  meta: WorktreeMeta,
  deliverables: readonly string[],
): Promise<CloseoutWorktreeInspection> {
  const base = { branch: meta.branch, sourceBranch: meta.sourceBranch };
  if (meta.ephemeral || meta.multibox || meta.pendingSessionTransfer || meta.backgroundCheckoutPending || !meta.ownerStamp) {
    return { ...base, status: 'protected', keepReason: 'protected' };
  }
  if (deliverables.some(path => {
    const offset = relative(meta.path, path);
    return !offset || (!offset.startsWith('..') && !isAbsolute(offset));
  })) {
    return { ...base, status: 'deliverable_inside', keepReason: 'files' };
  }
  try {
    const status = await gitExec(['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], meta.path, readGit);
    const dirtyLines = status.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
    if (dirtyLines.length > 0) {
      return {
        ...base,
        status: 'dirty_files',
        keepReason: 'files',
        dirtyCount: dirtyLines.length,
        dirtySample: dirtyLines.slice(0, 5),
      };
    }
  } catch {
    return { ...base, status: 'unverified', keepReason: 'unverified' };
  }
  try {
    await gitExec(['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/' + meta.sourceBranch], meta.path, readGit);
    return { ...base, status: 'clean_merged' };
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1 && !error.timedOut && !error.aborted) {
      return { ...base, status: 'unmerged_branch', keepReason: 'unmerged' };
    }
    return { ...base, status: 'unverified', keepReason: 'unverified' };
  }
}

export async function keepCloseoutWorktree(
  meta: WorktreeMeta, deliverables: readonly string[],
): Promise<AgentBotCloseoutItem['reason'] | undefined> {
  return (await inspectCloseoutWorktree(meta, deliverables)).keepReason;
}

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
