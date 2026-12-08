import { useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

interface ActivityTarget {
  sessionId: string;
  rootId: string;
  title: string;
  focusKey: string;
  owner: ReturnType<typeof getDataOwnerGeneration>;
}

let focusRequest = 0;
let target: ActivityTarget | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  const offOwner = subscribeDataOwnerGeneration(listener);
  return () => { listeners.delete(listener); offOwner(); };
}

export function readAgentBotActivityTarget(sessionId: string | undefined) {
  return target && target.sessionId === sessionId && isDataOwnerGenerationCurrent(target.owner) ? target : null;
}

export function setAgentBotActivityTarget(sessionId: string, rootId: string, title: string) {
  target = { sessionId, rootId, title, focusKey: 'agent-bot-activity:' + ++focusRequest, owner: getDataOwnerGeneration() };
  listeners.forEach(listener => listener());
}

export function clearAgentBotActivityTarget(expected: ActivityTarget) {
  if (target !== expected) return;
  target = null;
  listeners.forEach(listener => listener());
}

export function clearAgentBotActivityTargetForRoot(sessionId: string, rootId: string) {
  if (!target || target.sessionId !== sessionId || target.rootId !== rootId) return;
  target = null;
  listeners.forEach(listener => listener());
}

export function useAgentBotActivityTarget(sessionId: string | undefined) {
  return useSyncExternalStore(subscribe, () => readAgentBotActivityTarget(sessionId));
}
