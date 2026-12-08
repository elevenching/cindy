import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useLocation, useParams } from 'react-router-dom';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { SessionEntryError, sessionEntryFailure } from './SessionEntryError';

export function SessionRouteOriginGate({ sessionId, ownsWindowRoute, explicitDeviceId, children }: {
  sessionId?: string;
  ownsWindowRoute: boolean;
  explicitDeviceId?: string;
  children: ReactNode;
}) {
  const { sessionId: routeSessionId } = useParams<{ sessionId: string }>();
  const { search } = useLocation();
  const deviceId = explicitDeviceId ?? (ownsWindowRoute && sessionId === routeSessionId
    ? new URLSearchParams(search).get('device') : null);
  const originConflict = useSyncExternalStore(remoteProjectsStore.subscribe,
    () => {
      const confirmedDevice = getStickySessionDeviceId(sessionId);
      return Boolean(confirmedDevice && deviceId &&
        (deviceId === 'local' || (explicitDeviceId !== undefined && confirmedDevice !== deviceId)));
    });
  const key = deviceId && deviceId !== 'local' && sessionId ? JSON.stringify([sessionId, deviceId]) : null;
  const [registered, setRegistered] = useState<{ key: string; failure?: ReturnType<typeof sessionEntryFailure> } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!key || !sessionId || !deviceId) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const valid = () => !disposed && isDataOwnerGenerationCurrent(owner);
    void confirmSessionOrigin(sessionId, deviceId, valid).then(() => {
      if (valid()) setRegistered({ key });
    }).catch(error => { if (valid()) setRegistered({ key, failure: sessionEntryFailure(error) }); });
    return () => { disposed = true; };
  }, [key, sessionId, deviceId, retry]);

  if (originConflict) return <SessionEntryError reason="denied" hideBack={explicitDeviceId !== undefined} />;
  if (key && registered?.key !== key) return null;
  if (key && registered?.failure) return <SessionEntryError reason={registered.failure} hideBack={explicitDeviceId !== undefined}
    onRetry={() => setRetry(value => value + 1)} />;
  return children;
}
