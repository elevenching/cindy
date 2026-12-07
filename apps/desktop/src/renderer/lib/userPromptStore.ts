import {
  USER_PROMPT_MAX_LENGTH,
  type UserPromptRequest,
  type UserPromptSnapshot,
} from '../../shared/appPreferenceControl';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

const LEGACY_KEY = 'userPrompt.value';
let owner: DataOwnerPushStamp | null = null;
let snapshot: UserPromptSnapshot | null = null;
let sequence = 0;
let stopObserving: (() => void) | undefined;
const subscribers = new Set<() => void>();

function publish(next: UserPromptSnapshot | null): void {
  snapshot = next;
  subscribers.forEach(listener => listener());
}

function legacyPrompt(ownerId: string) {
  try {
    const scoped = localStorage.getItem(`${LEGACY_KEY}.${ownerId}`);
    return { value: scoped ?? localStorage.getItem(LEGACY_KEY), unscoped: scoped === null };
  } catch {
    return { value: null, unscoped: false };
  }
}

async function invokePrompt(request: UserPromptRequest): Promise<UserPromptSnapshot> {
  const current = owner;
  const api = window.electronAPI?.appPreferenceControl;
  if (!current?.dataOwnerId || !api?.userPrompt) throw new Error('USER_PROMPT_UNAVAILABLE');
  const ticket = ++sequence;
  const result = await api.userPrompt(current, request);
  if (owner !== current) throw new Error('OWNER_CHANGED');
  if (ticket === sequence) publish(result);
  return result;
}

export async function refreshUserPrompt(): Promise<UserPromptSnapshot> {
  return invokePrompt({ operation: 'read' });
}

export async function hydrateUserPrompt(): Promise<void> {
  const current = owner;
  if (!current?.dataOwnerId) return;
  const { value, unscoped } = legacyPrompt(current.dataOwnerId);
  if (value === null) {
    await refreshUserPrompt();
    return;
  }
  // Drop the unscoped local copy only after the same committed account has it.
  const prompt = value.slice(0, USER_PROMPT_MAX_LENGTH);
  const result = await invokePrompt({ operation: 'migrate', value: prompt });
  if (owner === current && unscoped && result.value === prompt && localStorage.getItem(LEGACY_KEY) === value) {
    localStorage.removeItem(LEGACY_KEY);
  }
}

export function setUserPromptOwner(ownerId: string | null, ownerGeneration: number): void {
  if (owner?.dataOwnerId === ownerId && owner.ownerGeneration === ownerGeneration) return;
  stopObserving?.();
  stopObserving = undefined;
  const current = { dataOwnerId: ownerId, ownerGeneration };
  owner = current;
  publish(null);
  const bridge = window.electronAPI?.appPreferenceControl;
  if (!ownerId || !bridge?.userPrompt) return;
  stopObserving = bridge.onSettingsChanged?.(({ section, ownerStamp }) => {
    if (owner === current && section === 'personalization'
      && ownerStamp.dataOwnerId === ownerId && ownerStamp.ownerGeneration === ownerGeneration) {
      void refreshUserPrompt().catch(() => {});
    }
  });
  void hydrateUserPrompt().catch(() => {});
}

export function getUserPromptSnapshot(): UserPromptSnapshot | null {
  return snapshot;
}

export function getUserPrompt(): string {
  return snapshot?.value ?? '';
}

export async function setUserPrompt(value: string, revision: string): Promise<void> {
  await invokePrompt({ operation: 'save', value, revision });
}

export async function importUserPrompt(value: string): Promise<boolean> {
  const before = await refreshUserPrompt();
  if (before.value !== null) return false;
  const saved = await invokePrompt({ operation: 'migrate', value: value.slice(0, USER_PROMPT_MAX_LENGTH) });
  return saved.value === value.slice(0, USER_PROMPT_MAX_LENGTH);
}

export function subscribeUserPrompt(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
