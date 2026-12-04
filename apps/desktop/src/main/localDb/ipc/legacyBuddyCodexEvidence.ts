import { constants, promises as fs } from 'node:fs';
import { hasVisibleHistoryResult } from '@cindy/maker-shared/message-window';
import { buddyActivityToolOutcome } from '../../../shared/buddyActivity';

export type LegacyBuddyCodexEvidence = ReadonlyMap<string, ReadonlyMap<string, boolean>>;

const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024;

/** Only native events with matching thread, root turn and explicit exit status count. */
export async function readLegacyBuddyCodexEvidence(
  path: string, threadId: string,
): Promise<LegacyBuddyCodexEvidence> {
  const file = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ROLLOUT_BYTES) return new Map();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return new Map();
      offset += bytesRead;
    }
    const turns = new Map<string, Map<string, boolean>>();
    const completed = new Map<string, Map<string, boolean>>();
    const invalid = new Set<string>();
    let verifiedThread = false;
    const text = bytes.toString('utf8');
    for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
      // Large tool bodies and model output never enter the evidence map.
      if (!line.includes('"session_meta"') && !line.includes('"event_msg"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { return new Map(); }
      const payload = event?.payload;
      if (event?.type === 'session_meta') {
        if (payload?.id !== threadId) return new Map();
        verifiedThread = true;
      }
      if (!verifiedThread || event?.type !== 'event_msg' || typeof payload?.turn_id !== 'string') continue;
      const turnId = payload.turn_id;
      if (payload.type === 'task_started') {
        if (payload.root_turn_id !== turnId || turns.has(turnId)) invalid.add(turnId);
        else turns.set(turnId, new Map());
      } else if (payload.type === 'turn_aborted') {
        invalid.add(turnId);
        completed.delete(turnId);
      } else if (payload.type === 'item_completed' && payload.thread_id === threadId) {
        const item = payload.item;
        const tools = turns.get(turnId);
        if (!tools || typeof item?.id !== 'string') continue;
        const succeeded = item.type === 'CommandExecution'
          ? item.status === 'completed' && item.exit_code === 0
          : item.type === 'McpToolCall'
            ? item.status === 'completed' && !item.error && buddyActivityToolOutcome(item.result) === 'success'
              && !hasVisibleHistoryResult(item.result)
            : undefined;
        if (succeeded !== undefined) tools.set(item.id, (tools.get(item.id) ?? true) && succeeded);
      } else if (payload.type === 'task_complete' && payload.root_turn_id === turnId && !invalid.has(turnId)) {
        const tools = turns.get(turnId);
        if (tools) completed.set(turnId, new Map(tools));
      }
    }
    for (const id of invalid) completed.delete(id);
    return completed;
  } finally {
    await file.close();
  }
}
