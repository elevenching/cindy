import type { CreateSessionOptions } from '@cindy/maker-core';
import { createHmac, randomBytes } from 'node:crypto';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../appSessionState.js';
import type { OverrideSettingsCommitOptions, OverrideSettingsMutation } from '../maker-host/override-settings-file.js';
import { readUserPrompt, writeUserPrompt } from './userPromptStore.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { USER_PROMPT_MAX_LENGTH, type UserPromptSnapshot } from '../../shared/appPreferenceControl.js';
import type { PersonalizationSettings, SettingsOwnerStamp, HostSettingState } from '../../shared/hostSettings.js';
import { HostSettingsError } from './operations.js';
import { getInstanceConfig } from '../instance-runtime/config.js';

export function isManagedCloudInstance(): boolean {
  return getInstanceConfig() !== null;
}

export function currentSettingsOwner(): SettingsOwnerStamp | null {
  const session = peekCommittedAppSession();
  if (!session || !session.dataOwnerId || isAppSessionBoundaryPending()) return null;
  return { dataOwnerId: session.dataOwnerId, ownerGeneration: session.generation };
}
export function settingsOwnerKey(stamp: SettingsOwnerStamp): string {
  return `${stamp.dataOwnerId ?? 'none'}:${stamp.ownerGeneration}`;
}
export function assertSettingsOwner(stamp: SettingsOwnerStamp): void {
  const current = currentSettingsOwner();
  if (!current || settingsOwnerKey(current) !== settingsOwnerKey(stamp)) throw new HostSettingsError('OWNER_CHANGED');
}

const revisionKey = randomBytes(32);
export function readUserPromptSnapshot(): UserPromptSnapshot {
  const value = readUserPrompt();
  return { value, revision: createHmac('sha256', revisionKey).update(JSON.stringify(value)).digest('base64url') };
}

function state({ value, revision }: UserPromptSnapshot): HostSettingState<PersonalizationSettings> & { status: 'ready' } {
  const customizedKeys = value ? ['userPrompt'] : [];
  return { status: 'ready', revision, value: { userPrompt: value ?? '' },
    defaults: { userPrompt: '' }, customizedKeys, isCustomized: customizedKeys.length > 0 };
}

export async function readPersonalization(): Promise<HostSettingState<PersonalizationSettings>> {
  if (!isManagedCloudInstance() || !currentSettingsOwner()) return { status: 'unavailable', revision: null };
  try { return state(readUserPromptSnapshot()); }
  catch { return { status: 'unreadable', revision: null }; }
}

export function saveUserPrompt(value: string): UserPromptSnapshot {
  writeUserPrompt(value);
  notifyAppSettingsChanged('personalization');
  return readUserPromptSnapshot();
}

export async function commitPersonalization(mutation: OverrideSettingsMutation<PersonalizationSettings>, options: OverrideSettingsCommitOptions = {}) {
  if (!isManagedCloudInstance()) throw new HostSettingsError('UNSUPPORTED_CAPABILITY');
  const owner = currentSettingsOwner();
  if (!owner) throw new HostSettingsError('OWNER_CHANGED');
  const before = readUserPromptSnapshot();
  options.assertCurrent?.();
  assertSettingsOwner(owner);
  if (options.expectedRevision !== undefined && before.revision !== options.expectedRevision) throw new HostSettingsError('CONFLICT');
  const value = mutation.clear?.includes('userPrompt') ? '' : mutation.set?.userPrompt ?? before.value;
  if (value === null || value === before.value) return state(before);
  if (typeof value !== 'string' || value.length > USER_PROMPT_MAX_LENGTH) throw new HostSettingsError('INVALID_PARAMS');
  return state(saveUserPrompt(value));
}

export async function inheritDesktopOrdinaryUserPrompt(opts: Pick<CreateSessionOptions,
  'agentKind' | 'userPrompt' | 'agentDeviceId' | 'remoteHostId' | 'deviceHosted' | 'reviewMode' | 'botRuntimeProfile'>,
  assertCurrent?: () => void): Promise<void> {
  if (isManagedCloudInstance() || opts.userPrompt !== undefined || opts.agentDeviceId || opts.remoteHostId
    || opts.deviceHosted || opts.reviewMode || opts.botRuntimeProfile
    || !['claude-code', 'codex', 'pi'].includes(opts.agentKind)) return;
  assertCurrent?.();
  const owner = currentSettingsOwner();
  if (!owner) return;
  const prompt = readUserPrompt();
  assertSettingsOwner(owner);
  assertCurrent?.();
  if (prompt !== null) opts.userPrompt = prompt;
}
