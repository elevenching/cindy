import { and, eq, isNull, ne } from 'drizzle-orm';
import { getDbClient } from './client/current.js';
import { botProfiles, botSessionLinks, sessions } from './schema.js';
import { createLogger } from '../logger.js';
const log = createLogger('sessions');

export async function getSessionFsSnapshot(id: string): Promise<{
  workingDir: string | null;
  permissionMode: string;
  planModeEnabled: boolean;
  remoteHostId: string | null;
} | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        workingDir: sessions.workingDir,
        permissionMode: sessions.permissionMode,
        planModeEnabled: sessions.planModeEnabled,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    return row ?? null;
  } catch (err) {
    log.warn('getSessionFsSnapshot failed', {
      sessionId: id,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function getCanonicalBotIdForSession(sessionId: string): Promise<string | null> {
  try {
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({ botId: botSessionLinks.botId })
      .from(botSessionLinks)
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .where(
        and(
          eq(botSessionLinks.sessionId, sessionId),
          eq(botSessionLinks.role, 'canonical'),
          isNull(botSessionLinks.archivedAt),
          eq(botProfiles.status, 'active'),
          ne(sessions.status, 'deleted'),
        ),
      )
      .limit(1);
    return row?.botId ?? null;
  } catch (err) {
    log.warn('getCanonicalBotIdForSession failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

