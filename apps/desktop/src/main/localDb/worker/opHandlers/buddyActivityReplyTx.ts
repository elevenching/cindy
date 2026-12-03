import type Database from 'better-sqlite3';
import { BUDDY_ACTIVITY_ROW_PREFIX } from '../../../../shared/buddyActivity.js';
import { isSyntheticUserMessageContent } from '../../../../shared/interruptedTurn.js';
import type {
  BuddyActivitySettleCurrentReplyArgs,
  BuddyActivitySettledReply,
} from '../../client/tx/types.js';

interface StagedPublication {
  sessionId: string;
  requestId: string;
  activeInputId: string;
  sessionInstanceId: string;
  generation: number;
  text: string;
  conclusion: string;
  sourceRevision: number;
}

/** A native final answer can carry several task deliveries. Their bodies and receipts commit together. */
export function settleBuddyActivityCurrentReply(
  db: Database.Database,
  input: BuddyActivitySettleCurrentReplyArgs,
): BuddyActivitySettledReply | null {
  return db.transaction(() => {
    const reply = db.prepare(`
      SELECT m.id, m.content, m.agent_meta AS agentMeta, b.bot_id AS botId, q.content AS requestContent
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      JOIN bot_session_links b ON b.session_id = s.id
      JOIN bot_profiles p ON p.id = b.bot_id AND p.canonical_session_id = s.id
      JOIN messages q ON q.session_id = s.id AND q.client_id = ? AND q.role = 'user'
      WHERE s.id = ? AND s.source = 'bot' AND s.status = 'active'
        AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL
        AND p.status = 'active' AND b.role = 'canonical' AND b.archived_at IS NULL
        AND m.client_id = ? AND m.role = 'assistant' AND m.rewind_at IS NULL AND q.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR q.created_at > s.cleared_at)
        AND (q.created_at < m.created_at OR (q.created_at = m.created_at AND q.rowid < m.rowid))
        AND NOT EXISTS (
          SELECT 1 FROM messages later WHERE later.session_id = s.id AND later.rewind_at IS NULL
            AND later.created_at >= m.created_at
            AND (later.created_at > m.created_at OR later.rowid > m.rowid)
            AND (
              later.role IN ('ask_user', 'plan_review')
              OR (
                later.role IN ('tool_use', 'tool_result')
                AND json_extract(CASE WHEN json_valid(later.agent_meta) THEN later.agent_meta END, '$.replyToClientId') = ?
                AND (later.role = 'tool_use' OR NOT EXISTS (
                  SELECT 1 FROM messages earlier
                  WHERE earlier.session_id = s.id AND earlier.rewind_at IS NULL AND earlier.role = 'tool_use'
                    AND earlier.tool_use_id = later.tool_use_id
                    AND earlier.created_at BETWEEN q.created_at AND m.created_at
                    AND (earlier.created_at < m.created_at OR earlier.rowid < m.rowid)
                ))
              )
            )
        )
    `).get(input.requestId, input.sessionId, input.outputId, input.activeInputId) as
      | { id: string; content: string; agentMeta: string | null; botId: string; requestContent: string }
      | undefined;
    if (!reply || isSyntheticUserMessageContent(reply.requestContent)) return null;
    const meta = JSON.parse(reply.agentMeta ?? '{}') as Record<string, unknown> | null;
    const body = readReplyText(reply.content);
    if (!body.trim() || !meta || meta.replyToClientId !== input.activeInputId
      || meta.turnCompleted === false || meta.parentUuid || meta.botPrivateReply || meta.botTaskCoordination
      || meta.assistantPhase === 'commentary' || meta.botCollaboration || meta.botDirectMessage) return null;

    const selectActivity = db.prepare(`
      SELECT parent_session_id AS parentSessionId,
        coalesce(child_session_id, json_extract(CASE WHEN json_valid(context_refs_json) THEN context_refs_json END,
          '$.followUp.executionSessionId')) AS sessionId, run_sequence AS revision
      FROM bot_delegations
      WHERE id = ? AND requesting_bot_id = ? AND status = 'waiting'
        AND completion_delivered_at IS NULL AND context_refs_json = ?
    `);
    const updateActivity = db.prepare(`
      UPDATE bot_delegations
      SET context_refs_json = ?, status = 'completed', run_sequence = run_sequence + 1,
        completed_at = ?, completion_delivered_at = ?, updated_at = ? WHERE id = ?
    `);
    const deliveries: string[] = [];
    const closeouts: BuddyActivitySettledReply['closeouts'] = [];
    for (const item of input.activities) {
      if (!item.id.startsWith(BUDDY_ACTIVITY_ROW_PREFIX)) continue;
      const row = selectActivity.get(item.id, reply.botId, item.context) as
        | { parentSessionId: string | null; sessionId: string; revision: number }
        | undefined;
      if (!row?.sessionId) continue;
      const context = JSON.parse(item.context) as {
        version: number; phase: string; currentReply?: StagedPublication; continuation?: unknown; finishedReportAt?: number;
      };
      const publication = context.currentReply;
      if (context.version !== 1 || context.phase !== 'reviewing' || context.continuation || !publication
        || publication.sessionId !== input.sessionId || publication.requestId !== input.requestId
        || publication.activeInputId !== input.activeInputId || publication.sessionInstanceId !== input.sessionInstanceId
        || publication.generation !== input.generation || publication.sourceRevision !== row.revision
        || typeof publication.text !== 'string' || !publication.text.trim()) continue;
      updateActivity.run(JSON.stringify({
        ...context, phase: 'completed', checkpoint: undefined, currentReply: undefined,
        publication: {
          sessionId: input.sessionId, text: publication.text, conclusion: publication.conclusion,
          sourceRevision: publication.sourceRevision, outputId: input.outputId, replyToClientId: input.requestId,
        },
      }), input.now, input.now, input.now, item.id);
      deliveries.push(publication.text);
      if (row.parentSessionId && context.finishedReportAt !== undefined) {
        closeouts.push({ sessionId: row.sessionId, parentSessionId: row.parentSessionId, finishedReportAt: context.finishedReportAt });
      }
    }
    if (!deliveries.length) return null;
    db.prepare('UPDATE messages SET content = ?, agent_meta = ? WHERE id = ?').run(
      [body, ...deliveries].join('\n\n'),
      JSON.stringify({ ...meta, turnCompleted: true, replyToClientId: input.requestId }),
      reply.id,
    );
    db.prepare('UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?').run(input.sessionId);
    return { botId: reply.botId, closeouts };
  })();
}

/** The stream assembler writes native text. Older rows can store an encoded string. */
function readReplyText(content: string): string {
  if (!content.trimStart().startsWith('"')) return content;
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'string' ? parsed : content;
  } catch {
    return content;
  }
}
