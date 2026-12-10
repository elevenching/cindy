import { transferableAbortController } from 'node:util';
import { afterEach, beforeEach, vi } from 'vitest';

export function useNativeFetchAbort() {
  const controller = transferableAbortController();
  beforeEach(() => {
    vi.stubGlobal('AbortController', controller.constructor);
    vi.stubGlobal('AbortSignal', controller.signal.constructor);
  });
  afterEach(() => vi.unstubAllGlobals());
}
