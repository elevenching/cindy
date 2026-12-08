import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import type { AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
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

/** Retry only from a new explicit request. The caller holds the activity input boundary. */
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
    // A ready receipt may already have a published reply. Keep its identity
    // so retry can verify the original reply before archiving.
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
  state: 'waiting' | 'running' | 'completed' | 'failed';
  hasUnresolvedCloseout: boolean;
  hasPendingInteraction: boolean;
  hasExtraInstruction?: boolean;
}

export function selectAgentBotCloseoutPath(input: AgentBotCloseoutPathInput): AgentBotCloseoutPath {
  if (
    input.projectCount > 0
    || input.state !== 'completed'
    || input.hasUnresolvedCloseout
    || input.hasPendingInteraction
    || input.hasExtraInstruction
  ) {
    return 'agent';
  }
  return 'fast';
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

export interface CloseoutCommitmentCheckInput {
  executions: readonly {
    sessionId: string;
    title: string;
    phase: string;
    sessionStatus: string | null;
    busy: boolean;
    protectedExecution: boolean;
    worktreeStatus?: CloseoutWorktreeInspection['status'] | 'removed' | 'recycling' | 'none';
    recycleVerified?: boolean;
  }[];
  hasActiveLaneInput: boolean;
  hasPendingInteraction: boolean;
  items: readonly AgentBotCloseoutItem[];
}

export function evaluateCloseoutCommitmentReadiness(input: CloseoutCommitmentCheckInput): {
  allowed: boolean;
  blockers: string[];
} {
  const blockers: string[] = [];
  if (input.hasActiveLaneInput) {
    blockers.push('new_owner_input_pending');
  }
  if (input.hasPendingInteraction) {
    blockers.push('pending_owner_interaction');
  }
  for (const exec of input.executions) {
    if (exec.busy) {
      blockers.push(`execution_busy:${exec.sessionId}`);
      continue;
    }
    if (exec.protectedExecution) continue;
    if (exec.phase !== 'completed') {
      blockers.push(`execution_not_completed:${exec.sessionId}:${exec.phase}`);
    }
    if (exec.sessionStatus !== 'archived') {
      blockers.push(`execution_not_archived:${exec.sessionId}`);
    }
    if (exec.worktreeStatus && exec.worktreeStatus !== 'none' && exec.worktreeStatus !== 'removed'
      && exec.worktreeStatus !== 'clean_merged' && exec.recycleVerified === false) {
      // A retained worktree is only commit-ready when the execution itself was explicitly archived while preserving it.
      if (exec.sessionStatus !== 'archived') {
        blockers.push(`worktree_blocked:${exec.sessionId}:${exec.worktreeStatus}`);
      }
    }
    if (exec.worktreeStatus === 'recycling' || (exec.worktreeStatus === 'clean_merged' && exec.recycleVerified === false)) {
      blockers.push(`worktree_recycle_unverified:${exec.sessionId}`);
    }
  }
  for (const item of input.items) {
    if (item.state === 'pending') {
      blockers.push(`item_pending:${item.sessionId}:${item.reason ?? 'unverified'}`);
    }
  }
  return { allowed: blockers.length === 0, blockers: [...new Set(blockers)] };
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
