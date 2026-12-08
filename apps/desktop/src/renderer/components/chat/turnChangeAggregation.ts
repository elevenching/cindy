import {
  hasReviewableTurnChanges,
  type TurnChangeFileSummary,
  type TurnChangeIncompleteReason,
  type TurnChangeSetSummary,
} from '../../../shared/turnChangeSet';
import type { ChatMessage } from '@/lib/makerChatStore';

const MAX_SUMMARY_FILES = 50;

export interface AggregatedTurnChangeCard {
  key: string;
  summary: TurnChangeSetSummary;
  reviewChangeSetIds: string[];
}

function normalizeSummaryFileKey(filePath: string): string {
  const slashed = filePath.replace(/\\/g, '/');
  return /^[a-zA-Z]:\//.test(slashed) ? slashed.toLowerCase() : slashed;
}

/**
 * 收集同一可见用户轮次（`[lo, hi)`）内所有可持有变更集的锚点 clientId。
 * 除首条可见用户消息 `messages[lo]` 外，同一轮内的自动续跑 / 跨引擎续跑
 * （`isSyntheticTrigger`）与同轮 `steer` 用户消息在后端都会以各自 `clientId`
 * 启动独立的 `turnChangeSet`，因此必须全部纳入归集范围。
 */
export function collectTurnAnchorClientIds(
  messages: readonly ChatMessage[],
  lo: number,
  hi: number,
): Set<string> {
  const ids = new Set<string>();
  const primary = messages[lo]?.clientId;
  if (primary) ids.add(primary);
  for (let index = lo; index < hi; index += 1) {
    const msg = messages[index];
    if (msg?.role === 'user' && msg.clientId) {
      ids.add(msg.clientId);
    }
  }
  return ids;
}

function mergeFileStatus(
  earlier: TurnChangeFileSummary['status'],
  later: TurnChangeFileSummary['status'],
): TurnChangeFileSummary['status'] {
  if (earlier === 'added' && later === 'modified') return 'added';
  return later;
}

function mergeIncompleteReasons(
  ordered: readonly TurnChangeSetSummary[],
): { state: TurnChangeSetSummary['state']; reasons: TurnChangeIncompleteReason[] } {
  const finalEntry = ordered[ordered.length - 1];
  const finalSucceeded = finalEntry?.state !== 'partial';
  const collected = new Set<TurnChangeIncompleteReason>();
  for (const entry of ordered) {
    for (const reason of entry.incompleteReasons) {
      if (reason === 'turn-failed' && finalSucceeded) continue;
      collected.add(reason);
    }
  }
  if (!finalSucceeded && finalEntry) {
    for (const reason of finalEntry.incompleteReasons) {
      collected.add(reason);
    }
  }
  const reasons = [...collected];
  const hasPartialEntry = ordered.some((entry) => entry.state === 'partial');
  const state: TurnChangeSetSummary['state'] =
    reasons.length > 0 || (!finalSucceeded && hasPartialEntry) ? 'partial' : 'complete';
  return { state, reasons };
}

/**
 * 将同一可见用户轮次下的多段（含跨自动续跑 / 跨引擎换源）变更集汇总为一张卡片。
 *
 * - 若只有一段可审查变更集且其后没有携带其他不完整原因的条目，保留原 summary 的
 *   `id`、`state`、`isReversible` 与撤销/重做能力，保证单引擎与纯续跑场景完全不变；
 * - 若可审查变更集之后还有带不透明工具/超限等风险标记的续跑条目，或跨多段均有
 *   文件变更，则按路径合并统计、禁用单段撤销并透传完整 `reviewChangeSetIds` 供审查面板展示。
 */
