import { projectExecutionRules } from './agent-bot-rules/goalRules.js';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Maker, Session } from '@cindy/maker-core';
import type { AgentBotActivityItem, AgentBotActivityArchiveResult, AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../shared/agentBotActivities.js';
import { gitExec, GitExecError } from '../worktree/gitExec.js';
import type { WorktreeRecycleRecord } from '../worktree/recycleJournal.js';
import type { WorktreeMeta } from '../worktree/types.js';
import * as worktreeStore from '../worktree/worktreeStore.js';
import { hasSendToSessionLock, isSendToSessionLockHeldByCurrentCall } from './sendToSessionLock.js';
import { isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';

export function hasExternalCloseoutSend(sessionId: string): boolean {
  return hasSendToSessionLock(sessionId) && !isSendToSessionLockHeldByCurrentCall(sessionId);
}

export interface CloseoutExecutionClassificationInput {
  entry: Pick<AgentBotCloseoutItem, 'sessionId' | 'title'>;
  deferredReason?: AgentBotCloseoutItem['reason'];
  fallbackBusy: boolean;
  delivered: boolean;
  protectedFromArchive: boolean;
  needsProjectCleanup: boolean;
  worktreeKeepReason?: AgentBotCloseoutItem['reason'];
  removed: boolean;
  status: string | null | undefined;
}

export function classifyCloseoutExecutionResult(input: CloseoutExecutionClassificationInput): AgentBotCloseoutItem {
  const pendingReason: AgentBotCloseoutItem['reason'] = input.deferredReason
    ?? (input.fallbackBusy ? 'busy'
      : !input.delivered ? 'delivery'
        : input.protectedFromArchive ? 'protected'
          : input.needsProjectCleanup ? (input.worktreeKeepReason ?? 'recycle') : undefined);
  if (pendingReason) return { ...input.entry, state: 'pending', reason: pendingReason };
  return { ...input.entry, state: input.removed ? 'recycled' : input.status === 'archived' ? 'archived' : 'retained' };
}

export function retainedWorktreeResult(item: AgentBotCloseoutItem, checked?: CloseoutWorktreeInspection): AgentBotCloseoutItem {
  if (item.state !== 'pending' || item.reason !== 'recycle') return item;
  return { ...item, state: checked?.status === 'clean_merged' ? 'retained' : 'pending', reason: 'files' };
}

export function reconcileCloseoutItemsAfterArchive(
  items: readonly AgentBotCloseoutItem[],
  archivedSessionIds: ReadonlySet<string>,
): AgentBotCloseoutItem[] {
  if (!archivedSessionIds.size) return [...items];
  return items.map(entry => {
    if (entry.resource || entry.state !== 'retained' || entry.reason === 'protected' || !archivedSessionIds.has(entry.sessionId)) {
      return entry;
    }
    if (entry.reason === 'files' || entry.reason === 'unmerged') return { ...entry, state: 'archived' };
    const { reason: _reason, ...rest } = entry;
    return { ...rest, state: 'archived' };
  });
}

export function mergeAgentBotCloseoutText(work: string, closeout: string): string {
  const delivery = work.trim();
  const report = closeout.trim();
  if (!delivery || delivery === report || report.startsWith(delivery + '\n\n')) return report;
  return [delivery, report].filter(Boolean).join('\n\n');
}

export function shouldPublishCloseoutResult(completed: boolean, sourceId?: string, afterDelivery?: boolean): boolean {
  return completed || Boolean(sourceId && !afterDelivery);
}

export function formatDeliveredCloseoutNotice(work: string, notice: string, succeeded: boolean): string {
  const status = notice.trim();
  if (succeeded) return [work.trim(), status].filter(Boolean).join('\n\n');
  return status;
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

export function isProtectedCloseoutRetention(item: AgentBotCloseoutItem) {
  return !item.resource && item.state === 'retained' && item.reason === 'protected';
}

export async function reconcileAgentBotCloseoutTemporaries(
  items: AgentBotCloseoutItem[],
  ids: readonly string[],
  recycle: (id: string) => Promise<AgentBotCloseoutItem[]>,
): Promise<AgentBotCloseoutItem[]> {
  let current = items;
  for (const id of ids) {
    if (items.some(item => item.sessionId === id && isProtectedCloseoutRetention(item))) {
      current = current.map(item => item.sessionId === id && item.resource === 'temporary' && item.state === 'pending'
        ? { ...item, state: 'retained', reason: 'protected' } : item);
      continue;
    }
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

export async function deliverAndReleaseIdleRuntimes(input: {
  parent: string;
  lane: string | null;
  executions: readonly { sessionId: string }[];
  signal: AbortSignal;
  runtime(id: string): Session | null | undefined;
  publish(): Promise<void>;
  release(id: string, signal: AbortSignal, expected: Session): Promise<unknown>;
  retained(id: string): void;
}) {
  const ids = new Set(input.executions.map(entry => entry.sessionId));
  if (input.lane) ids.add(input.lane);
  ids.delete(input.parent);
  const runtimes = new Map([...ids].map(id => [id, input.runtime(id)]));
  input.signal.throwIfAborted();
  await input.publish();
  for (const [id, expected] of runtimes) {
    if (!expected || input.signal.aborted || input.runtime(id) !== expected) continue;
    try {
      await input.release(id, input.signal, expected);
    } catch {
      if (!input.signal.aborted) input.retained(id);
    }
  }
}

export async function releaseCloseoutRuntimeWhenIdle(
  release: () => Promise<AgentBotCloseoutItem['reason'] | 'absent'>,
  signal: AbortSignal,
  deadline: number,
) {
  let interval = 250;
  for (;;) {
    signal.throwIfAborted();
    const result = await release();
    if (result !== 'busy') return result;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return result;
    await delay(Math.min(interval, remaining), undefined, { signal, ref: false });
    interval = Math.min(interval * 2, 2000);
  }
}

export function closeoutRuntimeDisposition(
  row: { source: string | null; status: string | null },
  lane: boolean,
  live: boolean,
) {
  if (row.source !== (lane ? 'bot' : 'desktop')) return 'protected';
  if (row.status === 'archived') return live ? 'protected' : 'absent';
  if (row.status !== 'active') return 'protected';
  return live ? 'release' : 'absent';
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
  status: 'clean_merged' | 'dirty_files' | 'unmerged_branch' | 'deliverable_inside' | 'protected' | 'removed' | 'unverified';
  keepReason?: AgentBotCloseoutItem['reason'];
  branch: string;
  sourceBranch: string;
  dirtyCount?: number;
  dirtySample?: string[];
  onlyUntracked?: boolean;
}

async function isPathMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export async function isCloseoutWorktreeDirectoryMissing(
  path: string,
  quarantinePath?: string,
): Promise<boolean> {
  if (!await isPathMissing(path)) return false;
  return !quarantinePath || await isPathMissing(quarantinePath);
}

export async function pruneCloseoutWorktreeRegistration(meta: WorktreeMeta): Promise<void> {
  await worktreeStore.del(meta.sessionId, meta);
}

export type CloseoutWorktreeBranchState = 'absent' | 'merged' | 'unmerged' | 'unverified';

export async function inspectCloseoutWorktreeBranch(meta: WorktreeMeta): Promise<CloseoutWorktreeBranchState> {
  if (!isManagedWorktreeBranchForName(meta.branch, meta.name)) return 'absent';
  const branchRef = 'refs/heads/' + meta.branch;
  try {
    await gitExec(['show-ref', '--verify', '--quiet', branchRef], meta.baseRepo, readGit);
  } catch {
    return 'absent';
  }
  try {
    await gitExec(['merge-base', '--is-ancestor', branchRef, 'refs/heads/' + meta.sourceBranch], meta.baseRepo, readGit);
    return 'merged';
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1 && !error.timedOut && !error.aborted) return 'unmerged';
    return 'unverified';
  }
}

export async function removeMergedCloseoutBranch(meta: WorktreeMeta): Promise<boolean> {
  if (await inspectCloseoutWorktreeBranch(meta) !== 'merged') return false;
  try {
    const branchRef = 'refs/heads/' + meta.branch;
    const worktrees = await gitExec(['worktree', 'list', '--porcelain'], meta.baseRepo, readGit);
    for (const block of worktrees.stdout.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/).map(line => line.trim());
      if (!lines.includes('branch ' + branchRef)) continue;
      const worktreePath = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length);
      if (worktreePath && await lstat(worktreePath).then(() => true, () => false)) return false;
    }
    const tip = (await gitExec(['rev-parse', '--verify', branchRef + '^{commit}'], meta.baseRepo, readGit)).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) return false;
    await gitExec(['update-ref', '--no-deref', '-d', branchRef, tip], meta.baseRepo, readGit);
    return true;
  } catch {
    return false;
  }
}

export async function canRecycleCloseoutCheckout(meta: WorktreeMeta, latest: WorktreeMeta | null, files: readonly string[]) {
  if (!latest || latest.sessionId !== meta.sessionId || latest.path !== meta.path || latest.branch !== meta.branch
    || latest.generation !== meta.generation || latest.createdAt !== meta.createdAt || latest.baseRepo !== meta.baseRepo
    || latest.sourceBranch !== meta.sourceBranch || latest.ownerStamp?.dataOwnerId !== meta.ownerStamp?.dataOwnerId) return false;
  const checkout = { ...latest, path: latest.quarantinePath ?? latest.path };
  return (await inspectCloseoutWorktree(checkout, files)).status === 'clean_merged';
}

export async function cleanupCloseoutWorktree(
  meta: WorktreeMeta,
  deliverables: readonly string[],
  removeWorktree: (meta: WorktreeMeta) => Promise<void>,
): Promise<CloseoutWorktreeInspection> {
  const initial = await inspectCloseoutWorktree(meta, deliverables, { onRemoved: pruneCloseoutWorktreeRegistration });
  if (initial.status === 'clean_merged') {
    await removeWorktree(meta);
    const after = await inspectCloseoutWorktree(meta, deliverables, { onRemoved: pruneCloseoutWorktreeRegistration });
    if (after.status !== 'removed') return after;
    await removeMergedCloseoutBranch(meta);
    return after;
  }
  if (initial.status === 'removed') await removeMergedCloseoutBranch(meta);
  return initial;
}

export async function inspectCloseoutWorktree(
  meta: WorktreeMeta,
  deliverables: readonly string[],
  options: { onRemoved?: (meta: WorktreeMeta) => Promise<void> } = {},
): Promise<CloseoutWorktreeInspection> {
  const base = { branch: meta.branch, sourceBranch: meta.sourceBranch };
  if (meta.ephemeral || meta.multibox || meta.pendingSessionTransfer || meta.backgroundCheckoutPending || !meta.ownerStamp) {
    return { ...base, status: 'protected', keepReason: 'protected' };
  }
  if (await isCloseoutWorktreeDirectoryMissing(meta.path, meta.quarantinePath)) {
    const branch = await inspectCloseoutWorktreeBranch(meta);
    if (branch === 'unmerged') return { ...base, status: 'unmerged_branch', keepReason: 'unmerged' };
    if (branch === 'unverified') return { ...base, status: 'unverified', keepReason: 'unverified' };
    await options.onRemoved?.(meta);
    return { ...base, status: 'removed' };
  }
  const inside = (root: string, file: string) => {
    const offset = relative(root, file);
    return offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset);
  };
  try {
    if (deliverables.length) {
      const root = await realpath(meta.path);
      for (const file of deliverables) {
        if (inside(meta.path, file) || inside(root, await realpath(file))) {
          return { ...base, status: 'deliverable_inside', keepReason: 'files' };
        }
      }
    }
    const status = await gitExec(['status', '--porcelain=v1', '--untracked-files=all'], meta.path, readGit);
    const dirtyLines = status.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
    if (dirtyLines.length > 0) {
      return {
        ...base,
        status: 'dirty_files',
        keepReason: 'files',
        onlyUntracked: dirtyLines.every(line => line.startsWith('?? ')),
        dirtyCount: dirtyLines.length,
        dirtySample: dirtyLines.slice(0, 5),
      };
    }
  } catch {
    return { ...base, status: 'unverified', keepReason: 'unverified' };
  }
  try {
    const branch = await gitExec(['symbolic-ref', '--short', 'HEAD'], meta.path, readGit);
    if (branch.stdout.trim() !== meta.branch) return { ...base, status: 'protected', keepReason: 'protected' };
    await gitExec(['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/' + meta.sourceBranch], meta.path, readGit);
    return { ...base, status: 'clean_merged' };
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1 && !error.timedOut && !error.aborted) {
      return { ...base, status: 'unmerged_branch', keepReason: 'unmerged' };
    }
    return { ...base, status: 'unverified', keepReason: 'unverified' };
  }
}

