export function sessionComposerDraftKey(sessionId: string, deviceId?: string | null): string {
  return deviceId ? `device-link-draft:${JSON.stringify([deviceId, sessionId])}` : sessionId;
}

export function parseRemoteSessionComposerDraftKey(key: string): { deviceId: string; sessionId: string } | null {
  const prefix = 'device-link-draft:';
  if (!key.startsWith(prefix)) return null;
  try {
    const value: unknown = JSON.parse(key.slice(prefix.length));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [deviceId, sessionId] = value;
    return typeof deviceId === 'string' && deviceId && typeof sessionId === 'string' && sessionId
      ? { deviceId, sessionId }
      : null;
  } catch {
    return null;
  }
}
