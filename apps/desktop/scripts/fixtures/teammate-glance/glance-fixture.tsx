import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { useLocation } from 'react-router-dom';
import { useRef, useState, useSyncExternalStore } from 'react';
import { getBucket, subscribe } from '@/features/right-sidebar/store';
import { BotGlanceTabBody } from '@/features/right-sidebar/plugins/bot-glance/BotGlanceTabBody';
import type { BotGlanceTabState } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { RightSidebarHostProvider, type RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { BotSessionContentHeaderRegistration } from '../../../src/renderer/features/bots/BotSessionContentHeader';
import { DetailTitleSwitcher } from '../../../src/renderer/features/bots/ExecutionPicker';
import { AgentBotGoalDetails } from '../../../src/renderer/features/bots/AgentBotGoalDetails';
import { AgentBotActivityHeader } from '../../../src/renderer/features/bots/AgentBotActivityHeader';
import { AgentBotActivitySwitcher } from '../../../src/renderer/features/bots/AgentBotActivitySwitcher';
import { AgentBotActivityListPage } from '../../../src/renderer/features/bots/AgentBotActivityListPage';
import { AgentBotActivityReference } from '../../../src/renderer/features/bots/AgentBotActivityWorkspace';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem, AgentBotActivityQuery } from '../../../src/shared/agentBotActivities';

function PartnerPanelFixture() {
  const [state, setState] = useState<BotGlanceTabState>({ botId: 'agent-panel', botName: '工作' });
  return <div data-ui-page-subject data-testid="partner-panel" className="h-[620px] w-[360px] border border-[var(--border-default)]">
    <BotGlanceTabBody state={state} ctx={{ sessionId: 'chat-1', tabId: 'partner', workdir: '', remoteHostId: null,
      patchState: patch => setState(previous => ({ ...previous, ...patch as Partial<BotGlanceTabState> })),
      onVisibilityChange() {}, setCloseInterceptor: () => () => {},
    }} />
  </div>;
}

function RouteProbe() {
  const location = useLocation();
  return <output hidden data-ui-page-control data-testid="header-route">{location.search}</output>;
}

const sidebar: RightSidebarHostBridge = {
  isCollapsed: () => !getBucket('chat-1').activeTabId,
  subscribeCollapsed: notify => subscribe(id => { if (id === 'chat-1') notify(); }),
  getVisibleTabId: id => getBucket(id).activeTabId,
  subscribeVisibleTab: notify => subscribe(() => notify()),
  setAvailable() {},
  setSessionId() {},
  setWorkdir() {},
};

function GlanceStateProbe({ sessionId }: { sessionId: string }) {
  const bucket = useSyncExternalStore(
    notify => subscribe(id => { if (id === sessionId) notify(); }),
    () => getBucket(sessionId),
  );
  const active = bucket.tabs.find(tab => tab.id === bucket.activeTabId);
  return <output hidden data-ui-page-control data-testid="glance-state">{active?.kind ?? 'none'}</output>;
}

function ExecutionTitleFixture() {
  const [selection, setSelection] = useState('task-1');
  const [openedAll, setOpenedAll] = useState(false);
  const tasks = [
    { session: { id: 'task-1', title: 'Agent Bot三层结构与标签优化方案' }, bucket: 'working' as const },
    { session: { id: 'task-2', title: '检查桌面端活动与任务切换后各伙伴的阅读位置和图文草稿是否独立保留' }, bucket: 'working' as const },
    { session: { id: 'task-1', title: 'Agent Bot三层结构与标签优化方案' }, bucket: 'working' as const },
  ];
  const current = tasks.find(task => task.session.id === selection) ?? tasks[0]!;
  return <div data-ui-page-subject className="w-[640px] max-w-full p-3">
    {[922, 320].map(width => <div key={width} style={{ width }} data-testid={`execution-header-${width}`}
      className="mb-4 max-w-full border-b border-[var(--border-default)] [container-type:inline-size]">
      <div className="border-b border-[var(--border-default)] px-4 py-3">
        <h2 data-testid="execution-title" className="text-14 font-semibold leading-[1.36] text-[var(--text-primary)] [&_button]:font-semibold">
          <DetailTitleSwitcher title={current.session.title} tasks={tasks}
            selectedTaskId={current.session.id} selectedTaskDeviceId={null}
            onSelectTask={(taskId) => setSelection(taskId)} onViewAll={() => setOpenedAll(true)} />
        </h2>
      </div>
    </div>)}
    <output data-testid="selected-execution">{selection}</output>
    <output data-testid="opened-all">{openedAll ? 'all' : ''}</output>
  </div>;
}