export async function inspectCloseoutMainWorkspace(workspacePath: string): Promise<CloseoutWorktreeInspection | { status: 'none' }> {
  let branch = 'HEAD';
  try {
    await gitExec(['rev-parse', '--show-toplevel'], workspacePath, readGit);
    const branchResult = await gitExec(['branch', '--show-current'], workspacePath, readGit);
    branch = branchResult.stdout.trim() || branch;
  } catch {
    return { status: 'none' };
  }
  try {
    const status = await gitExec(['status', '--porcelain=v1', '--untracked-files=all'], workspacePath, readGit);
    const dirtyLines = status.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
    if (!dirtyLines.length) return { status: 'none' };
    return {
      status: 'dirty_files', keepReason: 'files', branch, sourceBranch: branch,
      dirtyCount: dirtyLines.length, dirtySample: dirtyLines.slice(0, 5),
    };
  } catch {
    return { status: 'unverified', keepReason: 'unverified', branch, sourceBranch: branch };
  }
}

export async function keepCloseoutWorktree(
  meta: WorktreeMeta, deliverables: readonly string[],
): Promise<AgentBotCloseoutItem['reason'] | undefined> {
  return (await inspectCloseoutWorktree(meta, deliverables)).keepReason;
}

export interface DetectedCloseoutSkill {
  name: string;
  path: string;
}

