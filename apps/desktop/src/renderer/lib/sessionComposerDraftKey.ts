/** Local and SSH-backed tasks have local session records. Device Link mirrors
 * can reuse an ID on multiple machines, including shares from other accounts.
 * Keep their complete peer handle, which carries the share identity when present.
 */
export function sessionComposerDraftKey(sessionId: string, deviceId?: string | null): string {
  return deviceId ? `device-link-draft:${JSON.stringify([deviceId, sessionId])}` : sessionId;
}
