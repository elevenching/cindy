import { app } from 'electron';

import { createAgentBotRouterModelStore } from './agent-bot-router-model-settingsCore.js';
import { desktopMakerLogger } from './logger-adapter.js';

const store = createAgentBotRouterModelStore({
  legacyUserDataDir: () => app.getPath('userData'),
  log: desktopMakerLogger.child('agent-bot-router-model-settings-store'),
});

export const {
  readBotRouterModel,
  writeBotRouterModel,
  resetBotRouterModel,
} = store;
