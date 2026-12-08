import type { AttachedFile } from '@/lib/fileTypes';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { ChatQuote } from '@/lib/chatQuotes';
import type { PermissionMode } from '@/lib/userPreferences.types';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { BotGroupQuoteView } from '../../shared/botGroupChat';
import type { ChatReplyQuote } from '../../shared/chatReplyQuote';
import {
  appendQuoteToComposerDocument,
  prependLegacyQuotesToComposerDocument,
  COMPOSER_QUOTE_NODE_TYPE,
} from '@/lib/composerQuoteDocument';
import type { JSONContent } from '@tiptap/core';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import { createLogger } from '@/lib/logger';
import { cleanupStagedChatAttachmentFiles } from './chatAttachmentStageCleanup';
import { createComposerDraftPersistence, persistableAttachment } from './composerDraftPersistence';
import {
  insertComposerDocumentForRestore,
  normalizeComposerDocumentJSON,
  plainTextToComposerDocument,
} from './composerListDocument';

const log = createLogger('ComposerDraftStore');

export interface BuiltInSkillDraftIntent {
  name: string;
  commandName: string;
}

export interface ComposerDraft {
  text: JSONContent | null;
  attachments: AttachedFile[];
  permissionModeOverride?: PermissionMode;
  botGroupEdit?: {
    clientId: string;
    enqueueOperationId?: string;
    source: { groupId: string; clientId: string; revision: number };
    signature: string;
  };
  botGroupSendAttempt?: { clientId: string; signature: string; enqueueOperationId: string };
  pendingGhostId?: string;
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  focusAtEnd?: boolean;
  quotes?: ChatQuote[];
  botGroupQuote?: BotGroupQuoteView;
  botReplyQuote?: ChatReplyQuote & { activityRootId?: string; detachActivity?: boolean };
  botGroupMentions?: BotGroupTrackedMention[];
  browserComments?: BrowserCommentDraftItem[];
}

export interface RemoteOptimisticDraftFragment {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  clientId: string;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
}

export interface RemoteOptimisticDraftSnapshot {
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  text: JSONContent | null;
  attachments: readonly AttachedFile[];
  browserComments: readonly BrowserCommentDraftItem[];
}

export interface ComposerDraftDiscardToken {
  ownerScopedKey: string;
  generation: number;
}

const ATTACHED_FILE_SNAPSHOT_KEYS = [
  'id',
  'name',
  'path',
  'ext',
  'size',
  'category',
  'mimeType',
  'url',
  'originalName',
  'base64',
  'textContent',
  'truncated',
  'annotated',
  'baseAnnotated',
  'annotationSourceUrl',
  'cacheUrlShared',
  'stagedPathShared',
] as const;

export function areAttachedFileSnapshotsEqual(left: AttachedFile, right: AttachedFile): boolean {
  return (
    ATTACHED_FILE_SNAPSHOT_KEYS.every((key) => left[key] === right[key]) &&
    JSON.stringify(left.annotationStrokes ?? null) ===
      JSON.stringify(right.annotationStrokes ?? null)
  );
}

export function removeRemoteOptimisticDraftFragment(
  current: RemoteOptimisticDraftSnapshot,
  fragment: RemoteOptimisticDraftSnapshot,
): RemoteOptimisticDraftSnapshot {
  const currentDocument = current.text
    ? normalizeComposerDocumentJSON(current.text)
    : { type: 'doc' as const, content: [] };
  const fragmentDocument = fragment.text
    ? normalizeComposerDocumentJSON(fragment.text)
    : { type: 'doc' as const, content: [] };
  const currentBlocks = currentDocument.content ?? [];
  const fragmentBlocks = fragmentDocument.content ?? [];
  const prefixMatches =
    fragmentBlocks.length > 0 &&
    fragmentBlocks.length <= currentBlocks.length &&
    fragmentBlocks.every(
      (block, index) => JSON.stringify(currentBlocks[index]) === JSON.stringify(block),
    );
  const nextText = prefixMatches
    ? (() => {
        const remaining = currentBlocks.slice(fragmentBlocks.length);
        if (
          remaining.length > 1 &&
          remaining[0]?.type === 'paragraph' &&
          !tiptapDocHasContent(remaining[0])
        ) {
          remaining.shift();
        }
        return {
          type: 'doc' as const,
          content: remaining.length > 0 ? remaining : [{ type: 'paragraph' as const }],
        };
      })()
    : current.text;
  const fragmentAttachmentsById = new Map(fragment.attachments.map((file) => [file.id, file]));
  const fragmentCommentIds = new Set(fragment.browserComments.map((comment) => comment.id));
  return {
    text: nextText,
    attachments: current.attachments.filter((file) => {
      const fragmentFile = fragmentAttachmentsById.get(file.id);
      return !fragmentFile || !areAttachedFileSnapshotsEqual(file, fragmentFile);
    }),
    browserComments: current.browserComments.filter(
      (comment) => !fragmentCommentIds.has(comment.id),
    ),
  };
}

