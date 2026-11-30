import path from 'node:path';

import {
  LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX,
  ghostWorkspaceWebBotGuestKey,
  ghostWorkspaceWebSessionGuestKey,
  resolveGhostWorkspaceWebPage,
  type GhostWorkspaceWebPage,
} from '../../shared/ghostWorkspaceWeb.js';

export interface WorkspaceWebResolveDeps {
  getSessionFsSnapshot: (sessionId: string) => Promise<{
    workingDir: string | null;
    remoteHostId: string | null;
  } | null>;
  getCanonicalBotIdForSession: (sessionId: string) => Promise<string | null>;
  isGhostDisabledForWorkdir: (instanceId: string, workdir: string) => boolean;
  isCurrent: () => boolean;
  resolveViaWorker: (workdir: string | null) => Promise<{ ok: boolean; result?: unknown }>;
}

/**
 * Resolve a workspace-web entry URL and isolation key for a desktop route/session.
 * Canonical companion main chats open the plugin’s companion page with a per-bot guestKey
 * instead of matching their private workspace directory; other compliant local sessions
 * and local project drafts that do not match a registered Buildr workspace fall back to
 * the workspace home with a per-session guestKey. Disabled directories and remote or
 * unknown sessions fail closed without a guestKey.
 */
export async function resolveWorkspaceWebForSession(
  instanceId: string,
  origin: string,
  sessionId: string | null,
  deps: WorkspaceWebResolveDeps,
): Promise<GhostWorkspaceWebPage | null> {
  const draftPath = typeof sessionId === 'string' && sessionId.startsWith(LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX)
    ? sessionId.slice(LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX.length)
    : null;
  const [row, rawBotId] = typeof sessionId === 'string' && draftPath === null
    ? await Promise.all([
        deps.getSessionFsSnapshot(sessionId),
        deps.getCanonicalBotIdForSession(sessionId),
      ])
    : [null, null];
  if (!deps.isCurrent()) return null;

  const isLocalSession = draftPath !== null || (row !== null && !row.remoteHostId);
  const localPath = draftPath ?? (row && !row.remoteHostId ? row.workingDir : null);
  const validLocalPath = localPath && path.isAbsolute(localPath) && !localPath.includes('\0')
    ? localPath
    : null;
  const disabled = Boolean(validLocalPath && deps.isGhostDisabledForWorkdir(instanceId, validLocalPath));
  const canonicalBotId = row && !row.remoteHostId && !disabled && rawBotId ? rawBotId : null;
  const workdir = canonicalBotId || disabled ? null : validLocalPath;

  const result = await deps.resolveViaWorker(workdir);
  if (!deps.isCurrent() || !result.ok) return null;
  const page = resolveGhostWorkspaceWebPage(origin, result.result, canonicalBotId ? 'companion' : 'default');
  if (!page) return null;
  if (canonicalBotId) {
    return { ...page, guestKey: ghostWorkspaceWebBotGuestKey(canonicalBotId) };
  }
  if (page.workspaceId === null && typeof sessionId === 'string' && isLocalSession && !disabled) {
    return { ...page, guestKey: ghostWorkspaceWebSessionGuestKey(sessionId) };
  }
  return page;
}
