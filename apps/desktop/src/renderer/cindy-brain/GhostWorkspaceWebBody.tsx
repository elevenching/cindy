import type { WebviewTag } from 'electron';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildGhostWorkspaceThemeCss, createGhostThemeInjector, observeHostTheme } from './ghostPanelTheme';

import { subscribeWorkbenchNavigation, takeWorkbenchNavigation } from './workbenchTaskNavigation';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import {
  GHOST_WORKSPACE_WEB_PARTITION,
  workspaceWebGuestKey,
  type GhostWorkspaceWebPage,
} from '../../shared/ghostWorkspaceWeb';

interface Props {
  instanceId: string;
  sessionId: string | null;
  /** A stable directory key lets sessions in the same local directory reuse the resolution. */
  directoryKey?: string;
  tabId?: string;
  retainedTabIds?: ReadonlySet<string>;
  mode: 'main' | 'sidebar';
  visible?: boolean;
}

function WorkspaceGuest({ instanceId, url, sidebar, resolveAgain, sessionId, tabId, guestKey }: {
  instanceId: string; url: string; sidebar: boolean; resolveAgain: () => Promise<boolean>;
  sessionId?: string; tabId?: string; guestKey: string;
}) {
  const { t } = useTranslation();
  const container = useRef<HTMLDivElement>(null);
  const guestRef = useRef<WebviewTag | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    const host = container.current;
    if (!host) return;
    const guest = document.createElement('webview') as WebviewTag;
    guestRef.current = guest;
    const theme = createGhostThemeInjector(guest, () => buildGhostWorkspaceThemeCss(sidebar));
    let stopObserving: (() => void) | undefined;
    const onReady = () => {
      setReady(true);
      if (typeof guest.insertCSS !== 'function') return;
      theme.onDomReady();
      stopObserving ??= observeHostTheme(theme.inject);
    };
    guest.addEventListener('dom-ready', onReady);
    const onLoadFailure = (event: Event) => {
      const failure = event as Electron.DidFailLoadEvent;
      if (failure.isMainFrame && failure.errorCode !== -3) setFailed(true);
    };
    const onGone = () => setFailed(true);
    guest.setAttribute('partition', GHOST_WORKSPACE_WEB_PARTITION + instanceId);
    guest.setAttribute('src', url);
    guest.className = 'h-full w-full';
    guest.addEventListener('did-fail-load', onLoadFailure);
    guest.addEventListener('render-process-gone', onGone);
    host.append(guest);
    return () => {
      stopObserving?.();
      theme.dispose();
      guestRef.current = null;
      setReady(false);
      guest.remove();
    };
  }, [attempt, instanceId, sidebar, url]);

  useEffect(() => {
    const guest = guestRef.current;
    if (!guest || !ready || !sessionId || !tabId) return;
    const navigate = () => {
      const destination = takeWorkbenchNavigation(instanceId, sessionId, tabId, guestKey, url);
      if (destination) {
        setFailed(false);
        void guest.loadURL(destination).catch((error: Error) => {
          if (!error.message.includes('ERR_ABORTED')) setFailed(true);
        });
      }
    };
    navigate();
    return subscribeWorkbenchNavigation(navigate);
  }, [ready, instanceId, sessionId, tabId, guestKey, url]);
  return (
    <div className="relative h-full min-h-0 w-full">
      <div ref={container} className={failed ? 'hidden' : 'h-full w-full'} />
      {failed && (
        <div className="p-4">
          <ErrorNotice message={t('workspaceWeb.unavailable')} actions={
            <Button variant="secondary" disabled={retrying} onClick={() => {
              setRetrying(true);
              void resolveAgain().then(ready => {
                if (ready) {
                  setFailed(false);
                  setAttempt(value => value + 1);
                }
              }).finally(() => setRetrying(false));
            }}>
              {t('workspaceWeb.retry')}
            </Button>
          } />
        </div>
      )}
    </div>
  );
}

