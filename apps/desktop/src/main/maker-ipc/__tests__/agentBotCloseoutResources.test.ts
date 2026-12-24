import { expect, it } from 'vitest';
import { readTeamResources } from '../agentBotCloseoutResources.js';

const row = { team: 'group', worker: 'member', member: 'child', phase: 'done' };
const observe = (patch = {}, busy = '', shared = '') => readTeamResources({
  query: async <T>() => [{ ...row, ...patch }] as T[],
}, 'lead', id => id === busy, async id => id === shared);

it('exposes the operation to the owner only when all members have finished', async () => {
  expect(await observe()).toMatchObject([{ sessionId: 'lead', operation: 'end_team', state: 'available' }]);
  for (const observed of [await observe({ reserved: 1 }), await observe({ busy: 1 }),
    await observe({ phase: 'working' }), await observe({}, 'child')]) {
    expect(observed[0]?.state).toBe('busy');
    expect(observed[0]?.operation).toBeUndefined();
  }
});

it('protects shared, remote, scheduled and unidentified members', async () => {
  for (const observed of [await observe({}, '', 'lead'), await observe({}, '', 'child'),
    await observe({ remote: 1 }), await observe({ scheduled: 1 }), await observe({ member: null })]) {
    expect(observed[0]?.state).toBe('protected');
    expect(observed[0]?.operation).toBeUndefined();
  }
});