export interface RemoteOptimisticRecoveryCheckpoint {
  revision: number;
  textPrefix: readonly JSONContent[];
}

export interface RemoteOptimisticTransitionCheckpoint {
  storageKey: string;
  checkpoint: RemoteOptimisticRecoveryCheckpoint;
}

interface RemoteOptimisticRecoveryState {
  revision: number;
  seenClientIds: Set<string>;
  textPrefix: JSONContent[];
  attachmentPrefixIds: string[];
  commentPrefixIds: string[];
}

const drafts = new Map<string, ComposerDraft>();
const persistence = createComposerDraftPersistence(draftHasContent);
const unacceptedDrafts = new Map<string, Set<ComposerDraft>>();

function persistDraftAtKey(sessionId: string, key: string): void {
  const draft = drafts.get(key);
  const held = unacceptedDrafts.get(key);
  if (!held?.size) {
    persistence.save(key, sessionId, draft);
    return;
  }
  const snapshots = [...held];
  if (draft && draftHasContent(draft) && !held.has(draft)) snapshots.push(draft);
  const attachments = new Map<string, AttachedFile>();
  let text: JSONContent | null = null;
  for (const snapshot of snapshots) {
    for (const file of snapshot.attachments) attachments.set(file.id, file);
    if (!snapshot.text || !tiptapDocHasContent(snapshot.text)) continue;
    text = text
      ? insertComposerDocumentForRestore(text, snapshot.text).document
      : snapshot.text;
  }
  persistence.save(key, sessionId, {
    ...snapshots[0],
    text,
    attachments: [...attachments.values()],
  });
}
const draftDiscardGenerations = new Map<string, number>();
const remoteOptimisticRecoveries = new Map<string, RemoteOptimisticRecoveryState>();
const remoteOptimisticRecoveryBatchSnapshots = new WeakMap<
  object,
  Map<string, RemoteOptimisticDraftSnapshot>
>();
let remoteOptimisticAttachmentUrls: string[] = [];
let botGroupOutboxAttachmentUrls: string[] = [];
let botGroupThreadAttachmentUrls: string[] = [];
let activeDataOwnerId: string | null = null;

function ownerPrefix(): string {
  return activeDataOwnerId === null
    ? 'signed-out:'
    : `owner:${encodeURIComponent(activeDataOwnerId)}:`;
}

function draftKey(sessionId: string): string {
  return `${ownerPrefix()}${sessionId}`;
}

