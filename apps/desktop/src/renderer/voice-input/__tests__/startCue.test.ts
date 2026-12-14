import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function audioContext(state = 'running') {
  const frequency = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  const gainParameter = {
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    setValueCurveAtTime: vi.fn(),
  };
  const oscillator = {
    type: '',
    frequency,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const gain = { gain: gainParameter, connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    state,
    currentTime: 0,
    destination: {},
    createOscillator: () => oscillator,
    createGain: () => gain,
    resume: vi.fn(() => new Promise<void>(() => {})),
    suspend: vi.fn(async () => {
      context.state = 'suspended';
    }),
  };
  vi.stubGlobal(
    'AudioContext',
    vi.fn(function () {
      return context;
    }),
  );
  return { oscillator, gain, context };
}

describe('ready cue completion for system mute', () => {
  it('settles after playback ends and disconnects its audio nodes', async () => {
    const { oscillator, gain } = audioContext();
    const { playVoiceInputStartCue } = await import('../startCue');
    const done = vi.fn();
    const playback = playVoiceInputStartCue().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    oscillator.onended?.();
    await playback;
    expect(done).toHaveBeenCalledOnce();
    expect(oscillator.disconnect).toHaveBeenCalledOnce();
    expect(gain.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(gain.gain.setValueCurveAtTime).not.toHaveBeenCalled();
  });

  it('bounds a suspended context and cancels the sound so it cannot play late', async () => {
    const { oscillator } = audioContext('suspended');
    const { playVoiceInputStartCue } = await import('../startCue');
    const playback = playVoiceInputStartCue();
    await vi.advanceTimersByTimeAsync(310);
    await playback;
    expect(oscillator.stop).toHaveBeenLastCalledWith();
    expect(oscillator.disconnect).toHaveBeenCalledOnce();
    expect(oscillator.onended).toBeNull();
  });

  it('does not prevent muting when playback is unavailable', async () => {
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function () {
        throw new Error('unavailable');
      }),
    );
    const { playVoiceInputStartCue } = await import('../startCue');
    await expect(playVoiceInputStartCue()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suspends idle cue context after prewarm and waits for overlapping end-cue notes to settle', async () => {
    const oscillators: Array<ReturnType<typeof audioContext>['oscillator']> = [];
    let ctx!: ReturnType<typeof audioContext>['context'];
    const parameter = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), setValueCurveAtTime: vi.fn() };
    const gain = { gain: parameter, connect: vi.fn(), disconnect: vi.fn() };
    ctx = {
      state: 'running',
      currentTime: 0,
      destination: {},
      createOscillator: () => {
        const osc = {
          type: '',
          frequency: parameter,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null as (() => void) | null,
        };
        oscillators.push(osc);
        return osc;
      },
      createGain: () => gain,
      resume: vi.fn(async () => {
        ctx.state = 'running';
      }),
      suspend: vi.fn(async () => {
        ctx.state = 'suspended';
      }),
    };
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function () {
        return ctx;
      }),
    );

    const { playVoiceInputEndCue, playVoiceInputStartCue, prepareVoiceInputCues } = await import('../startCue');
    prepareVoiceInputCues();
    expect(ctx.suspend).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe('suspended');

    const startPlayback = playVoiceInputStartCue();
    await Promise.resolve();
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    oscillators[0].onended?.();
    await startPlayback;
    expect(ctx.suspend).toHaveBeenCalledTimes(2);
    expect(ctx.state).toBe('suspended');

    playVoiceInputEndCue();
    await Promise.resolve();
    oscillators[1].onended?.();
    expect(ctx.suspend).toHaveBeenCalledTimes(2);
    oscillators[2].onended?.();
    expect(ctx.suspend).toHaveBeenCalledTimes(3);
    expect(ctx.state).toBe('suspended');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('softens both end notes while preserving their timing', async () => {
  const { gain } = audioContext();
  const { playVoiceInputEndCue } = await import('../startCue');
  playVoiceInputEndCue();

  const [[firstCurve, firstStart, firstDuration], [secondCurve, secondStart, secondDuration]] =
    gain.gain.setValueCurveAtTime.mock.calls;
  expect(secondCurve).toEqual(firstCurve);
  expect(firstStart).toBeCloseTo(0.005);
  expect(secondStart - firstStart).toBeCloseTo(0.14);
  expect(firstDuration).toBe(0.012);
  expect(secondDuration).toBe(firstDuration);
  expect(firstCurve[0]).toBe(0);
  expect(Math.max(...firstCurve)).toBeCloseTo(0.0905, 3);
  expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledTimes(4);
  expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(
    0.065 * 10 ** (-5 / 20),
    firstStart + 0.04,
  );
});
