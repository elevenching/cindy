import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { USER_PROMPT_MAX_LENGTH } from '../../shared/appPreferenceControl.js';
import { HostSettingsError } from './operations.js';

/** Null means no saved value; an empty saved value still takes precedence over legacy data. */
export function readUserPrompt(): string | null {
  if (isOwnerBoundaryPending() || !activeDataOwnerId()) return null;
  const value = readAtomicFileSync(ownerScopedPath('user-prompt.txt'));
  return value?.slice(0, USER_PROMPT_MAX_LENGTH) ?? null;
}

export function writeUserPrompt(value: string): void {
  if (isOwnerBoundaryPending() || !activeDataOwnerId()) throw new HostSettingsError('OWNER_CHANGED');
  if (value.length > USER_PROMPT_MAX_LENGTH) throw new HostSettingsError('INVALID_PARAMS');
  atomicWriteFileSync(ownerScopedPath('user-prompt.txt'), value, { durable: true });
}