export function setComposerDraftOwner(ownerId: string | null): void {
  if (activeDataOwnerId !== ownerId) {
    setBotGroupThreadAttachmentUrls([]);
  }
  activeDataOwnerId = ownerId;
  if (ownerId !== null) {
    persistence.restore((key, draft) => {
      if (!drafts.has(key)) drafts.set(key, draft);
    }, key => {
      const prefix = ownerPrefix();
      if (key.startsWith(prefix)) flushDraft(key.slice(prefix.length));
    }, (key, incoming) => {
      const prefix = ownerPrefix();
      if (unacceptedDrafts.has(key)) {
        syncDraftUrlsToMain();
        return;
      }
      const current = drafts.get(key);
      if (!current && !incoming) return;
      const next = {
        ...current,
        text: incoming?.text ?? null,
        attachments: [
          ...(incoming?.attachments ?? []),
          ...(current?.attachments.filter(file => !persistableAttachment(file)) ?? []),
        ],
        builtInSkillIntent: incoming?.builtInSkillIntent,
        botGroupQuote: incoming?.botGroupQuote,
        botReplyQuote: incoming?.botReplyQuote,
        botGroupMentions: incoming?.botGroupMentions,
        botGroupEdit: incoming?.botGroupEdit,
        botGroupSendAttempt: incoming?.botGroupSendAttempt,
      };
      if (draftContentIdentity(current) === draftContentIdentity(next)) return;
      drafts.set(key, next);
      if (activeDataOwnerId !== null && key.startsWith(prefix)) {
        for (const listener of listeners.get(key) ?? []) {
          try { listener(); } catch { log.warn('Could not refresh the composer draft'); }
        }
        recomputeDraftPresence(key.slice(prefix.length), key);
      }
      syncDraftUrlsToMain();
    });
    syncDraftUrlsToMain();
  }
}

type DraftListener = () => void;
type DraftChangeListener = (change?: 'clear') => void;
const listeners = new Map<string, Set<DraftChangeListener>>();

const presenceListeners = new Map<string, Set<DraftListener>>();
const presenceCache = new Map<string, boolean>();
const allPresenceListeners = new Set<DraftListener>();

export function getComposerDraftSessionIds(): string[] {
  const prefix = ownerPrefix();
  return [...drafts.entries()].filter(([key, draft]) => key.startsWith(prefix) && draftHasContent(draft))
    .map(([key]) => key.slice(prefix.length));
}
export function subscribeAllDraftPresence(listener: DraftListener): () => void {
  allPresenceListeners.add(listener);
  return () => { allPresenceListeners.delete(listener); };
}

export function tiptapDocHasContent(node: JSONContent | null | undefined): boolean {
  if (!node) return false;
  if (
    node.type === 'mentionChip' ||
    node.type === 'pastedTextChip' ||
    node.type === COMPOSER_QUOTE_NODE_TYPE
  )
    return true;
  if (node.type === 'bulletList' || node.type === 'orderedList') return true;
  if (typeof node.text === 'string' && node.text.trim().length > 0) return true;
  if (Array.isArray(node.content)) {
    return node.content.some(tiptapDocHasContent);
  }
  return false;
}

export function draftHasContent(draft: ComposerDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.attachments.length > 0) return true;
  if (draft.quotes && draft.quotes.length > 0) return true;
  if (draft.botGroupQuote || draft.botReplyQuote) return true;
  if (draft.browserComments && draft.browserComments.length > 0) return true;
  return tiptapDocHasContent(draft.text);
}

const contentListeners = new Map<string, Set<DraftListener>>();
const draftFlushers = new Map<string, Set<DraftListener>>();

export function flushMountedDrafts(): void {
  for (const flushers of draftFlushers.values()) {
    for (const flush of flushers) {
      try { flush(); } catch { log.warn('Could not flush a composer draft'); }
    }
  }
}

export const flushComposerDraftPersistence = flushMountedDrafts;

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.electronAPI?.onFlushComposerDrafts?.(flushMountedDrafts);
  window.addEventListener('beforeunload', flushMountedDrafts);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushMountedDrafts();
  });
}

export function registerDraftFlush(sessionId: string, flush: DraftListener): () => void {
  const key = draftKey(sessionId);
  const flushers = draftFlushers.get(key) ?? new Set<DraftListener>();
  draftFlushers.set(key, flushers);
  flushers.add(flush);
  return () => {
    flushers.delete(flush);
    if (flushers.size === 0) draftFlushers.delete(key);
  };
}

export function flushDraft(sessionId: string): void {
  for (const flush of draftFlushers.get(draftKey(sessionId)) ?? []) flush();
}

