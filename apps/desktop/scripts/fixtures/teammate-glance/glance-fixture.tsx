import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { useLocation } from 'react-router-dom';
import { useRef, useState } from 'react';
import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { BotSessionContentHeaderRegistration } from '../../../src/renderer/features/bots/BotSessionContentHeader';
import { ArrowUpRight, Ellipsis } from 'lucide-react';
import { ExecutionBreadcrumbs, ExecutionPicker } from '../../../src/renderer/features/bots/ExecutionPicker';
import { AgentBotActivityHeader } from '../../../src/renderer/features/bots/AgentBotActivityHeader';
import type { AgentBotActivityArchiveRequest, AgentBotActivityItem, AgentBotActivityQuery } from '../../../src/shared/agentBotActivities';

const attachedSidebar = {
  isCollapsed: () => true,
  setAvailable: () => {},
  setSessionId: () => {},
  setWorkdir: () => {},
};

function RouteProbe() {
  const location = useLocation();
  return <output hidden data-ui-page-control data-testid="header-route">{location.search}</output>;
}

function ActivityHeaderFixture({ navigation = false }: { navigation?: boolean }) {
  const [selection, setSelection] = useState<string>();
  const [archivedAt, setArchivedAt] = useState<number>();
  const [inspection, setInspection] = useState<'results' | 'status'>();
  const input = useRef<HTMLInputElement>(null);
  const title = '这是一条很长的历史活动标题，用来验证窄窗口里的收尾和归档按钮不会被标题挤出';
  const activity: AgentBotActivityItem = {
    title, rootId: 'original', sessionId: 'lane', updatedAt: 10, archivedAt,
    state: 'completed', canSupplement: true, projects: [
      { id: 'first', title: '整理项目反馈', phase: 'completed', sessionId: 'task-1', revision: 1, progress: null, workbenchUrl: null },
      { id: 'second', title: '检查桌面端的活动导航和任务选择器', projectName: 'Cindy', phase: 'completed',
        sessionId: 'task-2', revision: 1, progress: null, workbenchUrl: null },
    ], queuedInputs: 1, sourceClientId: 'original',
    transcript: { messages: [], next: null, companionName: 'Cindy', latestResult: { clientId: 'delivered', summary: '已核对发布记录' } },
    closeout: { id: 'fixture', updatedAt: 10, inputRevision: '1:1', phase: 'pending', failure: 'inspection', items: [] },
  };
  if (navigation) {
    const taskActivity = {
      ...activity, title: 'Agent Bot 三层结构与标签精简',
      projects: activity.projects.map((project, index) => ({
        ...project, title: index ? '检查桌面端活动与任务切换后各伙伴的阅读位置和图文草稿是否独立保留' : 'Agent Bot三层结构与标签优化方案',
      })),
    };
    return <div data-ui-page-subject className="p-3">
      {[922, 320].map(width => <div key={width} style={{ width }} data-testid={`execution-header-${width}`}
        className="mb-4 max-w-full border-b border-[var(--border-default)] [container-type:inline-size]">
        <div className="flex min-h-10 items-center justify-between gap-1.5 px-2.5 [@container(max-width:480px)]:py-1">
          <ExecutionBreadcrumbs botName="工作" activity={taskActivity} sessionId="chat-1" currentTitle={taskActivity.projects[selection === 'task-2' ? 1 : 0].title}
            onSelect={setSelection} onAll={() => setSelection('all')}
            onMain={() => setSelection('main')} onActivity={() => setSelection('parent')} />
          <div className="flex shrink-0 items-center gap-1 text-[var(--text-secondary)]">
            <Ellipsis className="m-1" size={16} /><ArrowUpRight className="m-1" size={16} />
          </div>
        </div>
      </div>)}
      <output hidden data-testid="selected-execution">{selection}</output>
    </div>;
  }
  return <div className="w-[320px] max-w-full min-w-0 border border-[var(--border-default)]" data-ui-page-subject>
    <AgentBotActivityHeader activity={activity} heading={title}
      executions={<ExecutionPicker activity={activity} sessionId="chat-1" onSelect={setSelection} onAll={() => setInspection('status')} />}
      onAction={action => setArchivedAt(action === 'restore' ? undefined : 20)}
      onSupplement={() => input.current?.focus()} inspection={inspection} onInspect={setInspection}
      onOpenSource={() => undefined} />
    <output data-testid="selected-execution">{selection}</output>
    {!archivedAt && <input ref={input} aria-label="活动补充输入" className="m-2" />}
  </div>;
}

const exampleActivities: AgentBotActivityItem[] = [
  { rootId: 'waiting', title: '确认客户反馈的分类', state: 'waiting', sessionId: null, updatedAt: 6, canSupplement: true,
    projects: [{ id: 'activity-project', title: '整理项目反馈', sessionId: 'task-1', phase: 'waiting',
      revision: 1, progress: null, workbenchUrl: null }] },
  { rootId: 'running', title: '核对发布日志', state: 'running', sessionId: null, updatedAt: 5, canSupplement: true, projects: [] },
  ...['汇总这周的回归结果并核对各项目的发布记录和待办事项', '更新测试说明', '整理新需求',
    '梳理上周待办', '检查手机端布局', '汇总本月反馈', '核对回归用例', '更新发布记录', '整理项目资料',
    '检查历史任务', '汇总文档修订', '整理交付清单', '确认修复范围', '补齐截图说明', '检查翻译反馈',
    '更新项目排期', '核对交付文件', '汇总活动摘要'].map((title, index): AgentBotActivityItem => ({
    rootId: `finished-${index}`, title, sessionId: null, state: index === 3 ? 'failed' : 'completed', updatedAt: 4 - index,
    canSupplement: index !== 0, projects: [], executionSessionCount: index === 0 ? 2 : index === 3 ? 3 : 0,
  })),
];

mountPage({
  route: '/bots/cindy-default',
  host: () => {
    const archive = new Map<string, number>();
    return {
      maker: {
        listAgentBotActivities: async ({ archived }: AgentBotActivityQuery) => exampleActivities
          .filter(activity => archive.has(activity.rootId) === Boolean(archived))
          .map(activity => ({ ...activity, archivedAt: archive.get(activity.rootId) })),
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
    <AppFrame>
      <RightSidebarHostProvider value={ctx.case === 'partner-picker' ? attachedSidebar : null}>
        <BotSessionContentHeaderRegistration
          bot={ctx.case === 'new'
            ? { id: 'bot-new', name: '葫芦', sessionId: 'chat-new', canonicalChat: true }
            : { id: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', templateId: 'cindy',
              sessionId: ctx.case === 'header-no-session' ? null : 'chat-1', canonicalChat: true,
              ...(ctx.case === 'agent-duplex' ? { workMode: 'agent-duplex' } : {}),
              ...(ctx.case === 'header-remote' ? { deviceId: 'mini', deviceName: 'Mac-mini' } : {}) }}
        />
      </RightSidebarHostProvider>
      <RouteProbe />
      {ctx.case === 'execution-header' ? <ActivityHeaderFixture navigation /> :
        ctx.case === 'activity-closeout-header' ? <ActivityHeaderFixture /> : <div className="min-h-0 flex-1 p-6" data-ui-page-subject />}
    </AppFrame>
  ),
});