export function aggregateTurnChangeSets(
  changeSets: readonly TurnChangeSetSummary[],
  primaryAnchorClientId: string,
): AggregatedTurnChangeCard | null {
  if (changeSets.length === 0) return null;
  const ordered = [...changeSets].sort((a, b) => a.createdAt - b.createdAt);
  const reviewable = ordered.filter(hasReviewableTurnChanges);
  if (reviewable.length === 0) return null;

  const lastReviewable = reviewable[reviewable.length - 1]!;
  const lastReviewableIndex = ordered.lastIndexOf(lastReviewable);
  const trailingRiskReasons = new Set<TurnChangeIncompleteReason>();
  for (const trailing of ordered.slice(lastReviewableIndex + 1)) {
    for (const reason of trailing.incompleteReasons) {
      if (reason !== 'turn-failed') {
        trailingRiskReasons.add(reason);
      }
    }
  }

  if (reviewable.length === 1) {
    const only = lastReviewable;
    if (trailingRiskReasons.size === 0) {
      return {
        key: `turnchanges-${only.id}`,
        summary:
          only.anchorClientId === primaryAnchorClientId
            ? only
            : { ...only, anchorClientId: primaryAnchorClientId },
        reviewChangeSetIds: [only.id],
      };
    }
    const mergedReasons = [...new Set<TurnChangeIncompleteReason>([
      ...only.incompleteReasons,
      ...trailingRiskReasons,
    ])];
    const maxCompletedAt = ordered.reduce(
      (max, entry) => Math.max(max, entry.completedAt),
      only.completedAt,
    );
    return {
      key: `turnchanges-${only.id}`,
      summary: {
        ...only,
        anchorClientId: primaryAnchorClientId,
        state: 'partial',
        isReversible: false,
        incompleteReasons: mergedReasons,
        completedAt: maxCompletedAt,
      },
      reviewChangeSetIds: [only.id],
    };
  }

  const mergedByPath = new Map<string, TurnChangeFileSummary>();
  let truncatedFileOverflow = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const cs of reviewable) {
    truncatedFileOverflow += Math.max(0, cs.fileCount - cs.files.length);
    totalAdditions += cs.additions;
    totalDeletions += cs.deletions;
    for (const file of cs.files) {
      const pathKey = normalizeSummaryFileKey(file.path);
      const existing = mergedByPath.get(pathKey);
      if (!existing) {
        mergedByPath.set(pathKey, { ...file });
      } else {
        mergedByPath.set(pathKey, {
          id: file.id,
          path: file.path,
          oldPath: existing.oldPath ?? file.oldPath,
          status: mergeFileStatus(existing.status, file.status),
          additions: existing.additions + file.additions,
          deletions: existing.deletions + file.deletions,
        });
      }
    }
  }

  const mergedFiles = [...mergedByPath.values()];
  const totalFileCount = mergedFiles.length + truncatedFileOverflow;
  const boundedFiles = mergedFiles.slice(0, MAX_SUMMARY_FILES);
  const { state, reasons } = mergeIncompleteReasons(ordered);
  const minCreatedAt = reviewable.reduce(
    (min, entry) => Math.min(min, entry.createdAt),
    reviewable[0]!.createdAt,
  );
  const maxCompletedAt = ordered.reduce(
    (max, entry) => Math.max(max, entry.completedAt),
    lastReviewable.completedAt,
  );
  const workspaceState = reviewable.every((entry) => entry.workspaceState === 'undone')
    ? 'undone'
    : 'applied';
  const reviewChangeSetIds = reviewable.map((cs) => cs.id);

  return {
    key: `turnchanges-${reviewChangeSetIds.join('+')}`,
    summary: {
      id: lastReviewable.id,
      sessionId: lastReviewable.sessionId,
      anchorClientId: primaryAnchorClientId,
      provider: lastReviewable.provider,
      providerTurnId: lastReviewable.providerTurnId,
      cwd: lastReviewable.cwd,
      state,
      workspaceState,
      isReversible: false,
      incompleteReasons: reasons,
      createdAt: minCreatedAt,
      completedAt: maxCompletedAt,
      files: boundedFiles,
      fileCount: totalFileCount,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
    reviewChangeSetIds,
  };
}
