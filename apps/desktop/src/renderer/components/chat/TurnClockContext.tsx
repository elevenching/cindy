import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTurnElapsed } from '@/features/cc-agent/hooks/useTurnElapsed';
import type { TurnHeaderDescriptor } from './turnHeaderModel';

export interface TurnClockConfig {
  sessionId: string | null;
  deviceId?: string | null;
  enabled: boolean;
  turnKey: number | null;
  running: boolean;
  endedAt?: number | null;
  /** Wall-clock start epoch ms fallback when main turnElapsedMs is unavailable. */
  fallbackStartedAt?: number | null;
}

interface TurnClockSnapshot {
  sessionId: string | null;
  liveElapsedMs: number | null;
  settledLatestElapsedMs: number | null;
  settledByTurnClientId: ReadonlyMap<string, number>;
}

const EMPTY_SETTLED_MAP = new Map<string, number>();

const INITIAL_SNAPSHOT: TurnClockSnapshot = {
  sessionId: null,
  liveElapsedMs: null,
  settledLatestElapsedMs: null,
  settledByTurnClientId: EMPTY_SETTLED_MAP,
};

interface TurnClockStore {
  getSnapshot: () => TurnClockSnapshot;
  subscribe: (listener: () => void) => () => void;
  resetSession: (sessionId: string | null) => void;
  setLiveElapsed: (elapsedMs: number | null) => void;
  setSettledLatest: (userClientId: string | null, elapsedMs: number | null) => void;
}

function createTurnClockStore(): TurnClockStore {
  let snapshot: TurnClockSnapshot = INITIAL_SNAPSHOT;
  let settledMap = new Map<string, number>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resetSession: (sessionId) => {
      if (
        snapshot.sessionId === sessionId &&
        snapshot.liveElapsedMs === null &&
        snapshot.settledLatestElapsedMs === null &&
        settledMap.size === 0
      ) {
        return;
      }
      settledMap = new Map<string, number>();
      snapshot = {
        sessionId,
        liveElapsedMs: null,
        settledLatestElapsedMs: null,
        settledByTurnClientId: settledMap,
      };
      emit();
    },
    setLiveElapsed: (elapsedMs) => {
      if (snapshot.liveElapsedMs === elapsedMs && snapshot.settledLatestElapsedMs === null) return;
      snapshot = {
        ...snapshot,
        liveElapsedMs: elapsedMs,
        settledLatestElapsedMs: null,
      };
      emit();
    },
    setSettledLatest: (userClientId, elapsedMs) => {
      const existingSettled =
        userClientId !== null ? settledMap.get(userClientId) ?? null : null;
      const changedLive = snapshot.liveElapsedMs !== null;
      const changedLatest = snapshot.settledLatestElapsedMs !== elapsedMs;
      const changedMap =
        userClientId !== null && elapsedMs !== null && existingSettled !== elapsedMs;
      if (!changedLive && !changedLatest && !changedMap) return;

      if (changedMap && userClientId !== null && elapsedMs !== null) {
        const nextMap = new Map(settledMap);
        nextMap.set(userClientId, elapsedMs);
        settledMap = nextMap;
      }
      snapshot = {
        ...snapshot,
        liveElapsedMs: null,
        settledLatestElapsedMs: elapsedMs,
        settledByTurnClientId: settledMap,
      };
      emit();
    },
  };
}

const TurnClockStoreContext = createContext<TurnClockStore | null>(null);

interface DriverProps {
  config?: TurnClockConfig;
  activeTurnClientId: string | null;
  latestTurnClientId: string | null;
  activeTurnStartMs: number | null;
  store: TurnClockStore;
}

/**
 * Isolated driver node so 1s clock ticks never re-render MessageStream or MessageViewport.
 * Only TurnElapsedValue leaf spans subscribe to the external store.
 */
