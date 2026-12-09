import { afterEach, expect, it, vi } from 'vitest';
import type { AttachedFile } from '@/lib/fileTypes';

function installStorage() {
  const values = new Map<string, string>();
  const localStorage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('window', { addEventListener: () => {}, localStorage });
  return values;
}

afterEach(() => vi.unstubAllGlobals());

it('restores distinct owner and entry drafts and their durable media references', async () => {
  const storage = installStorage();
  const before = await import('@/lib/composerDraftStore');
  const cached: AttachedFile = {
    id: 'cached', name: 'test.png', path: 'clipboard://paste', ext: '.png',
    size: 10, category: 'image', mimeType: 'image/png',
    url: 'cindy-media://blobs/test.png',
  };
  const entries = ['bot-session', 'ordinary-session', 'bot-group:group-id', '__new_maker_draft__'];
  before.setComposerDraftOwner('test-owner');
  for (const entry of entries) {
    before.saveDraft(entry, {
      text: before.plainTextToTiptapDoc(entry),
      attachments: entry === 'bot-session'
        ? [cached, { ...cached, id: 'temporary', url: undefined, base64: 'synthetic-inline-data' }]
        : [],
    });
  }
  before.setComposerDraftOwner('other-owner');
  before.saveDraft('ordinary-session', { text: before.plainTextToTiptapDoc('other owner'), attachments: [] });
  expect([...storage.values()].join('')).not.toContain('synthetic-inline-data');

  // reset-modules: preserve browser storage and simulate a fresh renderer process.
  vi.resetModules();
  const after = await import('@/lib/composerDraftStore');
  after.setComposerDraftOwner('test-owner');
  expect(entries.map(entry => after.getDraft(entry)?.text)).toEqual(entries.map(after.plainTextToTiptapDoc));
  expect(after.getDraft('bot-session')?.attachments).toEqual([cached]);
  expect(after.getAllDraftAttachmentUrls()).toContain(cached.url);
  after.setComposerDraftOwner('other-owner');
  expect(after.getDraft('ordinary-session')?.text).toEqual(after.plainTextToTiptapDoc('other owner'));
  expect(after.getDraft('bot-session')).toBeUndefined();
});

it('keeps an unaccepted optimistic send on disk and removes it only after acceptance', async () => {
  const storage = installStorage();
  const store = await import('@/lib/composerDraftStore');
  store.setComposerDraftOwner('send-owner');
  const initial = { text: store.plainTextToTiptapDoc('submitted'), attachments: [] };
  store.saveDraft('send-test', initial);
  const release = store.holdComposerDraftForSend('send-test');
  store.clearDraft('send-test');
  expect(store.getDraft('send-test')).toBeUndefined();
  expect([...storage.values()].join('')).toContain('submitted');
  release();
  expect(storage.size).toBe(0);
  store.saveDraft('send-test', initial);
  const releaseAgain = store.holdComposerDraftForSend('send-test');
  store.clearDraft('send-test');
  store.saveDraft('send-test', { text: store.plainTextToTiptapDoc('newer'), attachments: [] });
  releaseAgain();
  expect([...storage.values()].join('')).toContain('newer');
});

it('retires one remote send without losing the other in-flight version or a new edit', async () => {
  const storage = installStorage();
  const store = await import('@/lib/composerDraftStore');
  store.setComposerDraftOwner('multiple-sends-owner');
  const slot = 'device-link-draft:shared';
  const send = (text: string) => {
    store.saveDraft(slot, { text: store.plainTextToTiptapDoc(text), attachments: [] });
    const accept = store.holdComposerDraftForSend(slot);
    store.clearDraft(slot);
    return accept;
  };

  const acceptFirst = send('first waiting');
  const acceptSecond = send('second waiting');
  store.saveDraft(slot, { text: store.plainTextToTiptapDoc('current edit'), attachments: [] });
  let disk = [...storage.values()].join('');
  expect(disk).toMatch(/first waiting.*second waiting.*current edit/);
  acceptSecond();
  disk = [...storage.values()].join('');
  expect(disk).toMatch(/first waiting.*current edit/);
  expect(disk).not.toContain('second waiting');
  acceptFirst();
  expect([...storage.values()].join('')).not.toContain('first waiting');
  expect([...storage.values()].join('')).toContain('current edit');
});

it('flushes a new edit before comparing the accepted version and clears a blank draft on disk', async () => {
  const storage = installStorage();
  const store = await import('@/lib/composerDraftStore');
  store.setComposerDraftOwner('clear-owner');
  store.saveDraft('clear-test', { text: store.plainTextToTiptapDoc('submitted'), attachments: [] });
  const scope = store.captureDraftRecoveryScope('clear-test');
  const submitted = scope.get();
  const unregister = store.registerDraftFlush('clear-test', () => {
    store.saveDraft('clear-test', { text: store.plainTextToTiptapDoc('typed meanwhile'), attachments: [] });
  });
  expect(scope.clearIfCurrent(submitted)).toBe(false);
  unregister();
  expect([...storage.values()].join('')).toContain('typed meanwhile');
  store.saveDraft('clear-test', { text: store.plainTextToTiptapDoc(' '), attachments: [] });
  expect(storage.size).toBe(0);
});

it('keeps an existing Dev draft local until it is cleared, then synchronizes a new draft in that slot', async () => {
  const storage = installStorage();
  const sessionId = 'existing-task';
  const key = 'cindy:composerDraft:v1:owner:legacy-drafts-test:' + sessionId;
  const mutate = vi.fn(async () => ({ applied: true, revision: 1, draft: null }));
  const list = vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }));
  Object.assign(window, { electronAPI: { composerDraft: { mutate, list } } });
  const store = await import('@/lib/composerDraftStore');
  const legacy = { text: store.plainTextToTiptapDoc('local draft'), attachments: [] };
  storage.set(key, JSON.stringify(legacy));
  store.setComposerDraftOwner('legacy-drafts-test');
  expect(store.getDraft(sessionId)).toMatchObject(legacy);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  store.saveDraft(sessionId, { ...legacy, text: store.plainTextToTiptapDoc('local edits') });
  store.flushComposerDraftPersistence();
  expect(storage.get(key)).toContain('local edits');
  expect(mutate).not.toHaveBeenCalled();

  store.clearDraft(sessionId);
  expect(storage.has(key)).toBe(false);
  expect(mutate).not.toHaveBeenCalled();
  store.saveDraft(sessionId, { ...legacy, text: store.plainTextToTiptapDoc('new synced draft') });
  store.flushComposerDraftPersistence();
  await vi.waitFor(() => expect(mutate).toHaveBeenCalledWith(expect.objectContaining({
    op: 'setText', sessionKey: sessionId, text: 'new synced draft',
  })));
  expect(storage.has(key)).toBe(false);
});
