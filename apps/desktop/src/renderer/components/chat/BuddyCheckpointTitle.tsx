import { useEffect, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { aroundMessagesByClientIdForDevice } from '@/lib/makerTransport';
import { aroundClientId } from '@/lib/messageService';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  buddyActivityToolOutcome, readBuddyCheckpointIdentity, isPrivateBuddyActivityProcess,
  isSendToSession, readBuddyActivityCall, readBuddyCheckpointContinuation, readSessionHandoffReceipt, readToolPayload,
} from '../../../shared/buddyActivity';
import { useLinkedTaskTitle, useOpenLinkedTask } from './BotStartedTasks';
import { Button } from '@/components/ui/button';

interface CheckpointReview {
  activityId: string;
  sessionId?: string;
  title?: string;
  published?: boolean;
  failed?: boolean;
  handoff?: { sessionId: string; clientId?: string; deviceId?: string };
}

export function describeBuddyCheckpoint(
  tools: ReadonlyArray<{ call: ChatMessage; result: unknown }>,
): CheckpointReview | undefined {
  let review: CheckpointReview | undefined;
  for (const { call, result } of tools) {
    if (!isPrivateBuddyActivityProcess(call)) continue;
    const activityId = readBuddyCheckpointIdentity(call.replyToClientId)?.activityId;
    if (!activityId || (review && review.activityId !== activityId)) continue;
    const failed = buddyActivityToolOutcome(result, call.toolName) === 'failure';
    const handoff = isSendToSession(call) && readSessionHandoffReceipt(result);
    const payload = readToolPayload(result);
    const activity = payload?.ok === true ? readToolPayload(payload.activity) : undefined;
    review ??= { activityId };
    if (failed) review.failed = true;
    if (activity?.id === activityId) {
      if (typeof activity.sessionId === 'string') review.sessionId = activity.sessionId;
      if (typeof activity.title === 'string') review.title = activity.title;
      if (readToolPayload(activity.publicationReceipt)?.state === 'delivered') review.published = true;
      if (readBuddyActivityCall(call)?.action === 'continue') {
        review.handoff = readBuddyCheckpointContinuation(call.replyToClientId, result) ?? review.handoff;
      }
    }
    if (handoff && typeof handoff.target_session_id === 'string') {
      review.handoff = {
        sessionId: handoff.target_session_id,
        clientId: typeof handoff.queued_message_id === 'string' ? handoff.queued_message_id : undefined,
        deviceId: typeof handoff.target_device_id === 'string' ? handoff.target_device_id : undefined,
      };
      if (typeof handoff.target_title === 'string') review.title = handoff.target_title;
    }
  }
  return review?.failed || review?.handoff ? review : undefined;
}

function useHandoffDelivery(handoff: CheckpointReview['handoff'], hostSessionId: string | undefined) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const sessionId = handoff?.sessionId;
  const clientId = handoff?.clientId;
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
  const targetDeviceId = handoff?.deviceId && handoff.deviceId !== 'local' ? handoff.deviceId : hostDeviceId;
  const remoteDevice = targetDeviceId === selfDeviceId ? undefined : targetDeviceId;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = JSON.stringify([owner, remoteDevice, sessionId, clientId]);
  const [confirmed, setConfirmed] = useState<string>();
  useEffect(() => {
    if (!sessionId || !clientId || confirmed === key) return;
    let disposed = false;
    let queued = false;
    let reading = false;
    const refresh = async () => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      if (reading) { queued = true; return; }
      reading = true;
      try {
        const rows = await (remoteDevice
          ? aroundMessagesByClientIdForDevice(remoteDevice, sessionId, clientId, { radius: 0 })
          : aroundClientId(sessionId, clientId, { radius: 0 }));
        if (!disposed && isDataOwnerGenerationCurrent(owner) && rows.some(row =>
          row.sessionId === sessionId && row.clientId === clientId && row.role === 'user')) setConfirmed(key);
      } catch {
      } finally {
        reading = false;
        if (queued) { queued = false; void refresh(); }
      }
    };
    const unlisten = remoteDevice ? undefined : window.electronAPI?.maker.onInputProjection?.(projection => {
      if (projection.sessionId === sessionId) void refresh();
    });
    window.addEventListener('focus', refresh);
    void refresh();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', refresh);
    };
  }, [sessionId, clientId, remoteDevice, owner, key, confirmed]);
  return confirmed === key;
}

export function BuddyCheckpointTitle({ review, published, hostSessionId }: {
  review: CheckpointReview;
  published?: true;
  hostSessionId?: string;
}) {
  const { t } = useTranslation();
  const title = useLinkedTaskTitle(review.handoff?.sessionId ?? review.sessionId ?? review.activityId,
    hostSessionId, review.title ?? null);
  const isPublished = published || review.published;
  const delivered = useHandoffDelivery(isPublished ? undefined : review.handoff, hostSessionId);
  const status = isPublished ? t('chat.teammateProcess.checkpointPublished')
    : delivered ? t('chat.teammateProcess.checkpointContinued')
      : review.handoff ? t('chat.teammateProcess.checkpointPending')
        : t('chat.teammateProcess.checkpointBlocked');
  return <>{title ?? t('chat.teammateProcess.checkpointActivity')} · {status}</>;
}

export function BuddyCheckpointTaskLink({ review, hostSessionId }: {
  review: CheckpointReview;
  hostSessionId?: string;
}) {
  const { t } = useTranslation();
  const open = useOpenLinkedTask(review.handoff?.sessionId ?? review.sessionId ?? review.activityId, hostSessionId);
  return open ? <Button variant="secondary" size="xs" className="w-fit" onClick={open}>
    {t('chat.botTaskLetter.openTask')}
  </Button> : null;
}
