// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPromptRequest } from '../../shared/appPreferenceControl';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { getUserPrompt, getUserPromptSnapshot, setUserPromptOwner } from '@/lib/userPromptStore';

const saved = new Map<string, string>();
let changed: ((event: { section: string; ownerStamp: DataOwnerPushStamp }) => void) | undefined;
const main = vi.fn(async (owner: DataOwnerPushStamp, request: UserPromptRequest) => {
  const id = owner.dataOwnerId!;
  if (request.operation === 'migrate' && !saved.has(id)) saved.set(id, request.value);
  return { value: saved.get(id) ?? null, revision: 'fixture' };
});

beforeEach(() => {
  saved.clear();
  main.mockClear();
  vi.stubGlobal('electronAPI', { appPreferenceControl: {
    userPrompt: main,
    onSettingsChanged: (listener: typeof changed) => {
      changed = listener;
      return () => { changed = undefined; };
    },
  } });
});
afterEach(() => {
  localStorage.clear();
  setUserPromptOwner(null, 0);
  vi.unstubAllGlobals();
});

describe('userPromptStore legacy migration', () => {
  it('commits the unscoped legacy prompt before dropping the old key', async () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    setUserPromptOwner('owner-a', 1);
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
    await vi.waitFor(() => expect(localStorage.getItem('userPrompt.value')).toBeNull());
    expect(saved.get('owner-a')).toBe('legacy prompt');
    expect(getUserPrompt()).toBe('legacy prompt');
    setUserPromptOwner('owner-b', 2);
    await vi.waitFor(() => expect(getUserPromptSnapshot()).toMatchObject({ value: null }));
    expect(saved.has('owner-b')).toBe(false);
  });

  it('prefers the owner-scoped legacy value and cannot overwrite an explicit clear', async () => {
    localStorage.setItem('userPrompt.value', 'unscoped prompt');
    localStorage.setItem('userPrompt.value.owner-a', 'scoped prompt');
    saved.set('owner-a', '');
    setUserPromptOwner('owner-a', 1);
    await vi.waitFor(() => expect(getUserPromptSnapshot()).toMatchObject({ value: '' }));
    expect(main).toHaveBeenCalledWith({ dataOwnerId: 'owner-a', ownerGeneration: 1 }, { operation: 'migrate', value: 'scoped prompt' });
    expect(localStorage.getItem('userPrompt.value')).toBe('unscoped prompt');
  });

  it('keeps the migration preview cache current after a remote settings save', async () => {
    setUserPromptOwner('owner-a', 1);
    await vi.waitFor(() => expect(getUserPromptSnapshot()).toMatchObject({ value: null }));
    saved.set('owner-a', 'updated on the host');
    changed?.({ section: 'personalization', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 } });
    await vi.waitFor(() => expect(getUserPrompt()).toBe('updated on the host'));
  });
});
