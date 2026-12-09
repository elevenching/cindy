import type Database from 'better-sqlite3';

export interface AgentBotIdleArchiveArgs {
  parent: string;
  botId: string;
  rootId: string;
  rootInputId: string;
  rootMeta: string;
  clearedAt: number | null;
  lane: { id: string; route: string } | null;
  cutoff: number;
  executions: { sessionId: string; finishedReportAt: number }[];
}

export function archiveIdleAgentBotActivity(
  db: Database.Database, args: AgentBotIdleArchiveArgs, guardSql: string, executionIdSql: string,
): { archived: boolean; sessions: string[]; timestamp?: number } {
  return db.transaction(() => {
    const { parent, botId, rootId, rootInputId, rootMeta, clearedAt, lane, cutoff, executions } = args;
    const unchanged = db.prepare(`SELECT s.id FROM sessions s JOIN bot_profiles p ON p.canonical_session_id = s.id
      JOIN bot_session_links link ON link.session_id = s.id AND link.bot_id = p.id
      JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = link.profile_version
      WHERE s.id = ? AND p.id = ? AND p.status = 'active' AND s.status = 'active' AND s.cleared_at IS ?
        AND link.role = 'canonical' AND link.archived_at IS NULL
        AND json_extract(v.capabilities_json, '$.workMode') = 'agent-duplex'`).get(parent, botId, clearedAt);
    if (!unchanged) return { archived: false, sessions: [] };

    const meta = "case when json_valid(m.agent_meta) then m.agent_meta end";
    const activity = `coalesce(json_extract(${meta}, '$.buddyParallel.targets'), json_array(json_extract(${meta}, '$.buddyParallel')))`;
    const blocking = db.prepare(`SELECT 1 FROM messages m
      WHERE m.session_id = ? AND m.rewind_at IS NULL AND (? IS NULL OR m.created_at > ?)
        AND json_extract(${meta}, '$.buddyParallel.surface') = 'agent-duplex'
        AND ((m.role = 'user' AND json_extract(${meta}, '$.buddyParallel.state') = 'accepted')
          OR EXISTS (SELECT 1 FROM json_each(${activity}) AS target WHERE json_extract(target.value, '$.rootId') = ?
            AND (m.created_at > ? OR json_extract(target.value, '$.state') IN ('accepted', 'running')))) LIMIT 1`)
      .get(parent, clearedAt, clearedAt, rootId, cutoff);
    if (blocking) return { archived: false, sessions: [] };

    if (lane && !db.prepare(`SELECT 1 FROM sessions s WHERE id = ? AND status = 'active' AND pinned_at IS NULL
      AND worktree_path IS NULL AND remote_host_id IS NULL AND agent_device_id IS NULL
      AND EXISTS (SELECT 1 FROM bot_session_links link WHERE link.session_id = s.id AND link.bot_id = ?
        AND link.role = 'thread' AND link.route_key = ? AND link.archived_at IS NULL)
      AND coalesce(last_activity_at, user_send_at, updated_at, created_at) <= ?
      AND coalesce(active_turn_started_at, 0) <= coalesce(last_turn_ended_at, 0)
      AND NOT EXISTS (SELECT 1 FROM agent_input_queue_snapshots q WHERE q.session_id = s.id AND q.payload != '[]')
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND m.role IN ('ask_user', 'plan_review') AND m.created_at >= coalesce(s.cleared_at, 0)
        AND (NOT json_valid(m.content) OR json_extract(m.content, '$.status') = 'pending'))`).get(lane.id, botId, lane.route, cutoff)) {
      return { archived: false, sessions: [] };
    }

    const matches = db.prepare(`SELECT id, child_session_id AS sessionId FROM bot_delegations
      WHERE parent_session_id = ? AND requesting_bot_id = ? AND
        json_extract(case when json_valid(context_refs_json) then context_refs_json end, '$.duplex.rootId') = ?`)
      .all(parent, botId, rootId) as { id: string; sessionId: string | null }[];
    if (matches.length !== executions.length || matches.some(row => !executions.some(execution => execution.sessionId === row.sessionId))) {
      return { archived: false, sessions: [] };
    }
    const guard = db.prepare(guardSql);
    const exclusive = db.prepare(`SELECT s.id FROM sessions s JOIN bot_delegations b ON ${executionIdSql} = s.id
      WHERE s.id = ? AND s.worktree_path IS NULL AND s.project_dir IS NULL AND s.workspace_kind = 'dialogue'
        AND s.side_chat_close_pending = 0
        AND json_extract(b.context_refs_json, '$.workbenchUrl') IS NULL
        AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.created_by_session IS NOT NULL AND child.status = 'active'
          AND json_extract(case when json_valid(child.created_by_session) then child.created_by_session end, '$.sessionId') = s.id)
      GROUP BY s.id HAVING count(*) = 1`);
    const now = Date.now();
    if (executions.some(execution => execution.finishedReportAt > cutoff
      || !guard.get(execution.sessionId, parent, botId, execution.finishedReportAt, cutoff, now)
      || !exclusive.get(execution.sessionId))) return { archived: false, sessions: [] };

    const perRoot = rootId !== rootInputId;
    if (perRoot && !/^activity-[a-f0-9]{40}$/.test(rootId)) return { archived: false, sessions: [] };
    const archivePath = perRoot ? '$.agentBotArchivedAtByRoot."' + rootId + '"' : '$.agentBotArchivedAt';
    const closeoutPath = perRoot ? '$.agentBotCloseoutByRoot."' + rootId + '"' : '$.agentBotCloseout';
    const restoredPath = perRoot ? '$.agentBotRestoredAtByRoot."' + rootId + '"' : '$.agentBotRestoredAt';
    const pinnedPath = perRoot ? '$.agentBotPinnedAtByRoot."' + rootId + '"' : '$.agentBotPinnedAt';
    const keepPath = perRoot ? '$.agentBotKeepActiveByRoot."' + rootId + '"' : '$.agentBotKeepActive';
    const activityWrite = db.prepare(`UPDATE messages SET agent_meta = json_set(agent_meta, ?, ?)
      WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL AND agent_meta = ?
        AND json_extract(agent_meta, ?) IS NULL
        AND (json_extract(agent_meta, ?) IS NULL OR json_extract(agent_meta, ? || '.phase') = 'completed')
        AND json_extract(agent_meta, ?) IS NULL AND coalesce(json_extract(agent_meta, ?), 0) = 0
        AND coalesce(json_extract(agent_meta, ?), 0) <= ?`)
      .run(archivePath, now, parent, rootInputId, rootMeta, archivePath, closeoutPath, closeoutPath, pinnedPath, keepPath, restoredPath, cutoff);
    if (activityWrite.changes !== 1) return { archived: false, sessions: [] };

    const sessionWrite = db.prepare("UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ? AND status = 'active'");
    for (const execution of executions) {
      if (sessionWrite.run(now, execution.sessionId).changes !== 1) throw new Error('Idle Agent Bot execution changed.');
    }
    return { archived: true, timestamp: now, sessions: executions.map(execution => execution.sessionId) };
  })();
}
