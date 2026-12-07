import { USER_PROMPT_SETTING, userPromptRequestSchema } from '../../shared/appPreferenceControl.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { assertSettingsOwner, readUserPromptSnapshot, saveUserPrompt } from './personalization.js';
import { HostSettingsError } from './operations.js';

export function registerUserPromptIpc(ipc: IpcHandlerRegistry): void {
  ipc.handle(USER_PROMPT_SETTING, (event, owner: unknown, raw: unknown) => {
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    if (!isDataOwnerPushStamp(owner)) throw new HostSettingsError('OWNER_CHANGED');
    assertSettingsOwner(owner);
    const request = userPromptRequestSchema.parse(raw);
    const before = readUserPromptSnapshot();
    switch (request.operation) {
      case 'read':
        return before;
      case 'migrate':
        return before.value === null ? saveUserPrompt(request.value) : before;
      case 'save':
        if (request.revision !== before.revision) throw new HostSettingsError('CONFLICT');
        return saveUserPrompt(request.value);
    }
  });
}
