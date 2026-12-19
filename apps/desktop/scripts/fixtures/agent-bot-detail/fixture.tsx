import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AgentBotActivityHeader } from '@/features/bots/AgentBotActivityHeader';
import { AgentBotGoalDetails } from '@/features/bots/AgentBotGoalDetails';
import type { AgentBotActivityItem } from '../../../src/shared/agentBotActivities';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { BuddyActivityView } from '../../../src/shared/buddyActivity';
import { ctx, mountPage } from '../../ui-page/harness';

function localTime(dayOffset: number, hour: number, minute: number) {
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  date.setDate(date.getDate() + dayOffset);
  return date.getTime();
}

const today = localTime(0, 16, 24);
const yesterday = localTime(-1, 17, 42);
const twoDaysAgo = localTime(-2, 18, 10);
const threeDaysAgo = localTime(-3, 11, 20);

const initialMessages: ChatMessage[] = [
  {
    clientId: 'user-1',
    role: 'user',
    content: '集鲜生猪业务，新希望猪源有的没权限查看，没权限查看的猪源就不用同步了。',
    createdAt: new Date(today - 6 * 60_000).toISOString(),
    files: [{ name: 'report.md', path: '/A/work/sync/docs/report.md' }],
  } as ChatMessage,
  {
    clientId: 'result-1',
    role: 'assistant',
    content: '**新希望猪源明确返回无查看权限（`accessDetail=false`）时，直接跳过同步。**\n\n- 不再请求详情、写库或触发补偿重试。\n- 有权限的猪源保持原有同步逻辑。\n- 已同步的历史数据保持不变。\n\n全部 1,022 项单元测试通过，构建成功。仓库另有 6 项无关的既有规范检查失败。目前代码尚未提交、合入及部署，待收尾交付。',
    createdAt: new Date(today).toISOString(),
  } as ChatMessage,
  {
    clientId: 'older-1',
    role: 'assistant',
    content: '### 排查结论\n\n权限接口对无查看权限的猪源返回 `accessDetail=false`，此时不应继续请求详情、写库或触发补偿重试。\n\n- 有权限的猪源仍走原有同步链路。\n- 已同步的历史数据保持不变。\n\n### 待确认\n\n1. 是否需要在日志中记录被跳过的猪源编号。\n2. 跳过数量是否需要汇总到每日同步报告。',
    createdAt: new Date(yesterday).toISOString(),
  } as ChatMessage,
];

const olderMessages: ChatMessage[] = [
  {
    clientId: 'older-2',
    role: 'assistant',
    content: '**方案已确认：** 在同步入口逐条判断猪源权限，仅跳过明确无查看权限的记录。\n\n- 不修改有权限猪源的同步逻辑。\n- 补充单元测试覆盖无权限、有权限与历史数据三种情况。',
    createdAt: new Date(twoDaysAgo).toISOString(),
  } as ChatMessage,
  {
    clientId: 'older-3',
    role: 'assistant',
    content: '现状梳理完成：已确认同步入口、详情请求、写库与补偿重试的位置；当前没有按查看权限过滤的逻辑。',
    createdAt: new Date(threeDaysAgo).toISOString(),
  } as ChatMessage,
];

