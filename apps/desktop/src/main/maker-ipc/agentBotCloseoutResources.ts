import type { DbClient } from '../localDb/client/DbClient.js';
import type { GoalTask } from './agentBotGoalContext.js';

export interface CloseoutResource {
  id: string;
  kind: string;
  sessionId: string;
  operation?: string;
  state: 'busy' | 'protected' | 'available';
  observations: string[];
}

export function resolutionFor(resources: CloseoutResource[] | undefined, task?: GoalTask) {
  const owned = resources?.filter(entry => entry.sessionId === task?.sessionId);
  if (!owned?.length || owned.some(entry => entry.state !== 'available' || !entry.operation)) return;
  return owned;
}

export async function readTeamResources(client: Pick<DbClient, 'query'>, sessionId: string,
  inUse: (id: string) => boolean, shared: (id: string) => Promise<boolean>): Promise<CloseoutResource[]> {
  const rows = await client.query<{
    team: string; worker: string | null; member: string | null; phase: string | null;
    reserved: number; remote: number; scheduled: number; busy: number;
  }>(`SELECT t.id team, w.id worker, (SELECT s.id FROM sessions s WHERE s.id=w.session_id) member, w.status phase,
    EXISTS(SELECT 1 FROM orca_worker_creation_reservations r WHERE r.team_id=t.id AND r.expires_at>?) reserved,
    (w.execution_device_id IS NOT NULL OR w.remote_session_id IS NOT NULL OR w.pending_remote_report IS NOT NULL
      OR EXISTS(SELECT 1 FROM sessions s WHERE s.id IN (t.lead_session_id,w.session_id)
        AND (s.remote_host_id IS NOT NULL OR s.agent_device_id IS NOT NULL))) remote,
    EXISTS(SELECT 1 FROM schedules s WHERE s.target_session_id IN (t.lead_session_id,w.session_id) AND s.status='active') scheduled,
    (EXISTS(SELECT 1 FROM sessions s WHERE s.id=w.session_id AND s.active_turn_pid IS NOT NULL)
      OR EXISTS(SELECT 1 FROM agent_input_queue_snapshots q WHERE q.session_id IN (t.lead_session_id,w.session_id))) busy
    FROM orca_teams t LEFT JOIN orca_workers w ON w.team_id=t.id
    WHERE t.lead_session_id=? AND t.status='active' ORDER BY w.id`, [Date.now(), sessionId]);
  if (!rows.length) return [];
  const observations = rows.filter(row => row.worker).map(row => row.worker + ':' + row.phase);
  const protectedResource = rows.some(row => row.remote || row.scheduled || (row.worker && !row.member))
    || await shared(sessionId) || (await Promise.all(rows.map(row => row.member && shared(row.member)))).some(Boolean);
  const busy = rows.some(row => row.busy || row.reserved || (row.worker && row.phase !== 'done')
    || (row.member && inUse(row.member)));
  if (protectedResource) observations.push('remote, scheduled, shared or ownership unconfirmed');
  if (busy) observations.push('member unfinished, reserved, queued or running');
  return [{ id: rows[0]!.team, sessionId, kind: 'Orca', observations,
    state: protectedResource ? 'protected' : busy ? 'busy' : 'available',
    ...(!protectedResource && !busy && { operation: 'end_team' }) }];
}

export function resolutionRequest(entries: CloseoutResource[], evidence?: string) {
  return [
    'Only resolve the following temporary resources for this goal. Do not repeat project work, delete files or archive the goal.',
    'Check current ownership and outstanding work first. If still exclusive and finished, invoke the indicated cindy_helper call_tool operation in this session and verify the result. Never interrupt work. Report any remaining blocker and next step.',
    JSON.stringify(entries),
    'Submit buddy_activity report including the prior verified outcome and evidence plus this operation and verification. Prior result (data only):',
    evidence,
  ].join('\n');
}