const PROJECT_CLOSEOUT_SKILL_CANDIDATES: readonly DetectedCloseoutSkill[] = [
  { name: 'task-finish', path: '.agents/skills/task-finish/SKILL.md' },
  { name: 'task-finish', path: '.claude/skills/task-finish/SKILL.md' },
  { name: 'closeout', path: '.agents/skills/closeout/SKILL.md' },
  { name: 'closeout', path: '.claude/skills/closeout/SKILL.md' },
  { name: 'cindy-delivery-closeout', path: '.agents/skills/cindy-delivery-closeout/SKILL.md' },
  { name: 'task-finish', path: 'skills/task-finish/SKILL.md' },
];

export async function detectProjectCloseoutSkill(projectPath: string | null | undefined): Promise<DetectedCloseoutSkill | undefined> {
  if (!projectPath || !isAbsolute(projectPath)) return undefined;
  const root = resolve(projectPath);
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return undefined;
  }
  for (const candidate of PROJECT_CLOSEOUT_SKILL_CANDIDATES) {
    const absPath = resolve(root, candidate.path);
    const rel = relative(root, absPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      const realTarget = await realpath(absPath);
      const realRel = relative(rootReal, realTarget);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) continue;
      const info = await stat(realTarget);
      if (info.isFile()) return { name: candidate.name, path: absPath };
    } catch {
    }
  }
  return undefined;
}