export function holdComposerDraftForSend(
  sessionId: string,
  submittedDraft?: ComposerDraft,
): () => void {
  const key = draftKey(sessionId);
  const snapshot = submittedDraft ?? drafts.get(key);
  if (!snapshot || !draftHasContent(snapshot)) return () => {};
  const held = unacceptedDrafts.get(key) ?? new Set<ComposerDraft>();
  held.add(snapshot);
  unacceptedDrafts.set(key, held);
  persistDraftAtKey(sessionId, key);
  syncDraftUrlsToMain();
  return () => {
    if (unacceptedDrafts.get(key) !== held || !held.delete(snapshot)) return;
    if (held.size === 0) unacceptedDrafts.delete(key);
    persistDraftAtKey(sessionId, key);
    syncDraftUrlsToMain();
  };
}

export function subscribeDraftContent(sessionId: string, handler: DraftListener): () => void {
  const key = draftKey(sessionId);
  let set = contentListeners.get(key);
  if (!set) {
    set = new Set();
    contentListeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = contentListeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) contentListeners.delete(key);
  };
}

function recomputeDraftPresence(sessionId: string, key = draftKey(sessionId)): void {
  const contentSet = contentListeners.get(key);
  if (contentSet)
    for (const fn of contentSet) {
      try {
        fn();
      } catch (err) {
        log.warn('content listener threw:', err);
      }
    }
  const next = draftHasContent(drafts.get(key));
  const prev = presenceCache.get(key) ?? false;
  if (next === prev) return;
  if (next) presenceCache.set(key, true);
  else presenceCache.delete(key);
  for (const listener of allPresenceListeners) {
    try { listener(); } catch { log.warn('Draft protection observer failed'); }
  }
  const set = presenceListeners.get(key);
  if (set)
    for (const fn of set) {
      try {
        fn();
      } catch (err) {
        log.warn('presence listener threw:', err);
      }
    }
}

export function getDraft(sessionId: string): ComposerDraft | undefined {
  return drafts.get(draftKey(sessionId));
}

export function setDraftPermissionOverride(sessionId: string, mode: PermissionMode): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  if (draft?.permissionModeOverride === mode) return;
  drafts.set(key, { ...(draft ?? { text: null, attachments: [] }), permissionModeOverride: mode });
  recomputeDraftPresence(sessionId, key);
}

export function captureDraftDiscardToken(sessionId: string): ComposerDraftDiscardToken {
  const ownerScopedKey = draftKey(sessionId);
  const generation = draftDiscardGenerations.get(ownerScopedKey) ?? 0;
  draftDiscardGenerations.set(ownerScopedKey, generation);
  return {
    ownerScopedKey,
    generation,
  };
}

export function isDraftDiscardTokenCurrent(token: ComposerDraftDiscardToken): boolean {
  return (draftDiscardGenerations.get(token.ownerScopedKey) ?? 0) === token.generation;
}

export function getDraftPresence(sessionId: string): boolean {
  return draftHasContent(drafts.get(draftKey(sessionId)));
}

export function subscribeDraftPresence(sessionId: string, handler: DraftListener): () => void {
  const key = draftKey(sessionId);
  let set = presenceListeners.get(key);
  if (!set) {
    set = new Set();
    presenceListeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = presenceListeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) presenceListeners.delete(key);
  };
}

export function saveDraft(
  sessionId: string,
  draft: ComposerDraft,
  opts?: { silent?: boolean; preserveRemoteOptimisticRecovery?: boolean },
): void {
  saveDraftAtKey(sessionId, draftKey(sessionId), draft, opts);
}

export function captureDraftRecoveryScope(sessionId: string) {
  const token = captureDraftDiscardToken(sessionId);
  return {
    get: () => drafts.get(token.ownerScopedKey),
    clearIfCurrent: (expected: ComposerDraft | undefined): boolean => {
      const key = token.ownerScopedKey;
      if (!isDraftDiscardTokenCurrent(token)) return false;
      for (const flush of draftFlushers.get(key) ?? []) flush();
      const current = drafts.get(key);
      if (current !== expected && draftContentIdentity(current) !== draftContentIdentity(expected)) return false;
      clearDraftAtKey(sessionId, key, true);
      return true;
    },
    save: (draft: ComposerDraft, options?: { silent?: boolean }) => {
      if (!isDraftDiscardTokenCurrent(token)) return;
      saveDraftAtKey(sessionId, token.ownerScopedKey, draft, {
        silent: options?.silent || token.ownerScopedKey !== draftKey(sessionId),
      });
    },
  };
}

