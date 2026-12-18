import assert from 'node:assert/strict';

export default {
  name: 'agent-bot-status', entry: './agent-bot-status-fixture.tsx', viewport: { width: 720, height: 660 },
  real: 'Agent Bot MessageStream, routing status, activity links and native questions from activities and executions',
  notCovered: 'Live host delivery, persistence and opening the associated activity',
  cases: {
    default: { about: 'Bound and unassigned messages, a legacy activity, and a direct answer' },
    'activity-question': { about: 'Answer a native question asked directly by an activity', viewport: { width: 720, height: 810 } },
    'execution-question': { about: 'Answer an execution question in a narrow chat', viewport: { width: 380, height: 680 } },
    'routing-failure': { about: 'Failure and interruption before binding in a narrow chat', viewport: { width: 380, height: 680 } },
  },
  async check(page, ui) {
    const label = await ui.t('bots.duplex.viewActivity');
    if (ui.case.endsWith('-question')) {
      const card = page.getByTestId('buddy-activity-question');
      await card.getByText('周四下午', { exact: true }).waitFor();
      if (ui.case === 'activity-question') {
        assert.equal(await page.locator('[data-bot-reply-target="input"]').count(), 1);
        const goal = page.getByRole('button', { name: label + ' · 调整配送计划', exact: true });
        await goal.waitFor();
        assert.equal(await goal.count(), 1);
        const footer = page.locator('[data-agent-bot-activity-footer]').filter({ has: goal });
        assert.equal(await footer.evaluate(node => getComputedStyle(node).opacity), '0');
        await page.locator('[data-bot-reply-bubble]').filter({ has: card }).hover();
        await page.waitForFunction(node => getComputedStyle(node).opacity === '1', await footer.elementHandle());
        await goal.hover();
      }
      await ui.capture('pending');
      await card.getByText('周四下午', { exact: true }).click();
      await card.getByTestId('ask-user-history-bubble').getByText('周四下午', { exact: true }).waitFor();
      await ui.capture('answered');
      return;
    }
    for (const id of ['unbound', 'stopped', 'bound', 'legacy', 'direct']) {
      const row = page.locator(`[data-fixture-input="${id}"]`);
      const status = row.locator('[data-agent-bot-input-status]');
      const key = id === 'stopped' ? 'unconfirmed' : ['bound', 'unbound'].includes(id) ? 'inputFailed' : id === 'direct' ? 'received' : undefined;
      assert.equal(await status.count(), key ? 1 : 0);
      if (key) assert.equal(await status.locator('span').textContent(), await ui.t('bots.duplex.' + key));
      const button = row.getByRole('button', { name: label, exact: true });
      assert.equal(await button.count(), ['bound', 'legacy'].includes(id) ? 1 : 0);
      if (id === 'legacy') {
        const footer = row.locator('[data-agent-bot-activity-footer]');
        const before = await row.boundingBox();
        assert.equal(await footer.evaluate(node => getComputedStyle(node).opacity), '0');
        await row.hover();
        await page.waitForFunction(el => getComputedStyle(el).opacity === '1', await footer.elementHandle());
        assert.equal((await row.boundingBox()).height, before.height);
        await page.mouse.move(0, 0);
        await page.waitForFunction(el => getComputedStyle(el).opacity === '0', await footer.elementHandle());
        await button.focus();
        await page.waitForFunction(el => getComputedStyle(el).opacity === '1', await footer.elementHandle());
      }
    }
  },
};
