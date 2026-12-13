import assert from 'node:assert/strict';

export default {
  name: 'agent-bot-status', entry: './agent-bot-status-fixture.tsx', viewport: { width: 720, height: 660 },
  real: 'UserMessage and Agent Bot receipt, routing status, failure state and activity link',
  notCovered: 'Persisted delivery and opening the associated activity from a live chat',
  cases: {
    default: { about: 'Bound and unassigned messages, a legacy activity, and a direct answer' },
    'routing-failure': { about: 'Failure and interruption before binding in a narrow chat', viewport: { width: 380, height: 680 } },
  },
  async check(page, ui) {
    const label = await ui.t('bots.duplex.viewActivity');
    for (const id of ['unbound', 'stopped', 'bound', 'legacy', 'direct']) {
      const row = page.locator(`[data-fixture-input="${id}"]`);
      const status = row.locator('[data-agent-bot-input-status]');
      const key = id === 'stopped' ? 'unconfirmed' : ['bound', 'unbound'].includes(id) ? 'inputFailed' : id === 'direct' ? 'received' : undefined;
      assert.equal(await status.count(), key ? 1 : 0);
      if (key) assert.equal(await status.locator('span').textContent(), await ui.t('bots.duplex.' + key));
      const button = row.getByRole('button', { name: label, exact: true });
      assert.equal(await button.count(), ['bound', 'legacy'].includes(id) ? 1 : 0);
    }
  },
};
