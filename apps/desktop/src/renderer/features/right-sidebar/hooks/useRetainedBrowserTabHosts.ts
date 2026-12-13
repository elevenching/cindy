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

export function useRetainedBrowserTabHosts(
  current: readonly TabBodyHostDescriptor[],
  installedGhosts: readonly InstalledGhost[],
): TabBodyHostDescriptor[] {
  const previous = useRef<readonly TabBodyHostDescriptor[]>([]);
  const workspaceHostsRef = useRef(new Map<string, Map<string, TabBodyHostDescriptor>>());
  const workspaceTabIdSetCacheRef = useRef(new Map<string, ReadonlySet<string>>());
  const currentIdsRef = useRef<ReadonlySet<string>>(new Set());
  const [, refresh] = useState(0);

  const remaining = new Map(current.map((host) => [host.workspaceHostId ?? host.tab.id, host]));

  useEffect(() => {
    const hasBackgroundRetained = (predicate: (host: TabBodyHostDescriptor) => boolean) =>
      previous.current.some(
        (host) => !currentIdsRef.current.has(host.tab.id) && predicate(host),
      );
    const unsubscribeStore = subscribe((changedSessionId) => {
      if (!hasBackgroundRetained((host) => !changedSessionId || host.sessionId === changedSessionId)) {
        return;
      }
      refresh((version) => version + 1);
    });
    const unsubscribeRelease = browserWebviewPool.onRelease((releasedTabId) => {
      if (!hasBackgroundRetained((host) => host.tab.id === releasedTabId)) return;
      refresh((version) => version + 1);
    });
    const unsubscribeCreated = browserWebviewPool.onEntryCreated((createdTabId) => {
      if (!previous.current.some((host) => host.tab.id === createdTabId)) return;
      refresh((version) => version + 1);
    });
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
    if (!host.sessionId || !isTabHostedHere(host.tab.id)) continue;
    if (!browserWebviewPool.peek(host.tab.id)) continue;
    const bucket = getBucket(host.sessionId);
    const tab = bucket.hydrated && bucket.tabs.find((candidate) => candidate.id === host.tab.id);
    if (tab && canHostGuest(tab)) hosts.push({ ...host, tab });
  }
  for (const host of remaining.values()) {
    if (host.workspaceHostId) {
      const { tabIds } = pruneWorkspaceHosts(host.workspaceHostId);
      hosts.push({ ...host, retainedWorkspaceTabIds: tabIds });
    } else {
      hosts.push(host);
    }
  }

  useLayoutEffect(() => {
    currentIdsRef.current = new Set(current.map((host) => host.tab.id));
    previous.current = hosts.filter(({ tab, workspaceHostId }) => workspaceHostId || canHostGuest(tab));
  });

  return hosts;
}
