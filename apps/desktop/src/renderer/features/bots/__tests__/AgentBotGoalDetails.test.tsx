// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../../shared/buddyActivity';
import { AgentBotGoalDetails } from '../AgentBotGoalDetails';

const h = vi.hoisted(() => ({
  preview: vi.fn(async () => undefined),
  openMainMessage: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}` : key,
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));
vi.mock('@/components/chat/SessionLinkChip', () => ({
  useSessionLinkTarget: (href: string) => ({ href, openTarget: h.openMainMessage }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="goal-markdown">{content}</div>,
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({
  openExternalFileInSidebarFileBrowser: h.preview,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError } }));
vi.mock('../BotRelativeTimestamp', () => ({
  BotRelativeTimestamp: ({ timestampAt }: { timestampAt?: number }) => <span data-testid="goal-timestamp">{timestampAt}</span>,
}));

function atLocalNoon(dayOffset: number) {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + dayOffset);
  return date.getTime();
}

const today = atLocalNoon(0);
const yesterday = atLocalNoon(-1);

const messages: ChatMessage[] = [
  {
    clientId: 'user-1',
    role: 'user',
    content: '集鲜生猪业务，新希望猪源有的没权限查看，没权限查看的猪源就不用同步了。',
    createdAt: new Date(today - 120_000).toISOString(),
    files: [{ name: 'report.md', path: '/A/work/sync/docs/report.md' }],
  } as ChatMessage,
  {
    clientId: 'result-1',
    role: 'assistant',
    content: '# 已完成修改并通过验证\n\n**新希望猪源明确返回无查看权限（`accessDetail=false`）时，直接跳过同步。**\n\n- 不再请求详情、写库或触发补偿重试。\n- 有权限的猪源保持原有同步逻辑。\n- 已同步的历史数据保持不变。\n\n全部 1,022 项单元测试通过，构建成功。仓库另有 6 项无关的既有规范检查失败，目前代码尚未提交、合入及部署，待收尾交付。',
    createdAt: new Date(today - 60_000).toISOString(),
  } as ChatMessage,
  {
    clientId: 'older-1',
    role: 'assistant',
    content: '初步核查：权限接口返回 `accessDetail` 字段。',
    createdAt: new Date(yesterday).toISOString(),
  } as ChatMessage,
];

const projects: BuddyActivityView[] = [
  { id: 'job-1', title: '核查猪源查看权限与同步逻辑', phase: 'verifying', progress: '正在做 OpenSpec 预检与完整单元测试验证', sessionId: 'exec-1', workbenchUrl: null, projectName: '集鲜', revision: 1 },
  { id: 'job-2', title: '补充无权限猪源过滤单元测试', phase: 'completed', progress: '新增 12 项用例', sessionId: 'exec-2', workbenchUrl: null, projectName: '集鲜', revision: 1 },
  { id: 'job-3', title: '收尾前确认交付范围', phase: 'waiting', progress: '等待确认是否收尾交付', sessionId: 'exec-3', workbenchUrl: null, projectName: '集鲜', revision: 1 },
  { id: 'job-4', title: '同步权限接口说明文档', phase: 'completed', progress: null, sessionId: 'exec-4', workbenchUrl: null, projectName: '集鲜', revision: 1 },
  { id: 'job-5', title: 'OpenSpec 变更记录归档', phase: 'completed', progress: null, sessionId: 'exec-5', workbenchUrl: null, projectName: '集鲜', revision: 1 },
  { id: 'job-6', title: '补充回归验证记录', phase: 'completed', progress: null, sessionId: 'exec-6', workbenchUrl: null, projectName: '集鲜', revision: 1 },
];

function activityFixture(overrides: Partial<AgentBotActivityItem> = {}): AgentBotActivityItem {
  return {
    rootId: 'root-1',
    title: '新希望猪源同步过滤无查看权限的数据',
    description: '结合截图核查集鲜生猪业务中新希望猪源的查看权限与同步逻辑，跳过无查看权限的猪源，确保有权限的猪源正常同步并完成验证。',
    materials: [
      '/A/work/sync/docs/report.md',
      '/B/work/sync/docs/report.md',
      '/A/data/sync/docs/report.md',
      '/B/data/sync/docs/report.md',
      '/A/work/sync/docs/requirements.md',
      '/A/work/sync/docs/design.md',
      '/work/sync-service/assets/flow.png',
    ],
    executionTimes: { 'job-1': { startedAt: today - 600_000, updatedAt: today - 300_000 } },
    sessionId: 'lead-1',
    updatedAt: today,
    state: 'running',
    canSupplement: true,
    projects,
    transcript: {
      companionName: 'Cindy',
      next: { createdAt: 1, rowid: 1 },
      messages: [],
      latestResult: { clientId: 'result-1', summary: '已完成修改并通过验证' },
    },
    ...overrides,
  };
}

const onOpenSession = vi.fn();
const onOpenResult = vi.fn();
const onConversation = vi.fn();
const loadMore = vi.fn(async () => true);

function renderDetails(
  overrides: Partial<AgentBotActivityItem> = {},
  options: { loadingMore?: boolean; messages?: ChatMessage[] } = {},
) {
  return render(
    <AgentBotGoalDetails
      activity={activityFixture(overrides)}
      messages={options.messages ?? messages}
      sessionId="lead-1"
      onOpenMessage={h.openMainMessage}
      onOpenSession={onOpenSession}
      onOpenResult={onOpenResult}
      onConversation={onConversation}
      renderSession={project => (
        <div key={project.id} data-testid={`session-${project.id}`}>{project.title}</div>
      )}
      loadingMore={options.loadingMore ?? false}
      loadMore={loadMore}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentBotGoalDetails', () => {
  it('shows overview by default with goal, latest result, counts and previews without repeating status', () => {
    renderDetails();
    expect(screen.getByRole('tab', { name: /bots\.activity\.tabs\.overview/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/结合截图核查集鲜生猪业务/)).toBeTruthy();
    expect(screen.getByText('bots.activity.overview.latestResult')).toBeTruthy();
    expect(screen.getByText('已完成修改并通过验证')).toBeTruthy();
    expect(screen.queryByText('bots.activity.phase.working')).toBeNull();
    expect(screen.queryByText(/bots\.activity\.executionSessionCount/)).toBeNull();
    expect(screen.getByText('bots.activity.overview.keyProgress:3')).toBeTruthy();
    expect(document.getElementById('agent-bot-goal-tab-tasks')?.textContent).toContain('6');
    expect(document.getElementById('agent-bot-goal-tab-materials')?.textContent).toContain('7');
    expect(document.getElementById('agent-bot-goal-tab-progress')?.textContent).toContain('5');
    for (const label of ['A/work/…/sync/docs', 'B/work/…/sync/docs', 'A/data/…/sync/docs', 'B/data/…/sync/docs']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    fireEvent.click(screen.getByText('核查猪源查看权限与同步逻辑'));
    expect(onOpenSession).toHaveBeenCalledWith('exec-1');
    fireEvent.click(screen.getAllByText('report.md')[0]!);
    expect(h.preview).toHaveBeenCalledWith('lead-1', '/A/work/sync/docs/report.md');
  });

  it('opens the latest result in progress expanded from the overview', () => {
    renderDetails();
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.overview.viewResult' }));
    expect(screen.getByRole('tab', { name: /bots\.activity\.tabs\.progress/ }).getAttribute('aria-selected')).toBe('true');
    const resultItem = document.querySelector('[data-progress-entry="message:result-1"]');
    expect(resultItem).toBeTruthy();
    expect(within(resultItem as HTMLElement).getByTestId('goal-markdown').textContent).toContain('**新希望猪源明确返回无查看权限');
  });

  it('falls back to opening the delivered result when no progress entry exists', () => {
    renderDetails({
      transcript: {
        companionName: 'Cindy',
        next: null,
        messages: [],
        latestResult: { clientId: 'missing', summary: 'Delivered summary' },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.overview.viewResult' }));
    expect(onOpenResult).toHaveBeenCalledOnce();
  });

  it('collapses long progress into a plain preview and expands into readable markdown', () => {
    renderDetails();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    const entry = () => document.querySelector('[data-progress-entry="message:result-1"]') as HTMLElement;
    expect(entry().textContent).toContain('新希望猪源明确返回无查看权限');
    expect(entry().textContent).not.toContain('**');
    expect(within(entry()).queryByTestId('goal-markdown')).toBeNull();
    fireEvent.click(within(entry()).getByRole('button', { name: 'bots.activity.progress.expand' }));
    expect(within(entry()).getByTestId('goal-markdown').textContent).toContain('**新希望猪源明确返回无查看权限（`accessDetail=false`）时，直接跳过同步。**');
    expect(within(entry()).getByRole('button', { name: 'bots.activity.progress.collapse' })).toBeTruthy();
    fireEvent.click(within(entry()).getByRole('button', { name: 'bots.activity.progress.collapse' }));
    expect(within(entry()).queryByTestId('goal-markdown')).toBeNull();
  });

  it('groups progress by day, collapses days, filters key events and loads earlier records', () => {
    renderDetails();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    expect(screen.getByText('bots.activity.progress.count:5')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /bots\.activity\.progress\.(today|yesterday)/ })[0]!.className).not.toContain('justify-between');
    expect(screen.getAllByRole('button', { name: 'bots.activity.openSourceMessage' })[0]!.className).not.toContain('ml-auto');
    const dayHeads = screen.getAllByRole('button', { name: /bots\.activity\.progress\.(today|yesterday)/ });
    expect(dayHeads).toHaveLength(2);
    expect(dayHeads[0]!.textContent).toContain('bots.activity.progress.today');
    expect(dayHeads[1]!.textContent).toContain('bots.activity.progress.yesterday');
    fireEvent.click(dayHeads[0]!);
    expect(document.querySelector('[data-progress-entry="message:result-1"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /bots\.activity\.progress\.today/ }));
    expect(document.querySelector('[data-progress-entry="message:result-1"]')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-progress-filter="key"]')!);
    expect(document.querySelector('[data-progress-entry="message:user-1"]')).toBeNull();
    expect(document.querySelector('[data-progress-entry="message:result-1"]')).toBeTruthy();
    expect(screen.getByText('bots.activity.progress.count:3')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-progress-filter="all"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.progress.loadEarlier' }));
    expect(loadMore).toHaveBeenCalledOnce();
  });

  it('links progress entries to the source message and hides load earlier when complete', () => {
    renderDetails({ transcript: { companionName: 'Cindy', next: null, messages: [], latestResult: { clientId: 'result-1', summary: 'Done' } } });
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    const links = screen.getAllByRole('button', { name: 'bots.activity.openSourceMessage' });
    expect(links).toHaveLength(3);
    fireEvent.click(links[0]!);
    expect(h.openMainMessage).toHaveBeenCalledWith('result-1', expect.objectContaining({ href: expect.stringContaining('message=result-1') }));
    expect(screen.getByText('bots.activity.progress.allLoaded:5')).toBeTruthy();
  });

  it('does not present ordinary progress as result when no delivery exists', () => {
    const check: ChatMessage = {
      clientId: 'check-1',
      role: 'assistant',
      content: '现在还在检查，请稍等。',
      createdAt: new Date(today).toISOString(),
      buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'progress' } as never,
    } as ChatMessage;
    renderDetails(
      { projects: [], executionTimes: {}, transcript: { companionName: 'Cindy', next: null, messages: [] } },
      { messages: [check] },
    );
    expect(screen.queryByText('bots.activity.overview.latestResult')).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.activity.overview.viewResult' })).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.activity.overview.viewProgress' })).toBeTruthy();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    const entry = document.querySelector('[data-progress-entry="message:check-1"]') as HTMLElement;
    expect(entry.textContent).toContain('bots.activity.progress.kind.progress');
    expect(entry.textContent).not.toContain('bots.activity.progress.kind.result');
    fireEvent.click(document.querySelector('[data-progress-filter="key"]')!);
    expect(document.querySelector('[data-progress-entry="message:check-1"]')).toBeNull();
    expect(screen.getByText('bots.activity.progress.empty')).toBeTruthy();
  });

  it('shows delivery results from backend message semantics and expands them', () => {
    const delivered: ChatMessage = {
      clientId: 'deliver-1',
      role: 'assistant',
      content: '**正式交付结果**：已完成核查。',
      createdAt: new Date(today).toISOString(),
      buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'delivery' } as never,
    } as ChatMessage;
    renderDetails(
      { transcript: { companionName: 'Cindy', next: null, messages: [] } },
      { messages: [delivered] },
    );
    expect(screen.getByText('bots.activity.overview.latestResult')).toBeTruthy();
    expect(screen.getByText('正式交付结果：已完成核查。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.overview.viewResult' }));
    const entry = document.querySelector('[data-progress-entry="message:deliver-1"]') as HTMLElement;
    expect(entry).toBeTruthy();
    expect(within(entry).getByTestId('goal-markdown').textContent).toContain('**正式交付结果**');
  });

  it('keeps code-only messages previewable with identifiers intact', () => {
    const code: ChatMessage = {
      clientId: 'code-1',
      role: 'assistant',
      content: '```ts\nexport const foo_bar = 1;\nexport function baz_qux() {\n  return foo_bar + 1;\n}\n```',
      createdAt: new Date(today).toISOString(),
      buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'delivery' } as never,
    } as ChatMessage;
    renderDetails(
      { transcript: { companionName: 'Cindy', next: null, messages: [] } },
      { messages: [code] },
    );
    expect(screen.getByText('export const foo_bar = 1; export function baz_qux() { return foo_bar + 1; }')).toBeTruthy();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    const entry = document.querySelector('[data-progress-entry="message:code-1"]') as HTMLElement;
    expect(entry.textContent).toContain('foo_bar');
    expect(within(entry).getByRole('button', { name: 'bots.activity.progress.expand' })).toBeTruthy();
    fireEvent.click(within(entry).getByRole('button', { name: 'bots.activity.progress.expand' }));
    expect(within(entry).getByTestId('goal-markdown').textContent).toContain('foo_bar');
  });

  it('shows loading state for earlier progress', () => {
    renderDetails({}, { loadingMore: true });
    fireEvent.click(document.getElementById('agent-bot-goal-tab-progress')!);
    const button = screen.getByRole('button', { name: 'bots.activity.progress.loading' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('filters materials, distinguishes same-name files, resets and groups directories', () => {
    renderDetails();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-materials')!);
    expect(screen.getByText('bots.activity.filesTitle:7')).toBeTruthy();
    expect(screen.getByText('bots.activity.files.grouped:7')).toBeTruthy();
    for (const label of ['A/work/…/sync/docs', 'B/work/…/sync/docs', 'A/data/…/sync/docs', 'B/data/…/sync/docs']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    const search = screen.getByPlaceholderText('bots.activity.files.search');
    fireEvent.change(search, { target: { value: 'report.md' } });
    expect(screen.getByText('bots.activity.files.found:4')).toBeTruthy();
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-material-path]'));
    expect(rows).toHaveLength(4);
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringContaining('A/work/…/sync/docs'),
      expect.stringContaining('B/work/…/sync/docs'),
      expect.stringContaining('A/data/…/sync/docs'),
      expect.stringContaining('B/data/…/sync/docs'),
    ]);
    expect(rows.every(row => row.textContent?.includes('report.md'))).toBe(true);
    fireEvent.click(rows[0]!);
    expect(h.preview).toHaveBeenCalledWith('lead-1', '/A/work/sync/docs/report.md');
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /bots\.activity\.files\.types\.image/ }));
    expect(screen.getByText(/bots\.activity\.files\.found:1/)).toBeTruthy();
    expect(screen.getByText('flow.png')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /bots\.activity\.files\.types\.image/ }));
    fireEvent.click(screen.getByText('bots.activity.files.clearFilter'));
    expect(screen.getByText('bots.activity.files.grouped:7')).toBeTruthy();
    const docsGroup = document.querySelector<HTMLElement>('[data-material-group="/A/work/sync/docs"]')!;
    expect(within(docsGroup).getByText('bots.activity.countItems:3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.files.expandGroup:1' }));
    expect(screen.getByRole('button', { name: 'bots.activity.files.collapseGroup' })).toBeTruthy();
    fireEvent.click(docsGroup);
    expect(document.querySelector('[data-material-path="/A/work/sync/docs/requirements.md"]')).toBeNull();
  });

  it('shows empty material states for no matches and no files', () => {
    const view = renderDetails();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-materials')!);
    const search = screen.getByPlaceholderText('bots.activity.files.search');
    fireEvent.change(search, { target: { value: 'nothing-matches' } });
    expect(screen.getByText('bots.activity.files.empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.files.reset' }));
    expect(screen.getByText('bots.activity.files.grouped:7')).toBeTruthy();
    view.unmount();
    renderDetails({ materials: [] }, { messages: [] });
    fireEvent.click(document.getElementById('agent-bot-goal-tab-materials')!);
    expect(screen.getByText('bots.activity.files.emptyAll')).toBeTruthy();
  });

  it('groups tasks by phase, previews completed tasks and opens the conversation', () => {
    renderDetails();
    fireEvent.click(document.getElementById('agent-bot-goal-tab-tasks')!);
    const region = screen.getByRole('region', { name: 'bots.activity.relatedTasks' });
    expect(within(region).getByText('bots.activity.tasks.groups.active')).toBeTruthy();
    expect(within(region).getByText('bots.activity.tasks.groups.attention')).toBeTruthy();
    expect(within(region).getByText('bots.activity.tasks.groups.done')).toBeTruthy();
    expect(within(region).getByTestId('session-job-1')).toBeTruthy();
    expect(within(region).getByTestId('session-job-3')).toBeTruthy();
    expect(within(region).getByTestId('session-job-2')).toBeTruthy();
    expect(within(region).getByTestId('session-job-4')).toBeTruthy();
    expect(within(region).queryByTestId('session-job-5')).toBeNull();
    fireEvent.click(within(region).getByRole('button', { name: 'bots.activity.tasks.expandDone:2' }));
    expect(within(region).getByTestId('session-job-5')).toBeTruthy();
    expect(within(region).getByTestId('session-job-6')).toBeTruthy();
    fireEvent.click(within(region).getByRole('button', { name: 'bots.activity.tasks.collapseDone' }));
    expect(within(region).queryByTestId('session-job-5')).toBeNull();
    fireEvent.click(region.querySelector('[data-session-group="attention"]')!);
    expect(within(region).queryByTestId('session-job-3')).toBeNull();
    fireEvent.click(within(region).getByRole('button', { name: 'bots.activity.tasks.viewConversation' }));
    expect(onConversation).toHaveBeenCalledOnce();
  });

  it('shows empty tasks when there are no execution projects', () => {
    renderDetails({ projects: [] });
    fireEvent.click(document.getElementById('agent-bot-goal-tab-tasks')!);
    expect(screen.getByText('bots.activity.tasks.empty')).toBeTruthy();
  });

  it('shows blocked closeout callout with retry action and delivery steps', () => {
    const onAction = vi.fn();
    const onSupplement = vi.fn();
    render(
      <AgentBotGoalDetails
        activity={activityFixture({
          state: 'completed',
          projects: [
            { id: 'job-1', title: 'Fix stats', phase: 'completed', progress: null, sessionId: 'exec-1', workbenchUrl: null, revision: 1 },
          ],
          closeout: {
            id: 'c-1', updatedAt: today, inputRevision: '1:1', phase: 'pending',
            items: [{ sessionId: 'exec-1', title: 'Fix stats', state: 'pending', reason: 'unmerged' }],
          },
        })}
        messages={messages}
        sessionId="lead-1"
        onOpenMessage={h.openMainMessage}
        onOpenSession={onOpenSession}
        onOpenResult={onOpenResult}
        onAction={onAction}
        onSupplement={onSupplement}
        renderSession={project => <div key={project.id}>{project.title}</div>}
        loadingMore={false}
        loadMore={loadMore}
      />,
    );
    const callout = screen.getByTestId('agent-bot-goal-status-callout');
    expect(callout.getAttribute('data-goal-status-kind')).toBe('blocked');
    fireEvent.click(within(callout).getByTestId('agent-bot-goal-primary-action'));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('closeout');
    const steps = screen.getByTestId('agent-bot-goal-delivery-steps');
    expect(steps.textContent).toContain('bots.activity.deliverySteps.tasksEnded');
    expect(steps.textContent).toContain('bots.activity.deliverySteps.projectDelivery');
    expect(steps.textContent).toContain('bots.activity.deliverySteps.verifyAndArchive');
  });

  it.each([
    ['dispatch_failed', 'dispatchFailed', 'handleInMain'],
    ['paused', 'paused', 'resumeInMain'],
  ] as const)('routes %s to the main chat even with a previous result', (kind, hint, action) => {
    const onSupplement = vi.fn();
    const prior = { ...projects[0]!, phase: 'completed' as const };
    const activity = activityFixture(kind === 'paused'
      ? { state: 'waiting', followUp: { anchor: 'a', revision: 1, state: 'paused' }, projects: [prior] }
      : { state: 'failed', failureReason: 'lost', projects: [prior] });
    render(
      <AgentBotGoalDetails
        activity={activity}
        messages={[]}
        sessionId="lead-1"
        onOpenMessage={h.openMainMessage}
        onOpenSession={onOpenSession}
        onSupplement={onSupplement}
        renderSession={project => <div key={project.id}>{project.title}</div>}
        loadingMore={false}
        loadMore={loadMore}
      />,
    );
    const callout = screen.getByTestId('agent-bot-goal-status-callout');
    expect(callout.getAttribute('data-goal-status-kind')).toBe(kind);
    expect(within(callout).getByText(`bots.activity.statusHints.${hint}`)).toBeTruthy();
    fireEvent.click(within(callout).getByRole('button', { name: `bots.activity.actions.${action}` }));
    expect(onSupplement).toHaveBeenCalledOnce();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it.each([
    ['retrying', 'retrying', 'retrying'],
    ['pending_delivery', 'pendingDelivery', 'completed'],
  ] as const)('shows %s separately from delivery and respects closeout in progress', (kind, hint, phase) => {
    const closing = kind === 'pending_delivery';
    const onAction = vi.fn();
    render(
      <AgentBotGoalDetails
        activity={activityFixture({
          state: closing ? 'completed' : 'running',
          projects: [{ ...projects[0]!, phase }],
          closeoutInProgress: closing,
        })}
        messages={[]}
        sessionId="lead-1"
        onOpenMessage={h.openMainMessage}
        onOpenSession={onOpenSession}
        onAction={onAction}
        actionPending={closing}
        renderSession={project => <div key={project.id}>{project.title}</div>}
        loadingMore={false}
        loadMore={loadMore}
      />,
    );
    const callout = screen.getByTestId('agent-bot-goal-status-callout');
    expect(callout.getAttribute('data-goal-status-kind')).toBe(kind);
    expect(within(callout).getByText(closing ? 'bots.activity.closing' : `bots.activity.statusHints.${hint}`)).toBeTruthy();
    const button = within(callout).getByRole('button', { name: 'bots.activity.actions.openCurrentTask' });
    expect((button as HTMLButtonElement).disabled).toBe(closing);
    fireEvent.click(button);
    if (closing) expect(onOpenSession).not.toHaveBeenCalled();
    else expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('exec-1');
    expect(onAction).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('agent-bot-goal-delivery-steps')).queryByText('bots.activity.deliverySteps.delivered')).toBeNull();
  });

  it('shows idle review on delivered goals', () => {
    const onSupplement = vi.fn();
    render(
      <AgentBotGoalDetails
        activity={activityFixture({ state: 'completed' })}
        messages={[]}
        sessionId="lead-1"
        onOpenMessage={h.openMainMessage}
        onOpenSession={onOpenSession}
        onSupplement={onSupplement}
        renderSession={project => <div key={project.id}>{project.title}</div>}
        loadingMore={false}
        loadMore={loadMore}
      />,
    );
    expect(screen.getByText('bots.activity.statusHints.completedIdleReview')).toBeTruthy();
    expect(screen.getByTestId('agent-bot-goal-delivery-steps').textContent).toContain('bots.activity.deliverySteps.idleReview');
  });
});