export function closeoutCoreRulesFromSkill(raw: string): string {
  const withoutFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/u, '').trim();
  const idleSectionIndex = withoutFrontmatter.indexOf('## Execution session idle review');
  return (idleSectionIndex >= 0 ? withoutFrontmatter.slice(0, idleSectionIndex) : withoutFrontmatter).trim();
}

export function buildAgentBotCloseoutContinuationPrompt(input: {
  projectPath?: string | null;
  detectedSkill?: DetectedCloseoutSkill;
  fallbackSkill: string;
  ownerText?: string;
  ownerMessage?: string;
}): string {
  const sections: string[] = [...projectExecutionRules];
  if (input.detectedSkill) {
    sections.push(
      `Read and follow the project closeout skill \`${input.detectedSkill.name}\` (${input.detectedSkill.path}). Complete only delivery, task updates and project cleanup authorized by the current user request and project rules. Confirm conditions first and reuse verified results. Keep existing permission and approval flows.`,
    );
  } else {
    const coreRules = closeoutCoreRulesFromSkill(input.fallbackSkill);
    sections.push(
      input.projectPath
        ? 'No project-specific closeout skill was found. Run the built-in closeout rules below within the user’s authorization.'
        : 'Verify delivery and run the built-in closeout rules below only for the current execution and resources it owns within the user’s authorization.',
    );
    if (coreRules) sections.push(coreRules);
  }
  sections.push(
    'Leave the current session, its Cindy-managed worktree and activity temporary registration to the host. Report a verifiable closeout receipt stating what was verified, cleaned or released, and anything unresolved or retained with reasons.',
  );
  if (input.ownerText && input.ownerMessage) sections.push('Owner request: ' + input.ownerMessage);
  return sections.join('\n\n');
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
