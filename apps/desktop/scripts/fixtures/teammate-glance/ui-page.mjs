import assert from 'node:assert/strict';
import { chatActionsInContent, checkChatActionPlacement, checkHeaderIconStates, readHeaderIconStyle } from '../header-icon-states.mjs';

const data = 'window.__uiPage.ctx';
const now = Date.now();

export default {
  name: 'teammate-glance',
  entry: './glance-fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'BotSessionContentHeader, BotGlancePopover (computers, Agent Bot activities, tasks, outputs), Radix popover/menu, theme and translations',
  notCovered:
    'Stored background-task data, cloud companion home switching, remote teammates over device-link, opening files',
  stubs: {
    'src/renderer/features/device-link/refreshRemoteSessions': { partial: `export const refreshRemoteDeviceSessions=async()=> 'done';` },
    'src/renderer/hooks/useCCSessions': { partial: `const tasks=[{id:'task-1',title:'整理项目反馈',status:'active',updatedAt:'2026-10-28T10:00:00Z'}, {id:'task-2',title:'完善手机任务入口',status:'active',updatedAt:'2026-10-28T09:00:00Z'}, {id:'task-archive',title:'已归档的原任务',status:'archived',updatedAt:'2026-10-27T09:00:00Z'}];export const useCCSessions=()=>({sessions:${data}.case==='new'?[]:tasks});export const useCCSessionById=id=>useCCSessions().sessions.find(task=>task.id===id);` },
    'src/renderer/features/bots/botFollowScopes': { partial: `export const useTaskCreatorIndex=()=>new Map(['task-1','task-2','task-archive'].map(id=>[JSON.stringify([null,id]),new Set([JSON.stringify(['teammate','cindy'])])]));` },
    'src/renderer/contexts/PrRefsContext': { partial: `export const usePrRefsForSession=()=>[]; export const usePrRefsForSessions=ids=>ids.length?[{sessionId:'task-1',owner:'example',repo:'app',prNumber:42,lastSeenAt:${now + 1}}]:[]; export const usePrStatuses=()=>({statuses:new Map([['example/app#42',{ok:true,status:'merged',title:'修复伙伴任务的跨设备入口'}]]),successfulStatuses:new Map()}); const registerPrConsumer=()=>()=>{}; export const usePrActions=()=>({registerPrConsumer});` },
    'src/renderer/lib/sessionAttentionStore': { partial: `export const useSessionAttentionKind=id=>id==='task-1'?'done':undefined;` },
    'src/renderer/features/bots/botStore': {
      partial: `export const useBotProfiles=()=>${data}.case==='new'?[]:[{id:'cindy-default',name:'Cindy',templateId:'cindy',status:'active',sessionId:'chat-1'}];export const useBotUnreadCounts=()=>({});`,
    },
    'src/renderer/features/bots/useRemoteBots': { partial: `export const useRemoteCindyIds=()=>new Set(); export const useRemoteBots=()=>${data}.case==='new'?[]:[
      {id:'cindy-default',name:'Cindy',deviceId:'mini',deviceName:'Mac-mini',online:true,sessionId:'r1',avatar:'',status:'active',lastReplyAt:20,readAt:10},
      {id:'cindy-default',name:'Cindy',deviceId:'mbp',deviceName:'Chris-MBP-M5',online:false,sessionId:'r2',avatar:'',status:'active'},
      {id:'cindy-default',name:'Cindy',deviceId:'imac',deviceName:'Office iMac',online:false,sessionId:'r3',avatar:'',status:'active'}]; export { useRemoteBots as readRemoteBots };` },
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      { partial: "export const useDeviceLinkDeviceList=()=>[{deviceId:'self',name:'Mac-Studio',isSelf:true}];" },
    'src/renderer/features/bots/botDelegationHistory': `export const useBotDelegationRecords=()=>${data}.case==='new'?[]:[
      {id:'d1',requestingBotId:'cindy-default',status:'completed',title:'October growth report',childSessionId:'c1',completedAt:${now},updatedAt:${now},
       artifacts:[{path:'reports/October growth report.docx',absolutePath:'/w/reports/October growth report.docx',status:'added'},{path:'src/app.ts',status:'modified'}]},
      {id:'d2',requestingBotId:'cindy-default',status:'completed',title:'Studio local capabilities',childSessionId:'c2',completedAt:${now - 86_400_000},updatedAt:${now - 86_400_000},
       artifacts:[{path:'Studio capabilities.pdf',absolutePath:'/w/Studio capabilities.pdf',status:'added'},{path:'feedback.xlsx',absolutePath:'/w/feedback.xlsx',status:'added'},{path:'tray.png',absolutePath:'/w/tray.png',status:'added'}]}]; export const useBotDelegationRecord=(sessionId,delegationId)=>({row:sessionId?useBotDelegationRecords().find(record=>record.id===delegationId)??null:null,resolved:Boolean(sessionId),stale:false});`,
  },
  cases: {
    default: { about: 'Cindy on several computers, finished deliverables' },
    new: { about: 'Empty teammate: only Computers; no outputs' },
    activity: { about: 'Attributed recent tasks, unread result and true PR title' },
    'partner-picker': { about: 'Regular partner session picker with a docked sidebar' },
    'agent-duplex': { about: 'Agent Bot activity pages, internal scrolling, and activity archive and restore' },
    'execution-header': { about: 'Current task title with a live picker in wide and narrow breadcrumb headers' },
    'activity-closeout-header': { about: 'Activity title, actions and closeout status in a narrow detail panel' },
    'header-icons': { about: 'Complete local private-chat action row: colours, pointer and keyboard states' },
    'header-remote': { about: 'Shared remote private-chat header retains its two permitted actions' },
    'header-no-session': { about: 'Private chat without a main session keeps settings and group entry' },
    'header-busy': { about: 'Actual pending group invitation disables only its own private-chat entry' },
  },
  async ready(page) {
    await page.getByTestId('bot-session-content-header').waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'execution-header') {
      const wide = page.getByTestId('execution-header-922');
      const narrow = page.getByTestId('execution-header-320');
      const selected = page.getByTestId('selected-execution');
      const title = 'Agent Bot三层结构与标签优化方案';
      const trigger = narrow.getByTitle(title);
      await trigger.waitFor();
      await ui.capture('execution-wide', { locator: wide });
      await ui.capture('execution-narrow', { locator: narrow });
      await trigger.hover();
      const next = page.getByRole('dialog').getByText(/^检查桌面端活动与任务切换/);
      await next.hover();
      assert.equal(await selected.textContent(), '');
      await next.click();
      assert.equal(await selected.textContent(), 'task-2');
      for (const header of [wide, narrow]) {
        const task = header.getByTitle(/^检查桌面端活动与任务切换/);
        await task.waitFor();
        assert.ok(await header.evaluate(node => node.scrollWidth <= node.clientWidth));
        assert.ok(await task.evaluate(node => node.offsetWidth >= 150 && node.title === node.textContent));
      }
      assert.ok(await narrow.getByTitle(/^检查桌面端活动与任务切换/).evaluate(node => node.offsetHeight > 28));
      await ui.capture('execution-long', { locator: narrow });
      await narrow.getByTitle('Agent Bot 三层结构与标签精简').click();
      assert.equal(await selected.textContent(), 'parent');
      await wide.getByTitle('工作', { exact: true }).click();
      assert.equal(await selected.textContent(), 'main');
      return;
    }
    if (ui.case === 'activity-closeout-header') {
      const header = page.getByTestId('agent-bot-activity-header');
      const title = header.getByRole('heading');
      const closeout = header.getByRole('button', { name: await ui.t('bots.activity.closeoutRetry') });
      const archive = header.getByRole('button', { name: await ui.t('bots.activity.archive') });
      const supplement = header.getByRole('button', { name: await ui.t('bots.duplex.supplementHere') });
      const status = header.getByRole('button', { name: await ui.t('bots.activity.inspectStatus') });
      const results = header.getByRole('button', { name: await ui.t('bots.activity.inspectResults') });
      const reason = header.getByText(await ui.t('bots.activity.closeoutFailure.inspection'));
      await reason.waitFor({ state: 'visible' });
      const [titleBox, closeoutBox, archiveBox, reasonBox, headerBox, supplementBox] = await Promise.all(
        [title, closeout, archive, reason, header, supplement].map(locator => locator.boundingBox()));
      assert.ok(titleBox.width >= 200 && titleBox.y + titleBox.height <= archiveBox.y);
      assert.ok(reasonBox.y >= closeoutBox.y + closeoutBox.height);
      assert.ok(await title.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis'));
      assert.ok(closeoutBox.x + closeoutBox.width <= supplementBox.x && supplementBox.x + supplementBox.width <= headerBox.x + headerBox.width);
      const trigger = header.getByRole('button', { name: await ui.t('bots.activity.executionSessions') });
      const selected = page.getByTestId('selected-execution');
      await trigger.hover();
      const picker = page.getByRole('dialog', { name: await ui.t('bots.activity.executionSessions') });
      const second = picker.getByText('检查桌面端的活动导航和任务选择器');
      await second.hover();
      assert.equal(await selected.textContent(), '');
      await ui.capture('execution-picker', { locator: picker });
      await second.click();
      assert.equal(await selected.textContent(), 'task-2');
      await status.click();
      assert.equal(await status.getAttribute('aria-expanded'), 'true');
      await results.click();
      assert.equal(await results.getAttribute('aria-expanded'), 'true');
      await supplement.click();
      assert.equal(await page.getByRole('textbox', { name: '活动补充输入' }).evaluate(node => document.activeElement === node), true);
      await ui.capture('activity-closeout-header', { locator: header });
      await closeout.click();
      const restore = header.getByRole('button', { name: await ui.t('bots.activity.restore') });
      await restore.waitFor({ state: 'visible' });
      assert.equal(await supplement.count(), 0);
      await results.waitFor({ state: 'visible' });
      await restore.click();
      await archive.waitFor({ state: 'visible' });
      return;
    }
    if (ui.case.startsWith('header-')) {
      const header = page.getByTestId(chatActionsInContent(ui) ? 'bot-chat-content-actions' : 'bot-session-content-header');
      const add = page.getByRole('button', { name: await ui.t('bots.groupChat.addFromChat.triggerFor', { name: 'Cindy' }), exact: true, includeHidden: true });
      const glance = page.getByTestId('bot-glance-button');
      const settings = page.getByRole('button', { name: await ui.t('bots.settings'), exact: true });
      if (ui.case === 'header-busy') {
        const initial = await readHeaderIconStyle(add);
        await add.click();
        const existing = page.getByRole('menuitem', { name: await ui.t('bots.groupChat.addFromChat.existingGroup'), exact: true });
        await existing.focus();
        await page.keyboard.press('ArrowRight');
        await page.getByRole('menuitem', { name: 'UI 验证群', exact: true }).click();
        await page.waitForFunction(() => typeof window.__finishHeaderJoin === 'function');
        assert.equal(await add.isDisabled(), true);
        await add.hover();
        const disabled = await readHeaderIconStyle(add);
        assert.equal(disabled.color, initial.color);
        assert.equal(disabled.background, initial.background, 'disabled action has no hover paint');
        assert.ok(disabled.opacity < initial.opacity, 'pending action retains its disabled cue');
        await ui.capture('header-invitation-disabled', { locator: header });
        await page.evaluate(() => window.__finishHeaderJoin());
        await page.waitForFunction(element => !element.disabled, await add.elementHandle());
        await ui.capture('header-invitation-restored', { locator: header });
        return;
      }
      const controls = [
        ...(ui.case !== 'header-remote' ? [add] : []),
        ...(ui.case !== 'header-no-session' ? [glance] : []), settings,
      ];
      assert.equal(await add.count(), ui.case === 'header-remote' ? 0 : 1);
      assert.equal(await glance.count(), ui.case === 'header-no-session' ? 0 : 1);
      await checkChatActionPlacement(page, ui, controls);
      const states = await checkHeaderIconStates(page, ui, { controls, header, widths: controls.map(() => 28) });
      if (ui.case !== 'header-remote') {
        await add.click();
        await page.getByRole('menu').waitFor();
        await page.mouse.move(0, 0);
        const selected = await readHeaderIconStyle(add);
        assert.equal(selected.color, states.hover[0].color, 'open group menu keeps the selected foreground after the pointer leaves');
        assert.equal(selected.background, states.hover[0].background, 'open group menu keeps the selected face');
        assert.notEqual(selected.background, states.default[0].background, 'selected group menu is visibly painted');
        await ui.capture('header-group-menu-open', { locator: header });
        await page.keyboard.press('Escape');
      }
      if (ui.case !== 'header-no-session') {
        await glance.click();
        await page.getByTestId('bot-glance-popover').waitFor();
        assert.equal(await glance.getAttribute('aria-expanded'), 'true');
        assert.equal((await readHeaderIconStyle(glance)).color, states.hover[0].color, 'open glance keeps its selected foreground');
        await ui.capture('header-glance-open', { locator: header });
        await page.keyboard.press('Escape');
        await page.waitForFunction(element => element === document.activeElement, await glance.elementHandle());
        assert.equal(await glance.evaluate(element => element === document.activeElement), true, 'closing returns focus to the same trigger');
      }
      await settings.click();
      await page.waitForFunction(() => document.querySelector('[data-testid="header-route"]').textContent === '?settings=1');
      return;
    }
    const button = page.getByTestId('bot-glance-button');
    const popover = page.getByTestId('bot-glance-popover');
    if (ui.case === 'partner-picker') {
      await button.hover();
      const first = popover.getByText('整理项目反馈', { exact: true });
      await first.waitFor();
      await popover.getByText(await ui.t('bots.activity.viewAll')).waitFor();
      await ui.capture('partner-picker', { locator: popover });
      await popover.getByLabel(await ui.t('bots.activity.search')).fill('手机');
      await popover.getByText('完善手机任务入口').waitFor();
      assert.equal(await first.count(), 0);
      return;
    }
    if (ui.case === 'agent-duplex') {
      await button.hover();
      await popover.waitFor();
      const choice = popover.getByText('确认客户反馈的分类');
      await choice.hover();
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      await ui.capture('activity-picker', { locator: popover });
      await page.mouse.move(0, 0);
      await popover.waitFor({ state: 'hidden' });
      await button.hover();
      await popover.waitFor();
      await button.click();
      await page.mouse.move(0, 0);
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      const search = popover.getByLabel(await ui.t('bots.activity.search'), { exact: true });
      await search.fill('发布日志');
      assert.equal(await choice.count(), 0);
      await popover.getByText('核对发布日志').waitFor();
      await popover.getByText(await ui.t('bots.activity.viewAll')).click();
    } else {
      await button.click();
    }
    await popover.waitFor();
    if (ui.case === 'agent-duplex') {
      await popover.getByText('确认客户反馈的分类').waitFor();
      const activities = popover.locator('section').filter({
        has: page.getByRole('heading', { name: await ui.t('bots.activity.title'), exact: true }),
      });
      const rows = activities.locator('[data-agent-activity-state]');
      assert.equal(await button.locator('[data-agent-activity-badge="waiting"]').textContent(), '2');
      assert.deepEqual(await rows.evaluateAll(nodes =>
        nodes.map(node => node.getAttribute('data-agent-activity-state'))),
        ['waiting', 'running', 'completed', 'completed', 'completed']);
      const phases = ['waiting', 'working', 'completed', 'completed', 'completed'];
      const phaseEdges = await Promise.all(phases.map(async (phase, index) => {
        const label = rows.nth(index).getByText(await ui.t(`bots.activity.phase.${phase}`), { exact: true });
        return label.evaluate(node => {
          const { x, width } = node.getBoundingClientRect();
          return { right: x + width, clipped: node.scrollWidth > node.clientWidth };
        });
      }));
      assert.ok(phaseEdges.every(({ right, clipped }) => !clipped && Math.abs(right - phaseEdges[0].right) < 1),
        'activity statuses share their right edge and remain fully visible');
      const countBadges = await Promise.all([1, 2].map(async (count, index) => {
        const badge = rows.nth(index * 2).getByRole('img', { name: await ui.t('bots.activity.executionSessionCount', { count }), exact: true });
        assert.equal(await badge.textContent(), String(count));
        const box = await badge.boundingBox();
        return box.x + box.width;
      }));
      assert.ok(Math.abs(countBadges[0] - countBadges[1]) < 1, 'execution badges share their right edge');
      assert.equal(await rows.nth(1).getByRole('img').count(), 0, 'zero executions have no badge');
      const longTitle = rows.nth(2).getByText('汇总这周的回归结果并核对各项目的发布记录和待办事项', { exact: true });
      assert.equal(await longTitle.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis'), true,
        'the long activity title truncates');
      const supplement = rows.first().getByRole('button', { name: await ui.t('bots.duplex.supplementTo', { title: '确认客户反馈的分类' }) });
      const [supplementBox, rowBox] = await Promise.all([supplement.boundingBox(), rows.first().boundingBox()]);
      assert.ok(Math.abs(supplementBox.x + supplementBox.width - rowBox.x - rowBox.width) < 1,
        'the supplement action stays at the right edge');
      assert.equal(await popover.getByText('整理项目反馈', { exact: true }).count(), 0);
      assert.equal(await popover.getByText('完善手机任务入口', { exact: true }).count(), 1);
      const showMore = activities.getByRole('button', { name: await ui.t('bots.glance.showMore'), expanded: false, exact: true });
      const showLess = activities.getByRole('button', { name: await ui.t('bots.glance.showLess'), expanded: true, exact: true });
      const list = activities.getByTestId('bot-glance-activity-list');
      const measureList = () => list.evaluate(node => ({
        height: node.clientHeight, content: node.scrollHeight, top: node.scrollTop,
      }));
      await showMore.waitFor();
      assert.equal(await rows.count(), 5);
      assert.equal(await showLess.count(), 0);
      assert.deepEqual(await measureList(), { height: 160, content: 160, top: 0 });
      await ui.capture('activities-page-1', { locator: popover });
      await showMore.click();
      await showLess.waitFor();
      assert.equal(await rows.count(), 10);
      assert.deepEqual(await measureList(), { height: 320, content: 320, top: 0 });
      await ui.capture('activities-page-2', { locator: popover });
      await showMore.click();
      assert.equal(await rows.count(), 15);
      const third = await measureList();
      assert.equal(await list.evaluate(node => getComputedStyle(node).maxHeight), '320px');
      assert.ok(third.height <= 320 && third.content === 480 && third.top === 0, 'page three scrolls the entire list within ten rows');
      if (ui.viewport.height >= 960) assert.equal(third.height, 320, 'the list uses all ten rows when the viewport has room');
      const [listBox, moreBox, lessBox, activeBox] = await Promise.all([
        list.boundingBox(), showMore.boundingBox(), showLess.boundingBox(), rows.first().boundingBox(),
      ]);
      assert.ok(Math.abs(activeBox.y - listBox.y) < 1, 'active rows start at the top of the activity scroller');
      assert.ok(moreBox.y >= listBox.y + listBox.height - 1, 'pagination actions stay below the activity scroller');
      assert.equal(moreBox.y, lessBox.y, 'both pagination actions share a footer row');
      assert.ok(await popover.evaluate(node => node.scrollHeight <= node.clientHeight + 1), 'the activity scroller fits the available card height');
      const popoverBox = await popover.boundingBox();
      assert.ok(popoverBox.y >= 0 && popoverBox.y + popoverBox.height <= ui.viewport.height + 1, 'the card fits inside the viewport');
      await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
      assert.ok((await measureList()).top > 0);
      assert.ok((await rows.first().boundingBox()).y < listBox.y, 'active rows scroll together with the rest of the list');
      assert.equal((await showLess.boundingBox()).y, lessBox.y, 'the footer stays in place while the activity list scrolls');
      await ui.capture('activities-page-3-scroll', { locator: popover });
      await showMore.click();
      assert.equal(await rows.count(), 20);
      assert.equal(await showMore.count(), 0);
      assert.equal((await measureList()).height, third.height, 'the activity viewport stays fixed for further pages');
      await showLess.click();
      await showMore.waitFor();
      assert.equal(await rows.count(), 5);
      assert.equal(await showLess.count(), 0);
      assert.deepEqual(await measureList(), { height: 160, content: 160, top: 0 });
      await ui.capture('activities-collapsed', { locator: popover });
      const historicalTitle = '更新测试说明';
      const failedTitle = '梳理上周待办';
      const historyToggle = activities.getByRole('button', { name: await ui.t('bots.activity.archiveHistory'), exact: true });
      const archive = await ui.t('bots.activity.archive');
      const archivedLabel = await ui.t('bots.activity.archived');
      const failedPhaseLabel = await ui.t('bots.activity.phase.failed');
      const failedArchivedDetail = await ui.t('bots.activity.archivedStatusDetail', { phase: failedPhaseLabel });
      const restore = await ui.t('bots.activity.restore');
      assert.equal(await list.locator('[data-agent-activity-state="running"]').getByRole('button', { name: archive, exact: true }).count(), 0);
      await list.locator('[data-agent-activity-state]').filter({ hasText: historicalTitle }).getByRole('button', { name: archive, exact: true }).click();
      await list.getByText(historicalTitle, { exact: true }).waitFor({ state: 'hidden' });
      await historyToggle.click();
      const archivedList = activities.getByTestId('bot-glance-archived-activity-list');
      const archivedRow = archivedList.locator('[data-agent-activity-state]').filter({ hasText: historicalTitle });
      await archivedRow.getByRole('button', { name: restore, exact: true }).waitFor();
      assert.equal(await archivedRow.getAttribute('data-agent-activity-archived'), 'true');
      await archivedRow.getByText(archivedLabel, { exact: true }).waitFor();
      await archivedRow.getByRole('button', { name: restore, exact: true }).click();
      await list.getByText(historicalTitle, { exact: true }).waitFor();
      await activities.getByText(await ui.t('bots.activity.archiveEmpty'), { exact: true }).waitFor();
      const closeout = await ui.t('bots.activity.closeout');
      await list.locator('[data-agent-activity-state]').filter({ hasText: historicalTitle })
        .getByRole('button', { name: closeout, exact: true }).click();
      await list.getByText(historicalTitle, { exact: true }).waitFor({ state: 'hidden' });
      await archivedList.getByText(historicalTitle, { exact: true }).waitFor();
      await showMore.click();
      await list.locator('[data-agent-activity-state="failed"]').filter({ hasText: failedTitle })
        .getByRole('button', { name: archive, exact: true }).click();
      await list.getByText(failedTitle, { exact: true }).waitFor({ state: 'hidden' });
      const failedArchivedRow = archivedList.locator('[data-agent-activity-state="failed"]').filter({ hasText: failedTitle });
      await failedArchivedRow.getByRole('button', { name: restore, exact: true }).waitFor();
      assert.equal(await failedArchivedRow.getAttribute('data-agent-activity-archived'), 'true');
      const failedStatus = failedArchivedRow.getByText(archivedLabel, { exact: true });
      await failedStatus.waitFor();
      assert.equal(await failedStatus.getAttribute('aria-label'), failedArchivedDetail);
      assert.equal(await failedArchivedRow.getByText(failedPhaseLabel, { exact: true }).count(), 0);
      const archivedStatusEdges = await Promise.all([
        archivedRow.getByText(archivedLabel, { exact: true }),
        failedStatus,
      ].map(label => label.evaluate(node => {
        const { x, width } = node.getBoundingClientRect();
        return { right: x + width, clipped: node.scrollWidth > node.clientWidth };
      })));
      assert.ok(archivedStatusEdges.every(({ right, clipped }) => !clipped && Math.abs(right - archivedStatusEdges[0].right) < 1),
        'archived statuses share their right edge and remain fully visible');
      await failedStatus.hover();
      await page.getByRole('tooltip', { name: failedArchivedDetail }).waitFor();
      await ui.capture('archived-activity', { locator: popover });
      return;
    }
    if (ui.case !== 'new') {
      const unread = page.getByTestId('bot-glance-computer').getByLabel(await ui.t('bots.devicePicker.unread'));
      assert.equal(await unread.count(), 1, 'remote computer exposes one unread indicator');
      const colors = await unread.evaluate(node => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--bot-unread-bg)';
        node.append(probe);
        const result = [getComputedStyle(node).backgroundColor, getComputedStyle(probe).backgroundColor];
        probe.remove();
        return result;
      });
      assert.equal(colors[0], colors[1], 'computer unread retains the production blue');
    }
    if (ui.case === 'new') {
      assert.equal(await page.getByTestId('bot-glance-output').count(), 0, 'no outputs block');
      assert.equal(await page.getByTestId('bot-glance-computer').count(), 1, 'only this computer');
      await ui.capture('open');
      return;
    }
    if (ui.case === 'activity') {
      assert.equal(await page.getByTestId('bot-glance-task').count(), 2);
      assert.equal(await page.getByTestId('bot-glance-pr').count(), 1);
      assert.equal(await popover.getByText('已归档的原任务').count(), 0);
      await ui.capture('open');
      await popover.getByText(await ui.t('bots.historyTitle')).click();
      await popover.getByText('已归档的原任务').waitFor();
      await ui.capture('history');
      return;
    }
    assert.equal(await popover.locator('[data-testid="bot-glance-output"], [data-testid="bot-glance-pr"]').count(), 3, 'three mixed outputs before Show more');
    assert.equal(await page.getByTestId('bot-glance-computer').count(), 2, 'offline computers folded');
    const box = await popover.boundingBox();
    assert.ok(box.width <= 360 && box.x + box.width <= ui.viewport.width, 'popover stays inside the window');
    assert.ok(box.y >= 0 && box.y + box.height <= ui.viewport.height + 1, 'popover uses available height without leaving the window');
    await ui.capture('open');
  },
};
