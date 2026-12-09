import {
  BUDDY_HANDOFF_RULES_SETTING,
  buddyHandoffRulesRequestSchema,
} from '../../shared/appPreferenceControl.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import {
  ensureBuddyHandoffRulesHydrated,
  readBuddyHandoffRulesSnapshot,
  saveBuddyHandoffRules,
} from './buddyHandoffRulesStore.js';
import { HostSettingsError } from './operations.js';
import { assertSettingsOwner } from './personalization.js';

export function registerBuddyHandoffRulesIpc(ipc: IpcHandlerRegistry): void {
  ipc.handle(BUDDY_HANDOFF_RULES_SETTING, (event, owner: unknown, raw: unknown) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    if (!isDataOwnerPushStamp(owner)) throw new HostSettingsError('OWNER_CHANGED');
    assertSettingsOwner(owner);
    const request = buddyHandoffRulesRequestSchema.parse(raw);
    const before = readBuddyHandoffRulesSnapshot();
    switch (request.operation) {
      case 'read':
        ensureBuddyHandoffRulesHydrated();
        return before;
      case 'save':
        if (request.revision !== before.revision) throw new HostSettingsError('CONFLICT');
        return saveBuddyHandoffRules(request.value);
      case 'reset':
        if (request.revision !== before.revision) throw new HostSettingsError('CONFLICT');
        return saveBuddyHandoffRules('');
    }
  });
}