function ActivityListFixture() {
  const [opened, setOpened] = useState('');
  return <div className="h-[520px] w-[360px] max-w-full border border-[var(--border-default)]" data-ui-page-subject>
    <AgentBotActivityListPage botId="cindy-default" sessionId="chat-1" enabled
      onOpen={item => setOpened(item.rootId)} />
    <output hidden data-ui-page-control data-testid="opened-activity">{opened}</output>
  </div>;
}

function ActivityHeaderFixture() {
  const [archivedAt, setArchivedAt] = useState<number>();
  const [viewAll, setViewAll] = useState(false);
  const [back, setBack] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const title = '这是一条很长的历史活动标题，用来验证窄窗口里的收尾和归档按钮不会被标题挤出';
  const [mainReference, setMainReference] = useState('');
  const activity: AgentBotActivityItem = {
    title, rootId: 'original', sessionId: 'lane', updatedAt: 10, archivedAt,
    description: '整理用户反馈并核对桌面任务切换的行为，确认每个伙伴都能保留自己的阅读位置。',
    materials: ['/work/反馈整理.md'],
    executionTimes: { first: { startedAt: Date.now() - 720000, updatedAt: Date.now() - 600000 } },
    state: 'completed', canSupplement: true, projects: [
      { id: 'first', title: '整理项目反馈', phase: 'completed', sessionId: 'task-1', revision: 1, progress: null, workbenchUrl: null },
      { id: 'second', title: '检查桌面端的活动导航和任务选择器', projectName: 'Cindy', phase: 'completed',
        sessionId: 'task-2', revision: 1, progress: null, workbenchUrl: null },
    ], queuedInputs: 1, sourceClientId: 'original',
    transcript: { messages: [], next: null, companionName: 'Cindy', latestResult: { clientId: 'delivered', summary: '已核对发布记录' } },
    closeout: { id: 'fixture', updatedAt: 10, inputRevision: '1:1', phase: 'pending', failure: 'inspection', items: [] },
  };
  return <div className="flex w-full max-w-[920px] flex-wrap items-start gap-3" data-ui-page-subject>
    <div className="min-w-[280px] flex-1" data-testid="main-conversation-composer">
      <div className="rounded-xl border border-[var(--chat-input-border)] focus-within:border-[var(--chat-input-border-focus)]">
        {!archivedAt && mainReference && <AgentBotActivityReference title={mainReference} onClear={() => setMainReference('')} />}
        <input ref={input} aria-label="主对话输入" className="m-2" />
      </div>
    </div>
    <div className="w-[320px] max-w-full min-w-0 border border-[var(--border-default)]">
      <AgentBotActivityHeader activity={activity} heading={title}
        titleControl={<AgentBotActivitySwitcher botId="cindy-default" botName="Cindy" sessionId="chat-1"
          currentRootId="original" heading={title} onSelect={item => setArchivedAt(item.archivedAt)}
          onViewAll={() => setViewAll(true)} />}
        onBack={() => setBack(true)}
        onAction={action => {
          setArchivedAt(action === 'restore' ? undefined : 20);
          setMainReference('');
        }}
        onSupplement={() => {
          setMainReference(title);
          input.current?.focus();
        }}
        onOpenSource={() => undefined} onOpenResult={() => undefined} />
      <AgentBotGoalDetails sessionId="chat-1" activity={activity} messages={[]} loadingMore={false}
        onOpenMessage={() => undefined} onOpenSession={() => undefined}
        onConversation={() => undefined} loadMore={async () => false}
        renderSession={project => <div key={project.id}>{project.title}</div>} />
      <output hidden data-ui-page-control data-testid="view-all">{viewAll ? 'all' : ''}</output>
      <output hidden data-ui-page-control data-testid="activity-back">{back ? 'back' : ''}</output>
    </div>
  </div>;
}

const fixtureNow = Date.now();
const archivedExample: AgentBotActivityItem = {
  rootId: 'archived-example', title: '已归档的发布检查', sessionId: null, updatedAt: fixtureNow - 3_600_000,
  archivedAt: fixtureNow - 1_800_000, state: 'completed', canSupplement: true, projects: [],
};

