// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import type { DmThreadTabState } from '../botGroupSidebarSession';
import { AgentBotActivityProcess } from '../AgentBotActivityProcess';
import { mergeAgentBotActivityMessages } from '../agentBotActivityMessages';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX } from '../../../../shared/buddyActivity';
import { AgentBotActivityInputStatus, AgentBotActivityReplyLink } from '../AgentBotActivityWorkspace';
import { BotChatQuoteProvider, useBotChatQuote, type BotChatQuoteValue } from '../botChatQuoteContext';
import { BotChatReplyTarget } from '../BotChatQuoteViews';
import type { ChatMessage } from '@/lib/makerChatStore';

const h = vi.hoisted(() => ({
  rows: undefined as AgentBotActivityItem[] | undefined,
  failed: false,
  retry: vi.fn(),
  loadMore: vi.fn(async () => true),
  openDispatchedTaskTab: vi.fn(async (_sessionId: string) => undefined),
  openDmThreadTab: vi.fn(async (_state: unknown) => undefined),
  openWorkbenchTab: vi.fn(async () => true),
  openExternal: vi.fn(async () => ({ success: true })),
  setAgentBotActivityTarget: vi.fn(),
  clearAgentBotActivityTargetForRoot: vi.fn(),
  clearAgentBotActivityTarget: vi.fn(),
  useAgentBotActivityTarget: vi.fn(() => null),
  patchState: vi.fn(),
  toastError: vi.fn(),
  changeArchive: vi.fn(async (_request: unknown) => 'pending'),
  messageStreamProps: [] as Array<Record<string, unknown>>,
  capturedQuoteContext: undefined as BotChatQuoteValue | null | undefined,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}` : key,
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError } }));
vi.mock('../useAgentBotActivities', () => ({
  useAgentBotActivities: () => ({ rows: h.rows, failed: h.failed, retry: h.retry, loadMore: h.loadMore, loadingMore: false }),
}));
vi.mock('@/features/right-sidebar/lib/openDispatchedTaskTab', () => ({
  openDispatchedTaskTab: h.openDispatchedTaskTab,
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({
  openDmThreadTab: h.openDmThreadTab,
}));
vi.mock('@/cindy-brain/workbenchTaskNavigation', () => ({
  openWorkbenchTab: h.openWorkbenchTab,
}));
vi.mock('../agentBotActivityTarget', () => ({
  setAgentBotActivityTarget: h.setAgentBotActivityTarget,
  clearAgentBotActivityTargetForRoot: h.clearAgentBotActivityTargetForRoot,
  clearAgentBotActivityTarget: h.clearAgentBotActivityTarget,
  useAgentBotActivityTarget: h.useAgentBotActivityTarget,
}));
vi.mock('@/features/cc-agent/SessionRouteOriginGate', () => ({
  SessionRouteOriginGate: ({ children }: { children: unknown }) => <div data-testid="origin-gate">{children as never}</div>,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp }: { sessionIdProp: string }) => <div data-testid={`lane-${sessionIdProp}`} />,
}));

vi.mock('@/components/chat/MessageStream', () => ({
  MessageStream: (props: Record<string, unknown>) => {
    h.messageStreamProps.push(props);
    h.capturedQuoteContext = useBotChatQuote(props.sessionId as string | undefined);
    return <div data-testid="fallback-message-stream" />;
  },
}));
vi.mock('@/lib/makerChatStore', () => ({ mapServerMessages: (messages: unknown[]) => messages }));

const tabState: DmThreadTabState = {
  botId: 'bot-1',
  rootSessionId: 'lead-1',
  rootClientId: 'root-1',
  title: 'Investigate & fix',
  activity: true,
};

const tabCtx = {
  patchState: h.patchState,
} as unknown as TabKindBodyProps<DmThreadTabState>['ctx'];

beforeEach(() => {
  h.rows = undefined;
  h.failed = false;
  h.messageStreamProps = [];
  h.capturedQuoteContext = undefined;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    openExternal: h.openExternal,
    maker: { changeAgentBotActivityArchive: h.changeArchive },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentBotActivityProcess', () => {
  it('keeps user decisions and activity plans visible while hiding checkpoint plans', () => {
    const timestamp = '2026-12-08T00:00:00.000Z';
    const checkpointId = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + 'execution:3';
    const plan = (id: string, replyToClientId: string): ChatMessage => ({
      clientId: id, role: 'tool_use', content: '', createdAt: timestamp, toolName: 'update_plan', replyToClientId,
    });
    const decision: ChatMessage = {
      clientId: 'decision', role: 'ask_user', content: '', createdAt: timestamp, replyToClientId: checkpointId,
    };
    expect(mergeAgentBotActivityMessages([], [
      plan('checkpoint-plan', checkpointId), plan('old-plan', 'agent-bot-activity-review:execution:2'),
      plan('owner-plan', 'agent-bot-activity-input:owner'), decision,
    ]).map(message => message.clientId)).toEqual(['owner-plan', 'decision']);
  });

  it('sends closeout for the exact activity behind a historical conversation without a lane', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Historical calculation', sessionId: null, updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true }];
    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(h.messageStreamProps.at(-1)).toMatchObject({
      sessionId: 'lead-1',
      agentBotActivityProcess: true,
      agentBotTimeline: true,
      readOnly: true,
    });
    expect(typeof h.capturedQuoteContext?.quote).toBe('function');
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getByRole('heading', { name: 'Historical calculation' })).toBeTruthy();
    expect(header.getByRole('button', { name: 'bots.activity.archive' })).toBeTruthy();
    fireEvent.click(header.getByRole('button', { name: 'bots.activity.closeout' }));
    expect(h.changeArchive).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'lead-1', rootId: 'root-1', updatedAt: 20, action: 'closeout',
    });
    await waitFor(() => expect(h.retry).toHaveBeenCalled());
    h.rows = [{ ...h.rows[0]!, closeout: { id: 'request', updatedAt: 20, inputRevision: '1:1', phase: 'pending',
      items: [{ sessionId: 'execution', title: 'Project in use', state: 'pending', reason: 'busy' }] } }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(header.getByText(/Project in use.*closeoutReason.busy/)).toBeTruthy();
    fireEvent.click(header.getByRole('button', { name: 'bots.activity.closeoutRetry' }));
    await waitFor(() => expect(h.changeArchive).toHaveBeenCalledTimes(2));
  });

  it('shows all execution sessions immediately with titles, projects and states', async () => {
    const wbUrl = 'http://127.0.0.1:4123/development-workbench?focus='
      + encodeURIComponent('buildr-workbench://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/5f0ef016-d569-4dbf-b5aa-c4655e512979');
    h.rows = [{
      rootId: 'root-1',
      title: 'Fix query routing',
      sessionId: 'lane-session',
      updatedAt: 100,
      state: 'running',
      canSupplement: true,
      executionSessionCount: 4,
      projects: [
        {
          id: 'done-query',
          kind: 'query',
          title: 'Initial repo inspection',
          projectPath: '/Users/chenjun/workspaces/cindy',
          phase: 'completed',
          progress: 'Found 4 blocker points',
          sessionId: 'sess-done-query',
          workbenchUrl: null,
          revision: 3,
        },
        {
          id: 'run-proj',
          kind: 'project',
          title: 'Implement backend handler',
          projectName: 'Cindy Desktop',
          projectPath: '/Users/chenjun/workspaces/cindy',
          phase: 'verifying',
          progress: 'Running vitest suite',
          sessionId: 'sess-run-proj',
          workbenchUrl: wbUrl,
          revision: 2,
        },
        {
          id: 'wait-query',
          kind: 'query',
          title: 'Confirm schema question',
          projectPath: '/Users/chenjun/workspaces/docs',
          phase: 'waiting',
          progress: 'Awaiting decision',
          sessionId: 'sess-wait-query',
          workbenchUrl: null,
          revision: 1,
        },
        {
          id: 'fail-proj',
          kind: 'project',
          title: 'Legacy migration check',
          projectName: 'Buildr App',
          phase: 'failed',
          progress: 'Missing fixture',
          sessionId: 'sess-fail-proj',
          workbenchUrl: null,
          revision: 1,
        },
      ],
    }];

    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const trigger = screen.getByRole('button', { name: 'bots.activity.executionSessions' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading').getAttribute('title')).toBe('Fix query routing');
    expect(h.patchState).toHaveBeenCalledWith({ title: 'Fix query routing' });
    fireEvent.click(trigger);
    const section = screen.getByRole('dialog', { name: 'bots.activity.executionSessions' });

    const rows = Array.from(section.querySelectorAll('[data-execution-session]'));
    expect(rows.map(el => el.getAttribute('data-execution-session'))).toEqual([
      'done-query', 'run-proj', 'wait-query', 'fail-proj',
    ]);
    expect(within(section).getByText('Initial repo inspection')).toBeTruthy();
    expect(within(section).getByText('cindy')).toBeTruthy();
    expect(within(section).getByText('docs')).toBeTruthy();
    expect(within(section).getByText('Cindy Desktop')).toBeTruthy();
    expect(within(section).getByText('bots.activity.phase.verifying')).toBeTruthy();
    expect(within(section).queryByText(/bots.activity.kind\./)).toBeNull();
    expect(within(section).queryByText('Running vitest suite')).toBeNull();

    expect(within(section).queryByRole('button', { name: /stop|archive|停止|归档/i })).toBeNull();

    fireEvent.click(screen.getByText('bots.duplex.supplementHere'));
    expect(h.setAgentBotActivityTarget).toHaveBeenCalledWith('lead-1', 'root-1', 'Fix query routing');

    fireEvent.click(within(section).getByText('Implement backend handler'));
    expect(h.openDispatchedTaskTab).toHaveBeenCalledExactlyOnceWith('sess-run-proj');

    h.openDispatchedTaskTab.mockClear();
    fireEvent.click(within(section).getByRole('button', { name: 'bots.activity.openWorkbench' }));
    await waitFor(() => expect(h.openWorkbenchTab).toHaveBeenCalledWith('lead-1', {
      origin: 'http://127.0.0.1:4123',
      path: '/development-workbench?focus=buildr-workbench%3A%2F%2Faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%2F5f0ef016-d569-4dbf-b5aa-c4655e512979&embed=cindy',
    }));
    expect(h.openDispatchedTaskTab).not.toHaveBeenCalled();

  });

  it('keeps completed sessions visible, updates full titles and falls back to openExternal', async () => {
    h.openWorkbenchTab.mockResolvedValueOnce(false);
    h.rows = [{
      rootId: 'root-1',
      title: 'All done activity',
      sessionId: 'lane-session',
      updatedAt: 200,
      state: 'completed',
      canSupplement: false,
      executionSessionCount: 1,
      projects: [{
        id: 'only-done',
        kind: 'project',
        title: 'Build feature',
        projectName: 'Main Repo',
        phase: 'completed',
        progress: 'Merged',
        sessionId: 'sess-only-done',
        workbenchUrl: 'http://127.0.0.1:4123/development-workbench?task=5f0ef016-d569-4dbf-b5aa-c4655e512979',
        revision: 4,
      }],
    }];

    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.executionSessions' }));
    expect(screen.getByText('Build feature')).toBeTruthy();

    const activityTitle = 'All done activity '.repeat(10).trim();
    const executionTitle = 'A long renamed execution session '.repeat(10).trim();
    const activity = h.rows[0]!;
    h.rows = [{ ...activity, title: activityTitle, projects: [{ ...activity.projects[0]!, title: executionTitle }] }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.getByRole('heading').getAttribute('title')).toBe(activityTitle);
    expect(screen.getByTitle(executionTitle)).toBeTruthy();
    expect(screen.queryByText('Build feature')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.openWorkbench' }));
    await waitFor(() => expect(h.openExternal).toHaveBeenCalledWith(
      'http://127.0.0.1:4123/development-workbench?task=5f0ef016-d569-4dbf-b5aa-c4655e512979',
    ));
  });

  it('keeps archived activities read-only, disables supplement/quote actions, and clears stale targets', async () => {
    h.rows = [{
      rootId: 'root-1',
      title: 'Archived work',
      sessionId: null,
      updatedAt: 50,
      archivedAt: 100,
      state: 'completed',
      projects: [],
      canSupplement: false,
    }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getByRole('button', { name: 'bots.activity.restore' })).toBeTruthy();
    expect(header.queryByRole('button', { name: 'bots.activity.archive' })).toBeNull();
    expect(header.queryByRole('button', { name: 'bots.activity.closeout' })).toBeNull();
    expect(screen.queryByText('bots.duplex.supplementHere')).toBeNull();
    expect(h.messageStreamProps.at(-1)).toMatchObject({ agentBotActivityProcess: true, readOnly: true });
    expect(h.capturedQuoteContext?.quote).toBeUndefined();
    await waitFor(() => expect(h.clearAgentBotActivityTargetForRoot).toHaveBeenCalledWith('lead-1', 'root-1'));
  });
});

it('renders failed and unconfirmed status under Agent Bot user bubbles with an activity link', () => {
  const view = render(
    <>
      <AgentBotActivityInputStatus
        meta={{ rootId: 'r-ok', state: 'completed', surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotActivityInputStatus
        meta={{ rootId: 'r-paused', state: 'interrupted', pausedAtStartup: true, surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotActivityInputStatus
        meta={{ rootId: 'r-failed', state: 'failed', surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotActivityInputStatus
        meta={{ rootId: 'r-unconfirmed', state: 'interrupted', surface: 'agent-duplex' }}
      />
    </>,
  );
  expect(view.container.querySelectorAll('[data-agent-bot-input-status]')).toHaveLength(2);
  expect(screen.getByText('bots.duplex.failed')).toBeTruthy();
  expect(screen.getByText('bots.duplex.unconfirmed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.viewActivity' }));
  expect(h.openDmThreadTab).toHaveBeenCalledWith({
    botId: 'bot-1',
    rootSessionId: 'lead-1',
    rootClientId: 'r-failed',
    title: undefined,
    activity: true,
  });
});

it('shows the original quote once per activity and keeps its speaker navigation for later replies', () => {
  const original = { clientId: 'request', role: 'user', content: 'Compare both approaches' } as ChatMessage;
  const locate = vi.fn();
  const context: BotChatQuoteValue = {
    sessionId: 'lead-1',
    names: { owner: 'Owner', companion: 'Bot' },
    getMessage: id => id === original.clientId ? original : undefined,
    showReplyTargets: true,
    isFirstReplyFor: () => false,
    isFirstAgentBotReplyFor: id => id !== 'a-2',
    quote: vi.fn(),
    locate,
  };
  const view = render(<>
    <BotChatReplyTarget message={{ clientId: 'a-1' }} context={context}
      agentBotActivityId="a" agentBotReplySourceIds={['request']} />
    <BotChatReplyTarget message={{ clientId: 'a-2' }} context={context}
      agentBotActivityId="a" agentBotReplySourceIds={['request']} />
    <AgentBotActivityReplyLink sessionId="lead-1" botId="bot-1" rootId="a" speakerLabel="Performance" />
    <BotChatReplyTarget message={{ clientId: 'b-1' }} context={context}
      agentBotActivityId="b" agentBotReplySourceIds={['request']} />
  </>);
  expect(view.container.querySelectorAll('[data-bot-reply-target="request"]')).toHaveLength(2);
  expect(screen.getByRole('button', { name: /Performance/ })).toBeTruthy();
});
