import { gitExec, GitExecError } from '../worktree/gitExec.js';
import type { WorktreeMeta } from '../worktree/types.js';

export interface ProjectObservation {
  target: string;
  targetCommit: string;
  taskCommit: string;
  integrated?: boolean;
  trackingCommit?: string;
}

export async function observeProjectDelivery(tree: WorktreeMeta | null | undefined): Promise<ProjectObservation | undefined> {
  if (!tree?.sourceBranch || !tree.branch || tree.pendingCommit || tree.backgroundCheckoutPending) return;
  const git = async (...args: string[]) => (await gitExec(args, tree.baseRepo, { timeoutMs: 3000 })).stdout.trim();
  const ref = 'refs/heads/' + tree.sourceBranch;
  try {
    const [targetCommit, taskCommit, trackingCommit] = await Promise.all([
      git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}'),
      git('rev-parse', '--verify', '--end-of-options', 'refs/heads/' + tree.branch + '^{commit}'),
      git('rev-parse', '--verify', '--end-of-options', tree.sourceBranch + '@{upstream}^{commit}').catch(() => undefined),
    ]);
    const integrated = await git('merge-base', '--is-ancestor', taskCommit, targetCommit)
      .then(() => true, (error: unknown) => error instanceof GitExecError && error.exitCode === 1 ? false : undefined);
    return { target: tree.sourceBranch, targetCommit, taskCommit, integrated, ...(trackingCommit && { trackingCommit }) };
  } catch {
    return;
  }
}