const exampleActivities: AgentBotActivityItem[] = [
  { rootId: 'waiting', title: '确认客户反馈的分类', state: 'waiting', sessionId: null, updatedAt: fixtureNow - 60_000,
    canSupplement: true, projects: [{ id: 'activity-project', title: '整理项目反馈', projectName: 'Cindy', sessionId: 'task-1', phase: 'waiting',
      revision: 1, progress: null, workbenchUrl: null }] },
  { rootId: 'running', title: '核对发布日志', state: 'running', sessionId: null, updatedAt: fixtureNow - 120_000,
    canSupplement: true, projects: [] },
  ...['汇总这周的回归结果并核对各项目的发布记录和待办事项', '更新测试说明', '整理新需求',
    '梳理上周待办', '检查手机端布局', '汇总本月反馈', '核对回归用例', '更新发布记录', '整理项目资料',
    '检查历史任务', '汇总文档修订', '整理交付清单', '确认修复范围', '补齐截图说明', '检查翻译反馈',
    '更新项目排期', '核对交付文件', '汇总活动摘要'].map((title, index): AgentBotActivityItem => ({
    rootId: `finished-${index}`, title, sessionId: null, state: index === 3 ? 'failed' : 'completed',
    updatedAt: fixtureNow - (index + 3) * 60_000,
    canSupplement: index !== 0, projects: [], executionSessionCount: index === 0 ? 2 : index === 3 ? 3 : 0,
  })),
];

mountPage({
  route: '/bots/cindy-default',
  host: () => {
    const archive = new Map<string, number>();
    return {
      maker: {
        listAgentBotActivities: async ({ archived }: AgentBotActivityQuery) => {
          const mapped = exampleActivities
            .filter(activity => archive.has(activity.rootId) === Boolean(archived))
            .map(activity => ({ ...activity, archivedAt: archive.get(activity.rootId) }));
          return archived ? [archivedExample, ...mapped] : mapped;
        },
        changeAgentBotActivityArchive: async (request: AgentBotActivityArchiveRequest) => {
          if (request.action !== 'restore') archive.set(request.rootId, Date.now());
          else archive.delete(request.rootId);
          const runtime = (window as unknown as { __uiPage: UiPageRuntime }).__uiPage;
          runtime.emit?.('buddyActivityChanged', { botId: 'cindy-default', archiveChanged: true });
          return 'ok';
        },
        onBuddyActivityChanged: subscription('buddyActivityChanged'),
        onInteractionRequest: subscription('interactionRequest'),
        onInteractionDismissed: subscription('interactionDismissed'),
        onBotWorkbenchChanged: subscription('workbench'),
        listBotGroups: async () => ({ ok: true, groups: [{ id: 'header-group', name: 'UI 验证群', serverBacked: true, members: [] }] }),
        onBotGroupChanged: subscription('botGroupChanged'),
        chatServer: {
          ownedBots: async () => ({ ok: true, bots: [{ actorId: 'header-actor', botId: 'cindy-default', name: 'Cindy' }] }),
          manage: () => new Promise(resolve => { Object.assign(window, { __finishHeaderJoin: () => resolve({ ok: true }) }); }),
        },
      },
      localDb: {
        messages: { onCreated: subscription('messageCreated'), onDeleted: subscription('messageDeleted') },
      },
      deviceLink: { invoke: forbid('deviceLink.invoke'), onRemotePush: subscription('remote') },
      openPath: forbid('openPath'),
    };
  },
  render: (ctx) => (
    <RightSidebarHostProvider value={sidebar}>
      <AppFrame>
        <BotSessionContentHeaderRegistration
          bot={{ id: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', templateId: 'cindy',
            sessionId: ctx.case === 'header-no-session' ? null : 'chat-1', canonicalChat: true,
            ...(ctx.case === 'header-agent-bot' ? { workMode: 'agent-duplex' } : {}),
            ...(ctx.case === 'header-remote' ? { deviceId: 'mini', deviceName: 'Mac-mini' } : {}) }}
        />
        <RouteProbe />
        <GlanceStateProbe sessionId="chat-1" />
        {ctx.case === 'partner-panel' ? <PartnerPanelFixture /> :
          ctx.case === 'execution-header' ? <ExecutionTitleFixture /> :
          ctx.case === 'activity-closeout-header' ? <ActivityHeaderFixture /> :
          ctx.case === 'activity-list' ? <ActivityListFixture /> : <div className="min-h-0 flex-1 p-6" data-ui-page-subject />}
      </AppFrame>
    </RightSidebarHostProvider>
  ),
});
