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
  manual?: true;
  finishSessions?: string[];
  retiredExecutions?: { sessionId: string; revision: number; endedAt: number }[];
  protectedSessions?: string[];
  closeoutRevision?: string;
  deferInputSettle?: true;
  completeInputIds?: string[];
  restoreAt?: number;
  sourceId?: string;
  replyId?: string;
  executions: { sessionId: string; finishedReportAt: number; recycledPaths?: string[] }[];
}

export function archiveIdleAgentBotActivity(
  db: Database.Database, args: AgentBotIdleArchiveArgs, guardSql: string, executionIdSql: string, alreadyArchivedSql: string,
): { archived: boolean; restored?: true; sessions: string[]; timestamp?: number } {
  return db.transaction(() => {
    const { parent, botId, rootId, rootInputId, rootMeta, clearedAt, lane, cutoff, executions, manual, restoreAt, sourceId, replyId } = args;
    const unchanged = db.prepare(`SELECT s.id FROM sessions s JOIN bot_profiles p ON p.canonical_session_id = s.id
      JOIN bot_session_links link ON link.session_id = s.id AND link.bot_id = p.id
      JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = link.profile_version
      WHERE s.id = ? AND p.id = ? AND p.status = 'active' AND s.status = 'active' AND s.cleared_at IS ?
        AND link.role = 'canonical' AND link.archived_at IS NULL
        AND json_extract(v.capabilities_json, '$.workMode') = 'agent-duplex'`).get(parent, botId, clearedAt);
    if (!unchanged) return { archived: false, sessions: [] };

    const perRoot = rootId !== rootInputId;
    if (perRoot && !/^activity-[a-f0-9]{40}$/.test(rootId)) return { archived: false, sessions: [] };
    const archivePath = perRoot ? '$.agentBotArchivedAtByRoot."' + rootId + '"' : '$.agentBotArchivedAt';
    const closeoutPath = perRoot ? '$.agentBotCloseoutByRoot."' + rootId + '"' : '$.agentBotCloseout';
    const lifecyclePath = perRoot ? '$.agentBotLifecycleByRoot."' + rootId + '"' : '$.agentBotLifecycle';
    const restoredPath = perRoot ? '$.agentBotRestoredAtByRoot."' + rootId + '"' : '$.agentBotRestoredAt';
    const pinnedPath = perRoot ? '$.agentBotPinnedAtByRoot."' + rootId + '"' : '$.agentBotPinnedAt';
    const keepPath = perRoot ? '$.agentBotKeepActiveByRoot."' + rootId + '"' : '$.agentBotKeepActive';
    const laneOwner = lane && db.prepare(`SELECT 1 FROM bot_session_links WHERE session_id = ? AND bot_id = ?
      AND role = 'thread' AND route_key = ? AND archived_at IS NULL`).get(lane.id, botId, lane.route);
    if (lane && !laneOwner) return { archived: false, sessions: [] };
    const matches = db.prepare(`SELECT ${executionIdSql} AS sessionId FROM bot_delegations b
      WHERE b.parent_session_id = ? AND b.requesting_bot_id = ? AND
        json_extract(case when json_valid(b.context_refs_json) then b.context_refs_json end, '$.duplex.rootId') = ?`)
      .all(parent, botId, rootId) as { sessionId: string | null }[];
    const related = matches.flatMap(row => row.sessionId ? [row.sessionId] : []);
    if (restoreAt !== undefined) {
      const restored = db.prepare(`UPDATE messages SET agent_meta = json_set(json_remove(agent_meta, ?, ?, ?), ?, ?)
        WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL AND agent_meta = ?
          AND json_extract(agent_meta, ?) = ?`)
        .run(archivePath, closeoutPath, lifecyclePath, restoredPath, Date.now(), parent, rootInputId, rootMeta, archivePath, restoreAt);
      if (restored.changes !== 1) return { archived: false, sessions: [] };
      const restore = db.prepare("UPDATE sessions SET status = 'active', archived_at = NULL WHERE id = ? AND status = 'archived' AND archived_at = ?");
      const restoredSessions = [...new Set([...related, ...(lane ? [lane.id] : [])])].filter(id => restore.run(id, restoreAt).changes === 1);
      return { archived: false, restored: true as const, sessions: restoredSessions };
    }
    if (manual && args.finishSessions) {
      if (args.closeoutRevision) {
        const revision = db.prepare(`SELECT max(i.rowid) || ':' || count(*) AS value
          FROM messages AS i
          JOIN json_each(coalesce(json_extract(CASE WHEN json_valid(i.agent_meta) THEN i.agent_meta END, '$.buddyParallel.targets'),
            json_array(json_extract(CASE WHEN json_valid(i.agent_meta) THEN i.agent_meta END, '$.buddyParallel')))) AS t
          JOIN messages AS r
            ON r.session_id = i.session_id
            AND r.client_id = coalesce(
              CASE WHEN coalesce(json_extract(t.value, '$.rootInputId'), json_extract(t.value, '$.rootId'))
                  = json_extract(t.value, '$.rootId')
                AND json_extract(t.value, '$.rootId') LIKE 'activity-%'
                AND length(json_extract(t.value, '$.rootId')) = 49
              THEN (
                SELECT s.client_id FROM messages AS s
                WHERE s.session_id = i.session_id AND s.role = 'user' AND s.rewind_at IS NULL
                  AND (? IS NULL OR s.created_at > ?)
                  AND EXISTS (SELECT 1 FROM json_each(json_extract(
                    CASE WHEN json_valid(s.agent_meta) THEN s.agent_meta END, '$.buddyParallel.targets')) AS st
                    WHERE json_extract(st.value, '$.rootId') = json_extract(t.value, '$.rootId')
                      AND json_extract(st.value, '$.rootInputId') = s.client_id)
                LIMIT 1
              ) END,
              json_extract(t.value, '$.rootInputId'), json_extract(t.value, '$.rootId'))
            AND r.role = 'user' AND r.rewind_at IS NULL
            AND (? IS NULL OR r.created_at > ?)
          WHERE i.session_id = ? AND i.role = 'user' AND i.rewind_at IS NULL
            AND json_extract(CASE WHEN json_valid(i.agent_meta) THEN i.agent_meta END, '$.buddyParallel.surface') = 'agent-duplex'
            AND (? IS NULL OR i.created_at > ?)
            AND json_extract(t.value, '$.rootId') = ?
            AND json_extract(CASE WHEN json_valid(r.agent_meta) THEN r.agent_meta END, '$.buddyParallel.receipt') IS NULL
            AND json_extract(CASE WHEN json_valid(r.agent_meta) THEN r.agent_meta END, '$.buddyParallel.systemEvent') IS NULL
            AND coalesce(json_extract(CASE WHEN json_valid(r.agent_meta) THEN r.agent_meta END, '$.buddyParallel.routingOutcome'), '') <> 'classifying'
            AND json_extract(t.value, '$.state') IN ('accepted', 'running', 'completed', 'failed', 'interrupted')`)
          .get(clearedAt, clearedAt, clearedAt, clearedAt, parent, clearedAt, clearedAt, rootId) as { value?: string };
        const completedInputs = JSON.stringify([...(args.completeInputIds ?? []), ...(args.sourceId ? [args.sourceId] : [])]);
        const unrouted = db.prepare(`SELECT 1 FROM messages m WHERE m.session_id = ? AND m.role = 'user'
          AND m.rewind_at IS NULL AND (? IS NULL OR m.created_at > ?)
          AND json_extract(CASE WHEN json_valid(m.agent_meta) THEN m.agent_meta END, '$.buddyParallel.surface') = 'agent-duplex'
          AND json_extract(CASE WHEN json_valid(m.agent_meta) THEN m.agent_meta END, '$.buddyParallel.state') = 'accepted'
          AND json_extract(CASE WHEN json_valid(m.agent_meta) THEN m.agent_meta END, '$.buddyParallel.receipt') IS NULL
          AND json_extract(CASE WHEN json_valid(m.agent_meta) THEN m.agent_meta END, '$.buddyParallel.systemEvent') IS NULL
          AND (m.client_id IS NULL OR m.client_id NOT IN (SELECT value FROM json_each(?)))
          LIMIT 1`).get(parent, clearedAt, clearedAt, completedInputs);
        const signedOff = db.prepare(`SELECT 1 WHERE json_extract(?, ?) = 'completed' AND json_extract(?, ?) = ?`)
          .get(rootMeta, closeoutPath + '.phase', rootMeta, closeoutPath + '.inputRevision', args.closeoutRevision);
        const ended = args.retiredExecutions ?? [];
        const stage = db.prepare('SELECT json_extract(?, ?) AS value')
          .get(rootMeta, closeoutPath + '.manualStage') as { value: string | null };
        if (stage.value) {
          const stale = db.prepare(`SELECT 1 FROM bot_delegations b
            WHERE b.parent_session_id = ? AND b.requesting_bot_id = ? AND b.child_session_id IS NOT NULL
              AND json_extract(CASE WHEN json_valid(b.context_refs_json) THEN b.context_refs_json END, '$.duplex.rootId') = ?
              AND b.child_session_id NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM json_each(?, '$.receipts') r
                JOIN messages m ON m.session_id = b.parent_session_id AND m.client_id = json_extract(r.value, '$.delivery')
                WHERE b.id = 'activity:' || json_extract(r.value, '$.id')
                  AND b.run_sequence = json_extract(r.value, '$.revision')
                  AND m.role = 'assistant' AND m.rewind_at IS NULL AND (? IS NULL OR m.created_at > ?)
                  AND json_extract(m.agent_meta, '$.turnCompleted') = 1
                  AND json_extract(m.agent_meta, '$.buddyParallel.rootId') = ?
                  AND json_extract(m.agent_meta, '$.buddyParallel.messageKind') = 'delivery') LIMIT 1`)
            .get(parent, botId, rootId, JSON.stringify(ended.map(task => task.sessionId)), stage.value, clearedAt, clearedAt, rootId);
          if (stale) return { archived: false, sessions: [] };
          const lostProof = db.prepare(`SELECT 1 FROM json_each(?, '$.corrections') c WHERE NOT EXISTS (
            SELECT 1 FROM messages m WHERE m.session_id = ? AND m.client_id = json_extract(c.value, '$.delivery')
              AND m.role = 'assistant' AND m.rewind_at IS NULL AND (? IS NULL OR m.created_at > ?)
              AND json_extract(m.agent_meta, '$.turnCompleted') = 1
              AND json_extract(m.agent_meta, '$.replyToClientId') = json_extract(c.value, '$.input')
              AND json_extract(m.agent_meta, '$.buddyParallel.rootId') = ?
              AND json_extract(m.agent_meta, '$.buddyParallel.messageKind') = 'delivery') LIMIT 1`)
            .get(stage.value, parent, clearedAt, clearedAt, rootId);
          if (lostProof) return { archived: false, sessions: [] };
        }
        if (ended.length) {
          const unchangedEnd = db.prepare(`SELECT 1 FROM bot_delegations b JOIN sessions s ON s.id = b.child_session_id
            WHERE b.parent_session_id = ? AND b.requesting_bot_id = ? AND json_extract(b.context_refs_json, '$.duplex.rootId') = ?
              AND s.id = ? AND b.run_sequence = ? AND json_extract(b.context_refs_json, '$.continuation') IS NULL
              AND (b.status IN ('completed', 'failed') OR json_extract(b.context_refs_json, '$.manualClosedAt') > 0)
              AND coalesce(json_extract(b.context_refs_json, '$.manualClosedAt'), b.completion_delivered_at, b.completed_at) = ?
              AND max(coalesce(s.user_send_at, 0), coalesce(s.active_turn_started_at, 0)) <= ?`);
          if (ended.some(task => !unchangedEnd.get(parent, botId, rootId, task.sessionId, task.revision, task.endedAt, task.endedAt))) {
            return { archived: false, sessions: [] };
          }
        }
        const unfinished = db.prepare(`SELECT 1 FROM bot_delegations
          WHERE parent_session_id = ? AND requesting_bot_id = ? AND child_session_id IS NOT NULL
          AND json_extract(CASE WHEN json_valid(context_refs_json) THEN context_refs_json END, '$.duplex.rootId') = ?
          AND (status <> 'completed' OR completion_delivered_at IS NULL)
          AND child_session_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`)
          .get(parent, botId, rootId, JSON.stringify(ended.map(task => task.sessionId)));
        if (!signedOff || unfinished || revision.value !== args.closeoutRevision || unrouted) return { archived: false, sessions: [] };
      }
      const now = Date.now();
      const reply = replyId && db.prepare(`SELECT 1 FROM messages WHERE session_id = ? AND client_id = ?
        AND role = 'assistant' AND rewind_at IS NULL AND json_valid(agent_meta)
        AND json_extract(agent_meta, '$.turnCompleted') = 1 AND json_extract(agent_meta, '$.buddyParallel.rootId') = ?`)
        .get(parent, replyId, rootId);
      if (sourceId && !reply) return { archived: false, sessions: [] };
      const write = db.prepare(`UPDATE messages SET agent_meta = json_set(agent_meta, ?, ?)
        WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL
          AND agent_meta = ? AND json_extract(agent_meta, ?) IS NULL AND (? IS NULL OR created_at > ?)`)
        .run(archivePath, now, parent, rootInputId, rootMeta, archivePath, clearedAt, clearedAt);
      if (write.changes !== 1) return { archived: false, sessions: [] };
      const pending = db.prepare(`SELECT client_id, agent_meta FROM messages WHERE session_id = ?
        AND role = 'user' AND rewind_at IS NULL AND (? IS NULL OR created_at > ?)
        AND json_extract(case when json_valid(agent_meta) then agent_meta end, '$.buddyParallel.surface') = 'agent-duplex'
        AND instr(agent_meta, ?) > 0 ORDER BY rowid DESC`).all(parent, clearedAt, clearedAt, rootId) as { client_id: string; agent_meta: string }[];
      const settle = db.prepare("UPDATE messages SET agent_meta = ? WHERE session_id = ? AND client_id = ? AND agent_meta = ?");
      let goalClosed = false;
      for (const row of pending) {
        const data = JSON.parse(row.agent_meta);
        const parallel = data.buddyParallel;
        const targets: { rootId: string; state: string; pendingControl?: unknown; delegated?: boolean; manualClosedAt?: number; failureReason?: string }[] =
          Array.isArray(parallel.targets) ? parallel.targets : [parallel];
        const target = targets.find(entry => entry?.rootId === rootId);
        if (!target) continue;
        if (args.completeInputIds?.includes(row.client_id) && ['running', 'accepted', 'interrupted'].includes(target.state)) {
          target.state = 'completed';
          delete target.pendingControl;
          delete target.delegated;
          delete target.failureReason;
          if (Array.isArray(parallel.targets)) {
            parallel.state = targets.some(entry => ['running', 'accepted'].includes(entry.state)) ? 'running'
              : targets.some(entry => entry.state === 'failed') ? 'failed'
                : targets.some(entry => entry.state === 'interrupted') ? 'interrupted' : 'completed';
          } else if (parallel.state === 'running' || parallel.state === 'accepted') {
            parallel.state = 'completed';
          }
          settle.run(JSON.stringify(data), parent, row.client_id, row.agent_meta);
          continue;
        }
        if (args.deferInputSettle && ['running', 'accepted'].includes(target.state)) continue;
        if (!goalClosed && !parallel.receipt && !parallel.systemEvent) {
          target.manualClosedAt = now;
          goalClosed = true;
        } else if (!target.pendingControl && !target.delegated && !['running', 'accepted'].includes(target.state)) continue;
        const interrupted = ['running', 'accepted'].includes(target.state);
        delete target.pendingControl;
        delete target.delegated;
        if (interrupted) target.state = 'interrupted';
        if (interrupted) parallel.state = targets.some(entry => ['running', 'accepted'].includes(entry.state)) ? 'running'
          : targets.some(entry => entry.state === 'failed') ? 'failed'
            : targets.some(entry => entry.state === 'interrupted') ? 'interrupted' : 'completed';
        settle.run(JSON.stringify(data), parent, row.client_id, row.agent_meta);
      }
      db.prepare(`UPDATE messages SET agent_meta = json_remove(agent_meta, '$.buddyParallel.routeReceipt')
        WHERE session_id = ? AND role = 'assistant' AND rewind_at IS NULL AND (? IS NULL OR created_at > ?)
          AND json_extract(case when json_valid(agent_meta) then agent_meta end, '$.buddyParallel.rootId') = ?
          AND json_extract(agent_meta, '$.buddyParallel.surface') = 'agent-duplex'
          AND json_extract(agent_meta, '$.buddyParallel.routeReceipt') IS NOT NULL`).run(parent, clearedAt, clearedAt, rootId);
      db.prepare(`UPDATE bot_delegations SET
        status = CASE WHEN status = 'completed' THEN status ELSE 'failed' END,
        context_refs_json = json_set(json_remove(context_refs_json, '$.checkpoint', '$.heldTerminal', '$.missingReceipt',
          '$.continuation', '$.signal', '$.workerWait', '$.startupPaused', '$.closeoutContinuation'), '$.manualClosedAt', ?,
          '$.phase', CASE WHEN status = 'completed' THEN 'completed' ELSE 'failed' END)
        WHERE parent_session_id = ? AND requesting_bot_id = ?
          AND json_extract(case when json_valid(context_refs_json) then context_refs_json end, '$.duplex.rootId') = ?`)
        .run(now, parent, botId, rootId);
      const ready = new Set(args.finishSessions);
      const protectedSet = new Set(args.protectedSessions);
      const owned = db.prepare(`SELECT 1 FROM bot_delegations b WHERE ${executionIdSql} = ? GROUP BY 1 HAVING count(*) = 1`);
      const close = db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ?
        WHERE id = ? AND status = 'active' AND source = ? AND remote_host_id IS NULL AND agent_device_id IS NULL
        AND side_chat_close_pending = 0 AND orca_role IS NULL AND orca_remote_lead IS NULL
        AND coalesce(active_turn_started_at, 0) <= coalesce(last_turn_ended_at, 0)
        AND NOT EXISTS (SELECT 1 FROM shared_task_events WHERE session_id = sessions.id AND kind = 'authority' AND terminal = 0)
        AND NOT EXISTS (SELECT 1 FROM orca_teams WHERE lead_session_id = sessions.id AND status = 'active')
        AND NOT EXISTS (SELECT 1 FROM schedules WHERE target_session_id = sessions.id AND status = 'active')
        AND NOT EXISTS (SELECT 1 FROM session_goals WHERE session_id = sessions.id AND status != 'complete')
        AND NOT EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE session_id = sessions.id AND payload != '[]')
        AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.session_id = sessions.id AND p.rewind_at IS NULL
          AND p.role IN ('ask_user', 'plan_review') AND p.created_at >= coalesce(sessions.cleared_at, 0)
          AND CASE WHEN json_valid(p.content) THEN json_extract(p.content, '$.status') = 'pending' ELSE 1 END)
        AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.status = 'active'
          AND json_extract(case when json_valid(child.created_by_session) then child.created_by_session end, '$.sessionId') = sessions.id)`);
      const closed: string[] = [];
      const archivedSession = db.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'archived'");
      for (const id of new Set(related)) {
        if (id === parent) continue;
        if (!archivedSession.get(id) && protectedSet.has(id)) throw new Error('Agent Bot protected execution blocks archive.');
        if (!archivedSession.get(id) && !ready.has(id)) throw new Error('Agent Bot archive session is not ready.');
        if (archivedSession.get(id)) continue;
        if (!owned.get(id)) throw new Error('Agent Bot archive session is no longer owned.');
        if (close.run(now, id, 'desktop').changes) closed.push(id);
        else if (!archivedSession.get(id)) throw new Error('Agent Bot archive session changed.');
      }
      if (lane) {
        if (!archivedSession.get(lane.id)) {
          if (protectedSet.has(lane.id) || !ready.has(lane.id)) throw new Error('Agent Bot archive session is not ready.');
          if (close.run(now, lane.id, 'bot').changes) closed.push(lane.id);
          else if (!archivedSession.get(lane.id)) throw new Error('Agent Bot archive session changed.');
        }
      }
      return { archived: true, timestamp: now, sessions: closed };
    }
    const meta = "case when json_valid(m.agent_meta) then m.agent_meta end";
    const activity = `coalesce(json_extract(${meta}, '$.buddyParallel.targets'), json_array(json_extract(${meta}, '$.buddyParallel')))`;
    const blocking = db.prepare(`SELECT 1 FROM messages m
      WHERE m.session_id = ? AND m.rewind_at IS NULL AND (? IS NULL OR m.created_at > ?)
        AND json_extract(${meta}, '$.buddyParallel.surface') = 'agent-duplex'
        AND (m.client_id IS NOT ?)
        AND ((m.role = 'user' AND json_extract(${meta}, '$.buddyParallel.state') = 'accepted')
          OR EXISTS (SELECT 1 FROM json_each(${activity}) AS target WHERE json_extract(target.value, '$.rootId') = ?
            AND (m.created_at > ? OR json_extract(target.value, '$.state') IN ('accepted', 'running')
              OR coalesce(json_extract(target.value, '$.pendingControl.expiresAt'), 0) > ?))) LIMIT 1`)
      .get(parent, clearedAt, clearedAt, sourceId ?? null, rootId, cutoff, Date.now());
    if (blocking) return { archived: false, sessions: [] };

    if (lane && !db.prepare(`SELECT 1 FROM sessions s WHERE id = ? AND status = 'active' AND (? OR pinned_at IS NULL)
      AND worktree_path IS NULL AND remote_host_id IS NULL AND agent_device_id IS NULL
      AND EXISTS (SELECT 1 FROM bot_session_links link WHERE link.session_id = s.id AND link.bot_id = ?
        AND link.role = 'thread' AND link.route_key = ? AND link.archived_at IS NULL)
      AND coalesce(last_activity_at, user_send_at, updated_at, created_at) <= ?
      AND coalesce(active_turn_started_at, 0) <= coalesce(last_turn_ended_at, 0)
      AND NOT EXISTS (SELECT 1 FROM schedules a WHERE a.target_session_id = s.id AND a.status = 'active')
      AND NOT EXISTS (SELECT 1 FROM agent_input_queue_snapshots q WHERE q.session_id = s.id AND q.payload != '[]')
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.rewind_at IS NULL
        AND m.role IN ('ask_user', 'plan_review') AND m.created_at >= coalesce(s.cleared_at, 0)
        AND (NOT json_valid(m.content) OR json_extract(m.content, '$.status') = 'pending'))`).get(lane.id, manual ? 1 : 0, botId, lane.route, cutoff)) {
      return { archived: false, sessions: [] };
    }

    if (matches.length !== executions.length || matches.some(row => !executions.some(execution => execution.sessionId === row.sessionId))) {
      return { archived: false, sessions: [] };
    }
    const guard = db.prepare(guardSql);
    const exclusive = db.prepare(`SELECT s.id FROM sessions s JOIN bot_delegations b ON ${executionIdSql} = s.id
      WHERE s.id = ? AND (s.worktree_path IS NULL OR
        (s.status = 'archived' AND s.worktree_path IN (SELECT value FROM json_each(?))))
        AND s.side_chat_close_pending = 0
        AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.created_by_session IS NOT NULL AND child.status = 'active'
          AND json_extract(case when json_valid(child.created_by_session) then child.created_by_session end, '$.sessionId') = s.id)
      GROUP BY s.id HAVING count(*) = 1`);
    const alreadyArchived = db.prepare(alreadyArchivedSql);
    const now = Date.now();
    const activeExecutions = [];
    for (const { sessionId, finishedReportAt, recycledPaths } of executions) {
      if (finishedReportAt > cutoff || !exclusive.get(sessionId, JSON.stringify(recycledPaths ?? []))) return { archived: false, sessions: [] };
      if (alreadyArchived.get(sessionId, parent, botId, finishedReportAt)) continue;
      if (!guard.get(sessionId, parent, botId, finishedReportAt, cutoff, now)) return { archived: false, sessions: [] };
      activeExecutions.push(sessionId);
    }
    const replyGuard = replyId ? `AND EXISTS (SELECT 1 FROM messages reply
      WHERE reply.session_id = ? AND reply.client_id = ? AND reply.role = 'assistant' AND reply.rewind_at IS NULL
        AND json_extract(case when json_valid(reply.agent_meta) then reply.agent_meta end, '$.turnCompleted') = 1
        AND json_extract(case when json_valid(reply.agent_meta) then reply.agent_meta end, '$.buddyParallel.rootId') = ?)` : '';
    const activityWrite = db.prepare(`UPDATE messages SET agent_meta = json_set(agent_meta, ?, ?)
      WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL AND agent_meta = ?
        AND json_extract(agent_meta, ?) IS NULL
        AND (json_extract(agent_meta, ?) IS NULL OR json_extract(agent_meta, ? || '.phase') = 'completed')
        AND (? OR (json_extract(agent_meta, ?) IS NULL AND coalesce(json_extract(agent_meta, ?), 0) = 0))
        AND coalesce(json_extract(agent_meta, ?), 0) <= ? ${replyGuard}`)
      .run(archivePath, now, parent, rootInputId, rootMeta, archivePath, closeoutPath, closeoutPath,
        manual ? 1 : 0, pinnedPath, keepPath, restoredPath, cutoff, ...(replyId ? [parent, replyId, rootId] : []));
    if (activityWrite.changes !== 1) return { archived: false, sessions: [] };

    const sessionWrite = db.prepare("UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ? AND status = 'active'");
    const archivedSessions = [...activeExecutions, ...(lane ? [lane.id] : [])];
    for (const id of archivedSessions) {
      if (sessionWrite.run(now, id).changes !== 1) throw new Error('Agent Bot archive session changed.');
    }
    return { archived: true, timestamp: now, sessions: archivedSessions };
  })();
}