function draftContentIdentity(draft: ComposerDraft | undefined): string | undefined {
  if (!draft) return undefined;
  return JSON.stringify([
    draft.text, draft.attachments, draft.quotes ?? [], draft.browserComments ?? [],
    draft.botGroupQuote, draft.botReplyQuote, draft.botGroupMentions ?? [], draft.botGroupEdit,
    draft.botGroupSendAttempt, draft.builtInSkillIntent,
  ]);
}

function saveDraftAtKey(
  sessionId: string, key: string, draft: ComposerDraft,
  opts?: { silent?: boolean; preserveRemoteOptimisticRecovery?: boolean },
): void {
  if (!opts?.silent && !opts?.preserveRemoteOptimisticRecovery) {
    remoteOptimisticRecoveries.delete(key);
  }
  const previous = drafts.get(key);
  const withQuotes =
    draft.quotes && draft.quotes.length > 0
      ? {
          ...draft,
          text: prependLegacyQuotesToComposerDocument(draft.text, draft.quotes),
          quotes: [],
        }
      : draft;
  const intent = withQuotes.builtInSkillIntent
    ?? (opts?.silent ? previous?.builtInSkillIntent : undefined);
  const firstBlock = withQuotes.text?.content?.[0];
  const leadingText = firstBlock?.type === 'paragraph'
    ? (firstBlock.content ?? []).map((node) => node.type === 'text' ? node.text ?? '' : '\uFFFC').join('')
    : '';
  const { builtInSkillIntent: _previousIntent, ...withoutIntent } = withQuotes;
  const permissionModeOverride = withoutIntent.permissionModeOverride ?? drafts.get(key)?.permissionModeOverride;
  const nextDraft = permissionModeOverride === undefined ? withoutIntent : { ...withoutIntent, permissionModeOverride };
  const next = intent && leadingSlashInvocation(leadingText)?.name === intent.commandName
    ? { ...nextDraft, builtInSkillIntent: intent }
    : nextDraft;
  drafts.set(key, next);
  persistDraftAtKey(sessionId, key);
  if (!opts?.silent) {
    const set = listeners.get(key);
    if (set)
      for (const fn of set) {
        try {
          fn();
        } catch (err) {
          log.warn('listener threw:', err);
        }
      }
  }
  recomputeDraftPresence(sessionId, key);
  if (previous?.attachments !== next.attachments || previous?.browserComments !== next.browserComments) {
    syncDraftUrlsToMain();
  }
}

export function clearDraft(sessionId: string): void {
  clearDraftAtKey(sessionId, draftKey(sessionId), false);
}

export function discardDraft(sessionId: string): void {
  const key = draftKey(sessionId);
  const draft = drafts.get(key);
  const held = unacceptedDrafts.get(key);
  unacceptedDrafts.delete(key);
  const attachments = [...(draft?.attachments ?? [])];
  for (const snapshot of held ?? []) {
    if (snapshot !== draft) attachments.push(...snapshot.attachments);
  }
  cleanupStagedChatAttachmentFiles(attachments);
  draftDiscardGenerations.set(key, (draftDiscardGenerations.get(key) ?? 0) + 1);
  clearDraftAndNotify(sessionId);
}

export function discardDraftTree(sessionId: string): void {
  const root = draftKey(sessionId);
  const keys = new Set([root, ...drafts.keys(), ...draftDiscardGenerations.keys(), ...listeners.keys()]);
  for (const key of keys) {
    if (key === root || key.startsWith(`${root}:`)) discardDraft(key.slice(ownerPrefix().length));
  }
}

export function clearDraftAndNotify(sessionId: string): void {
  clearDraftAtKey(sessionId, draftKey(sessionId), true);
}

function clearDraftAtKey(sessionId: string, key: string, notify: boolean): void {
  const set = notify && key === draftKey(sessionId) ? listeners.get(key) : undefined;
  if (set && set.size > 0) {
    drafts.set(key, { text: null, attachments: [] });
    for (const fn of set) {
      try {
        fn('clear');
      } catch (err) {
        log.warn('clearDraftAndNotify listener threw:', err);
      }
    }
  }
  drafts.delete(key);
  persistDraftAtKey(sessionId, key);
  remoteOptimisticRecoveries.delete(key);
  recomputeDraftPresence(sessionId, key);
  syncDraftUrlsToMain();
}

