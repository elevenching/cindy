import { BUDDY_ACTIVITY_ROW_PREFIX } from '../../shared/buddyActivity.js';
import { ARCHIVE_CANDIDATE_SELECT, IDLE_ARCHIVE_SAFETY_SQL } from './eligibility.js';

export interface BuddyArchiveGuard {
  parentSessionId: string;
  botId: string;
  finishedReportAt: number;
}

const legacyDelivery = `EXISTS (SELECT 1 FROM messages delivery
  JOIN sessions parent ON parent.id = delivery.session_id
  WHERE delivery.session_id = b.parent_session_id
    AND delivery.client_id = coalesce(json_extract(b.context_refs_json, '$.publication.outputId'),
      'buddy-activity:result:' || substr(b.id, ${BUDDY_ACTIVITY_ROW_PREFIX.length + 1}) ||
      CASE WHEN json_extract(b.context_refs_json, '$.duplex.delivery') > 0
        THEN ':' || json_extract(b.context_refs_json, '$.duplex.delivery') ELSE '' END)
    AND delivery.role = 'assistant' AND delivery.rewind_at IS NULL
    AND delivery.created_at > coalesce(parent.cleared_at, 0)
    AND delivery.created_at BETWEEN b.created_at AND b.completion_delivered_at
    AND CASE WHEN json_valid(delivery.agent_meta) THEN
      json_extract(delivery.agent_meta, '$.turnCompleted') = 1
      AND json_extract(delivery.agent_meta, '$.buddyParallel.surface') = 'agent-duplex'
      AND json_extract(delivery.agent_meta, '$.buddyParallel.messageKind') = 'delivery'
      AND json_extract(delivery.agent_meta, '$.buddyParallel.rootId') = json_extract(b.context_refs_json, '$.duplex.rootId') END)`;

export const REPORT_TIME = `CASE WHEN json_valid(b.context_refs_json) THEN CASE
  WHEN json_type(b.context_refs_json, '$.finishedReportAt') = 'integer'
    THEN json_extract(b.context_refs_json, '$.finishedReportAt')
  WHEN json_extract(b.context_refs_json, '$.finishedReportAt') IS NULL
    AND b.completion_delivered_at > 0
    AND coalesce(json_extract(b.context_refs_json, '$.publication.failed'), 0) = 0
    AND coalesce(json_extract(b.context_refs_json, '$.publication.uncertain'), 0) = 0
    AND ${legacyDelivery} THEN b.completion_delivered_at END END`;
const followUpExecution = (alias: 'b' | 'later') =>
  `json_extract(CASE WHEN json_valid(${alias}.context_refs_json) THEN ${alias}.context_refs_json END, '$.followUp.executionSessionId')`;
export const EXECUTION_ID = `coalesce(b.child_session_id, ${followUpExecution('b')})`;
export const DELIVERED = `b.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND b.status = 'completed'
  AND b.completion_delivered_at IS NOT NULL AND b.parent_session_id IS NOT NULL
  AND CASE WHEN json_valid(b.context_refs_json) THEN
    json_extract(b.context_refs_json, '$.version') = 1
    AND json_extract(b.context_refs_json, '$.phase') = 'completed'
    AND json_extract(b.context_refs_json, '$.continuation') IS NULL
    AND (${REPORT_TIME}) IS NOT NULL END
  AND NOT EXISTS(SELECT 1 FROM bot_delegations later WHERE later.requesting_bot_id = b.requesting_bot_id
    AND later.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND later.child_session_id IS NULL
    AND later.created_at >= b.created_at AND later.id <> b.id
    AND ${followUpExecution('later')} = s.id)`;

export const BUDDY_ALREADY_ARCHIVED_SQL = `SELECT 1 FROM sessions s JOIN bot_delegations b ON ${EXECUTION_ID} = s.id
  WHERE s.id = ? AND s.status = 'archived' AND b.parent_session_id = ? AND b.requesting_bot_id = ?
    AND ${DELIVERED} AND (${REPORT_TIME}) = ?`;