function ActiveTurnClockDriver({
  config,
  activeTurnClientId,
  latestTurnClientId,
  activeTurnStartMs,
  store,
}: DriverProps) {
  const sessionId = config?.sessionId ?? null;
  const hostRunning = Boolean(config?.running);
  // Key strictly to an active rendered turn boundary so newly queued pending turns
  // never clear or overwrite the previous settled turn duration.
  const isTurnRunning = activeTurnClientId !== null;
  const enabled = config?.enabled !== false;
  const anchorStartMs = config?.fallbackStartedAt ?? activeTurnStartMs;
  const turnKey = config?.turnKey ?? anchorStartMs;

  const hostElapsed = useTurnElapsed({
    sessionId,
    deviceId: config?.deviceId ?? null,
    enabled: Boolean(config?.enabled && sessionId),
    turnKey,
    running: hostRunning,
    endedAt: hostRunning ? null : (config?.endedAt ?? null),
  });

  const [fallbackElapsedMs, setFallbackElapsedMs] = useState<number | null>(() =>
    isTurnRunning && enabled && anchorStartMs !== null ? Math.max(0, Date.now() - anchorStartMs) : null,
  );

  // Run a lightweight local ticker only while active, enabled, and host turnElapsedMs is unavailable.
  useEffect(() => {
    if (!isTurnRunning || !enabled || hostElapsed !== null || anchorStartMs === null) {
      setFallbackElapsedMs(null);
      return;
    }
    const updateTick = () => {
      setFallbackElapsedMs(Math.max(0, Date.now() - anchorStartMs));
    };
    updateTick();
    const timer = setInterval(updateTick, 1000);
    return () => clearInterval(timer);
  }, [anchorStartMs, enabled, hostElapsed, isTurnRunning]);

  const lastLiveRef = useRef<{ turnClientId: string | null; ms: number } | null>(null);

  useLayoutEffect(() => {
    if (store.getSnapshot().sessionId !== sessionId) {
      lastLiveRef.current = null;
      store.resetSession(sessionId);
    }

    if (isTurnRunning) {
      if (
        lastLiveRef.current !== null &&
        lastLiveRef.current.turnClientId !== activeTurnClientId
      ) {
        lastLiveRef.current = null;
      }
      const liveMs = hostElapsed ?? fallbackElapsedMs;
      if (liveMs !== null) {
        lastLiveRef.current = {
          turnClientId: activeTurnClientId,
          ms: liveMs,
        };
      }
      store.setLiveElapsed(liveMs);
      return;
    }

    const existingForLatest =
      latestTurnClientId !== null
        ? store.getSnapshot().settledByTurnClientId.get(latestTurnClientId) ?? null
        : null;
    const settledMs =
      hostElapsed ??
      (lastLiveRef.current !== null && lastLiveRef.current.turnClientId === latestTurnClientId
        ? lastLiveRef.current.ms
        : null) ??
      existingForLatest;
    store.setSettledLatest(latestTurnClientId, settledMs);
  }, [
    activeTurnClientId,
    fallbackElapsedMs,
    hostElapsed,
    isTurnRunning,
    latestTurnClientId,
    sessionId,
    store,
  ]);

  return null;
}

export interface ActiveTurnClockProviderProps {
  config?: TurnClockConfig;
  activeTurnClientId: string | null;
  latestTurnClientId: string | null;
  activeTurnStartMs: number | null;
  children: ReactNode;
}

export function ActiveTurnClockProvider({
  config,
  activeTurnClientId,
  latestTurnClientId,
  activeTurnStartMs,
  children,
}: ActiveTurnClockProviderProps) {
  const [store] = useState(createTurnClockStore);

  return (
    <TurnClockStoreContext.Provider value={store}>
      <ActiveTurnClockDriver
        config={config}
        activeTurnClientId={activeTurnClientId}
        latestTurnClientId={latestTurnClientId}
        activeTurnStartMs={activeTurnStartMs}
        store={store}
      />
      {children}
    </TurnClockStoreContext.Provider>
  );
}

const NOOP_SUBSCRIBE = () => () => {};
const getEmptySnapshot = () => INITIAL_SNAPSHOT;

export function useTurnDisplayDurationMs(descriptor: TurnHeaderDescriptor): number | null {
  const store = useContext(TurnClockStoreContext);
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : getEmptySnapshot,
    getEmptySnapshot,
  );

  if (descriptor.isRunning) {
    return (
      snapshot.liveElapsedMs ??
      descriptor.persistedTurnDurationMs ??
      descriptor.computedSpanDurationMs
    );
  }

  return (
    descriptor.persistedTurnDurationMs ??
    (descriptor.isLatestTurn ? snapshot.settledLatestElapsedMs : null) ??
    snapshot.settledByTurnClientId.get(descriptor.userClientId) ??
    descriptor.computedSpanDurationMs
  );
}
