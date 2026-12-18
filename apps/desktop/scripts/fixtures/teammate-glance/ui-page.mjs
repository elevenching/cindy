import assert from 'node:assert/strict';
import { chatActionsInContent, checkChatActionPlacement, checkHeaderIconStates, readHeaderIconStyle } from '../header-icon-states.mjs';

export default {
  name: 'teammate-glance',
  entry: './glance-fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'BotSessionContentHeader, direct 近况 panel entry, activity title switcher and management, execution title switcher, Radix popover/menu, theme and translations',
  notCovered:
    'Stored background-task data, the full 近况 panel layout and real activity-tab navigation (covered by unit tests), cloud companion home switching, remote teammates over device-link',
  stubs: {
    'src/renderer/features/device-link/refreshRemoteSessions': { partial: `export const refreshRemoteDeviceSessions=async()=> 'done';` },
    'src/renderer/hooks/useCCSessions': { partial: `const tasks=[{id:'task-1',title:'整理项目反馈',status:'active',updatedAt:'2026-10-28T10:00:00Z'}, {id:'task-2',title:'完善手机任务入口',status:'active',updatedAt:'2026-10-28T09:00:00Z'}, {id:'task-archive',title:'已归档的原任务',status:'archived',updatedAt:'2026-10-27T09:00:00Z'}];export const useCCSessions=()=>({sessions:tasks});export const useCCSessionById=id=>useCCSessions().sessions.find(task=>task.id===id);` },
    'src/renderer/features/bots/botFollowScopes': { partial: `export const useTaskCreatorIndex=()=>new Map(['task-1','task-2','task-archive'].map(id=>[JSON.stringify([null,id]),new Set([JSON.stringify(['teammate','cindy'])])]));` },
    'src/renderer/contexts/PrRefsContext': { partial: `export const usePrRefsForSession=()=>[]; export const usePrRefsForSessions=()=>[]; export const usePrStatuses=()=>({statuses:new Map(),successfulStatuses:new Map()}); const registerPrConsumer=()=>()=>{}; export const usePrActions=()=>({registerPrConsumer});` },
    'src/renderer/lib/sessionAttentionStore': { partial: `export const useSessionAttentionKind=()=>undefined;` },
    'src/renderer/features/bots/botStore': {
      partial: `export const useBotProfiles=()=>[{id:'cindy-default',name:'Cindy',templateId:'cindy',status:'active',sessionId:'chat-1',sessions:[{id:'chat-1',role:'canonical'}]},{id:'agent-panel',name:'工作',status:'active',sessions:[],capabilities:{workMode:'agent-duplex'}}];export const useBotUnreadCounts=()=>({});`,
    },
    'src/renderer/features/bots/useRemoteBots': { partial: `export const useRemoteCindyIds=()=>new Set(); export const useRemoteBots=()=>[]; export { useRemoteBots as readRemoteBots };` },
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      { partial: "export const useDeviceLinkDeviceList=()=>[{deviceId:'self',name:'Mac-Studio',isSelf:true}];" },
    'src/renderer/features/bots/botDelegationHistory': { partial: 'export const useBotDelegationRecords=()=>[];' },
    'src/renderer/features/bots/companionCloudStore': {
      partial: "export const useCompanionCloud=()=>({enabled:false,actors:[],selfDeviceId:null});",
    },
    'src/renderer/features/bots/BotHomeComputerSetting': {
      partial: `export const HomeSwitchConfirm=()=>null; export const useCompanionHomeSwitch=()=>({home:'local',homeName:'Mac-Studio',choices:{mode:'ready',targets:[]},choicesFailed:false,movable:true,load:()=>{},targetName:t=>t.name,setError:()=>{},setPending:()=>{}});`,
    },
  },
  cases: {
    default: { about: 'Cindy private chat header' },
    'header-icons': { about: 'Complete local private-chat action row: colours, pointer and keyboard states; 近况 opens the right panel directly' },
    'header-remote': { about: 'Shared remote private-chat header retains its two permitted actions' },
    'header-no-session': { about: 'Private chat without a main session keeps settings and group entry' },
    'header-busy': { about: 'Actual pending group invitation disables only its own private-chat entry' },
    'header-agent-bot': { about: 'Agent Bot uses one partner panel button' },
    'partner-panel': { about: 'Agent Bot defaults to goals and keeps the task list inside the same panel' },
    'execution-header': { about: 'Execution title opens the execution switcher in wide and narrow detail headers' },
    'activity-closeout-header': { about: 'Activity title opens the switcher and back returns to the activity list while actions stay in a narrow detail panel' },
    'activity-list': { about: 'Agent Bot activity tab full list, count and archive history' },
  },
  async ready(page) {
    if (page.url().includes('/bots/cindy-default')) await page.getByTestId('bot-session-content-header').waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'partner-panel') {
      const panel = page.getByTestId('partner-panel');
      const tabs = panel.getByRole('tablist');
      const goals = tabs.getByTestId('bot-glance-subtab-goals');
      const tasks = tabs.getByTestId('bot-glance-subtab-overview');
      await panel.getByText('确认客户反馈的分类').waitFor();
      assert.equal(await tabs.getByRole('tab').count(), 4);
      assert.equal(await goals.getAttribute('aria-selected'), 'true');
      await ui.capture('goals', { locator: panel });
      await tasks.click();
      assert.equal(await tasks.getAttribute('aria-selected'), 'true');
      await ui.capture('tasks', { locator: panel });
      await goals.click();
      await panel.getByText('确认客户反馈的分类').waitFor();
      return;
    }
    if (ui.case === 'execution-header') {
      const wide = page.getByTestId('execution-header-922');
      const narrow = page.getByTestId('execution-header-320');
      const selected = page.getByTestId('selected-execution');
      const firstTitle = 'Agent Bot三层结构与标签优化方案';
      const secondTitle = '检查桌面端活动与任务切换后各伙伴的阅读位置和图文草稿是否独立保留';
      const trigger = narrow.getByTitle(firstTitle);
      await trigger.waitFor();
      await ui.capture('execution-wide', { locator: wide });
      await ui.capture('execution-narrow', { locator: narrow });
      await trigger.hover();
      const dialog = page.getByRole('dialog');
      const next = dialog.getByText(new RegExp(`^${secondTitle.slice(0, 12)}`));
      await next.hover();
      assert.equal(await selected.textContent(), 'task-1');
      assert.equal(await dialog.getByText(firstTitle, { exact: true }).count(), 1, 'task choices dedupe by session');
      await next.click();
      assert.equal(await selected.textContent(), 'task-2');
      for (const header of [wide, narrow]) {
        const task = header.getByTitle(/^检查桌面端活动与任务切换/);
        await task.waitFor();
        assert.ok(await header.evaluate(node => node.scrollWidth <= node.clientWidth));
      }
      await ui.capture('execution-long', { locator: narrow });
      await narrow.getByTitle(/^检查桌面端活动与任务切换/).click();
      await page.getByRole('dialog').getByRole('button', { name: await ui.t('bots.activity.viewAll') }).click();
      assert.equal(await page.getByTestId('opened-all').textContent(), 'all');
      return;
    }
    if (ui.case === 'activity-closeout-header') {
      const header = page.getByTestId('agent-bot-activity-header');
      const title = header.getByRole('button', { name: `${'这是一条很长的历史活动标题，用来验证窄窗口里的收尾和归档按钮不会被标题挤出'} · ${await ui.t('bots.activity.title')}` });
      const closeout = header.getByRole('button', { name: await ui.t('bots.activity.closeoutRetry') });
      const supplement = header.getByRole('button', { name: await ui.t('bots.duplex.supplementInMain') });
      const more = header.getByRole('button', { name: await ui.t('ccAgent.sessionHeader.moreActions') });
      const reason = header.getByText(await ui.t('bots.activity.closeoutFailure.inspection'));
      await reason.waitFor({ state: 'visible' });
      await header.getByText(await ui.t('bots.activity.queuedSupplements', { count: 1 })).waitFor();
      await ui.capture('goal-overview', { locator: header.locator('..') });
      await page.locator('#agent-bot-goal-tab-tasks').click();
      const executions = page.getByRole('region', { name: await ui.t('bots.activity.relatedTasks') });
      await executions.waitFor({ state: 'visible' });
      const [titleBox, closeoutBox, supplementBox, executionsBox, moreBox, headerBox, reasonBox] = await Promise.all(
        [title, closeout, supplement, executions, more, header, reason].map(locator => locator.boundingBox()));
      assert.ok(titleBox.width >= 120);
      assert.ok(supplementBox.x + supplementBox.width <= closeoutBox.x);
      assert.ok(executionsBox.y >= headerBox.y + headerBox.height);
      assert.ok(closeoutBox.x + closeoutBox.width <= moreBox.x);
      assert.ok(reasonBox.y >= closeoutBox.y + closeoutBox.height);
      assert.ok(moreBox.x + moreBox.width <= headerBox.x + headerBox.width);
      await title.click();
      const picker = page.getByRole('dialog', { name: await ui.t('bots.activity.title') });
      await picker.getByText('核对发布日志').hover();
      await ui.capture('activity-switcher', { locator: picker });
      await picker.getByRole('button', { name: await ui.t('bots.activity.viewAll') }).click();
      assert.equal(await page.getByTestId('view-all').textContent(), 'all');
      await header.getByRole('button', { name: await ui.t('rightSidebar.backgroundTasks.back') }).click();
      assert.equal(await page.getByTestId('activity-back').textContent(), 'back');
      await supplement.click();
      const input = page.getByRole('textbox', { name: '主对话输入' });
      assert.equal(await input.evaluate(node => document.activeElement === node), true);
      const activityTitle = await title.textContent();
      const reference = page.getByText(await ui.t('bots.duplex.supplementTo', { title: activityTitle }), { exact: true });
      const mainComposer = page.getByTestId('main-conversation-composer');
      const [inputBox, referenceBox] = await Promise.all([input.boundingBox(), reference.boundingBox()]);
      assert.ok(referenceBox && inputBox && referenceBox.y < inputBox.y);
      assert.equal(await mainComposer.getByText(await ui.t('bots.duplex.supplementTo', { title: activityTitle }), { exact: true }).count(), 1);
      assert.equal(await page.getByRole('textbox').count(), 1);
      await ui.capture('goal-details', { locator: header.locator('..') });
      await ui.capture('activity-closeout-header', { locator: header });
      await ui.capture('activity-supplement-reference', { locator: mainComposer });
      await input.fill('保留这条草稿');
      await mainComposer.getByRole('button', { name: await ui.t('bots.duplex.cancelSupplement') }).click();
      assert.equal(await input.inputValue(), '保留这条草稿');
      assert.equal(await reference.count(), 0);
      await more.click();
      const menu = page.getByRole('menu');
      await menu.getByRole('menuitem', { name: await ui.t('bots.activity.openSourceMessage') }).waitFor();
      await menu.getByRole('menuitem', { name: await ui.t('bots.activity.openDeliveredResult') }).waitFor();
      await ui.capture('activity-header-menu', { locator: menu });
      await menu.getByRole('menuitem', { name: await ui.t('bots.activity.archive') }).click();
      await header.getByRole('button', { name: await ui.t('bots.duplex.supplementInMain') }).waitFor({ state: 'detached' });
      assert.equal(await header.getByRole('button', { name: await ui.t('bots.activity.closeoutRetry') }).count(), 0);
      await header.getByText(await ui.t('bots.activity.archivedStatusDetail', { phase: await ui.t('bots.activity.phase.completed') })).waitFor();
      await ui.capture('activity-archived-header', { locator: header });
      const restore = header.getByRole('button', { name: await ui.t('bots.activity.restore') });
      await restore.click();
      await header.getByRole('button', { name: await ui.t('bots.activity.closeoutRetry') }).waitFor();
      return;
    }
    if (ui.case === 'activity-list') {
      const list = page.getByTestId('agent-activity-list-page');
      await list.getByText('确认客户反馈的分类').waitFor();
      for (const id of ['waiting', 'active', 'failed', 'completed']) {
        await list.getByTestId(`agent-activity-section-${id}`).waitFor();
      }
      const rows = list.locator('[data-testid="agent-activity-list-row"]');
      assert.equal(await rows.count(), 8);
      await ui.capture('activity-list', { locator: list });
      await list.getByRole('button', { name: await ui.t('bots.workspace.showMoreCount', { count: 12 }) }).click();
      assert.equal(await rows.count(), 20);
      await ui.capture('activity-list-expanded', { locator: list });
      await list.getByText('核对发布日志').click();
      assert.equal(await page.getByTestId('opened-activity').textContent(), 'running');
      await list.getByText(await ui.t('bots.activity.archiveHistory'), { exact: true }).click();
      const archivedRow = list.getByTestId('agent-activity-section-archived')
        .locator('[data-testid="agent-activity-list-row"]').first();
      await archivedRow.waitFor();
      await ui.capture('activity-list-archive', { locator: list });
      await archivedRow.click();
      assert.equal(await page.getByTestId('opened-activity').textContent(), 'archived-example');
      return;
    }
    if (ui.case.startsWith('header-')) {
      const header = page.getByTestId(chatActionsInContent(ui) ? 'bot-chat-content-actions' : 'bot-session-content-header');
      const add = page.getByRole('button', { name: await ui.t('bots.groupChat.addFromChat.triggerFor', { name: 'Cindy' }), exact: true, includeHidden: true });
      const activity = page.getByTestId('bot-activity-button');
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
      assert.equal(await activity.count(), 0);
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
        const panel = page.getByTestId('glance-state');
        assert.equal(await panel.textContent(), 'none');
        await glance.click();
        await panel.filter({ hasText: /^bot-glance$/ }).waitFor({ state: 'attached' });
        assert.equal(await glance.getAttribute('aria-pressed'), 'true');
        assert.equal(await page.getByRole('dialog').count(), 0, '近况 opens the right panel without a floating card');
        await ui.capture('header-glance-open', { locator: header });
      }
      await settings.click();
      await page.waitForFunction(() => document.querySelector('[data-testid="header-route"]').textContent === '?settings=1');
      return;
    }
    const subject = page.getByTestId('bot-session-content-header');
    await subject.waitFor();
    await ui.capture('open');
  },
};
