import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useJsonSnapshotState } from '@/utils/useStableValue';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Crypto from 'expo-crypto';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { chatAccessLost, type ChatMessage, type ChatSendInput } from './chatServerClient';
import { useChatClient } from './useChatServer';
import { subscribeChatServer } from './chatServerSubscription';
import { enqueueChatMessage, settleChatOutbox, suspendChatOutbox } from './chatOutbox';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { peekCloudConversation, readCloudConversation, cacheCloudConversation, forgetCloudConversation, retainCloudConversationCache, subscribeCloudConversationInvalidation } from './cloudConversationCache';

const sha256Hex = (text: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, { encoding: Crypto.CryptoEncoding.HEX });

type RoomState = {
  identity: string; roomId: string | null; messages: ChatMessage[]; before: string | null;
  status: 'loading' | 'ready' | 'error'; loadingOlder: boolean;
  historyRevision?: string;
  clearedAtMs?: number | null;
};

function isMessageAtOrBeforeClear(message: ChatMessage, clearedAtMs: number | null | undefined): boolean {
  if (typeof clearedAtMs !== 'number' || !Number.isSafeInteger(clearedAtMs) || clearedAtMs <= 0) return false;
  const createdAt = Date.parse(message.createdAt);
  return Number.isFinite(createdAt) && createdAt <= clearedAtMs;
}

