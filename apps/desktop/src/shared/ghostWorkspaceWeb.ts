import { hasGhostWorkspaceWebPrerequisites, isGhostWorkspaceWebOrigin } from '@cindy/plugin-protocol';
import type { InstalledGhost } from './ghost';

export const LOCAL_PROJECT_DRAFT_SIDEBAR_PREFIX = '__new_maker_project_draft__:local:';

export const GHOST_WORKSPACE_WEB_PARTITION = 'cindy-workspace-web:';

export interface GhostWorkspaceWebPage {
  workspaceId: string | null;
  url: string;
  /** Host-owned isolation key for non-workspace local scopes (e.g. a companion or dialogue Buildr home page). */
  guestKey?: string;
}

export function ghostWorkspaceWebBotGuestKey(botId: string): string {
  return `bot:${botId}`;
}

export function ghostWorkspaceWebSessionGuestKey(sessionId: string): string {
  return `session:${sessionId}`;
}

export function workspaceWebGuestKey(
  page: GhostWorkspaceWebPage | null | undefined,
  mode: 'main' | 'sidebar',
): string | null {
  if (!page) return null;
  if (page.guestKey) return page.guestKey;
  if (page.workspaceId !== null) return page.workspaceId;
  return mode === 'main' ? page.url : null;
}

export function approvedGhostWorkspaceWebOrigin(ghost: InstalledGhost | null | undefined): string | null {
  if (!ghost?.enabled || ghost.approval?.state !== 'approved') return null;
  const origin = ghost.manifest.mainView?.workspaceWeb;
  return isGhostWorkspaceWebOrigin(origin) && hasGhostWorkspaceWebPrerequisites(ghost.manifest) ? origin : null;
}

export function isGhostWorkspaceWebUrl(origin: string, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function resolveGhostWorkspaceWebPage(
  origin: string, value: unknown, entry: 'default' | 'companion' = 'default',
): GhostWorkspaceWebPage | null {
  if (!value || typeof value !== 'object') return null;
  const { workspaceId, path: defaultPath, companionPath } = value as { workspaceId?: unknown; path?: unknown; companionPath?: unknown };
  const path = entry === 'companion' && workspaceId === null && companionPath !== undefined ? companionPath : defaultPath;
  if (workspaceId !== null && (typeof workspaceId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(workspaceId))) return null;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return null;
  const url = origin + path;
  if (!isGhostWorkspaceWebUrl(origin, url)) return null;
  return { workspaceId, url };
}

export const WORKSPACE_WEB_OPEN_LINK = 'workspace-web:open-link';

/** Browser navigation for an ordinary site, with no credentials in the URL. */
export function parseWorkspaceWebLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname ||
        url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}