export function GhostWorkspaceWebBody({
  instanceId,
  sessionId,
  directoryKey,
  tabId,
  retainedTabIds,
  mode,
  visible = true,
}: Props) {
  const { t } = useTranslation();
  const [resolutions, setResolutions] = useState<ReadonlyMap<string, GhostWorkspaceWebPage | null>>(() => new Map());
  const [dirResolutions, setDirResolutions] = useState<ReadonlyMap<string, GhostWorkspaceWebPage>>(() => new Map());
  const [resolveAttempt, setResolveAttempt] = useState(0);
  const [guests, setGuests] = useState<ReadonlyMap<string, { page: GhostWorkspaceWebPage; ownerTabId?: string }>>(() => new Map());
  const sessionKey = JSON.stringify([instanceId, sessionId]);
  const dirKey = sessionId !== null && directoryKey ? JSON.stringify([instanceId, directoryKey]) : null;
  const sessionResolved = resolutions.get(sessionKey);
  const dirResolved = dirKey ? dirResolutions.get(dirKey) : undefined;
  const resolved = sessionResolved !== undefined ? sessionResolved : dirResolved;
  // Registered workspaces share cached resolution across sessions/drafts in the same directory;
  // non-workspace sessions (e.g. companions or multiple chats in one plain folder) never share dirKey.
  const requestKey = dirKey && dirResolutions.has(dirKey) ? dirKey : sessionKey;
  const retry = () => {
    settledRef.current = null;
    setResolutions(previous => {
      const next = new Map(previous);
      next.delete(sessionKey);
      return next;
    });
    if (dirKey) {
      setDirResolutions(previous => {
        if (!previous.has(dirKey)) return previous;
        const next = new Map(previous);
        next.delete(dirKey);
        return next;
      });
    }
    setResolveAttempt(attempt => attempt + 1);
  };
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const settledRef = useRef<{
    requestKey: string;
    mode: 'main' | 'sidebar';
    resolveAttempt: number;
    visible: boolean;
  } | null>(null);

  useEffect(() => {
    if (!retainedTabIds) return;
    setGuests(previous => {
      let changed = false;
      const next = new Map(previous);
      for (const [guestKey, entry] of previous) {
        if (entry.ownerTabId && !retainedTabIds.has(entry.ownerTabId)) {
          next.delete(guestKey);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [retainedTabIds]);

  useEffect(() => {
    let live = true;
    // A retained guest can outlive the local service. Check again whenever
    // the user reveals its tab, without reloading a healthy guest.
    if (!visible || (mode === 'sidebar' && sessionIdRef.current === null)) {
      settledRef.current = null;
      return;
    }
    const settled = settledRef.current;
    if (
      settled &&
      settled.requestKey === requestKey &&
      settled.mode === mode &&
      settled.resolveAttempt === resolveAttempt &&
      settled.visible === visible
    ) {
      return;
    }
    settledRef.current = null;
    const callSessionId = sessionIdRef.current;
    const callSessionKey = JSON.stringify([instanceId, callSessionId]);
    const updateResolution = (page: GhostWorkspaceWebPage | null) => {
      if (!live) return;
      const isSharedWorkspace = Boolean(page && page.workspaceId !== null && !page.guestKey && dirKey);
      if (isSharedWorkspace && page && dirKey) {
        settledRef.current = { requestKey: dirKey, mode, resolveAttempt, visible };
        setDirResolutions(previous => new Map(previous).set(dirKey, page));
        setResolutions(previous => new Map(previous).set(callSessionKey, page));
      } else {
        if (dirKey) {
          setDirResolutions(previous => {
            if (!previous.has(dirKey)) return previous;
            const next = new Map(previous);
            next.delete(dirKey);
            return next;
          });
        }
        if (sessionIdRef.current === callSessionId) {
          settledRef.current = { requestKey: callSessionKey, mode, resolveAttempt, visible };
        }
        setResolutions(previous => new Map(previous).set(callSessionKey, page));
      }
    };
    const resolver = window.electronAPI?.ghosts?.resolveWorkspaceWeb;
    void Promise.resolve(resolver?.(instanceId, callSessionId)).then(
      page => {
        if (!live) return;
        updateResolution(page ?? null);
        const guestKey = workspaceWebGuestKey(page, mode);
        if (!page || !guestKey) return;
        const ownerTabId = page.guestKey ? tabIdRef.current : undefined;
        setGuests(previous => {
          const existing = previous.get(guestKey);
          if (existing && existing.ownerTabId === ownerTabId) return previous;
          const next = new Map(previous);
          next.set(guestKey, { page, ownerTabId });
          return next;
        });
      },
      () => updateResolution(null),
    );
    return () => { live = false; };
  }, [dirKey, instanceId, mode, requestKey, resolveAttempt, visible]);

  const active = mode === 'sidebar' && sessionId === null ? null : workspaceWebGuestKey(resolved, mode);
  const unavailable = mode === 'sidebar' && (sessionId === null || (resolved != null && active === null));
  return (
    <div className="relative h-full min-h-0 w-full flex-1 overflow-hidden">
      {[...guests].map(([guestKey, entry]) => (
        <div key={entry.ownerTabId ? `${guestKey}:${entry.ownerTabId}` : guestKey} hidden={guestKey !== active} className="absolute inset-0">
          <WorkspaceGuest instanceId={instanceId} url={entry.page.url} sidebar={mode === 'sidebar'}
            sessionId={visible && guestKey === active ? sessionId ?? undefined : undefined} tabId={tabId} guestKey={guestKey}
            resolveAgain={async () => {
              try {
                return !!await window.electronAPI?.ghosts?.resolveWorkspaceWeb?.(instanceId, sessionIdRef.current);
              } catch {
                return false;
              }
            }} />
        </div>
      ))}
      {unavailable ? (
        <div className="p-4">
          <ErrorNotice message={t('workspaceWeb.noWorkspace')} actions={sessionId !== null &&
            <Button variant="secondary" onClick={retry}>{t('workspaceWeb.retry')}</Button>
          } />
        </div>
      ) : resolved === undefined || (active !== null && !guests.has(active)) ? (
        <div className="flex h-full items-center justify-center"><Spinner /></div>
      ) : !resolved ? (
        <div className="p-4">
          <ErrorNotice message={t('workspaceWeb.unavailable')} actions={
            <Button variant="secondary" onClick={retry}>{t('workspaceWeb.retry')}</Button>
          } />
        </div>
      ) : null}
    </div>
  );
}
