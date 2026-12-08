export function sessionComposerDraftKey(sessionId: string, deviceId?: string | null): string {
  return deviceId ? `device-link-draft:${JSON.stringify([deviceId, sessionId])}` : sessionId;
}
