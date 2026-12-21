import { z } from 'zod';
import { registerRuntimeSettingsSection } from '../app-settings/runtime.js';
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration, ownerScopedPath } from '../ownerContext.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { BUDDY_HANDOFF_RULES_MAX_LENGTH, type BuddyHandoffRulesSnapshot } from '../../shared/appPreferenceControl.js';
import {
  BUDDY_HANDOFF_RULES_FILE_NAME,
  BUDDY_HANDOFF_RULES_PREFERENCE_KEY,
  createBuddyHandoffRulesController,
  type BuddyHandoffSyncTrigger,
} from './buddyHandoffRulesCore.js';

const log = createLogger('buddy-handoff-rules');

function readEndpoint(): string | null {
  try {
    return getClientEndpoint('chatApiBaseUrl') || null;
  } catch {
    return null;
  }
}

const controller = createBuddyHandoffRulesController({
  readScope: () => {
    const session = getActiveAppSession();
    const ownerId = activeDataOwnerId();
    const boundaryPending = isOwnerBoundaryPending() || isAppSessionBoundaryPending();
    const endpoint = readEndpoint();
    const cloudEligible = !boundaryPending && session.mode === 'cloud' && Boolean(ownerId) && Boolean(endpoint);
    return {
      ownerId,
      generation: ownerGeneration(),
      boundaryPending,
      filePath: ownerScopedPath(BUDDY_HANDOFF_RULES_FILE_NAME),
      cloudEligible,
      endpoint,
    };
  },
  readFile: (filePath) => readAtomicFileSync(filePath),
  writeFile: (filePath, content) => atomicWriteFileSync(filePath, content, { durable: true }),
  preferences: createDesktopAccountPreferences('buddy-handoff'),
  notifyChanged: () => {
    notifyAppSettingsChanged('buddy-handoff-rules');
    notifyAppSettingsChanged('teammate-handoff-rules');
  },
  now: () => Date.now(),
  warn: (message, meta) => log.warn(message, meta),
});

let started = false;

export function readBuddyHandoffRules(): string | null {
  return controller.readRules();
}

export function readBuddyHandoffRulesSnapshot(): BuddyHandoffRulesSnapshot {
  return controller.readSnapshot();
}

export function saveBuddyHandoffRules(value: string): BuddyHandoffRulesSnapshot {
  return controller.saveRules(value);
}

export function ensureBuddyHandoffRulesHydrated(): void {
  controller.ensureHydrated();
}

export function syncBuddyHandoffRules(trigger: BuddyHandoffSyncTrigger = 'startup'): Promise<void> {
  return controller.sync(trigger);
}

export function notifyBuddyHandoffRulesPreferenceChanged(key: string): void {
  if (key === BUDDY_HANDOFF_RULES_PREFERENCE_KEY) {
    void controller.sync('remote');
  }
}

export function notifyBuddyHandoffRulesResumed(): void {
  void controller.sync('startup');
}

export function startDesktopBuddyHandoffRulesSync(): void {
  if (started) return;
  started = true;
  registerRuntimeSettingsSection(handoffRulesSection);
  onAppSessionStable(() => {
    void controller.sync('startup');
  });
  void controller.sync('startup');
}

const handoffRulesSection = {
  id: 'teammate-handoff-rules',
  title: '伙伴交接规则',
  description: '当前账号下普通伙伴（不含 Agent Bot 主聊）共用的任务交接约定（下一轮生效，进行中的回合保持原规则）。',
  effective: 'next-turn',
  schema: z.strictObject({ rules: z.string().max(BUDDY_HANDOFF_RULES_MAX_LENGTH).optional() }),
  read: async () => {
    ensureBuddyHandoffRulesHydrated();
    const snapshot = readBuddyHandoffRulesSnapshot();
    return {
      value: { rules: snapshot.value ?? '' },
      defaults: { rules: '' },
      isCustomized: Boolean(snapshot.value?.trim()),
      syncScope: snapshot.syncScope,
      synced: snapshot.synced,
    };
  },
  update: async (patch, guard) => {
    const rules = patch.rules;
    if (typeof rules !== 'string') return { ok: false, errorCode: 'INVALID_ARGS', message: '请提供交接规则文本 rules。' };
    guard?.assertUnchanged();
    saveBuddyHandoffRules(rules);
    return undefined;
  },
  reset: async guard => {
    guard?.assertUnchanged();
    saveBuddyHandoffRules('');
    return undefined;
  },
} satisfies Parameters<typeof registerRuntimeSettingsSection>[0];
