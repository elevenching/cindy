import { BUDDY_ACTIVITY_ROW_PREFIX } from '../../shared/buddyActivity.js';
import { ARCHIVE_CANDIDATE_SELECT, IDLE_ARCHIVE_SAFETY_SQL } from './eligibility.js';

export interface BuddyArchiveGuard {
  parentSessionId: string;
  botId: string;
  finishedReportAt: number;
}

export const REPORT_TIME = "CASE WHEN json_valid(b.context_refs_json) THEN json_extract(b.context_refs_json, '$.finishedReportAt') END";
const followUpExecution = (alias: 'b' | 'later') =>
  `json_extract(CASE WHEN json_valid(${alias}.context_refs_json) THEN ${alias}.context_refs_json END, '$.followUp.executionSessionId')`;
export const EXECUTION_ID = `coalesce(b.child_session_id, ${followUpExecution('b')})`;
export const DELIVERED = `b.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND b.status = 'completed'
  AND b.completion_delivered_at IS NOT NULL AND b.parent_session_id IS NOT NULL
  AND CASE WHEN json_valid(b.context_refs_json) THEN
    json_extract(b.context_refs_json, '$.version') = 1
    AND json_extract(b.context_refs_json, '$.phase') = 'completed'
    AND json_extract(b.context_refs_json, '$.continuation') IS NULL
    AND json_type(b.context_refs_json, '$.finishedReportAt') = 'integer' END
  AND NOT EXISTS(SELECT 1 FROM bot_delegations later WHERE later.requesting_bot_id = b.requesting_bot_id
    AND later.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND later.child_session_id IS NULL
    AND later.created_at >= b.created_at AND later.id <> b.id
    AND ${followUpExecution('later')} = s.id)`;

export const BUDDY_ARCHIVE_ROW_SQL = `SELECT candidate.*, s.created_by_session AS createdBySession,
  b.parent_session_id AS parentSessionId, (${REPORT_TIME}) AS finishedReportAt,
  CASE WHEN json_valid(b.context_refs_json) THEN
    json_extract(b.context_refs_json, '$.kind') = 'project'
    AND json_type(b.context_refs_json, '$.duplex') = 'object' ELSE 0 END AS duplexProject,
  s.user_send_at AS userSendAt, s.cleared_at AS clearedAt, s.snoozed_until AS snoozedUntil,
  EXISTS(SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id) AS botLinked,
  EXISTS(SELECT 1 FROM orca_teams o WHERE o.lead_session_id = s.id AND o.status = 'active') AS activeTeam,
  EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role IN ('ask_user', 'plan_review')
    AND m.rewind_at IS NULL AND m.created_at >= COALESCE(s.cleared_at, 0)
    AND CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.status') = 'pending' ELSE 1 END) AS pendingDecision
  FROM (${ARCHIVE_CANDIDATE_SELECT}) candidate JOIN sessions s ON s.id = candidate.id
  JOIN bot_delegations b ON ${EXECUTION_ID} = s.id
  WHERE s.id = ? AND ${DELIVERED}
    AND b.parent_session_id = ? AND b.requesting_bot_id = ? AND (${REPORT_TIME}) = ?`;

/** A published Agent Bot project may own a worktree. Check the same delivery again at commit time. */
export const BUDDY_ARCHIVE_GUARD_SQL = `SELECT id FROM (${BUDDY_ARCHIVE_ROW_SQL})
  WHERE ${IDLE_ARCHIVE_SAFETY_SQL} AND lastActivityAt <= ?
    AND duplexProject = 1 AND source = 'desktop' AND id <> parentSessionId
    AND botLinked = 0 AND activeTeam = 0 AND pendingDecision = 0 AND COALESCE(snoozedUntil, 0) <= ?
    AND COALESCE(userSendAt, 0) <= finishedReportAt AND COALESCE(clearedAt, 0) <= finishedReportAt
    AND activeTurnStartedAt > 0 AND activeTurnStartedAt <= finishedReportAt
    AND CASE WHEN json_valid(createdBySession) THEN
      json_extract(createdBySession, '$.kind') = 'session'
      AND json_extract(createdBySession, '$.sessionId') = parentSessionId END`;
