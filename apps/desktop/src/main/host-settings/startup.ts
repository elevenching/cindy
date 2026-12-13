import { INTERNAL_SESSION_WITHOUT_PERSONALIZATION, isolatedBotProfile, type CreateSessionOptions } from '@cindy/maker-core';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../ownerContext.js';
import { readUserPrompt } from './userPromptStore.js';

type PersonalizationOptions = Pick<CreateSessionOptions,
  'botRuntimeProfile' | 'hostStartupPreferences' | 'readUserPromptForNativeStart' | 'makerMemoryEnabled' | 'displayReasoning' | 'deviceHosted' | 'reviewMode' | 'vendorOptions'>
  & { [INTERNAL_SESSION_WITHOUT_PERSONALIZATION]?: true };

export function captureHostPersonalization(opts: PersonalizationOptions, row?: Pick<SessionRowSnapshot, 'source' | 'orcaRole'> | null): void {
  if (opts.deviceHosted) return;
  const excluded = opts.reviewMode || isolatedBotProfile(opts.botRuntimeProfile) || row?.source === 'review' || row?.source === 'learn'
    || row?.orcaRole === 'worker' || opts.vendorOptions?.orcaRole === 'worker'
    || opts[INTERNAL_SESSION_WITHOUT_PERSONALIZATION];
  opts.readUserPromptForNativeStart = undefined;
  if (!excluded && !isOwnerBoundaryPending()) {
    const owner = activeDataOwnerId();
    const generation = ownerGeneration();
    if (owner) {
      opts.readUserPromptForNativeStart = () => {
        if (isOwnerBoundaryPending() || activeDataOwnerId() !== owner || ownerGeneration() !== generation) {
          throw new Error('[PRECONDITION_FAILED] Account changed during agent startup');
        }
        return readUserPrompt() ?? undefined;
      };
    }
  }
  opts.hostStartupPreferences = {
    userPrompt: opts.readUserPromptForNativeStart?.(),
    makerMemoryEnabled: opts.makerMemoryEnabled,
    displayReasoning: opts.displayReasoning,
  };
}
