import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disposeSharedVoiceInputAudio,
  prewarmVoiceInputAudio,
} from 'vitest';
import {
  disposeSharedVoiceInputAudio,
  prewarmVoiceInputAudio,
  retainSharedVoiceInputAudio,
  SHARED_AUDIO_IDLE_SUSPEND_MS,
  suspendSharedVoiceInputAudioNow,
} from '../audioContextPool';

const WORKLET_URL = 'https://app.local/pcm16k-worklet.js';

function installFakeAudioContext() {
  const contexts: Array<{
    state: AudioContextState;
    suspend: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    addModule: ReturnType<typeof vi.fn>;
  }> = [];
  let addModuleImpl: () => Promise<void> = async () => undefined;

  vi.stubGlobal(
    'AudioContext',
    vi.fn().mockImplementation(() => {
      const addModule = vi.fn(() => addModuleImpl());
      const ctx = {
        state: 'running' as AudioContextState,
        audioWorklet: { addModule },
        suspend: vi.fn(async () => {
          ctx.state = 'suspended';
        }),
        close: vi.fn(async () => {
          ctx.state = 'closed';
        }),
      };
      contexts.push({
        get state() {
          return ctx.state;
        },
        suspend: ctx.suspend,
        close: ctx.close,
        addModule,
      });
      return ctx;
    }),
  );

  return {
    contexts,
    setAddModuleImpl: (impl: () => Promise<void>) => {
      addModuleImpl = impl;
    },
  };
}

describe('audioContextPool idle suspend lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await disposeSharedVoiceInputAudio();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('suspends immediately after prewarm when idle and reuses the same context', async () => {
    const { contexts } = installFakeAudioContext();

    const first = await prewarmVoiceInputAudio(WORKLET_URL);
    const second = await prewarmVoiceInputAudio(WORKLET_URL);

    expect(first).toBe(second);
    expect(contexts).toHaveLength(1);
    expect(contexts[0].addModule).toHaveBeenCalledTimes(1);
    expect(contexts[0].suspend).toHaveBeenCalledTimes(1);
    expect(contexts[0].state).toBe('suspended');
  });

  it('closes stale and failed contexts without blocking a new prewarm', async () => {
    const { contexts, setAddModuleImpl } = installFakeAudioContext();
    await prewarmVoiceInputAudio(WORKLET_URL);
    await prewarmVoiceInputAudio('https://app.local/pcm16k-worklet-v2.js');
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(contexts[1].suspend).toHaveBeenCalledTimes(1);

    setAddModuleImpl(async () => {
      throw new Error('worklet load failed');
    });
    await expect(prewarmVoiceInputAudio('https://app.local/pcm16k-worklet-v3.js')).rejects.toThrow(
      'worklet load failed',
    );
    expect(contexts[2].close).toHaveBeenCalledTimes(1);

    setAddModuleImpl(async () => undefined);
    await prewarmVoiceInputAudio('https://app.local/pcm16k-worklet-v3.js');
    expect(contexts[3].suspend).toHaveBeenCalledTimes(1);
  });
});
