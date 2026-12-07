import { randomUUID } from 'node:crypto';
import type { StartupWorkBatch, StartupWorkCandidate } from '../../shared/startupWorkRecovery.js';

export interface StartupWork extends StartupWorkCandidate {
  decide(continueWork: boolean): Promise<void>;
}

/** Keep decision authority in the owner process, even when a renderer reloads. */
export function createStartupWorkRecovery(scopeKey: () => unknown, load: () => Promise<StartupWork[]>) {
  let current: {
    scope: unknown;
    id: string;
    ready: Promise<Map<string, StartupWork>>;
    deciding: boolean;
  } | undefined;

  async function read(): Promise<StartupWorkBatch> {
    const scope = scopeKey();
    if (!current || current.scope !== scope) {
      const batch = {
        scope, id: randomUUID(), deciding: false,
        ready: load().then(items => new Map(items.map(item => [item.id, item]))),
      };
      current = batch;
      void batch.ready.catch(() => { if (current === batch) current = undefined; });
    }
    const batch = current;
    const work = await batch.ready;
    if (scope !== scopeKey()) throw new Error('Startup recovery owner changed');
    return { id: batch.id, candidates: Array.from(work.values(), ({ decide: _decide, ...candidate }) => candidate) };
  }

  async function decide(id: string, selection: string[]): Promise<string[]> {
    const batch = current;
    if (!batch || batch.id !== id || batch.scope !== scopeKey() || batch.deciding) {
      throw new Error('Startup recovery selection is no longer current');
    }
    batch.deciding = true;
    try {
      const work = await batch.ready;
      const selected = new Set(selection);
      if (selection.some(key => !work.has(key))) throw new Error('Unknown startup recovery selection');
      const failed: string[] = [];
      // Apply pauses first so selected activity work sees its siblings already suspended.
      const ordered = [...work].sort(([a], [b]) => Number(selected.has(a)) - Number(selected.has(b)));
      for (const [key, item] of ordered) {
        if (batch.scope !== scopeKey()) throw new Error('Startup recovery owner changed');
        try {
          await item.decide(selected.has(key));
          if (batch.scope === scopeKey()) work.delete(key);
        } catch {
          failed.push(key);
        }
      }
      if (batch.scope !== scopeKey()) throw new Error('Startup recovery owner changed');
      return failed;
    } finally {
      batch.deciding = false;
    }
  }

  return { read, decide };
}