function normalizedDraftBlocks(document: JSONContent | null | undefined): JSONContent[] {
  if (!tiptapDocHasContent(document)) return [];
  const normalized = normalizeComposerDocumentJSON(document!);
  return normalized.type === 'doc' && Array.isArray(normalized.content) ? normalized.content : [];
}

function startsWithJsonBlocks(current: readonly JSONContent[], prefix: readonly JSONContent[]) {
  if (prefix.length > current.length) return false;
  return prefix.every((block, index) => JSON.stringify(current[index]) === JSON.stringify(block));
}

function startsWithIds(current: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > current.length) return false;
  return prefix.every((id, index) => current[index] === id);
}

export function captureRemoteOptimisticRecoveryCheckpoint(
  sessionId: string,
): RemoteOptimisticRecoveryCheckpoint {
  const recovery = remoteOptimisticRecoveries.get(draftKey(sessionId));
  return {
    revision: recovery?.revision ?? 0,
    textPrefix: [...(recovery?.textPrefix ?? [])],
  };
}

export function getOrCreateRemoteOptimisticTransitionCheckpoint(
  current: RemoteOptimisticTransitionCheckpoint | null,
  storageKey: string,
): RemoteOptimisticTransitionCheckpoint {
  if (current?.storageKey === storageKey) return current;
  return {
    storageKey,
    checkpoint: captureRemoteOptimisticRecoveryCheckpoint(storageKey),
  };
}

export function saveComposerTextAfterAsyncTransition(
  sessionId: string,
  liveText: JSONContent | null,
  checkpoint: RemoteOptimisticRecoveryCheckpoint,
): void {
  const key = draftKey(sessionId);
  const recovery = remoteOptimisticRecoveries.get(key);
  let text = liveText;
  if (recovery && recovery.revision !== checkpoint.revision) {
    const liveBlocks = normalizedDraftBlocks(liveText);
    if (startsWithJsonBlocks(liveBlocks, recovery.textPrefix)) {
      text = {
        type: 'doc',
        content:
          liveBlocks.length > recovery.textPrefix.length
            ? liveBlocks
            : [...liveBlocks, { type: 'paragraph' }],
      };
    } else {
      const liveTail = startsWithJsonBlocks(liveBlocks, checkpoint.textPrefix)
        ? liveBlocks.slice(checkpoint.textPrefix.length)
        : liveBlocks;
      text = {
        type: 'doc',
        content: [
          ...recovery.textPrefix,
          ...(liveTail.length > 0 ? liveTail : [{ type: 'paragraph' }]),
        ],
      };
    }
  }

  const existing = drafts.get(key);
  saveDraft(
    sessionId,
    {
      text,
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: existing?.browserComments ?? [],
      ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
      ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
    },
    { silent: true, preserveRemoteOptimisticRecovery: true },
  );
}

