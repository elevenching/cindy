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

export async function prewarmVoiceInputAudio(workletUrl: string): Promise<SharedAudioState> {
  if (sharedState && sharedState.workletUrl === workletUrl) {
    await sharedState.workletReady;
    if (activeLeases === 0 && !idleSuspendTimer) {
      await suspendContextIfIdle(sharedState.context);
    }
    return sharedState;
  }

  if (sharedState && sharedState.workletUrl !== workletUrl) {
    clearIdleSuspendTimer();
    const previous = sharedState;
    sharedState = null;
    if (typeof previous.context.close === 'function' && previous.context.state !== 'closed') {
      void previous.context.close().catch(() => undefined);
    }
  }

  const context = new AudioContext();

  const workletReady = context.audioWorklet
    .addModule(workletUrl)
    .catch((error) => {
      if (sharedState?.context === context) sharedState = null;
      if (typeof context.close === 'function' && context.state !== 'closed') {
        void context.close().catch(() => undefined);
      }
      throw error;
    });

  sharedState = { context, workletReady, workletUrl };
  await workletReady;
  if (activeLeases === 0 && !idleSuspendTimer) {
    await suspendContextIfIdle(context);
  }
  return sharedState;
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

export { PCM16K_WORKLET_NAME, SHARED_AUDIO_IDLE_SUSPEND_MS };
