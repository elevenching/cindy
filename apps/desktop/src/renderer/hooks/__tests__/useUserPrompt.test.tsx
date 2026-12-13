// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getUserPrompt, setUserPromptOwner } from '@/lib/userPromptStore';
import type { UserPromptRequest } from '../../../shared/appPreferenceControl';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import { useUserPrompt } from '../useUserPrompt';

let stored = { value: '', revision: 'initial' };
const userPrompt = vi.fn(async (_owner: DataOwnerPushStamp, request: UserPromptRequest) => {
  if (request.operation === 'save') {
    if (request.revision !== stored.revision) throw new Error('Host settings: CONFLICT');
    stored = { value: request.value, revision: 'saved' };
  }
  return stored;
});

beforeEach(() => {
  stored = { value: '', revision: 'initial' };
  userPrompt.mockClear();
  vi.stubGlobal('electronAPI', { appPreferenceControl: { userPrompt } });
  localStorage.clear();
  setDataOwnerGeneration('owner-a', 1);
  setUserPromptOwner('owner-a', 1);
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null, 0);
  setUserPromptOwner(null, 0);
  vi.unstubAllGlobals();
});

describe('local prompt editor saves', () => {
  it('rejects a save based on an outdated value even before the settings event arrives', async () => {
    const { result } = renderHook(useUserPrompt);
    await waitFor(() => expect(result.current.revision).toBe('initial'));
    stored = { value: 'other window', revision: 'newer' };
    await act(async () => {
      await expect(result.current.setValue('my draft', 'initial')).rejects.toThrow('USER_PROMPT_CONFLICT');
    });
    expect(result.current.revision).toBe('newer');
    expect(getUserPrompt()).toBe('other window');
  });

  it('rejects a save callback retained by an earlier account generation', async () => {
    const { result } = renderHook(useUserPrompt);
    await waitFor(() => expect(result.current.revision).toBe('initial'));
    const save = result.current.setValue;
    act(() => {
      setDataOwnerGeneration('owner-b', 2);
      setUserPromptOwner('owner-b', 2);
    });
    await waitFor(() => expect(result.current.revision).toBe('initial'));
    await expect(save('old account draft', 'initial')).rejects.toThrow('USER_PROMPT_OWNER_CHANGED');
    expect(getUserPrompt()).toBe('');
    expect(userPrompt.mock.calls.some(([, request]) => request.operation === 'save')).toBe(false);
  });
});
