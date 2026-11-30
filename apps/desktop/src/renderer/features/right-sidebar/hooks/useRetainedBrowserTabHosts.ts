import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { browserWebviewPool } from '../lib/browserWebviewPool';
import { isTabHostedHere } from '../lib/tabHosting';
import { getBucket, subscribe } from '../store';
import type { TabState } from '../types';
import type { InstalledGhost } from '../../../../shared/ghost';
import { getWorkspaceWebTabHostId } from '../tabAvailability';

export interface TabBodyHostDescriptor {
  tab: TabState;
  workspaceHostId?: string;
  retainedWorkspaceTabIds?: ReadonlySet<string>;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
}

function canHostGuest(tab: TabState): boolean {
  return tab.kind === 'web-browser' || tab.kind === 'file-browser';
}

/**
 * Keep the slots of live browser, file preview and workspace webpage guests connected when their task leaves the
 * sidebar. Moving a pooled webview to parking and back recreates its Electron
 * guest, even when the wrapper DOM object itself survives.
 *
 * Browser and file preview guests remain bound to the pool. Workspace webpages
 * share one body per plugin in this window, while each task still owns its tab
 * state. Closing the tab or handing it off releases the hidden body; for
 * multi-guest workspace plugins (e.g. per-companion pages), the host stays
 * mounted until the last open workspace tab in this window closes.
 */
export function useRetainedBrowserTabHosts(
  current: readonly TabBodyHostDescriptor[],
  installedGhosts: readonly InstalledGhost[],
): TabBodyHostDescriptor[] {
  const previous = useRef<readonly TabBodyHostDescriptor[]>([]);
  const workspaceHostsRef = useRef(new Map<string, Map<string, TabBodyHostDescriptor>>());
  const workspaceTabIdSetCacheRef = useRef(new Map<string, ReadonlySet<string>>());
  const [, refresh] = useState(0);

  useEffect(() => {
    const onChange = () => refresh((version) => version + 1);
    const unsubscribeStore = subscribe(onChange);
    const unsubscribeRelease = browserWebviewPool.onRelease(onChange);
    const unsubscribeCreated = browserWebviewPool.onEntryCreated(onChange);
    return () => {
      unsubscribeStore();
      unsubscribeRelease();
      unsubscribeCreated();
    };
  }, []);

  const currentByWorkspaceHost = new Map<string, TabBodyHostDescriptor>();
  for (const host of current) {
    if (!host.workspaceHostId) continue;
    currentByWorkspaceHost.set(host.workspaceHostId, host);
    let entries = workspaceHostsRef.current.get(host.workspaceHostId);
    if (!entries) {
      entries = new Map();
      workspaceHostsRef.current.set(host.workspaceHostId, entries);
    }
    entries.set(host.tab.id, host);
  }

  const pruneWorkspaceHosts = (workspaceHostId: string): {
    surviving: TabBodyHostDescriptor[];
    tabIds: ReadonlySet<string> | undefined;
  } => {
    const entries = workspaceHostsRef.current.get(workspaceHostId);
    if (!entries) return { surviving: [], tabIds: undefined };
    const foreground = currentByWorkspaceHost.get(workspaceHostId);
    const surviving: TabBodyHostDescriptor[] = [];
    const survivingIds: string[] = [];
    for (const [tabId, entry] of entries) {
      if (foreground?.tab.id === tabId) {
        entries.set(tabId, foreground);
        surviving.push(foreground);
        survivingIds.push(tabId);
        continue;
      }
      if (!entry.sessionId || !isTabHostedHere(tabId)) {
        entries.delete(tabId);
        continue;
      }
      const bucket = getBucket(entry.sessionId);
      const tab = bucket.hydrated && bucket.tabs.find((candidate) => candidate.id === tabId);
      if (tab && getWorkspaceWebTabHostId(tab, installedGhosts) === workspaceHostId) {
        const updated = { ...entry, tab };
        entries.set(tabId, updated);
        surviving.push(updated);
        survivingIds.push(tabId);
      } else {
        entries.delete(tabId);
      }
    }
    if (survivingIds.length === 0) {
      workspaceHostsRef.current.delete(workspaceHostId);
      workspaceTabIdSetCacheRef.current.delete(workspaceHostId);
      return { surviving, tabIds: undefined };
    }
    const prevSet = workspaceTabIdSetCacheRef.current.get(workspaceHostId);
    let tabIds: ReadonlySet<string>;
    if (prevSet && prevSet.size === survivingIds.length && survivingIds.every((id) => prevSet.has(id))) {
      tabIds = prevSet;
    } else {
      tabIds = new Set(survivingIds);
      workspaceTabIdSetCacheRef.current.set(workspaceHostId, tabIds);
    }
    return { surviving, tabIds };
  };

  const hosts: TabBodyHostDescriptor[] = [];
  const remaining = new Map(current.map((host) => [host.workspaceHostId ?? host.tab.id, host]));
  for (const host of previous.current) {
    const hostId = host.workspaceHostId ?? host.tab.id;
    const foreground = remaining.get(hostId);
    if (host.workspaceHostId) {
      const { surviving, tabIds } = pruneWorkspaceHosts(host.workspaceHostId);
      if (foreground) {
        hosts.push({ ...foreground, retainedWorkspaceTabIds: tabIds });
        remaining.delete(hostId);
      } else if (surviving.length > 0) {
        hosts.push({ ...surviving[surviving.length - 1]!, retainedWorkspaceTabIds: tabIds });
      }
      continue;
    }
    if (foreground) {
      hosts.push(foreground);
      remaining.delete(hostId);
      continue;
    }
    // 页签已不由本 renderer 承载(弹出到别的窗口 / 从多页签窗口合并回去):不再保留它的后台 body。
    if (!host.sessionId || !isTabHostedHere(host.tab.id)) continue;
    if (!browserWebviewPool.peek(host.tab.id)) continue;
    // Background navigation/close updates belong to the original task. Never
    // reuse the foreground task's context or revive a tab missing from its bucket.
    const bucket = getBucket(host.sessionId);
    const tab = bucket.hydrated && bucket.tabs.find((candidate) => candidate.id === host.tab.id);
    if (tab && canHostGuest(tab)) hosts.push({ ...host, tab });
  }
  // Stable browser order matters too: React moving an ancestor of a webview
  // within this list disconnects the guest just like reparenting its wrapper.
  for (const host of remaining.values()) {
    if (host.workspaceHostId) {
      const { tabIds } = pruneWorkspaceHosts(host.workspaceHostId);
      hosts.push({ ...host, retainedWorkspaceTabIds: tabIds });
    } else {
      hosts.push(host);
    }
  }

  useLayoutEffect(() => {
    // Capture current candidates too: their child effects may materialize the
    // guest later in this commit, before the user can switch tasks.
    previous.current = hosts.filter(({ tab, workspaceHostId }) => workspaceHostId || canHostGuest(tab));
  });

  return hosts;
}
