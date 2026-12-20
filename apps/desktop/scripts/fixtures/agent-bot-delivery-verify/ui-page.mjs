import assert from 'node:assert/strict';

const longGoalTitle = '排查旧目标归档链路并补齐全部历史记录的可追溯信息以及重新验证交付流程与资源回收记录，随后汇总全部未合并工作树、保留交付文件并逐项复核遗留事项与后续跟进安排';
const longOwnedTitle = '整理旧目标并保留全部交付文件、未合并工作树与待复核记录，等待确认后再统一归档并核对所有关联目标与历史消息';
const longAssistantTitle = '核验执行结果并整理当前归属目标与后续跟进事项，保留所有交付证据和临时资源清单以及尚未完成的确认流程与归档准备记录';

export default {
  name: 'agent-bot-delivery-verify',
  entry: './fixture.tsx',
  viewport: { width: 860, height: 800 },
  stubs: {
    'src/renderer/features/right-sidebar/lib/openTopicTab': `export const openDmThreadTab = async (state) => { window.__openedActivity = state; };
export const toggleBotActivityTab = async () => {};
export const openGroupThreadTab = async () => {};
export const openGroupThreadListTab = async () => {};`,
  },
  real: 'MessageStream, UserMessage, AssistantMessage, AgentBotUserActivityFooter, AgentBotGoalReference, AgentBotActivityReference, real translations and theme tokens',
  notCovered: 'Live IPC persistence, real activity tab rendering, and real model routing; covered by unit tests',
  cases: {
    default: { about: 'Referenced goal above input and sent message, hover-revealed action and target row below bubbles, long titles and click locating' },
    closeout: { about: 'Execution task conversation hides synthetic closeout instruction while keeping real user and result messages' },
    'pending-reply': { about: 'Only confirmed replies appear and late goals preserve both action rows' },
  },
  async check(page, ui) {
    if (ui.case === 'pending-reply') {
      const pendingInputId = 'buddy-parallel:22222222-2222-2222-2222-222222222222';
      const pending = page.locator('[data-agent-bot-pending-reply]');
      const bubble = page.locator('[data-bot-reply-bubble]');
      const quote = page.locator('[data-bot-reply-target]');
      await pending.waitFor();
      await page.evaluate(() => window.__emitPendingReplyPreview('未确认'));
      await ui.capture('waiting');
      assert.equal(await pending.textContent(), await ui.t('bots.duplex.generatingReply'));
      assert.equal(await bubble.count(), 0);
      assert.equal(await quote.count(), 0);
      assert.equal(await page.getByText('未确认').count(), 0);
      await page.evaluate(() => window.__finishPendingReply());
      await bubble.waitFor();
      assert.equal(await pending.count(), 0);
      assert.equal(await quote.getAttribute('data-bot-reply-target'), pendingInputId);
      assert.ok((await bubble.innerText()).includes('我会先核对。'));
      const user = page.locator(`[data-message-client-id="${pendingInputId}"]`);
      const reply = page.locator(`[data-message-client-id="buddy-parallel-answer:${pendingInputId}"]`);
      const positions = async row => {
        const boxes = [];
        for (const key of ['copy', 'reply', 'moreActions']) {
          const button = row.getByRole('button', { name: await ui.t('chat.messageActionBar.' + key), exact: true });
          boxes.push(await button.boundingBox({ timeout: 3000 }));
        }
        return boxes;
      };
      await bubble.hover();
      await ui.capture('confirmed');
      const userBoxes = await positions(user);
      const replyBoxes = await positions(reply);
      const target = reply.locator('[data-agent-bot-activity-footer] button');
      assert.equal(await target.count(), 0);
      await page.evaluate(() => window.__launchGoal());
      await target.waitFor();
      await ui.capture('goal');
      assert.deepEqual(await positions(user), userBoxes);
      assert.deepEqual(await positions(reply), replyBoxes);
      assert.ok((await target.boundingBox()).x >= replyBoxes[2].x + replyBoxes[2].width);
      assert.ok((await user.locator('[data-agent-bot-activity-footer] button').boundingBox()).x < userBoxes[0].x);
      await target.click();
      assert.equal(await page.evaluate(() => window.__openedActivity?.rootClientId), 'async-goal');
      return;
    }
    if (ui.case === 'closeout') {
      await page.locator('[data-message-client-id="normal-user"]').waitFor();
      assert.ok((await page.locator('[data-message-client-id="normal-user"]').innerText()).includes('请核验并交付'));
      await page.locator('[data-message-client-id="assistant-result"]').waitFor();
      assert.ok((await page.locator('[data-message-client-id="assistant-result"]').innerText()).includes('已核验交付内容，运行资源已释放。'));
      const bodyText = await page.locator('body').innerText();
      assert.ok(!bodyText.includes('Internal closeout instruction must stay hidden.'), 'internal closeout text is hidden');
      assert.ok(!bodyText.includes('[UI_ACTION_TRIGGER]'), 'synthetic trigger marker is hidden');
      assert.equal(await page.getByText(/查看原文|view original/i).count(), 0, 'no view-original entry exists');
      const closeoutRow = page.locator('[data-message-client-id="agent-bot-activity-closeout:fixture"]');
      if (await closeoutRow.count()) assert.equal((await closeoutRow.innerText()).trim(), '', 'closeout row keeps no visible text');
      await ui.capture('closeout-hidden');
      return;
    }

    const label = await ui.t('bots.duplex.viewActivity');
    const composerRef = page.locator('[data-fixture-composer-label] + div [data-agent-bot-goal-reference]');
    await composerRef.waitFor();
    const composerButton = composerRef.getByRole('button');
    assert.equal(await composerButton.getAttribute('title'), await ui.t('bots.duplex.supplementTo', { title: longGoalTitle }));
    const composerBox = await composerButton.boundingBox();
    assert.ok(composerBox && composerBox.width > 0 && composerBox.height > 0, 'composer reference is visible');

    const userRow = page.locator('[data-user-msg-id="referenced-message"]');
    await userRow.waitFor();
    const userRef = userRow.locator(`[data-agent-bot-goal-reference="activity-9f2c1d4e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d"]`);
    await userRef.waitFor();
    assert.equal(await userRef.getAttribute('data-agent-bot-goal-message'), 'goal-source-message');
    assert.equal(await userRef.getByRole('button').getAttribute('title'), await ui.t('bots.duplex.supplementTo', { title: longGoalTitle }));
    const bodyBox = await userRow.locator('[data-selection-quote-body]').boundingBox();
    const refBox = await userRef.boundingBox();
    assert.ok(bodyBox && refBox && refBox.y < bodyBox.y, 'reference sits above the sent message body');

    const userBubble = userRow.locator('[data-user-message-bubble]');
    const userFooter = userRow.locator('[data-agent-bot-activity-footer]');
    assert.equal(await userBubble.locator('[data-agent-bot-activity-footer]').count(), 0, 'user target entry is outside the bubble');
    assert.equal(await userFooter.evaluate(node => getComputedStyle(node).opacity), '0', 'user target entry hides until hover');
    await userBubble.hover();
    await page.waitForFunction(el => getComputedStyle(el).opacity === '1', await userFooter.elementHandle());
    assert.equal(await userFooter.evaluate(node => getComputedStyle(node).opacity), '1', 'user target entry appears on bubble hover');
    const userBubbleBox = await userBubble.boundingBox();
    const userFooterBox = await userFooter.boundingBox();
    assert.ok(userBubbleBox && userFooterBox && userFooterBox.y >= userBubbleBox.y + userBubbleBox.height - 1, 'user target entry sits below the bubble');
    const userTarget = userFooter.getByRole('button', { name: new RegExp(label) });
    assert.equal(await userTarget.getAttribute('title'), label + ' · ' + longOwnedTitle, 'user target exposes full long title on hover');
    assert.equal((await userTarget.innerText()).includes(longOwnedTitle), true);
    assert.equal(await userTarget.locator('svg').count(), 1);
    const userActionRow = userFooter.locator('xpath=../..');
    const userCopy = userActionRow.getByRole('button', { name: await ui.t('chat.messageActionBar.copy') });
    assert.ok(await userCopy.count() === 1, 'user target shares the action row');
    assert.ok((await userCopy.boundingBox()).x > (await userTarget.boundingBox()).x, 'user actions follow the target entry');

    const assistantBubble = page.locator('[data-bot-reply-bubble]');
    const assistantFooter = page.locator('[data-agent-bot-activity-footer]').last();
    assert.equal(await assistantBubble.locator('[data-agent-bot-activity-footer]').count(), 0, 'assistant target entry is outside the bubble');
    assert.equal(await assistantFooter.evaluate(node => getComputedStyle(node).opacity), '0', 'assistant target entry hides until hover');
    await assistantBubble.hover();
    await page.waitForFunction(el => getComputedStyle(el).opacity === '1', await assistantFooter.elementHandle());
    assert.equal(await assistantFooter.evaluate(node => getComputedStyle(node).opacity), '1', 'assistant target entry appears on bubble hover');
    const assistantBubbleBox = await assistantBubble.boundingBox();
    const assistantFooterBox = await assistantFooter.boundingBox();
    assert.ok(assistantBubbleBox && assistantFooterBox && assistantFooterBox.y >= assistantBubbleBox.y + assistantBubbleBox.height - 1, 'assistant target entry sits below the bubble');
    const assistantTarget = assistantFooter.getByRole('button', { name: new RegExp(label) });
    assert.equal((await assistantTarget.innerText()).includes(longAssistantTitle), true);
    assert.equal(await assistantTarget.locator('svg').count(), 1);
    assert.equal(await assistantTarget.locator('span').count(), 1);
    assert.equal(await assistantTarget.getAttribute('title'), label + ' · ' + longAssistantTitle);
    const assistantActionRow = assistantFooter.locator('xpath=../..');
    const assistantCopy = assistantActionRow.getByRole('button', { name: await ui.t('chat.messageActionBar.copy') });
    assert.ok(await assistantCopy.count() === 1, 'assistant target shares the action row');
    assert.ok((await assistantCopy.boundingBox()).x < (await assistantTarget.boundingBox()).x, 'assistant actions sit before the target entry');
    await ui.capture('main-chat');

    await composerButton.click();
    assert.equal(await page.evaluate(() => window.__locatedGoal), 'goal-source-message');
    await page.evaluate(() => { window.__locatedGoal = undefined; });
    await userRef.getByRole('button').click();
    assert.equal(await page.evaluate(() => window.__locatedGoal), 'goal-source-message');
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-message-client-id="goal-source-message"]');
      return node && getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)';
    });
    await ui.capture('located');
    await userBubble.hover();
    await userTarget.click();
    const openedUser = await page.evaluate(() => window.__openedActivity);
    assert.equal(openedUser?.rootClientId, 'owned-user-goal');
    await assistantBubble.hover();
    await assistantTarget.click();
    const openedAssistant = await page.evaluate(() => window.__openedActivity);
    assert.equal(openedAssistant?.rootClientId, 'owned-assistant-goal');
  },
};
