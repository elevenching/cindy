import type { ComposerDraft } from './composerDraftStore';
import type { AttachedFile } from './fileTypes';
import { createLogger } from './logger';

const PREFIX = 'cindy:composerDraft:v1:';
const log = createLogger('ComposerDraftStore');
const CLEARED_MARKER = JSON.stringify({ v: 1, cleared: true });

function isCacheUrl(url: string | undefined): boolean {
  return url !== undefined && /^(?:cindy-media|xdt-image):\/\//.test(url);
}

export function persistableAttachment(file: AttachedFile): AttachedFile | null {
  if (file.mcpAppResourceKey) return null;
  if (file.category === 'image' ? !isCacheUrl(file.url)
    : !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(file.path) || (file.url && !isCacheUrl(file.url))) {
    return null;
  }
  const { base64, textContent, truncated, thumbnailUrl, annotationSourceUrl, ...reference } = file;
  return {
    ...reference,
    ...(isCacheUrl(annotationSourceUrl) ? { annotationSourceUrl } : {}),
  };
}

function durableDraft(draft: ComposerDraft): ComposerDraft {
  // One-shot UI flags, browser page evidence, and in-memory attachment bytes
  // do not belong in the editor's restart snapshot.
  return {
    text: draft.text,
    attachments: draft.attachments.flatMap(file => {
      const reference = persistableAttachment(file);
      return reference ? [reference] : [];
    }),
    ...(draft.builtInSkillIntent ? { builtInSkillIntent: draft.builtInSkillIntent } : {}),
    ...(draft.botGroupQuote ? { botGroupQuote: draft.botGroupQuote } : {}),
    ...(draft.botReplyQuote ? { botReplyQuote: draft.botReplyQuote } : {}),
    ...(draft.botGroupMentions?.length ? { botGroupMentions: draft.botGroupMentions } : {}),
    ...(draft.botGroupEdit ? { botGroupEdit: draft.botGroupEdit } : {}),
    ...(draft.botGroupSendAttempt ? { botGroupSendAttempt: draft.botGroupSendAttempt } : {}),
  };
}

function mayPersist(ownerKey: string, sessionId: string): boolean {
  // These temporary editors are owned by existing queue or creation recovery.
  return ownerKey.startsWith('owner:') &&
    !/^(?:queue-edit:|side-chat-pending:|remote-create-draft-)/.test(sessionId);
}

export function createComposerDraftPersistence(hasContent: (draft: ComposerDraft) => boolean) {
  // Only compare snapshots written or read by this renderer. Each draft has
  // its own key so saving one conversation cannot overwrite another window's.
  const persisted = new Map<string, string>();
  const storedDrafts = new Map<string, ComposerDraft>();
  let restoredStorage: Storage | undefined;

  function read(key: string, raw: string | null): ComposerDraft | undefined {
    if (!raw) {
      storedDrafts.delete(key);
      return undefined;
    }
    try {
      const value: ComposerDraft = JSON.parse(raw);
      if (!Array.isArray(value?.attachments) || (value.text !== null && value.text?.type !== 'doc')) return;
      const draft = durableDraft(value);
      if (!hasContent(draft)) return;
      storedDrafts.set(key, draft);
      return draft;
    } catch {
      // One malformed record cannot prevent other conversations loading.
    }
  }

  return {
    storedDrafts: () => storedDrafts.values(),
    restore(
      apply: (ownerKey: string, draft: ComposerDraft) => void,
      beforeExternalChange: (ownerKey: string) => void,
      onExternalChange: (ownerKey: string, draft: ComposerDraft | undefined) => void,
    ): void {
      try {
        const storage = globalThis.localStorage;
        if (!storage || restoredStorage === storage) return;
        if (restoredStorage) {
          persisted.clear();
          storedDrafts.clear();
        }
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (!key?.startsWith(PREFIX)) continue;
          const ownerKey = key.slice(PREFIX.length);
          const sessionId = ownerKey.match(/^owner:[^:]+:(.+)$/s)?.[1];
          if (!sessionId || !mayPersist(ownerKey, sessionId)) continue;
          const raw = storage.getItem(key);
          const draft = read(key, raw);
          if (raw && draft) {
            persisted.set(key, raw);
            apply(ownerKey, draft);
          }
        }
        restoredStorage = storage;
        globalThis.addEventListener?.('storage', event => {
          const key = event.key;
          if (storage !== globalThis.localStorage || (event.storageArea && event.storageArea !== storage)
            || !key?.startsWith(PREFIX) || storage.getItem(key) !== event.newValue) return;
          const ownerKey = key.slice(PREFIX.length);
          beforeExternalChange(ownerKey);
          // An editor flush may have written a real edit since the event arrived.
          if (storage.getItem(key) !== event.newValue) return;
          if (event.newValue === null) {
            storedDrafts.delete(key);
            if (event.oldValue !== CLEARED_MARKER) return;
            persisted.delete(key);
            onExternalChange(ownerKey, undefined);
            return;
          }
          const draft = read(key, event.newValue);
          if (!draft || persisted.get(key) === event.newValue) return;
          persisted.set(key, event.newValue);
          onExternalChange(ownerKey, draft);
        });
      } catch {
        log.warn('Could not read saved composer drafts');
      }
    },
    save(ownerKey: string, sessionId: string, draft: ComposerDraft | undefined): void {
      if (!mayPersist(ownerKey, sessionId)) return;
      try {
        const storage = globalThis.localStorage;
        if (!storage) return;
        const key = PREFIX + ownerKey;
        const snapshot = draft && durableDraft(draft);
        const next = snapshot && hasContent(snapshot) ? JSON.stringify(snapshot) : undefined;
        if (next === persisted.get(key)) return;
        if (next === undefined) {
          const observed = persisted.get(key);
          persisted.delete(key);
          // A different window may already have saved a newer version.
          const actual = storage.getItem(key);
          if (actual === observed || actual === null) {
            try {
              storage.setItem(key, CLEARED_MARKER);
            } finally {
              storage.removeItem(key);
            }
            storedDrafts.delete(key);
          }
        } else {
          storage.setItem(key, next);
          persisted.set(key, next);
          storedDrafts.set(key, snapshot!);
        }
      } catch {
        log.warn('Could not save composer draft');
      }
    },
  };
}