export function restoreRemoteOptimisticDraft(
  sessionId: string,
  fragment: RemoteOptimisticDraftFragment,
  currentOverride?: RemoteOptimisticDraftSnapshot,
  opts?: { recoveryBatch?: object },
): ComposerDraft {
  const key = draftKey(sessionId);
  const existing = drafts.get(key);
  let batchSnapshots: Map<string, RemoteOptimisticDraftSnapshot> | undefined;
  if (opts?.recoveryBatch) {
    batchSnapshots = remoteOptimisticRecoveryBatchSnapshots.get(opts.recoveryBatch);
    if (!batchSnapshots) {
      batchSnapshots = new Map<string, RemoteOptimisticDraftSnapshot>();
      remoteOptimisticRecoveryBatchSnapshots.set(opts.recoveryBatch, batchSnapshots);
    }
  }
  const effectiveOverride = batchSnapshots?.get(key) ?? currentOverride;
  const currentText = effectiveOverride
    ? effectiveOverride.text
    : prependLegacyQuotesToComposerDocument(existing?.text ?? null, existing?.quotes ?? []);
  const currentAttachments = [...(effectiveOverride?.attachments ?? existing?.attachments ?? [])];
  const currentComments = [
    ...(effectiveOverride?.browserComments ?? existing?.browserComments ?? []),
  ];
  const baseDraft: ComposerDraft = {
    builtInSkillIntent: effectiveOverride?.builtInSkillIntent ?? existing?.builtInSkillIntent,
    text: currentText,
    attachments: currentAttachments,
    quotes: [],
    browserComments: currentComments,
    ...(existing?.pendingGhostId ? { pendingGhostId: existing.pendingGhostId } : {}),
    ...(existing?.focusAtEnd ? { focusAtEnd: true } : {}),
  };
  const rememberBatchSnapshot = (draft: ComposerDraft): void => {
    batchSnapshots?.set(key, {
      builtInSkillIntent: draft.builtInSkillIntent,
      text: draft.text,
      attachments: draft.attachments,
      browserComments: draft.browserComments ?? [],
    });
  };

  let recovery = remoteOptimisticRecoveries.get(key);
  if (!recovery) {
    recovery = {
      revision: 0,
      seenClientIds: new Set<string>(),
      textPrefix: [],
      attachmentPrefixIds: [],
      commentPrefixIds: [],
    };
    remoteOptimisticRecoveries.set(key, recovery);
  }
  if (recovery.seenClientIds.has(fragment.clientId)) {
    rememberBatchSnapshot(baseDraft);
    return baseDraft;
  }

  const currentBlocks = normalizedDraftBlocks(currentText);
  const attachmentIds = currentAttachments.map((file) => file.id);
  const commentIds = currentComments.map((comment) => comment.id);
  if (!startsWithJsonBlocks(currentBlocks, recovery.textPrefix)) recovery.textPrefix = [];
  if (!startsWithIds(attachmentIds, recovery.attachmentPrefixIds)) {
    recovery.attachmentPrefixIds = [];
  }
  if (!startsWithIds(commentIds, recovery.commentPrefixIds)) recovery.commentPrefixIds = [];

  let restoredText = currentText;
  let restoredIntent = baseDraft.builtInSkillIntent;
  if (tiptapDocHasContent(fragment.text)) {
    if (recovery.textPrefix.length === 0) restoredIntent = fragment.builtInSkillIntent;
    const insertion = insertComposerDocumentForRestore(
      fragment.text!,
      currentText ?? { type: 'doc', content: [] },
      recovery.textPrefix.length,
    );
    restoredText = insertion.document;
    recovery.textPrefix.push(...insertion.insertedBlocks);
  }

  const restoredAttachments = [...currentAttachments];
  const attachmentIdSet = new Set(restoredAttachments.map((file) => file.id));
  const insertedAttachments = fragment.attachments.filter((file) => {
    if (attachmentIdSet.has(file.id)) return false;
    attachmentIdSet.add(file.id);
    return true;
  });
  restoredAttachments.splice(recovery.attachmentPrefixIds.length, 0, ...insertedAttachments);
  recovery.attachmentPrefixIds.push(...insertedAttachments.map((file) => file.id));

  const restoredComments = [...currentComments];
  const commentIdSet = new Set(restoredComments.map((comment) => comment.id));
  const insertedComments = fragment.browserComments.filter((comment) => {
    if (commentIdSet.has(comment.id)) return false;
    commentIdSet.add(comment.id);
    return true;
  });
  restoredComments.splice(recovery.commentPrefixIds.length, 0, ...insertedComments);
  recovery.commentPrefixIds.push(...insertedComments.map((comment) => comment.id));
  recovery.seenClientIds.add(fragment.clientId);
  recovery.revision += 1;

  const restored: ComposerDraft = {
    ...baseDraft,
    builtInSkillIntent: restoredIntent,
    text: restoredText,
    attachments: restoredAttachments,
    browserComments: restoredComments,
  };
  saveDraft(sessionId, restored, {
    silent: effectiveOverride !== undefined,
    preserveRemoteOptimisticRecovery: true,
  });
  const saved = drafts.get(key) ?? restored;
  rememberBatchSnapshot(saved);
  return saved;
}

