import {
  AUDIO_WORKLET_LOAD_TIMEOUT_MS,
  AudioWorkletLoadTimeoutError,
  isAudioWorkletLoadTimeoutError,
  loadAudioWorkletModule,
} from './audioWorkletLoader';

const PCM16K_WORKLET_NAME = 'pcm16k-worklet';
const SHARED_AUDIO_IDLE_SUSPEND_MS = 15_000;

type SharedAudioState = {
  context: AudioContext;
  workletReady: Promise<void>;
  workletUrl: string;
};

let sharedState: SharedAudioState | null = null;
let activeLeases = 0;
let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleSuspendTimer(): void {
  if (idleSuspendTimer === null) return;
  clearTimeout(idleSuspendTimer);
  idleSuspendTimer = null;
}

async function suspendContextIfIdle(context: AudioContext): Promise<void> {
  if (activeLeases > 0 || sharedState?.context !== context) return;
  if (context.state !== 'running' || typeof context.suspend !== 'function') return;
  try {
    await context.suspend();
  } catch {
  }
}

function scheduleIdleSuspend(): void {
  clearIdleSuspendTimer();
  if (activeLeases > 0 || !sharedState) return;
  idleSuspendTimer = setTimeout(() => {
    idleSuspendTimer = null;
    if (sharedState) void suspendContextIfIdle(sharedState.context);
  }, SHARED_AUDIO_IDLE_SUSPEND_MS);
}

export function retainSharedVoiceInputAudio(): (options?: { immediate?: boolean }) => void {
  activeLeases += 1;
  clearIdleSuspendTimer();
  let released = false;
  return (options?: { immediate?: boolean }) => {
    if (released) return;
    released = true;
    activeLeases = Math.max(0, activeLeases - 1);
    if (activeLeases > 0) return;
    if (options?.immediate) {
      clearIdleSuspendTimer();
      if (sharedState) void suspendContextIfIdle(sharedState.context);
    } else {
      scheduleIdleSuspend();
    }
  };
}

function closeAudioContextQuietly(context: AudioContext | null | undefined): Promise<void> {
  if (!context || context.state === 'closed' || typeof context.close !== 'function') {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => context.close())
    .catch(() => undefined);
}

export async function prewarmVoiceInputAudio(
  workletUrl: string,
  options?: { timeoutMs?: number },
): Promise<SharedAudioState> {
  if (
    sharedState &&
    sharedState.workletUrl === workletUrl &&
    sharedState.context.state !== 'closed'
  ) {
    const existing = sharedState;
    await existing.workletReady;
    if (!idleSuspendTimer) await suspendContextIfIdle(existing.context);
    return existing;
  }

  if (sharedState) {
    clearIdleSuspendTimer();
    const previous = sharedState;
    sharedState = null;
    void closeAudioContextQuietly(previous.context);
  }

  const context = new AudioContext();
  const entry: SharedAudioState = {
    context,
    workletReady: Promise.resolve(),
    workletUrl,
  };
  entry.workletReady = loadAudioWorkletModule(context, workletUrl, options?.timeoutMs).catch(
    (error) => {
      if (sharedState === entry) {
        sharedState = null;
      }
      void closeAudioContextQuietly(context);
      throw error;
    },
  );

  sharedState = entry;
  await entry.workletReady;
  if (!idleSuspendTimer) await suspendContextIfIdle(context);
  return entry;
}

export async function suspendSharedVoiceInputAudioNow(): Promise<void> {
  clearIdleSuspendTimer();
  if (sharedState && activeLeases === 0) {
    await suspendContextIfIdle(sharedState.context);
  }
}

export async function disposeSharedVoiceInputAudio(): Promise<void> {
  clearIdleSuspendTimer();
  activeLeases = 0;
  const previous = sharedState;
  sharedState = null;
  if (previous && typeof previous.context.close === 'function' && previous.context.state !== 'closed') {
    await previous.context.close().catch(() => undefined);
  }
}

export function getSharedVoiceInputAudio(): SharedAudioState | null {
  return sharedState;
}

export {
  AUDIO_WORKLET_LOAD_TIMEOUT_MS,
  AudioWorkletLoadTimeoutError,
  PCM16K_WORKLET_NAME,
  SHARED_AUDIO_IDLE_SUSPEND_MS,
  isAudioWorkletLoadTimeoutError,
  loadAudioWorkletModule,
};
