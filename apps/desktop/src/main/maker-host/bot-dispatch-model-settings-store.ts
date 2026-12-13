import { app } from 'electron';

import { findModelGroupRoute } from '../../shared/modelGroups.js';
import { readModelGroupsConfigForSelected } from '../model-groups/store.js';
import { createBotDispatchModelStore } from './bot-dispatch-model-settingsCore.js';
import { desktopMakerLogger } from './logger-adapter.js';

const store = createBotDispatchModelStore({
  legacyUserDataDir: () => app.getPath('userData'),
  isCustomModelGroup: (id) => {
    const group = findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id });
    return group !== null && !group.parent;
  },
  log: desktopMakerLogger.child('bot-dispatch-model-settings-store'),
});

export const {
  readBotDispatchModelSettingsState,
  readEffectiveBotDispatchRoute,
  writeBotDispatchModelSettings,
  resetBotDispatchModelSettings,
} = store;
