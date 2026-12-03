import { createHash } from 'node:crypto';

// Transport fallback trigger, not an estimate of the provider's size limit.
const LARGE_REQUEST_BYTES = 8 * 1024 * 1024;
const RETRY_WINDOW_MS = 3 * 60_000;
const MAX_TRACKED_THREADS = 128;

// These frames can arrive before sampling produces any output. Treat every
// other frame conservatively as progress or a more specific server outcome.
const PREFLIGHT_EVENTS = new Set([
  'codex.rate_limits',
  'codex.response.metadata',
  'response.created',
  'response.in_progress',
]);

interface OutstandingRequest {
  originalBytes: number;
  requestBytes: number;
  preparationMs: number;
  sentAt: number;
  firstEventAt?: number;
  lastEventAt?: number;
  sawResponseOutcome: boolean;
}

interface RetryCandidate {
  fingerprint: string;
  failures: number;
  lastClosedAt?: number;
}

export function createCodexWebSocketRetryGuard(
  log: (fields: Record<string, string | number | boolean | undefined>) => void,
  now = () => performance.now(),
) {
  const candidates = new Map<string, RetryCandidate>();

  return {
    shouldUseHttps(threadId: string): boolean {
      const candidate = candidates.get(threadId);
      if (!candidate || candidate.failures < 2 || candidate.lastClosedAt === undefined) return false;
      candidates.delete(threadId);
      return now() - candidate.lastClosedAt <= RETRY_WINDOW_MS;
    },

    observeConnection(id: string) {
      // A missing or unrecognized thread cannot affect a later upgrade.
      const threadId = /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : '';

      let request: OutstandingRequest | undefined;
      let candidate: RetryCandidate | undefined;

      function clearCandidate() {
        if (candidate && candidates.get(threadId) === candidate) candidates.delete(threadId);
        candidate = undefined;
      }

      return {
        sent(originalBytes: number, body: Buffer, preparationStartedAt: number, fullReplay: boolean) {
          const sentAt = now();
          request = {
            originalBytes, requestBytes: body.length, sentAt,
            preparationMs: Math.round(sentAt - preparationStartedAt),
            sawResponseOutcome: false,
          };
          const previous = candidates.get(threadId);
          if (!threadId || !fullReplay || body.length < LARGE_REQUEST_BYTES) {
            candidates.delete(threadId);
            candidate = undefined;
            return;
          }
          const fingerprint = createHash('sha256').update(body).digest('hex');
          const continuing = previous?.fingerprint === fingerprint && previous.lastClosedAt !== undefined
            && sentAt - previous.lastClosedAt <= RETRY_WINDOW_MS;
          candidate = { fingerprint, failures: continuing ? previous.failures : 0 };
          candidates.delete(threadId);
          candidates.set(threadId, candidate);
          if (candidates.size > MAX_TRACKED_THREADS) {
            const oldest = candidates.keys().next();
            if (!oldest.done) candidates.delete(oldest.value);
          }
        },

        received(message: Buffer) {
          if (!request) return;
          const receivedAt = now();
          request.firstEventAt ??= receivedAt;
          request.lastEventAt = receivedAt;
          if (request.sawResponseOutcome) return;
          // Only preflight metadata is eligible for a retry. Large or malformed
          // messages are also treated as an outcome, without copying their body.
          let type: unknown;
          if (message.length <= 64 * 1024) {
            try { type = JSON.parse(message.toString('utf8'))?.type; } catch { /* Unknown event. */ }
          }
          if (typeof type === 'string' && PREFLIGHT_EVENTS.has(type)) return;
          request.sawResponseOutcome = true;
          clearCandidate();
        },

        cancelled() {
          clearCandidate();
        },

        closed(closeCode: number | undefined) {
          const closedAt = now();
          // Explicit auth, policy, rate-limit and size failures keep their own
          // recovery paths. Never switch after output or a typed error frame.
          if (candidate && candidates.get(threadId) === candidate) {
            if (closeCode === 1000 || closeCode === 1011 || closeCode === 1012 || closeCode === undefined) {
              candidate.failures += 1;
              candidate.lastClosedAt = closedAt;
            } else {
              clearCandidate();
            }
          }
          log({
            threadId,
            closeCode,
            originalBytes: request?.originalBytes,
            requestBytes: request?.requestBytes,
            preparationMs: request?.preparationMs,
            requestToCloseMs: request && Math.round(closedAt - request.sentAt),
            requestToFirstEventMs: request?.firstEventAt !== undefined
              ? Math.round(request.firstEventAt - request.sentAt) : undefined,
            lastEventToCloseMs: request?.lastEventAt !== undefined
              ? Math.round(closedAt - request.lastEventAt) : undefined,
            sawResponseOutcome: request?.sawResponseOutcome,
            consecutiveLargeRequestCloses: candidate?.lastClosedAt === closedAt ? candidate.failures : undefined,
          });
          request = undefined;
          candidate = undefined;
        },
      };
    },
  };
}