const projects: BuddyActivityView[] = [
  {
    id: 'job-1',
    title: '集鲜生猪业务新希望无权猪源跳过同步',
    phase: 'verifying',
    progress: '已完成无查看权限跳过逻辑和单元测试，正在做 OpenSpec 预检与完整单元测试验证',
    sessionId: 'exec-1',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
  {
    id: 'job-2',
    title: '补充无权限猪源过滤单元测试',
    phase: 'completed',
    progress: '新增 12 项用例，覆盖无权限、有权限与历史数据',
    sessionId: 'exec-2',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
  {
    id: 'job-3',
    title: '收尾前确认交付范围',
    phase: 'waiting',
    progress: '代码尚未提交、合入及部署，等待确认是否收尾交付',
    sessionId: 'exec-3',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
  {
    id: 'job-4',
    title: '同步权限接口说明文档',
    phase: 'completed',
    progress: '更新权限接口说明与测试计划',
    sessionId: 'exec-4',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
  {
    id: 'job-5',
    title: 'OpenSpec 变更记录归档',
    phase: 'completed',
    progress: null,
    sessionId: 'exec-5',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
  {
    id: 'job-6',
    title: '补充回归验证记录',
    phase: 'completed',
    progress: null,
    sessionId: 'exec-6',
    projectName: '集鲜',
    workbenchUrl: null,
    revision: 1,
  },
];

const progressOnlyMessages: ChatMessage[] = [
  {
    clientId: 'user-progress',
    role: 'user',
    content: '请核查权限并跳过无权限猪源。',
    createdAt: new Date(today - 6 * 60_000).toISOString(),
  } as ChatMessage,
  {
    clientId: 'progress-check',
    role: 'assistant',
    content: '现在还在检查，请稍等。',
    createdAt: new Date(today).toISOString(),
    buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'progress' } as never,
  } as ChatMessage,
];

const codePreviewMessages: ChatMessage[] = [
  {
    clientId: 'code-1',
    role: 'assistant',
    content: '```ts\nexport const foo_bar = 1;\nexport function baz_qux() {\n  return foo_bar + 1;\n}\n```',
    createdAt: new Date(today).toISOString(),
    buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'delivery' } as never,
  } as ChatMessage,
];

const resumedMessages: ChatMessage[] = [
  { clientId: 'request', role: 'user', content: '请独立思考三个问题，只给出方案。', createdAt: new Date(yesterday).toISOString() } as ChatMessage,
  { clientId: 'previous', role: 'assistant', content: '上轮已取消。', createdAt: new Date(yesterday + 60_000).toISOString(),
    buddyParallel: { rootId: 'root-1', state: 'failed', surface: 'agent-duplex', messageKind: 'delivery' } } as ChatMessage,
];

function DetailFixture() {
  const { t } = useTranslation();
  const progressOnly = ctx.case === 'progress-only';
  const codePreview = ctx.case === 'code-preview';
  const silent = ctx.case === 'resumed-silent';
  const resumed = silent || ctx.case === 'resumed-running';
  const [extraMessages, setExtraMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [opened, setOpened] = useState('');
  const messages = resumed ? resumedMessages : progressOnly
    ? progressOnlyMessages
    : codePreview
      ? codePreviewMessages
      : [...initialMessages, ...extraMessages];
  const summary = '已逐项说明三个问题，并给出两种可选方案。';
  const activity: AgentBotActivityItem = resumed ? {
    rootId: 'root-1', title: '主聊与后台任务协作方案', description: '独立思考三个问题，只交付设计方案。',
    sessionId: 'lead-1', updatedAt: today, state: silent ? 'completed' : 'running', canSupplement: true,
    executionUpdated: true, executionTimes: { 'job-1': { startedAt: yesterday, updatedAt: today, ...(silent && { resultClientId: 'answer' }) } },
    projects: [{ id: 'job-1', sessionId: 'exec-1', title: '逐项分析与设计', phase: silent ? 'completed' : 'working',
      progress: silent ? summary : null, revision: 1, workbenchUrl: null }],
    transcript: { companionName: 'Cindy', next: null, messages: [],
      ...(silent && { latestResult: { sessionId: 'exec-1', clientId: 'answer', summary } }) },
  } : {
    rootId: 'root-1',
    title: '新希望猪源同步过滤无查看权限的数据',
    description: '结合截图核查集鲜生猪业务中新希望猪源的查看权限与同步逻辑，跳过无查看权限的猪源，确保有权限的猪源正常同步并完成验证。',
    materials: [
      '/A/work/sync/docs/report.md',
      '/B/work/sync/docs/report.md',
      '/A/data/sync/docs/report.md',
      '/B/data/sync/docs/report.md',
      '/A/work/sync/docs/需求说明.md',
      '/A/work/sync/docs/测试计划.md',
      '/work/sync-service/assets/新希望猪源列表.png',
      '/work/sync-service/reports/2026-12-18/猪源清单.xlsx',
    ],
    executionTimes: progressOnly || codePreview
      ? {}
      : { 'job-1': { startedAt: today - 8 * 60_000, updatedAt: today - 3 * 60_000 } },
    sessionId: 'lead-1',
    updatedAt: today,
    state: progressOnly ? 'running' : 'running',
    canSupplement: true,
    projects: progressOnly || codePreview ? [] : projects,
    transcript: {
      companionName: 'Cindy',
      next: progressOnly || codePreview ? null : hasMore ? { createdAt: 1, rowid: 1 } : null,
      messages: [],
      ...(progressOnly ? {} : codePreview
        ? { latestResult: { clientId: 'code-1', summary: 'export const foo_bar = 1; export function baz_qux() { return foo_bar + 1; }' } }
        : { latestResult: { clientId: 'result-1', summary: '已完成修改并通过验证：跳过无查看权限猪源，1,022 项单元测试通过，待收尾交付。' } }),
    },
  };
  const loadMore = async () => {
    if (loadingMore || progressOnly || codePreview || resumed) return false;
    setLoadingMore(true);
    await new Promise(resolve => setTimeout(resolve, 80));
    setExtraMessages(olderMessages);
    setHasMore(false);
    setLoadingMore(false);
    return true;
  };
  const renderSession = (project: BuddyActivityView) => (
    <button
      key={project.id}
      type="button"
      data-session-id={project.sessionId}
      onClick={() => setOpened(`task:${project.sessionId}`)}
      className="flex min-w-0 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <span className="min-w-0 flex-1 px-1.5 py-0.5">
        <span className="block truncate text-13 font-medium text-[var(--text-primary)]" title={project.title}>
          {project.title}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary-mid)]">
          <span className="min-w-0 truncate">{project.projectName}</span>
          <span className="max-w-full shrink-0 truncate">{project.cancellation ? t(`bots.activity.cancellation.${project.cancellation}`) : project.waitingForWorkers ? t('bots.activity.waitingForWorkers') : t(`bots.activity.phase.${project.phase}`)}</span>
        </span>
        {project.progress && (
          <span className="mt-0.5 line-clamp-2 text-12 leading-[1.55] text-[var(--text-secondary-mid)]">
            {project.progress}
          </span>
        )}
      </span>
    </button>
  );
  return (
    <div className="flex h-screen justify-end bg-[var(--surface)]" data-ui-page-subject>
      <aside
        className="flex h-full min-h-0 w-[420px] max-w-full flex-col border-l border-[var(--border-default)] bg-[var(--surface)]"
        data-testid="goal-panel"
      >
        <AgentBotActivityHeader
          activity={activity}
          heading={activity.title}
          onBack={() => setOpened('back')}
          onAction={action => setOpened(`action:${action}`)}
          onSupplement={() => setOpened('supplement')}
          onOpenSource={() => setOpened('source')}
          onOpenResult={() => setOpened('result')}
        />
        <AgentBotGoalDetails
          activity={activity}
          messages={messages}
          sessionId="lead-1"
          onOpenMessage={clientId => setOpened(`message:${clientId}`)}
          onOpenSession={sessionId => setOpened(`task:${sessionId}`)}
          onOpenResult={() => setOpened('result')}
          onConversation={() => setOpened('conversation')}
          loadingMore={loadingMore}
          loadMore={loadMore}
          renderSession={renderSession}
        />
      </aside>
      <output hidden data-testid="opened" data-ui-page-control>{opened}</output>
    </div>
  );
}

mountPage({
  route: '/cc-agent/main',
  render: () => <DetailFixture />,
});