const archiveRow = (time: string, eligible: string) => `SELECT candidate.*, s.created_by_session AS createdBySession,
  b.parent_session_id AS parentSessionId, (${time}) AS finishedReportAt,
  CASE WHEN json_valid(b.context_refs_json) THEN
    json_type(b.context_refs_json, '$.duplex') = 'object' ELSE 0 END AS duplexProject,
  s.user_send_at AS userSendAt, s.cleared_at AS clearedAt, s.snoozed_until AS snoozedUntil,
  EXISTS(SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id) AS botLinked,
  EXISTS(SELECT 1 FROM orca_teams o WHERE o.lead_session_id = s.id AND o.status = 'active') AS activeTeam,
  EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role IN ('ask_user', 'plan_review')
    AND m.rewind_at IS NULL AND m.created_at >= COALESCE(s.cleared_at, 0)
    AND CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.status') = 'pending' ELSE 1 END) AS pendingDecision,
  EXISTS(SELECT 1 FROM messages um WHERE um.session_id = s.id AND um.role = 'user' AND um.rewind_at IS NULL
    AND um.created_at > (${time})
    AND (um.agent_meta IS NULL OR NOT json_valid(um.agent_meta)
      OR (coalesce(json_extract(um.agent_meta, '$.origin.kind'), 'user') = 'user'
        AND json_extract(um.agent_meta, '$.agentBotExchange') IS NULL))
    AND coalesce(um.client_id, '') NOT LIKE 'buddy-activity:%'
    AND coalesce(um.client_id, '') NOT LIKE 'agent-bot-activity-%') AS directUserFollowUp
  FROM (${ARCHIVE_CANDIDATE_SELECT}) candidate JOIN sessions s ON s.id = candidate.id
  JOIN bot_delegations b ON ${EXECUTION_ID} = s.id
  WHERE s.id = ? AND ${eligible}
    AND b.parent_session_id = ? AND b.requesting_bot_id = ? AND (${time}) = ?`;

export const BUDDY_ARCHIVE_ROW_SQL = archiveRow(REPORT_TIME, DELIVERED);

export const RETIRED_BUDDY_ARCHIVE_ROW_SQL = archiveRow(
  `coalesce(json_extract(b.context_refs_json, '$.manualClosedAt'), b.completion_delivered_at, b.completed_at)`,
  `b.id LIKE '${BUDDY_ACTIVITY_ROW_PREFIX}%' AND b.child_session_id = s.id AND json_valid(b.context_refs_json)
    AND json_extract(b.context_refs_json, '$.duplex.rootId') = ?
    AND (json_extract(b.context_refs_json, '$.manualClosedAt') > 0 OR b.status IN ('completed', 'failed'))
    AND json_extract(b.context_refs_json, '$.continuation') IS NULL
    AND NOT EXISTS (SELECT 1 FROM bot_delegations other WHERE other.id <> b.id AND ${EXECUTION_ID.replaceAll('b.', 'other.')} = s.id)`,
);

export const BUDDY_ARCHIVE_GUARD_SQL = `SELECT id FROM (${BUDDY_ARCHIVE_ROW_SQL})
  WHERE ${IDLE_ARCHIVE_SAFETY_SQL} AND lastActivityAt <= ?
    AND duplexProject = 1 AND source = 'desktop' AND id <> parentSessionId
    AND botLinked = 0 AND activeTeam = 0 AND pendingDecision = 0 AND COALESCE(snoozedUntil, 0) <= ?
    AND COALESCE(clearedAt, 0) <= finishedReportAt AND directUserFollowUp = 0
    AND activeTurnStartedAt > 0
    AND CASE WHEN json_valid(createdBySession) THEN
      json_extract(createdBySession, '$.kind') = 'session'
      AND json_extract(createdBySession, '$.sessionId') = parentSessionId END`;