export function getAllDraftAttachmentUrls(): string[] {
  const urls = new Set<string>([...remoteOptimisticAttachmentUrls, ...botGroupOutboxAttachmentUrls, ...botGroupThreadAttachmentUrls]);
  const held = [...unacceptedDrafts.values()].flatMap(snapshots => [...snapshots]);
  for (const draft of [...drafts.values(), ...held, ...persistence.storedDrafts()]) {
    for (const att of draft.attachments) {
      if (att.url) urls.add(att.url);
      if (att.annotationSourceUrl) urls.add(att.annotationSourceUrl);
    }
    for (const comment of draft.browserComments ?? []) {
      if (comment.screenshot.url) urls.add(comment.screenshot.url);
      if (comment.screenshot.annotationSourceUrl) {
        urls.add(comment.screenshot.annotationSourceUrl);
      }
    }
  }
  return [...urls];
}

export function setRemoteOptimisticAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (
    next.length === remoteOptimisticAttachmentUrls.length &&
    next.every((url, index) => url === remoteOptimisticAttachmentUrls[index])
  ) {
    return;
  }
  remoteOptimisticAttachmentUrls = next;
  syncDraftUrlsToMain();
}

export function setBotGroupOutboxAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (
    next.length === botGroupOutboxAttachmentUrls.length &&
    next.every((url, index) => url === botGroupOutboxAttachmentUrls[index])
  ) {
    return;
  }
  botGroupOutboxAttachmentUrls = next;
  syncDraftUrlsToMain();
}

export function setBotGroupThreadAttachmentUrls(urls: readonly string[]): void {
  const next = [...new Set(urls)].sort();
  if (next.length === botGroupThreadAttachmentUrls.length && next.every((url, index) => url === botGroupThreadAttachmentUrls[index])) return;
  botGroupThreadAttachmentUrls = next;
  syncDraftUrlsToMain();
}

let lastReportedDraftUrlsKey = '';
function syncDraftUrlsToMain(): void {
  try {
    const urls = getAllDraftAttachmentUrls();
    const key = urls.join('\n');
    if (key === lastReportedDraftUrlsKey) return;
    lastReportedDraftUrlsKey = key;
    window.electronAPI?.cindyMediaStorage?.reportDraftUrls?.(urls);
  } catch (err) {
    log.warn('draft url report failed:', err);
  }
}

export function appendQuoteToDraft(sessionId: string, quote: ChatQuote): void {
  const existing = getDraft(sessionId);
  const currentDocument = prependLegacyQuotesToComposerDocument(
    existing?.text,
    existing?.quotes ?? [],
  );
  saveDraft(
    sessionId,
    {
      ...existing,
      text: appendQuoteToComposerDocument(currentDocument, quote),
      attachments: existing?.attachments ?? [],
      quotes: [],
      browserComments: existing?.browserComments ?? [],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

export function appendBrowserCommentToDraft(
  sessionId: string,
  item: BrowserCommentDraftItem,
): void {
  const existing = getDraft(sessionId);
  saveDraft(
    sessionId,
    {
      text: existing?.text ?? null,
      attachments: existing?.attachments ?? [],
      quotes: existing?.quotes ?? [],
      browserComments: [...(existing?.browserComments ?? []), item],
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

export function plainTextToTiptapDoc(text: string): JSONContent {
  return plainTextToComposerDocument(text);
}

function applyQuickStartPillMark(node: JSONContent): JSONContent {
  if (node.type === 'text') {
    return {
      ...node,
      marks: [...(node.marks ?? []), { type: 'quickStartPill' }],
    };
  }
  if (Array.isArray(node.content)) {
    return { ...node, content: node.content.map(applyQuickStartPillMark) };
  }
  return node;
}

export function quickStartTextToTiptapDoc(text: string): JSONContent {
  const normalized = plainTextToComposerDocument(text);
  return applyQuickStartPillMark(normalized);
}

export function subscribeDraft(sessionId: string, handler: DraftChangeListener): () => void {
  const key = draftKey(sessionId);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(handler);
  return () => {
    const s = listeners.get(key);
    if (!s) return;
    s.delete(handler);
    if (s.size === 0) listeners.delete(key);
  };
}