export function useCloudCompanionRoom(actorId: string, name: string, enabled: boolean) {
  const api = useChatClient();
  const identity = `${api.owner}:${actorId}`;
  const active = useRef(identity); active.current = identity;
  const initial = (): RoomState => ({ identity, roomId: null, messages: [], before: null, status: 'loading', loadingOlder: false });
  const [state, setState] = useJsonSnapshotState<RoomState>(() => { const saved = enabled ? peekCloudConversation(actorId) : null;
    return saved ? { ...initial(), ...saved, status: 'ready' } : initial(); });
  const latest = useRef(state); latest.current = state;
  const generation = useRef(0);
  const [sendCapability, setSendCapability] = useState<{ identity: string; enabled: boolean }>();
  const [focused, setFocused] = useState(false);
  const ledger = useSyncExternalStore(mobileDurableOutbox.subscribe, mobileDurableOutbox.getSnapshot);
  const canSend = sendCapability?.identity === identity ? sendCapability.enabled : undefined;
  const maySettle = useRef(canSend); maySettle.current = canSend;
  const olderPending = useRef(false);
  const valid = () => api.current() && active.current === identity;
  const activeRoomId = state.identity === identity ? state.roomId : null;
  useEffect(() => {
    if (!enabled || !actorId) return;
    return retainCloudConversationCache(actorId, activeRoomId);
  }, [actorId, activeRoomId, enabled]);
  useEffect(() => subscribeCloudConversationInvalidation(id => {
    if (id !== actorId || !valid()) return;
    generation.current++;
    setState({ ...initial(), status: 'error' });
  }), [api, actorId, identity]);
  useEffect(() => {
    if (!enabled || !api.enabled) return;
    let cancelled = false;
    const before = latest.current;
    void readCloudConversation(actorId).then(saved => {
      if (!cancelled && saved && valid() && latest.current === before) setState({ ...initial(), ...saved, status: 'ready' });
    });
    return () => { cancelled = true; };
  }, [api, actorId, enabled, identity]);
  const reload = useCallback(async () => {
    if (!enabled || !api.enabled || !actorId) return;
    const run = ++generation.current;
    const previous = latest.current.identity === identity ? latest.current : null;
    try {
      const roomId = previous?.roomId ?? await api.client.companionRoom(actorId, name, sha256Hex);
      const readClear = typeof api.client.companionClearBoundary === 'function'
        ? api.client.companionClearBoundary(actorId).catch(() => previous?.clearedAtMs ?? null)
        : Promise.resolve(previous?.clearedAtMs ?? null);
      const [page, remoteClearedAt] = await Promise.all([
        api.client.history(roomId, undefined, previous?.messages.map(message => message.id)),
        readClear,
      ]);
      if (run !== generation.current || !valid()) return;
      const clearedAtMs = typeof remoteClearedAt === 'number' && Number.isSafeInteger(remoteClearedAt) && remoteClearedAt > 0
        ? (typeof previous?.clearedAtMs === 'number' ? Math.max(previous.clearedAtMs, remoteClearedAt) : remoteClearedAt)
        : (previous?.clearedAtMs ?? null);
      const visiblePage = page.messages.filter(message => !isMessageAtOrBeforeClear(message, clearedAtMs));
      const fresh = new Set(page.messages.map(message => message.id));
      const updates = new Map(page.messageUpdates?.map(message => [message.id, message]));
      const sameHistory = !page.historyRevision || page.historyRevision === previous?.historyRevision;
      const hitClearBoundary = clearedAtMs !== null
        && (page.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs))
          || (sameHistory && previous?.roomId === roomId
            && previous.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs))));
      const kept = sameHistory && previous?.roomId === roomId
        ? previous.messages
          .filter(message => !fresh.has(message.id) && !isMessageAtOrBeforeClear(message, clearedAtMs))
          .map(message => updates.get(message.id) ?? message)
          .filter(message => !isMessageAtOrBeforeClear(message, clearedAtMs))
        : [];
      const nextBefore = hitClearBoundary ? null : (kept.length ? previous!.before : page.before);
      const next = reuseJsonSnapshot(previous, {
        identity,
        roomId,
        messages: [...visiblePage, ...kept],
        before: nextBefore,
        historyRevision: page.historyRevision,
        ...(clearedAtMs !== null ? { clearedAtMs } : {}),
        status: 'ready' as const,
        loadingOlder: false,
      });
      const saved = cacheCloudConversation(actorId, next);
      setState(next);
      if (maySettle.current) void saved.then(async () => {
        if (valid()) await settleChatOutbox(mobileDurableOutbox, roomId, new Set(next.messages.map(message => message.id)));
      }).catch(() => undefined);
      return { roomId, cursor: page.cursor };
    } catch (error) {
      if (run !== generation.current || !valid()) return;
      if (chatAccessLost(error)) {
        void forgetCloudConversation(actorId);
        if (previous?.roomId) void suspendChatOutbox(mobileDurableOutbox, previous.roomId).catch(() => undefined);
      }
      setState(old => old.identity === identity && old.status === 'ready' && !chatAccessLost(error)
        ? old : { ...initial(), status: 'error' });
    }
  }, [actorId, api, enabled, identity, name]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled) return;
    let current = true;
    setFocused(true);
    const refreshCapability = () => {
      void api.client.agentBotDirectSend?.(actorId).then(value => {
        if (current && valid()) setSendCapability({ identity, enabled: value });
      }, () => {
        if (current && valid()) setSendCapability(previous => previous?.identity === identity ? previous : { identity, enabled: false });
      });
    };
    refreshCapability();
    void reload();
    const foreground = AppState.addEventListener('change', value => {
      setFocused(value === 'active');
      if (value === 'active') { refreshCapability(); void reload(); }
    });
    return () => { current = false; generation.current += 1; foreground.remove(); setFocused(false); };
  }, [api, actorId, enabled, identity, reload]));

  useEffect(() => {
    if (!focused || !canSend) return;
    let current = true;
    let stop: (() => void) | undefined;
    const refresh = async () => {
      const roomId = latest.current.roomId;
      if (roomId) api.client.invalidateHistory(roomId, true);
      return reload();
    };
    void api.endpoint().then(baseUrl => {
      if (!current || !valid()) return;
      stop = subscribeChatServer({ baseUrl, token: api.token, current: () => current && valid(),
        socket: url => new WebSocket(url),
        ready: async () => {
          const snapshot = await refresh();
          if (!snapshot?.cursor) throw new Error('CHAT_READ_FAILED');
          return { scope: `conversation:${snapshot.roomId}`, cursor: snapshot.cursor };
        },
        changed: async changes => {
          if (!changes || changes.some(change => change.type.startsWith('message.') || change.type === 'membership.changed')) await refresh();
        },
        reset: async () => { await refresh(); },
        unavailable: () => {},
      });
    }).catch(() => undefined);
    return () => { current = false; stop?.(); };
  }, [api, canSend, focused, identity, reload]);

  useEffect(() => {
    if (!canSend || !focused) return;
    return api.subscribePosted(roomId => { if (roomId === latest.current.roomId) void reload(); });
  }, [api, canSend, focused, reload]);

  const send = useCallback(async ({ clientId, text }: Pick<ChatSendInput, 'clientId' | 'text'>) => {
    const current = latest.current;
    const account = getMobileAuthOwner().accountKey;
    if (!valid() || !canSend || current.identity !== identity || current.status !== 'ready' || !current.roomId || !account)
      throw new Error('CHAT_SEND_UNAVAILABLE');
    if (!text.trim() || text.length > 32_000) throw new Error('INVALID_INPUT');
    const head = current.messages[0]?.seq;
    await enqueueChatMessage(mobileDurableOutbox, account, current.roomId,
      { clientId, text, conversationKind: 'direct', mentions: { all: false, botIds: [] } }, 0, undefined, head);
  }, [api, canSend, identity]);
  const loadOlder = useCallback(async () => {
    const current = latest.current;
    if (current.identity !== identity || !current.roomId || !current.before || olderPending.current) return;
    olderPending.current = true;
    const run = generation.current;
    setState(old => ({ ...old, loadingOlder: true }));
    try {
      const page = await api.client.history(current.roomId, current.before);
      if (!valid() || run !== generation.current || latest.current.roomId !== current.roomId) return;
      if (page.historyRevision && page.historyRevision !== current.historyRevision) {
        void forgetCloudConversation(actorId);
        setState(old => ({ ...old, messages: [], before: null, status: 'loading', loadingOlder: false }));
        await reload(); return;
      }
      const clearedAtMs = current.clearedAtMs ?? null;
      const ids = new Set(current.messages.map(message => message.id));
      const visibleOlder = page.messages.filter(message => !ids.has(message.id) && !isMessageAtOrBeforeClear(message, clearedAtMs));
      const hitClearBoundary = clearedAtMs !== null && page.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs));
      const next = { ...current, messages: [...current.messages, ...visibleOlder], before: hitClearBoundary ? null : page.before, loadingOlder: false };
      void cacheCloudConversation(actorId, { ...next, roomId: current.roomId }); setState(next);
    } catch (error) {
      if (valid() && run === generation.current) {
        if (chatAccessLost(error)) void forgetCloudConversation(actorId);
        setState(old => chatAccessLost(error) ? { ...initial(), status: 'error' } : { ...old, loadingOlder: false });
      }
    } finally {
      olderPending.current = false;
      if (valid()) setState(old => old.identity === identity && old.roomId === current.roomId && old.loadingOlder
        ? { ...old, loadingOlder: false } : old);
    }
  }, [actorId, api, identity, reload]);
  const media = useCallback(async (mediaId: string): Promise<BotGroupAttachment> => {
    const current = latest.current;
    if (current.identity !== identity || !current.roomId) throw new Error('OWNER_CHANGED');
    const attachment = await api.client.media(current.roomId, mediaId);
    if (!valid()) throw new Error('OWNER_CHANGED');
    return attachment;
  }, [api, identity]);
  const own = state.identity === identity ? state : initial();
  const pending = canSend && own.roomId ? ledger.filter(row => row.accountId === getMobileAuthOwner().accountKey
    && row.chat?.roomId === own.roomId && (!row.chat.messageId || !own.messages.some(message => message.id === row.chat?.messageId))) : [];
  return { ...own, reload, loadOlder, media, canSend, pending, send };
}
