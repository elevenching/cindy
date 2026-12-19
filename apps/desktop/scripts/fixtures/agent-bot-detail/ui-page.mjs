import assert from 'node:assert/strict';

export default {
  name: 'agent-bot-detail',
  entry: './fixture.tsx',
  viewport: { width: 880, height: 900 },
  real: 'AgentBotActivityHeader and AgentBotGoalDetails tabs, overview, progress timeline with MarkdownRenderer, materials search/filter, task grouping, theme tokens and translations',
  notCovered: 'Opening file preview in the sidebar, host navigation from source links, and loading real activity IPC data (covered by unit tests)',
  cases: {
    default: { about: '420px Agent Bot goal detail panel with overview, progress, files and tasks' },
    'progress-only': { about: 'No delivered result exists: ordinary checking progress is not presented as a result' },
    'code-preview': { about: 'Code-only long message keeps a non-empty preview with identifiers intact' },
    'resumed-running': { about: 'An earlier cancellation stays in the timeline while the linked task runs' },
    'resumed-silent': { about: 'A silent result opens the linked task answer and keeps the original cancellation in history' },
  },
  async check(page, ui) {
    const panel = page.getByTestId('goal-panel');
    await page.getByTestId('agent-bot-goal-details').waitFor();
    if (ui.case === 'resumed-running' || ui.case === 'resumed-silent') {
      const silent = ui.case === 'resumed-silent';
      const overview = page.getByTestId('agent-bot-goal-overview');
      await overview.waitFor();
      assert.ok(!(await overview.innerText()).includes('上轮已取消'));
      assert.equal(await overview.getByText(await ui.t('bots.activity.overview.latestResult')).count(), silent ? 1 : 0);
      const task = overview.getByTitle('逐项分析与设计');
      assert.ok((await task.innerText()).includes(await ui.t(silent ? 'bots.activity.phase.completed' : 'bots.activity.phase.working')));
      if (silent) {
        assert.ok((await overview.innerText()).includes('两种可选方案'));
        await overview.getByRole('button', { name: await ui.t('bots.activity.overview.viewResult') }).click();
        assert.equal(await page.getByTestId('opened').textContent(), 'result');
      }
      await ui.capture('resumed-overview', { locator: panel });
      await page.locator('#agent-bot-goal-tab-progress').click();
      await page.locator('[data-progress-entry="message:previous"]').getByText('上轮已取消。').first().waitFor();
      const entry = page.locator('[data-progress-entry="execution:job-1"]');
      assert.ok((await entry.innerText()).includes(await ui.t(silent ? 'bots.activity.progress.kind.result' : 'bots.activity.progress.kind.progress')));
      await ui.capture('resumed-history', { locator: panel });
      return;
    }
    if (ui.case === 'progress-only') {
      await page.getByTestId('agent-bot-goal-overview').waitFor();
      assert.equal(await page.getByText(await ui.t('bots.activity.overview.latestResult')).count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.activity.overview.viewResult') }).count(), 0);
      await page.getByRole('button', { name: await ui.t('bots.activity.overview.viewProgress') }).waitFor();
      await ui.capture('progress-only-overview', { locator: panel });
      await page.locator('#agent-bot-goal-tab-progress').click();
      const entry = page.locator('[data-progress-entry="message:progress-check"]');
      await entry.waitFor();
      const text = await entry.innerText();
      assert.ok(text.includes(await ui.t('bots.activity.progress.kind.progress')));
      assert.ok(!text.includes(await ui.t('bots.activity.progress.kind.result')));
      assert.ok(text.includes('现在还在检查，请稍等。'));
      await ui.capture('progress-only-timeline', { locator: panel });
      await page.locator('[data-progress-filter="key"]').click();
      assert.equal(await entry.count(), 0);
      await page.getByText(await ui.t('bots.activity.progress.empty')).waitFor();
      await ui.capture('progress-only-key-filter', { locator: panel });
      return;
    }
    if (ui.case === 'code-preview') {
      await page.getByTestId('agent-bot-goal-overview').waitFor();
      assert.equal(await page.getByText(await ui.t('bots.activity.overview.latestResult')).count(), 1);
      assert.ok((await page.getByTestId('agent-bot-goal-overview').innerText()).includes('foo_bar'));
      await ui.capture('code-preview-overview', { locator: panel });
      await page.locator('#agent-bot-goal-tab-progress').click();
      const entry = page.locator('[data-progress-entry="message:code-1"]');
      await entry.waitFor();
      const preview = entry.locator('.line-clamp-2');
      const previewText = await preview.innerText();
      assert.ok(previewText.includes('export const foo_bar = 1;'));
      assert.ok(previewText.includes('baz_qux'));
      assert.ok(!previewText.includes('```'));
      await ui.capture('code-preview-collapsed', { locator: panel });
      await entry.getByRole('button', { name: await ui.t('bots.activity.progress.expand') }).click();
      await entry.locator('[data-goal-reading]').waitFor();
      assert.ok((await entry.locator('[data-goal-reading]').innerText()).includes('foo_bar'));
      await ui.capture('code-preview-expanded', { locator: panel });
      return;
    }
    const tabs = await page.getByRole('tab').allTextContents();
    assert.equal(tabs.length, 4);
    assert.ok(tabs[0].includes(await ui.t('bots.activity.tabs.overview')));
    assert.ok(tabs[1].includes(await ui.t('bots.activity.tabs.tasks')));
    assert.ok(tabs[2].includes(await ui.t('bots.activity.tabs.materials')));
    assert.ok(tabs[3].includes(await ui.t('bots.activity.tabs.progress')));
    assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    await page.getByRole('button', { name: await ui.t('bots.activity.overview.viewResult') }).waitFor();
    const overviewText = await page.getByTestId('agent-bot-goal-overview').innerText();
    for (const label of ['A/work/…/sync/docs', 'B/work/…/sync/docs', 'A/data/…/sync/docs', 'B/data/…/sync/docs']) {
      assert.ok(overviewText.includes(label));
    }
    await ui.capture('overview', { locator: panel });
    const overviewMaterials = [
      ['/A/work/sync/docs/report.md', 'A/work/…/sync/docs'],
      ['/B/work/sync/docs/report.md', 'B/work/…/sync/docs'],
      ['/A/data/sync/docs/report.md', 'A/data/…/sync/docs'],
      ['/B/data/sync/docs/report.md', 'B/data/…/sync/docs'],
    ];
    for (const [path, label] of overviewMaterials.slice(2)) {
      const row = page.locator(`[data-overview-material="${path}"]`);
      await row.scrollIntoViewIfNeeded();
      const box = await row.boundingBox();
      const panelBox = await panel.boundingBox();
      assert.ok(box && panelBox && box.y >= panelBox.y && box.y + box.height <= panelBox.y + panelBox.height);
      const text = await row.innerText();
      assert.ok(text.includes('report.md') && text.includes(label));
      if (path.startsWith('/B/')) assert.ok(!text.includes('A/data/…/sync/docs'));
    }
    await ui.capture('overview-materials-scrolled', { locator: panel });

    await page.locator('#agent-bot-goal-tab-progress').click();
    const resultItem = page.locator('[data-progress-entry="message:result-1"]');
    await resultItem.waitFor();
    const preview = resultItem.locator('.line-clamp-2');
    const previewText = await preview.innerText();
    assert.ok(!previewText.includes('**'));
    assert.ok(!previewText.includes('\n- '));
    const collapsedBox = await preview.boundingBox();
    assert.ok(collapsedBox && collapsedBox.height <= 56);
    await ui.capture('progress-collapsed', { locator: panel });

    await resultItem.getByRole('button', { name: await ui.t('bots.activity.progress.expand') }).click();
    const reading = resultItem.locator('[data-goal-reading]');
    await reading.waitFor();
    assert.ok(await reading.locator('strong').count() >= 1);
    assert.ok(await reading.locator('ul li').count() >= 3);
    assert.ok(await reading.locator('code').count() >= 1);
    const readingText = await reading.innerText();
    assert.ok(!readingText.includes('**'));
    assert.ok(!readingText.includes('\n- '));
    const readingStyle = await reading.evaluate((node) => {
      const paragraph = node.querySelector('p');
      const style = paragraph ? getComputedStyle(paragraph) : null;
      return style ? {
        fontSize: style.fontSize,
        lineHeight: parseFloat(style.lineHeight) / parseFloat(style.fontSize),
      } : null;
    });
    assert.equal(readingStyle?.fontSize, '14px');
    assert.ok((readingStyle?.lineHeight ?? 0) >= 1.7, JSON.stringify(readingStyle));
    await ui.capture('progress-expanded', { locator: panel });
    await resultItem.getByRole('button', { name: await ui.t('bots.activity.progress.collapse') }).click();
    assert.equal(await resultItem.locator('[data-goal-reading]').count(), 0);

    const progressRoot = page.locator('#agent-bot-goal-panel-progress');
    await progressRoot.locator('button[aria-expanded]').first().click();
    assert.equal(await resultItem.count(), 0);
    await progressRoot.locator('button[aria-expanded]').first().click();
    assert.equal(await resultItem.count(), 1);

    await page.locator('[data-progress-filter="key"]').click();
    assert.equal(await page.locator('[data-progress-entry="message:user-1"]').count(), 0);
    assert.equal(await resultItem.count(), 1);
    await page.locator('[data-progress-filter="all"]').click();
    assert.equal(await page.locator('[data-progress-entry="message:user-1"]').count(), 1);

    await page.getByRole('button', { name: await ui.t('bots.activity.progress.loadEarlier') }).click();
    await page.getByText(await ui.t('bots.activity.progress.allLoaded', { count: 7 })).waitFor();
    assert.equal(await progressRoot.locator('section').count(), 4);
    await ui.capture('progress-all-loaded', { locator: panel });

    await page.locator('#agent-bot-goal-tab-materials').click();
    const search = page.getByPlaceholder(await ui.t('bots.activity.files.search'));
    await search.fill('report.md');
    await page.getByText(await ui.t('bots.activity.files.found', { count: 4 })).waitFor();
    const rows = page.locator('[data-material-path]');
    assert.equal(await rows.count(), 4);
    const rowTexts = await rows.allInnerTexts();
    for (const [index, label] of ['A/work/…/sync/docs', 'B/work/…/sync/docs', 'A/data/…/sync/docs', 'B/data/…/sync/docs'].entries()) {
      assert.ok(rowTexts[index].includes('report.md') && rowTexts[index].includes(label));
    }
    assert.equal(new Set(rowTexts.map(text => text.split('\n').slice(1, 2).join(''))).size, 4);
    await ui.capture('materials-search', { locator: panel });
    await search.fill('');
    await page.getByRole('button', { name: new RegExp(await ui.t('bots.activity.files.types.image')) }).click();
    await page.getByText(await ui.t('bots.activity.files.found', { count: 1 }), { exact: false }).waitFor();
    assert.equal(await rows.count(), 1);
    assert.ok((await rows.first().innerText()).includes('新希望猪源列表.png'));
    await page.getByText(await ui.t('bots.activity.files.clearFilter')).click();
    await page.getByText(await ui.t('bots.activity.files.grouped', { count: 8 })).waitFor();

    await page.locator('#agent-bot-goal-tab-tasks').click();
    const region = page.getByRole('region', { name: await ui.t('bots.activity.relatedTasks') });
    await region.waitFor();
    const sessionRows = region.locator('[data-session-id]');
    assert.equal(await sessionRows.count(), 4);
    await region.getByRole('button', { name: await ui.t('bots.activity.tasks.expandDone', { count: 2 }) }).click();
    assert.equal(await sessionRows.count(), 6);
    await ui.capture('tasks', { locator: panel });
    await region.getByRole('button', { name: await ui.t('bots.activity.tasks.viewConversation') }).click();
    assert.equal(await page.getByTestId('opened').textContent(), 'conversation');
  },
};
