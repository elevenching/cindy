// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabKindBodyProps } from '@/features/right-sidebar/types';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import type { DmThreadTabState } from '../botGroupSidebarSession';
import { AgentBotActivityProcess } from '../AgentBotActivityProcess';
import { mergeAgentBotActivityMessages } from '../agentBotActivityMessages';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX } from '../../../../shared/buddyActivity';
import { AgentBotUserActivityFooter, AgentBotActivityReplyLink } from '../AgentBotMessageActivityFooter';
import { BotChatQuoteProvider, useBotChatQuote, type BotChatQuoteValue } from '../botChatQuoteContext';
import { BotChatReplyTarget } from '../BotChatQuoteViews';
import { getPendingBotReplyQuote, setPendingBotReplyQuote } from '../botDmQuote';
import { sessionComposerDraftKey } from '@/lib/sessionComposerDraftKey';
import { clearDraft } from '@/lib/composerDraftStore';
import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';
import type { ChatMessage } from '@/lib/makerChatStore';

const openHeaderMenu = () => fireEvent.keyDown(
  screen.getByRole('button', { name: 'ccAgent.sessionHeader.moreActions' }), { key: 'Enter' });

function openConversation() {
  openHeaderMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'bots.activity.conversation' }));
}

function openGoalTab(tab: 'tasks' | 'materials' | 'progress') {
  fireEvent.click(document.getElementById(`agent-bot-goal-tab-${tab}`)!);
}

