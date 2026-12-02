export interface DispatchedTaskTabState {
  sessionId: string;
  deviceId: string | null;
}

export function dispatchedTaskTabId({ sessionId, deviceId }: DispatchedTaskTabState): string {
  return 'dispatched_' + encodeURIComponent(JSON.stringify([deviceId, sessionId]));
}

export function parseDispatchedTaskTabState(raw: unknown): DispatchedTaskTabState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { sessionId, deviceId } = raw as Record<string, unknown>;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 ||
    (deviceId !== null && (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256))) return null;
  return { sessionId, deviceId };
}