const h = vi.hoisted(() => ({
  preview: vi.fn(async () => undefined),
  rows: undefined as AgentBotActivityItem[] | undefined,
  archivedRows: undefined as AgentBotActivityItem[] | undefined,
  failed: false,
  retry: vi.fn(),
  sendParallelBuddy: vi.fn(async () => {}),
  loadMore: vi.fn(async () => true),
  openDispatchedTaskTab: vi.fn(async (_sessionId: string, ..._rest: unknown[]) => undefined),
  openBotGlanceTab: vi.fn(async (_options: unknown) => 'bot-glance'),
  openDmThreadTab: vi.fn(async (_state: unknown) => undefined),
  openWorkbenchTab: vi.fn(async () => true),
  openExternal: vi.fn(async () => ({ success: true })),
  openMainMessage: vi.fn(async (_href: string, _separate: boolean) => undefined),
  navigateActivity: vi.fn(async (_tabId: string, _sessionId: string, _target: import('../../../../shared/sidebarTabWindow').SidebarActivityNavigation) => true),
  setAgentBotActivityTarget: vi.fn(),
  clearAgentBotActivityTargetForRoot: vi.fn(),
  clearAgentBotActivityTarget: vi.fn(),
  useAgentBotActivityTarget: vi.fn(() => null),
  patchState: vi.fn(),
  toastError: vi.fn(),
  changeArchive: vi.fn(async (_request: unknown) => 'pending'),
  messageStreamProps: [] as Array<Record<string, unknown>>,
  sessionViewProps: [] as Array<Record<string, unknown>>,
  capturedQuoteContext: undefined as BotChatQuoteValue | null | undefined,
  profiles: [{ id: 'bot-1', name: 'Cindy', avatar: 'sparkles', avatarColor: '#3366ff' }] as Array<{
    id: string; name: string; templateId?: string; avatar?: string | null; avatarColor?: string | null;
  }>,
  sidebarWindow: false,
  sidebarTabWindow: false,
  locationPathname: '/mock',
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}` : key,
  }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="goal-markdown">{content}</div>,
}));
vi.mock('@/components/chat/SessionLinkChip', () => ({
  useSessionLinkTarget: (href: string) => ({ openTarget: (separate: boolean) => h.openMainMessage(href, separate) }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError } }));
vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({ openExternalFileInSidebarFileBrowser: h.preview }));
vi.mock('../useAgentBotActivities', () => ({
  useAgentBotActivities: (_botId: string, _sessionId: string, _target: unknown, _enabled: boolean,
    _includeTranscript: boolean, archived: boolean) => ({
    rows: archived ? h.archivedRows : h.rows, failed: h.failed, retry: h.retry, loadMore: h.loadMore, loadingMore: false,
  }),
}));
vi.mock('@/features/right-sidebar/lib/openDispatchedTaskTab', () => ({
  openDispatchedTaskTab: h.openDispatchedTaskTab,
}));
vi.mock('@/features/right-sidebar/lib/openBotGlanceTab', () => ({
  openBotGlanceTab: h.openBotGlanceTab,
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({
  openDmThreadTab: h.openDmThreadTab,
}));
vi.mock('@/cindy-brain/workbenchTaskNavigation', () => ({
  openWorkbenchTab: h.openWorkbenchTab,
}));
vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: () => h.sidebarTabWindow }));
vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => h.sidebarWindow,
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => h.profiles,
  ensureBotProfilesLoaded: vi.fn(async () => h.profiles),
  hasLoadedBotProfiles: () => true,
}));
vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot: { name: string } }) => (
    <span data-testid="mock-bot-avatar" data-bot-name={bot.name} />
  ),
}));
vi.mock('../agentBotActivityTarget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agentBotActivityTarget')>();
  return {
    ...actual,
    setAgentBotActivityTarget: h.setAgentBotActivityTarget,
    clearAgentBotActivityTargetForRoot: h.clearAgentBotActivityTargetForRoot,
    clearAgentBotActivityTarget: h.clearAgentBotActivityTarget,
    useAgentBotActivityTarget: h.useAgentBotActivityTarget,
  };
});
vi.mock('@/features/cc-agent/SessionRouteOriginGate', () => ({
  SessionRouteOriginGate: ({ children }: { children: unknown }) => <div data-testid="origin-gate">{children as never}</div>,
}));
vi.mock('@/hooks/useWindowVisible', () => ({ useWindowShown: () => true, useVisibleNow: () => Date.now() }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => null }));
vi.mock('../botDmThreads', () => ({ useBotDmThreadList: () => ({ threads: new Map(), reload: vi.fn() }) }));
vi.mock('../BotDmThreadViews', () => ({ BotDmThreadPanel: () => null }));
vi.mock('@/features/right-sidebar/store', () => ({
  closeTab: vi.fn(async () => undefined),
  subscribe: () => () => {},
  getBucket: () => ({ tabs: [] }),
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', async () => {
  const { useLocation } = await import('react-router-dom');
  const { useWorktrees } = await import('@/contexts/WorktreeContext');
  return {
    CCAgentSessionView: (props: Record<string, unknown>) => {
      let pathname = 'no-router';
      try {
        pathname = useLocation().pathname;
      } catch {
        pathname = 'no-router';
      }
      let worktreeOk = false;
      try {
        useWorktrees();
        worktreeOk = true;
      } catch {
        worktreeOk = false;
      }
      h.locationPathname = pathname;
      h.sessionViewProps.push(props);
      return (
        <div
          data-testid={`lane-${String(props.sessionIdProp)}`}
          data-router-path={pathname}
          data-worktree-ok={String(worktreeOk)}
        />
      );
    },
  };
});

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
  tabId: 'tab-activity',
  patchState: h.patchState,
} as unknown as TabKindBodyProps<DmThreadTabState>['ctx'];

beforeEach(() => {
  h.rows = undefined;
  h.archivedRows = undefined;
  h.failed = false;
  h.messageStreamProps = [];
  h.sessionViewProps = [];
  h.capturedQuoteContext = undefined;
  h.sidebarWindow = false;
  h.sidebarTabWindow = false;
  h.locationPathname = '/mock';
  h.profiles = [{ id: 'bot-1', name: 'Cindy', avatar: 'sparkles', avatarColor: '#3366ff' }];
  clearDraft(`${sessionComposerDraftKey('lane-session', null)}:bot-reply-quote`);
  clearDraft(`${sessionComposerDraftKey('lead-1', null)}:bot-reply-quote`);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    openExternal: h.openExternal,
    maker: { changeAgentBotActivityArchive: h.changeArchive, input: { sendParallelBuddy: h.sendParallelBuddy } },
    sidebarTabWindow: { navigateActivity: h.navigateActivity },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('retries a persisted routing failure using only its message and failure IDs', async () => {
  const { rerender } = render(<AgentBotUserActivityFooter clientId="original" sessionId="main" canRetryRouting
    meta={{ rootId: 'original', surface: 'agent-duplex', state: 'failed', targets: [],
      routingFailure: { id: 'attempt-1', issue: 'format' } }} />);
  expect(screen.getByRole('status').textContent).toBe('bots.activity.routingFailure.format');
  fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
  await waitFor(() => expect(h.sendParallelBuddy).toHaveBeenCalledWith('main', {
    retryClientId: 'original', failureId: 'attempt-1',
  }));
  rerender(<AgentBotUserActivityFooter clientId="original" sessionId="main" canRetryRouting
    meta={{ rootId: 'original', surface: 'agent-duplex', state: 'accepted', routingOutcome: 'classifying' }} />);
  expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('shows a distinct retryable status when a model switch cannot complete', async () => {
  render(<AgentBotUserActivityFooter clientId="original" sessionId="main" canRetryRouting
    meta={{ rootId: 'original', surface: 'agent-duplex', state: 'failed', targets: [],
      routingFailure: { id: 'attempt-2', issue: 'modelSwitch' } }} />);
  expect(screen.getByRole('status').textContent).toBe('bots.activity.routingFailure.modelSwitch');
  fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
  await waitFor(() => expect(h.sendParallelBuddy).toHaveBeenCalledWith('main', {
    retryClientId: 'original', failureId: 'attempt-2',
  }));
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

  it('keeps native session events and system cards while hiding the internal activity envelope', () => {
    const createdAt = '2026-12-08T10:00:00.000Z';
    const events: ChatMessage[] = [
      { clientId: 'private', role: 'user', content: 'internal routing', createdAt },
      { clientId: 'switch', role: 'agent_switch', content: '', createdAt },
      { clientId: 'card', role: 'user', systemCardType: 'status', content: '', createdAt },
      { clientId: 'review', role: 'plan_review', content: '', createdAt },
    ];
    expect(mergeAgentBotActivityMessages([], events)).toEqual(events.slice(1));
  });

  it('merges lane process steps and system cards with conversation replies while deduping plain lane prose', () => {
    const convUser: ChatMessage = {
      clientId: 'conv-u1', role: 'user', content: 'Check logs', createdAt: '2026-12-08T10:00:00.000Z',
    };
    const convAssistant: ChatMessage = {
      clientId: 'conv-a1', role: 'assistant', content: 'Final answer', createdAt: '2026-12-08T10:00:00.000Z',
    };
    const laneUser: ChatMessage = {
      clientId: 'lane-u1', role: 'user', content: 'Wrapped envelope', createdAt: '2026-12-08T10:00:00.000Z',
    };
    const thinking: ChatMessage = {
      clientId: 'think-1', role: 'thinking', content: 'Inspecting log lines', createdAt: '2026-12-08T10:00:00.000Z',
    };
    const toolUse: ChatMessage = {
      clientId: 'tool-1', role: 'tool_use', content: '', toolUseId: 't1', toolName: 'read_file',
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    const toolResult: ChatMessage = {
      clientId: 'result-1', role: 'tool_result', content: 'ok', toolUseId: 't1',
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    const handoff: ChatMessage = {
      clientId: 'handoff-1', role: 'user', systemCardType: 'input-handoff', content: 'handoff', createdAt: '2026-12-08T10:00:00.000Z',
    };
    const sysCard: ChatMessage = {
      clientId: 'sys-1', role: 'assistant', content: 'rebuilt', systemCardType: 'context-rebuild',
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    const lanePlainProse: ChatMessage = {
      clientId: 'lane-prose', role: 'assistant', content: 'Duplicate prose', botPrivateReply: true,
      createdAt: '2026-12-08T10:00:00.000Z',
    };
    const laneFinal: ChatMessage = {
      clientId: 'lane-final', role: 'assistant', content: 'Lane final answer', botPrivateReply: true, turnCompleted: true,
      createdAt: '2026-12-08T10:00:00.500Z',
    };
    const laneDuplicate: ChatMessage = {
      clientId: 'lane-duplicate', role: 'assistant', content: 'Final answer', botPrivateReply: true, turnCompleted: true,
      createdAt: '2026-12-08T10:00:00.600Z',
    };
    const errMsg: ChatMessage = {
      clientId: 'err-1', role: 'error', content: 'Timed out', createdAt: '2026-12-08T10:00:00.000Z',
    };

    const merged = mergeAgentBotActivityMessages(
      [convAssistant, convUser],
      [laneUser, thinking, toolUse, toolResult, handoff, sysCard, lanePlainProse, laneFinal, laneDuplicate, errMsg, { ...convUser }],
    );

    expect(merged.map(m => m.clientId)).toEqual([
      'conv-u1',
      'think-1',
      'tool-1',
      'result-1',
      'handoff-1',
      'conv-a1',
      'sys-1',
      'err-1',
      'lane-final',
    ]);
  });

  it('shows newest progress first, links only actual messages, and previews the related file', () => {
    h.rows = [{ rootId: 'root-1', title: 'Repair', description: 'Investigate and fix', sessionId: null, updatedAt: 100,
      state: 'completed', canSupplement: true, materials: ['/work/report.md', '/work/report.md'],
      projects: [{ id: 'job', title: 'Check', sessionId: 'execution', phase: 'completed', progress: null, workbenchUrl: null, revision: 1 }],
      executionTimes: { job: { startedAt: 25, updatedAt: 50 } },
      transcript: { companionName: 'Cindy', next: null, messages: [
        { clientId: 'first', role: 'user', content: 'Initial request', createdAt: new Date(10).toISOString() },
        { clientId: 'last', role: 'assistant', content: 'Verified result', createdAt: new Date(80).toISOString() },
      ] as never } }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.getByText('Investigate and fix')).toBeTruthy();
    openGoalTab('progress');
    const items = Array.from(document.querySelectorAll('[data-progress-entry]'));
    expect(items.map(item => item.getAttribute('data-progress-entry'))).toEqual([
      'message:last', 'execution:job', 'start:job', 'message:first',
    ]);
    expect(items[0]!.textContent).toContain('Verified result');
    expect(items[1]!.textContent).toContain('Check');
    expect(items[1]!.textContent).toContain('bots.activity.phase.completed');
    expect(items[2]!.textContent).toContain('bots.activity.startedSession');
    expect(items[3]!.textContent).toContain('Initial request');
    const links = screen.getAllByRole('button', { name: 'bots.activity.openSourceMessage' });
    expect(links).toHaveLength(2);
    fireEvent.click(links[0]!);
    expect(h.openMainMessage).toHaveBeenCalledWith(expect.stringContaining('message=last'), false);
    openGoalTab('materials');
    fireEvent.click(screen.getByText('report.md'));
    expect(h.preview).toHaveBeenCalledWith('lead-1', '/work/report.md');
    expect(h.sendParallelBuddy).not.toHaveBeenCalled();
    expect(h.sessionViewProps).toHaveLength(0);
  });

  it('sends closeout for the exact activity behind a historical conversation without a lane', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Historical calculation', sessionId: null, updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true }];
    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    openConversation();
    expect(h.messageStreamProps.at(-1)).toMatchObject({
      sessionId: 'lead-1',
      agentBotActivityProcess: true,
      simplifiedBotConversation: true,
      readOnly: true,
    });
    expect(h.messageStreamProps.at(-1)?.agentBotTimeline).toBeUndefined();
    expect(h.messageStreamProps.at(-1)?.assistantAvatar).toBeTruthy();
    expect(typeof h.capturedQuoteContext?.quote).toBe('function');
    fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.supplementInMain' }));
    expect(h.openMainMessage).toHaveBeenLastCalledWith(expect.stringContaining('session/lead-1'), false);
    expect(h.setAgentBotActivityTarget).toHaveBeenCalledWith('lead-1', 'root-1', 'Historical calculation');
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getByRole('button', { name: 'Historical calculation · bots.activity.title' })).toBeTruthy();
    expect(header.queryByRole('button', { name: 'bots.activity.archive' })).toBeNull();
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

  it('locks retry during processing and task handoff, then restores it with a specific failure', () => {
    const closeout = { id: 'request', updatedAt: 20, inputRevision: '1:1', phase: 'pending' as const, items: [] };
    h.rows = [{ rootId: 'root-1', title: 'Closing', sessionId: 'lane', updatedAt: 20,
      state: 'running', projects: [], canSupplement: true, closeout, closeoutInProgress: true }];
    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getAllByText('bots.activity.closing').length).toBeGreaterThan(0);
    h.rows = [{ ...h.rows[0]!, closeoutWaitingForTask: true }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(header.getAllByText('bots.activity.waitingForCloseoutTask').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'bots.activity.closeoutRetry' })).toBeNull();
    const button = header.getByRole('button', { name: 'bots.activity.closeout' });
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.click(button);
    expect(h.changeArchive).not.toHaveBeenCalled();
    h.rows = [{ ...h.rows[0]!, closeoutInProgress: false, closeoutWaitingForTask: false, closeout: { ...closeout, failure: 'changed' } }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(header.getByText('bots.activity.closeoutFailure.changed')).toBeTruthy();
    h.rows = [{ ...h.rows[0]!, closeout: { ...closeout, summary: 'Confirm the retained file' } }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(header.getByText('Confirm the retained file')).toBeTruthy();
    expect(header.getByRole('button', { name: 'bots.activity.closeoutRetry' }).hasAttribute('disabled')).toBe(false);
  });

  it('keeps a completed closeout open with a fresh closeout action and separate archive', () => {
    h.rows = [{ rootId: 'root-1', title: 'Completed task', sessionId: 'lane', updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true,
      closeout: { id: 'request', updatedAt: 20, inputRevision: '1:1', phase: 'completed', items: [] } }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.queryByRole('button', { name: 'bots.activity.closeoutRetry' })).toBeNull();
    expect(header.getByRole('button', { name: 'bots.activity.closeout' })).toBeTruthy();
    expect(header.getByRole('button', { name: 'ccAgent.sessionHeader.moreActions' })).toBeTruthy();
    expect(screen.queryByText(/closeoutFailure|closeoutPending/)).toBeNull();
  });

  it('shows a pending lifecycle archive as in progress and exposes retry after failure', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Lifecycle task', sessionId: 'lane', updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true,
      lifecycle: { phase: 'cleaning', goal: 'archive', requestId: 'input-1' } }];
    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getAllByText('bots.activity.lifecyclePending').length).toBeGreaterThan(0);
    const pendingButton = header.getByRole('button', { name: 'bots.activity.closeoutRetry' });
    expect(pendingButton.hasAttribute('disabled')).toBe(true);
    h.rows = [{ ...h.rows[0]!, lifecycle: { phase: 'failed', goal: 'archive', requestId: 'input-1', error: 'task_blocked',
      blockers: [{ sessionId: 'exec-1', title: 'Team task', code: 'team' }] } }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(header.getAllByText('bots.activity.lifecycleArchiveFailed').length).toBeGreaterThan(0);
    expect(header.getByText(/Team task.*closeoutReason\.team/)).toBeTruthy();
    const retry = header.getByRole('button', { name: 'bots.activity.closeoutRetry' });
    expect(retry.hasAttribute('disabled')).toBe(false);
    fireEvent.click(retry);
    await waitFor(() => expect(h.changeArchive).toHaveBeenCalledWith({
      sessionId: 'lead-1', rootId: 'root-1', updatedAt: 20, action: 'closeout',
    }));
  });

  it('shows the localized failure reason on a failed activity and its input footer', () => {
    h.rows = [{ rootId: 'root-1', title: 'Failed task', sessionId: 'lane', updatedAt: 20,
      state: 'failed', projects: [], canSupplement: true,
      failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable' }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const header = within(screen.getByTestId('agent-bot-activity-header'));
    expect(header.getByText('chat.subscriptionAccountError.unavailable')).toBeTruthy();
  });

  it('sends the independent archive action from the activity menu', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Completed task', sessionId: 'lane', updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true }];
    h.changeArchive.mockResolvedValueOnce('ok');
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sessionHeader.moreActions' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.archive' }));
    expect(h.changeArchive).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'lead-1', rootId: 'root-1', updatedAt: 20, action: 'archive',
    });
  });

  it('hands an older activity to the main chat when supplementing from a popout', async () => {
    h.sidebarTabWindow = true;
    h.rows = [{ rootId: 'root-1', title: 'Historical calculation', sessionId: null, updatedAt: 20,
      state: 'completed', projects: [], canSupplement: true }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    const supplement = screen.getByRole('button', { name: 'bots.duplex.supplementInMain' });
    fireEvent.click(supplement);
    expect(h.navigateActivity).toHaveBeenCalledExactlyOnceWith(
      'tab-activity', 'lead-1', { type: 'supplement', activityRootId: 'root-1' },
    );
    expect(h.setAgentBotActivityTarget).not.toHaveBeenCalled();
    expect(h.openMainMessage).not.toHaveBeenCalled();
    h.navigateActivity.mockResolvedValueOnce(false);
    fireEvent.click(supplement);
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('bots.dmThread.openFailed'));
  });

  it('hands a session-backed activity to the main chat from a popout', () => {
    h.sidebarTabWindow = true;
    h.rows = [{ rootId: 'root-1', title: 'Live fix', sessionId: 'lane-session', updatedAt: 20,
      state: 'running', projects: [], canSupplement: true }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.supplementInMain' }));
    expect(h.navigateActivity).toHaveBeenCalledExactlyOnceWith(
      'tab-activity', 'lead-1', { type: 'supplement', activityRootId: 'root-1' },
    );
    expect(h.setAgentBotActivityTarget).not.toHaveBeenCalled();
    expect(h.openMainMessage).not.toHaveBeenCalled();
  });

  it('returns session-backed activities to the main chat for supplementing', () => {
    h.rows = [{ rootId: 'root-1', title: 'First', sessionId: 'lane-first', updatedAt: 20,
      state: 'running', projects: [], canSupplement: true }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.supplementInMain' }));
    expect(h.setAgentBotActivityTarget).toHaveBeenCalledExactlyOnceWith('lead-1', 'root-1', 'First');
    expect(h.openMainMessage).toHaveBeenLastCalledWith(expect.stringContaining('session/lead-1'), false);
    openConversation();
    expect(h.sessionViewProps.at(-1)).toMatchObject({
      activityTranscript: { supplement: { rootSessionId: 'lead-1', rootId: 'root-1', canSupplement: true } },
    });
    expect(h.navigateActivity).not.toHaveBeenCalled();
  });

  it('opens the execution for a silent result without looking up a main-chat bubble', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Review', sessionId: null, updatedAt: 120, state: 'completed',
      canSupplement: true, executionUpdated: true, projects: [{ id: 'task', title: 'Review', phase: 'completed',
        progress: 'Done', sessionId: 'execution', workbenchUrl: null, revision: 1 }],
      transcript: { companionName: 'Cindy', messages: [], next: null,
        latestResult: { sessionId: 'execution', clientId: 'answer', summary: 'Independent design' } } }];
    const select = vi.fn();
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} onSelectTask={select} />);
    openHeaderMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.openDeliveredResult' }));
    expect(select).toHaveBeenCalledWith('execution');
    expect(h.openMainMessage).not.toHaveBeenCalled();
  });

  it('shows pending inputs and opens existing results despite a failed follow-up', async () => {
    h.rows = [{ rootId: 'root-1', title: 'Review', sessionId: 'lane-session', updatedAt: 120, state: 'failed',
      canSupplement: true, queuedInputs: 2, sourceClientId: 'original', projects: [{
        id: 'original-execution', title: 'Original review', phase: 'reviewing', progress: 'Two reviews available',
        sessionId: 'execution', workbenchUrl: null, revision: 2,
      }], transcript: { companionName: 'Cindy', next: null, messages: [],
        latestResult: { clientId: 'delivered', summary: 'Prior result' } } }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.getByText('bots.activity.queuedSupplements:2')).toBeTruthy();
    openGoalTab('tasks');
    expect(screen.getByRole('region', { name: 'bots.activity.relatedTasks' })).toBeTruthy();
    expect(screen.getByText('Two reviews available')).toBeTruthy();
    expect(screen.getByText('bots.activity.phase.reviewing')).toBeTruthy();
    openHeaderMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.openDeliveredResult' }));
    expect(h.openMainMessage).toHaveBeenLastCalledWith(expect.stringContaining('message=delivered'), false);
    fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.supplementInMain' }));
    expect(h.setAgentBotActivityTarget).toHaveBeenCalledExactlyOnceWith('lead-1', 'root-1', 'Review');
    expect(h.openMainMessage).toHaveBeenLastCalledWith(expect.stringContaining('session/lead-1'), false);
    openConversation();
    expect(h.sessionViewProps.at(-1)).toMatchObject({
      activityTranscript: { supplement: {
        rootId: 'root-1', rootSessionId: 'lead-1', canSupplement: true,
      } },
    });
    expect(h.changeArchive).not.toHaveBeenCalled();
    expect(h.retry).not.toHaveBeenCalled();
  });

  it('switches activities from the page title and keeps execution sessions in the status inspection', async () => {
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
    }, {
      rootId: 'root-2',
      title: 'Earlier routing check',
      sessionId: null,
      updatedAt: 90,
      state: 'completed',
      canSupplement: false,
      projects: [],
    }];

    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.patchState).toHaveBeenCalledWith({ title: 'Fix query routing' });
    fireEvent.click(screen.getByRole('button', { name: 'Fix query routing · bots.activity.title' }));
    const picker = screen.getByRole('dialog', { name: 'bots.activity.title' });
    expect(within(picker).getByText('Earlier routing check')).toBeTruthy();
    fireEvent.click(within(picker).getByText('Earlier routing check'));
    expect(h.patchState).toHaveBeenCalledWith({
      rootClientId: 'root-2', title: 'Earlier routing check', activityList: undefined,
    });

    openGoalTab('tasks');
    const section = within(screen.getByRole('region', { name: 'bots.activity.relatedTasks' }));
    const rows = Array.from(document.querySelectorAll('[data-execution-session]'));
    expect(rows.map(el => el.getAttribute('data-execution-session'))).toEqual([
      'run-proj', 'wait-query', 'fail-proj', 'done-query',
    ]);
    expect(section.getByText('Initial repo inspection')).toBeTruthy();
    expect(section.getByText('Cindy Desktop')).toBeTruthy();
    expect(section.getByText('bots.activity.phase.verifying')).toBeTruthy();
    expect(section.queryByText(/bots.activity.kind\./)).toBeNull();
    expect(section.getByText('Running vitest suite')).toBeTruthy();

    expect(screen.getByRole('button', { name: 'bots.duplex.supplementInMain' })).toBeTruthy();
    fireEvent.click(section.getAllByText('Implement backend handler')[0]!);
    fireEvent.click(section.getByRole('button', { name: 'bots.activity.openWorkbench' }));
    openConversation();
    const viewProps = h.sessionViewProps.at(-1);
    expect(viewProps).toMatchObject({
      sessionIdProp: 'lane-session',
      activityProcess: true,
      readOnly: false,
      draftKeyProp: sessionComposerDraftKey('lane-session', null),
      botIdentity: { id: 'bot-1', name: 'Cindy', sessionId: 'lane-session' },
    });
    expect((viewProps?.botIdentity as Record<string, unknown> | undefined)?.canonicalChat).toBeUndefined();
    expect((viewProps?.botIdentity as Record<string, unknown> | undefined)?.workMode).toBeUndefined();
    expect((viewProps?.activityTranscript as { supplement?: unknown } | undefined)?.supplement).toEqual({
      rootSessionId: 'lead-1',
      rootId: 'root-1',
      canSupplement: true,
    });

    expect(h.openBotGlanceTab).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'lead-1',
      bot: expect.objectContaining({ id: 'bot-1', name: 'Cindy' }),
      selectedTaskId: 'sess-run-proj',
    });
    expect(h.openDispatchedTaskTab).not.toHaveBeenCalled();

    h.openBotGlanceTab.mockClear();
    await waitFor(() => expect(h.openWorkbenchTab).toHaveBeenCalledWith('lead-1', {
      origin: 'http://127.0.0.1:4123',
      path: '/development-workbench?focus=buildr-workbench%3A%2F%2Faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%2F5f0ef016-d569-4dbf-b5aa-c4655e512979&embed=cindy',
    }));
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();
  });

  it.each(['sidebarWindow', 'sidebarTabWindow'] as const)('opens both original and delivered messages in the main chat from %s', async mode => {
    h[mode] = true;
    h.rows = [{ rootId: 'root-1', title: 'Archived work', sessionId: null, updatedAt: 100,
      archivedAt: 100, state: 'completed', canSupplement: false, sourceClientId: 'source', projects: [],
      transcript: { companionName: 'Cindy', messages: [], next: null, latestResult: { clientId: 'result', summary: 'Delivered' } } }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    openHeaderMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.openSourceMessage' }));
    openHeaderMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.openDeliveredResult' }));
    expect(h.navigateActivity.mock.calls).toEqual([
      ['tab-activity', 'lead-1', { type: 'message', messageClientId: 'source' }],
      ['tab-activity', 'lead-1', { type: 'message', messageClientId: 'result' }],
    ]);
    expect(h.openMainMessage).not.toHaveBeenCalled();
    h.navigateActivity.mockResolvedValueOnce(false);
    openHeaderMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.activity.openSourceMessage' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('bots.dmThread.openFailed'));
    expect(h.openMainMessage).not.toHaveBeenCalled();
  });

  it('returns to the activity list from the title switcher and the header back button', async () => {
    h.rows = [{
      rootId: 'root-1', title: 'Fix routing', updatedAt: 7, sessionId: null,
      state: 'completed', canSupplement: true, projects: [],
    }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.click(screen.getByRole('button', { name: 'Fix routing · bots.activity.title' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'bots.activity.viewAll' }));
    expect(h.patchState).toHaveBeenCalledWith({ activityList: true });
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.backgroundTasks.back' }));
    expect(h.patchState).toHaveBeenLastCalledWith({ activityList: true });
  });

  it('keeps activity switching and execution navigation available in a detached activity sidebar', async () => {
    h.sidebarWindow = true;
    h.rows = [{
      rootId: 'root-1', title: 'Detached activity', updatedAt: 1, sessionId: null,
      state: 'completed', canSupplement: true, projects: [{
        id: 'execution-1', title: 'Detached execution', sessionId: 'execution-session', phase: 'completed',
        progress: null, workbenchUrl: null, revision: 1,
      }],
    }, {
      rootId: 'root-2', title: 'Other detached activity', updatedAt: 0, sessionId: null,
      state: 'completed', canSupplement: false, projects: [],
    }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.click(screen.getByRole('button', { name: 'Detached activity · bots.activity.title' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'bots.activity.title' })).getByText('Other detached activity'));
    expect(h.patchState).toHaveBeenCalledWith({
      rootClientId: 'root-2', title: 'Other detached activity', activityList: undefined,
    });
    fireEvent.click(await screen.findByText('Detached execution'));
    expect(h.openDispatchedTaskTab).toHaveBeenCalledExactlyOnceWith(
      'execution-session',
      null,
      undefined,
      { hostSessionId: 'lead-1' },
    );
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();
  });

  it('opens the execution task in the main window from a popped-out activity tab', async () => {
    h.sidebarTabWindow = true;
    h.rows = [{
      rootId: 'root-1', title: 'Detached activity', updatedAt: 1, sessionId: null,
      state: 'completed', canSupplement: true, projects: [{
        id: 'execution-1', title: 'Detached execution', sessionId: 'execution-session', phase: 'completed',
        progress: null, workbenchUrl: null, revision: 1,
      }],
    }];
    render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    fireEvent.click(await screen.findByText('Detached execution'));
    await waitFor(() => expect(h.navigateActivity).toHaveBeenCalledExactlyOnceWith(
      'tab-activity', 'lead-1', { type: 'task', sessionId: 'execution-session' },
    ));
    expect(h.openDispatchedTaskTab).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();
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
    expect(screen.getByTestId('agent-bot-activity-header').textContent).toContain('bots.activity.statusLabels.completed');
    expect(await screen.findByText('Build feature')).toBeTruthy();
    openGoalTab('tasks');
    expect(screen.getByRole('region', { name: 'bots.activity.relatedTasks' })).toBeTruthy();

    const activityTitle = 'All done activity '.repeat(10).trim();
    const executionTitle = 'A long renamed execution session '.repeat(10).trim();
    const activity = h.rows[0]!;
    h.rows = [{ ...activity, title: activityTitle, projects: [{ ...activity.projects[0]!, title: executionTitle }] }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(screen.getByRole('button', { name: `${activityTitle} · bots.activity.title` }).getAttribute('title')).toBe(activityTitle);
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
    expect(header.queryByRole('button', { name: 'bots.activity.archive' })).toBeNull();
    expect(header.queryByRole('button', { name: 'bots.activity.closeout' })).toBeNull();
    expect(header.queryByRole('button', { name: 'bots.duplex.supplementInMain' })).toBeNull();
    const restore = header.getByRole('button', { name: 'bots.activity.restore' });
    openConversation();
    expect(h.messageStreamProps.at(-1)).toMatchObject({ agentBotActivityProcess: true, readOnly: true });
    expect(h.capturedQuoteContext?.quote).toBeUndefined();
    await waitFor(() => expect(h.clearAgentBotActivityTargetForRoot).toHaveBeenCalledWith('lead-1', 'root-1'));
    fireEvent.click(restore);
    expect(h.changeArchive).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'lead-1', rootId: 'root-1', action: 'restore',
    });
    await waitFor(() => expect(h.retry).toHaveBeenCalled());
  });

  it('routes active-activity quotes to the lane composer draft key and clears stale quotes on archive', async () => {
    const laneDraftKey = sessionComposerDraftKey('lane-session', null);
    h.rows = [{
      rootId: 'root-1',
      title: 'Live fix',
      sessionId: 'lane-session',
      updatedAt: 300,
      state: 'running',
      projects: [],
      canSupplement: true,
      transcript: {
        companionName: 'Cindy',
        next: null,
        messages: [{ clientId: 'm-1', role: 'assistant', content: 'Step ready', createdAt: '2026-12-08T10:00:00.000Z' }] as never,
      },
    }];

    const view = render(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    openConversation();
    const transcript = h.sessionViewProps.at(-1)?.activityTranscript as {
      quoteContext: BotChatQuoteValue;
      supplement: { rootSessionId: string; rootId: string; canSupplement: boolean };
    };
    transcript.quoteContext.quote?.({ clientId: 'm-1', role: 'assistant', excerpt: 'Step ready' });
    expect(getPendingBotReplyQuote(laneDraftKey)).toMatchObject({ clientId: 'm-1', activityRootId: 'root-1' });
    expect(h.setAgentBotActivityTarget).not.toHaveBeenCalled();

    h.rows = [{ ...h.rows[0]!, canSupplement: false, archivedAt: 400 }];
    view.rerender(<AgentBotActivityProcess state={tabState} ctx={tabCtx} />);
    expect(h.sessionViewProps.at(-1)).toMatchObject({ readOnly: true });
    expect((h.sessionViewProps.at(-1)?.activityTranscript as {
      quoteContext: BotChatQuoteValue;
      supplement: { canSupplement: boolean };
    }).supplement.canSupplement).toBe(false);
    expect((h.sessionViewProps.at(-1)?.activityTranscript as {
      quoteContext: BotChatQuoteValue;
    }).quoteContext.quote).toBeUndefined();
    await waitFor(() => expect(getPendingBotReplyQuote(laneDraftKey)).toBeNull());
    await waitFor(() => expect(h.clearAgentBotActivityTargetForRoot).toHaveBeenCalledWith('lead-1', 'root-1'));
  });

  it('renders the activity list page in the activity tab and opens an activity in place', () => {
    h.rows = [
      { rootId: 'list-waiting', title: 'List waiting', updatedAt: 2, sessionId: null,
        state: 'waiting', canSupplement: true, projects: [] },
      { rootId: 'list-running', title: 'List running', updatedAt: 1, sessionId: null,
        state: 'running', canSupplement: true, projects: [] },
    ];
    render(<DmThreadTabBody state={{ ...tabState, rootClientId: '', activityList: true }}
      ctx={tabCtx} active shellVisible />);
    expect(screen.getByTestId('agent-activity-list-page')).toBeTruthy();
    fireEvent.click(screen.getByText('List running'));
    expect(h.patchState).toHaveBeenCalledWith({
      rootClientId: 'list-running', title: 'List running', activityList: undefined,
    });
  });

  it('wraps AgentBotActivityProcess with MemoryRouter and UnavailableWorktreeProvider in detached sidebar window', () => {
    h.sidebarWindow = true;
    h.rows = [{
      rootId: 'root-1',
      title: 'Detached view',
      sessionId: 'lane-session',
      updatedAt: 310,
      state: 'running',
      projects: [],
      canSupplement: true,
    }];
    render(<DmThreadTabBody state={tabState} ctx={tabCtx} />);
    expect(screen.getByTestId('agent-activity-list-page')).toBeTruthy();
    openConversation();
    const lane = screen.getByTestId('lane-lane-session');
    expect(lane.getAttribute('data-router-path')).toBe('/bots/bot-1/session/lead-1');
    expect(lane.getAttribute('data-worktree-ok')).toBe('true');
    expect(h.sessionViewProps.at(-1)).toMatchObject({ activityProcess: true, readOnly: false });
  });
});

it('retains completed activity links alongside queued, failed and unconfirmed inputs', () => {
  const view = render(
    <>
      <AgentBotUserActivityFooter clientId="user-message"
        meta={{ rootId: 'r-ok', state: 'completed', surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotUserActivityFooter clientId="user-message"
        meta={{ rootId: 'r-paused', state: 'interrupted', pausedAtStartup: true, surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotUserActivityFooter clientId="user-message"
        meta={{ rootId: 'r-failed', state: 'failed', surface: 'agent-duplex' }}
        botId="bot-1"
        sessionId="lead-1"
      />
      <AgentBotUserActivityFooter clientId="user-message"
        meta={{ rootId: 'r-unconfirmed', state: 'interrupted', surface: 'agent-duplex' }}
      />
    </>,
  );
  expect(view.container.querySelectorAll('[data-agent-bot-input-status]')).toHaveLength(0);
  expect(screen.queryByText('bots.activity.phase.queued')).toBeNull();
  expect(screen.queryByText('bots.duplex.inputFailed')).toBeNull();
  expect(screen.queryByText('bots.duplex.unconfirmed')).toBeNull();
  const links = screen.getAllByRole('button', { name: 'bots.duplex.viewActivity' });
  expect(links).toHaveLength(3);
  fireEvent.click(links[0]!);
  expect(h.openDmThreadTab).toHaveBeenCalledWith(expect.objectContaining({ rootClientId: 'r-ok' }));
  fireEvent.click(links[2]!);
  expect(h.openDmThreadTab).toHaveBeenCalledWith({
    botId: 'bot-1',
    rootSessionId: 'lead-1',
    rootClientId: 'r-failed',
    title: undefined,
    activity: true,
  });
});

it('shows only the target icon and exposes the full title on hover and to screen readers', () => {
  const title = 'Audit the complete execution history and close out every retained worktree carefully';
  render(<AgentBotUserActivityFooter clientId="user-message" meta={{
    rootId: 'long-target', state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId: 'long-target', state: 'completed', speakerLabel: title }],
  }} botId="bot-1" sessionId="lead-1" />);
  const button = screen.getByTitle('bots.duplex.viewActivity · ' + title);
  expect(button.className).not.toContain('opacity-0');
  expect(button.className).not.toContain('w-8');
  expect(button.className).toContain('max-w-');
  expect(button.querySelector('svg')).toBeTruthy();
  expect(button.textContent).toBe(title);
  expect(button.getAttribute('aria-label')).toBe('bots.duplex.viewActivity · ' + title);
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText(title).closest('button')).toBe(button);
});

it('releases focus after opening a target so the hover footer can hide again', () => {
  render(<AgentBotUserActivityFooter clientId="user-message" meta={{
    rootId: 'target', state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId: 'target', state: 'completed', speakerLabel: 'Target' }],
  }} botId="bot-1" sessionId="lead-1" />);
  const button = screen.getByRole('button', { name: 'bots.duplex.viewActivity · Target' });
  fireEvent.click(button);
  expect(document.activeElement).not.toBe(button);
});

it('shows the localized failure reason without an input status label', () => {
  render(<AgentBotUserActivityFooter clientId="user-message" meta={{
    rootId: 'r-failed', state: 'failed', surface: 'agent-duplex',
    targets: [{ rootId: 'r-failed', state: 'failed',
      failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable' }],
  }} botId="bot-1" sessionId="lead-1" />);
  expect(screen.queryByText('bots.duplex.inputFailed')).toBeNull();
  const reason = document.querySelector('[data-agent-bot-failure-reason]');
  expect(reason?.textContent).toBe('chat.subscriptionAccountError.unavailable');
  expect(reason?.getAttribute('title')).toBe('chat.subscriptionAccountError.unavailable');
});

it('folds silent dispatch and continuation into one trigger and opens each exact activity', () => {
  render(<AgentBotUserActivityFooter clientId="user-message" meta={{
    rootId: 'first', state: 'completed', surface: 'agent-duplex',
    targets: [
      { rootId: 'first', state: 'completed', speakerLabel: 'First', executionAction: 'dispatched', silent: true },
      { rootId: 'second', state: 'completed', speakerLabel: 'Second', executionAction: 'continued', silent: true },
    ],
  }} botId="bot-1" sessionId="lead-1" />);
  const trigger = screen.getByRole('button', { name: 'bots.duplex.viewActivities' });
  expect(trigger.className).not.toContain('opacity-0');
  expect(trigger.getAttribute('title')).toBe('bots.duplex.viewActivities\nFirst\nSecond');
  expect(screen.queryByRole('dialog')).toBeNull();
  for (const [title, label, rootClientId] of [['First', 'dispatched', 'first'], ['Second', 'continued', 'second']]) {
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog');
    const target = within(dialog).getByRole('button', { name: new RegExp(title) });
    expect(within(target).getByText('bots.duplex.' + label)).toBeTruthy();
    fireEvent.click(target);
    expect(h.openDmThreadTab).toHaveBeenLastCalledWith({
      botId: 'bot-1', rootSessionId: 'lead-1', rootClientId, title, activity: true,
    });
  }
});

it('keeps the same supplement footer and button through routing, completion and archive', () => {
  const base = { rootId: 'request', state: 'accepted', surface: 'agent-duplex' } as const;
  const props = { clientId: 'request', supplementRootId: 'older', botId: 'bot-1', sessionId: 'lead-1' };
  const result = render(<AgentBotUserActivityFooter {...props} meta={base} />);
  const footer = result.container.querySelector('[data-agent-bot-activity-footer]');
  const button = screen.getByRole('button', { name: 'bots.duplex.supplementActivity' });
  const older = { rootId: 'older', title: 'Original goal', sessionId: 'older-lane', state: 'completed', updatedAt: 10,
    canSupplement: false, archivedAt: 10, projects: [] } as const;
  result.rerender(<AgentBotUserActivityFooter {...props} meta={{ ...base, state: 'completed',
    targets: [{ rootId: 'older', state: 'completed' }] }}
    summaries={new Map([['older', { ...older, projects: [] }]])} />);
  expect(result.container.querySelector('[data-agent-bot-activity-footer]')).toBe(footer);
  expect(screen.getByRole('button', { name: 'bots.duplex.supplementActivity · Original goal' })).toBe(button);
  expect(screen.queryByText('bots.activity.archived')).toBeNull();
  expect(footer?.hasAttribute('data-chat-copy-exclude')).toBe(true);
  fireEvent.click(button);
  expect(h.openDmThreadTab).toHaveBeenLastCalledWith(expect.objectContaining({ rootClientId: 'older', title: 'Original goal' }));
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

it('sizes the reply link button for its speaker title instead of the icon-only width', () => {
  const title = '修复回答回报链路残留问题并收尾归档';
  render(<AgentBotActivityReplyLink sessionId="lead-1" botId="bot-1" rootId="a" speakerLabel={title} />);
  const button = screen.getByRole('button', { name: 'bots.duplex.viewActivity · ' + title });
  expect(button.className).toContain('max-w-');
  expect(button.className).toContain('px-2');
  expect(button.className).not.toContain('w-6');
  expect(button.textContent).toBe(title);
});

it('releases focus after opening a target from the reply link so the hover footer can hide again', () => {
  render(<AgentBotActivityReplyLink sessionId="lead-1" botId="bot-1" rootId="a" speakerLabel="Target" />);
  const button = screen.getByRole('button', { name: 'bots.duplex.viewActivity · Target' });
  button.focus();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(document.activeElement).not.toBe(button);
});

it('quotes only each activity’s own verbatim part slice in BotChatReplyTarget while keeping attachments and locate target', () => {
  const part1 = '1. Audit A closeout';
  const part2 = '2. Check supplement disappearance';
  const part3 = '3. Design user bubble links';
  const original: ChatMessage = {
    clientId: 'multi-req',
    role: 'user',
    content: `${part1}\n${part2}\n${part3}`,
    images: [{ url: 'cindy-media://blobs/shot.png', mimeType: 'image/png', originalName: 'shot.png' }],
    buddyParallel: {
      rootId: 'multi-req',
      state: 'completed',
      surface: 'agent-duplex',
      targets: [
        { rootId: 'multi-req', part: part1, state: 'completed' },
        { rootId: 'act-2', part: part2, state: 'completed' },
        { rootId: 'act-3', part: part3, state: 'completed' },
      ],
    },
  };
  const locate = vi.fn();
  const context: BotChatQuoteValue = {
    sessionId: 'lead-1',
    names: { owner: 'Owner', companion: 'Bot' },
    getMessage: id => (id === original.clientId ? original : undefined),
    showReplyTargets: true,
    isFirstReplyFor: () => false,
    isFirstAgentBotReplyFor: () => true,
    quote: vi.fn(),
    locate,
  };

  for (const [activityId, expectedPart, absentPart] of [
    ['multi-req', part1, part2],
    ['act-2', part2, part1],
    ['act-3', part3, part1],
  ] as const) {
    const view = render(
      <BotChatReplyTarget
        message={{ clientId: `reply-${activityId}`, replyToClientId: 'multi-req' }}
        context={context}
        agentBotActivityId={activityId}
        agentBotReplySourceIds={['multi-req']}
      />,
    );
    expect(view.container.textContent).toContain(expectedPart);
    expect(view.container.textContent).not.toContain(absentPart);
    fireEvent.click(within(view.container).getByRole('button'));
    expect(locate).toHaveBeenLastCalledWith('multi-req');
    view.unmount();
  }

  const imageOnlyOriginal: ChatMessage = {
    clientId: 'image-only-req',
    role: 'user',
    content: '',
    images: [{ url: 'cindy-media://blobs/shot.png', mimeType: 'image/png', originalName: 'shot.png' }],
    buddyParallel: {
      rootId: 'image-only-req',
      state: 'completed',
      surface: 'agent-duplex',
      targets: [
        { rootId: 'image-only-req', state: 'completed' },
        { rootId: 'act-img-2', part: '2. Inspect shot', state: 'completed' },
      ],
    },
  };
  const imageContext: BotChatQuoteValue = {
    ...context,
    getMessage: id => (id === imageOnlyOriginal.clientId ? imageOnlyOriginal : undefined),
  };
  const imageView = render(
    <BotChatReplyTarget
      message={{ clientId: 'reply-img-1', replyToClientId: 'image-only-req' }}
      context={imageContext}
      agentBotActivityId="image-only-req"
      agentBotReplySourceIds={['image-only-req']}
    />,
  );
  expect(imageView.container.textContent).toContain('shot.png');
  imageView.unmount();
});

it('renders the target without an input status label when transcript metadata scopes buddyParallel targets', () => {
  const view = render(
    <AgentBotUserActivityFooter clientId="user-message"
      meta={{
        rootId: 'act-2',
        state: 'completed',
        surface: 'agent-duplex',
        executionAction: 'dispatched',
        silent: true,
        targets: [
          {
            rootId: 'act-2',
            state: 'completed',
            executionAction: 'dispatched',
            silent: true,
            new: { kind: 'question', goal: 'Goal 2' },
            part: '2. Check supplement disappearance',
          },
        ],
      }}
    />,
  );
  expect(view.container.querySelectorAll('[data-agent-bot-input-status]')).toHaveLength(0);
  expect(screen.queryByText('bots.duplex.dispatched')).toBeNull();
  expect(screen.queryByText('Goal 2')).toBeNull();
});

it('quotes only each grouped slice in BotChatReplyTarget for the 2-group real 3-paragraph message and preserves locate', () => {
  const p1 = '1. 审查下 归档禁追加验收测试A 这个活动刚才执行的 “收尾” 是否完善，非成果产物和资源是否都关闭、清理干净了';
  const p2 = '2. “这个活动能结尾吗？” 这个气泡下面显示了 补充 的指向活动，但是后面有新的气泡消息后，就消失看不见了，查查是怎么回事。';
  const p3 = '3. 用户发出的气泡消息，如果有了对应的 活动单元，以及 补充 指向的活动单元，我希望都能像 Agent Bot 下的 “查看活动” 一样都显示出来，你看怎么放比较好';
  const group1 = p1;
  const group2 = `${p2}\n${p3}`;
  const original: ChatMessage = {
    clientId: 'work-real-quote',
    role: 'user',
    content: `${p1}\n${p2}\n${p3}`,
    images: [{ url: 'cindy-media://blobs/shot.png', mimeType: 'image/png', originalName: 'shot.png' }],
    buddyParallel: {
      rootId: 'work-real-quote',
      state: 'completed',
      surface: 'agent-duplex',
      targets: [
        { rootId: 'work-real-quote', part: group1, state: 'completed' },
        { rootId: 'work-group-2', part: group2, state: 'completed' },
      ],
    },
  };
  const locate = vi.fn();
  const context: BotChatQuoteValue = {
    sessionId: 'lead-1',
    names: { owner: 'Owner', companion: 'Bot' },
    getMessage: id => (id === original.clientId ? original : undefined),
    showReplyTargets: true,
    isFirstReplyFor: () => false,
    isFirstAgentBotReplyFor: () => true,
    quote: vi.fn(),
    locate,
  };

  const view1 = render(
    <BotChatReplyTarget
      message={{ clientId: 'reply-g1', replyToClientId: 'work-real-quote' }}
      context={context}
      agentBotActivityId="work-real-quote"
      agentBotReplySourceIds={['work-real-quote']}
    />,
  );
  expect(view1.container.textContent).toContain(group1);
  expect(view1.container.textContent).not.toContain(p2);
  expect(view1.container.textContent).not.toContain(p3);
  fireEvent.click(within(view1.container).getByRole('button'));
  expect(locate).toHaveBeenLastCalledWith('work-real-quote');
  view1.unmount();

  const view2 = render(
    <BotChatReplyTarget
      message={{ clientId: 'reply-g2', replyToClientId: 'work-real-quote' }}
      context={context}
      agentBotActivityId="work-group-2"
      agentBotReplySourceIds={['work-real-quote']}
    />,
  );
  expect(view2.container.textContent).toContain(p2);
  expect(view2.container.textContent).toContain(p3);
  expect(view2.container.textContent).not.toContain(p1);
  fireEvent.click(within(view2.container).getByRole('button'));
  expect(locate).toHaveBeenLastCalledWith('work-real-quote');
  view2.unmount();
});

it('shows a failed or interrupted unassigned input without linking a fictional activity', () => {
  const view = render(<>
    <AgentBotUserActivityFooter clientId="user-message" meta={{ rootId: 'failed', state: 'failed', surface: 'agent-duplex', targets: [] }}
      botId="bot-1" sessionId="lead-1" />
    <AgentBotUserActivityFooter clientId="user-message" meta={{ rootId: 'stopped', state: 'interrupted', surface: 'agent-duplex', targets: [] }}
      botId="bot-1" sessionId="lead-1" />
    <AgentBotUserActivityFooter clientId="user-message" meta={{ rootId: 'direct', state: 'completed', surface: 'agent-duplex', targets: [] }}
      botId="bot-1" sessionId="lead-1" />
  </>);
  expect(view.container.querySelectorAll('[data-agent-bot-input-status]')).toHaveLength(0);
  expect(screen.queryByText('bots.duplex.received')).toBeNull();
  expect(screen.queryByText('bots.duplex.inputFailed')).toBeNull();
  expect(screen.queryByText('bots.duplex.unconfirmed')).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.duplex.viewActivity' })).toBeNull();
});
