// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import type { RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';

const h = vi.hoisted(() => ({
  toggle: vi.fn(async (_options: unknown) => undefined),
  toggleActivity: vi.fn(async (_options: unknown) => undefined),
  ensure: vi.fn(async (_options: unknown) => null),
  rows: undefined as AgentBotActivityItem[] | undefined,
  bucket: { tabs: [] as Array<{ id: string; kind: string; state: unknown }>, activeTabId: null as string | null },
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown> | string) =>
        options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}` : key,
    }),
  };
});
vi.mock('@/features/right-sidebar/lib/openBotGlanceTab', () => ({
  toggleBotGlanceTab: h.toggle,
  ensureBotGlanceOverviewTab: h.ensure,
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({
  toggleBotActivityTab: h.toggleActivity,
}));
vi.mock('@/features/right-sidebar/store', () => ({
  getBucket: () => h.bucket,
  subscribe: () => () => {},
}));
vi.mock('../useAgentBotActivities', () => ({
  useAgentBotActivities: () => ({ rows: h.rows, failed: false, retry: vi.fn() }),
}));

const { BotActivityHistoryLink } = await import('../BotActivityHistoryLink');
const { BotGlanceButton } = await import('../BotGlancePopover');

const bot = { id: 'bot-1', name: '葫芦', sessionId: 's1' };

function renderWithRouter(ui: React.ReactElement) {
  return render(ui, { wrapper: MemoryRouter });
}

function host(overrides: Partial<RightSidebarHostBridge> = {}): RightSidebarHostBridge {
  return {
    isCollapsed: () => false,
    isDetached: () => false,
    subscribeCollapsed: () => () => {},
    getVisibleTabId: () => null,
    subscribeVisibleTab: () => () => {},
    getTabAvailabilityInput: () => null,
    setAvailable: vi.fn(),
    setSessionId: vi.fn(),
    setWorkdir: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  h.rows = undefined;
  h.bucket = { tabs: [], activeTabId: null };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BotGlanceButton', () => {
  const activity = (number: number, state: AgentBotActivityItem['state']): AgentBotActivityItem => ({
    rootId: `root-${number}`, title: `Activity ${number}`, sessionId: null, updatedAt: 100 - number,
    state, canSupplement: false, projects: [],
  });

  it('opens the right 近况 panel directly instead of a floating card', () => {
    renderWithRouter(<BotGlanceButton bot={bot} cloudHome={false} rightSidebarHost={host()} />);
    fireEvent.click(screen.getByTestId('bot-glance-button'));
    expect(h.toggle).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      bot,
      cloudHome: false,
      rightSidebarCollapsed: false,
      visibleTabId: null,
    });
    expect(screen.queryByTestId('bot-glance-popover')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('marks the button as pressed while the 近况 tab is visible', () => {
    h.bucket = { tabs: [{ id: 'glance-tab', kind: 'bot-glance', state: {} }], activeTabId: 'glance-tab' };
    renderWithRouter(<BotGlanceButton bot={bot} cloudHome={false}
      rightSidebarHost={host({ getVisibleTabId: () => 'glance-tab' })} />);
    const trigger = screen.getByTestId('bot-glance-button');
    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(trigger);
    expect(h.toggle).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      bot,
      cloudHome: false,
      rightSidebarCollapsed: false,
      visibleTabId: 'glance-tab',
    });
  });

  it('opens the same overview for Agent Bot with the pending count on its only trigger', () => {
    const agent = { ...bot, canonicalChat: true, workMode: 'agent-duplex' as const };
    h.rows = [activity(1, 'waiting')];
    h.bucket = { tabs: [{ id: 'overview', kind: 'bot-glance', state: {} }], activeTabId: 'overview' };
    renderWithRouter(<BotGlanceButton bot={agent} cloudHome={false}
      rightSidebarHost={host({ getVisibleTabId: () => 'overview' })} />);
    const overview = screen.getByTestId('bot-glance-button');
    expect(screen.queryByTestId('bot-activity-button')).toBeNull();
    expect(overview.getAttribute('aria-pressed')).toBe('true');
    expect(overview.getAttribute('aria-label')).toContain('bots.duplex.active:1');
    fireEvent.click(overview);
    expect(h.toggle).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1', bot: agent, cloudHome: false, rightSidebarCollapsed: false, visibleTabId: 'overview', agentBot: true,
    });
    expect(h.toggleActivity).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bot-glance-popover')).toBeNull();
  });

  it('keeps the same entry and badge in the floating layout', () => {
    h.rows = [activity(1, 'waiting'), activity(2, 'running'), activity(3, 'completed')];
    renderWithRouter(<BotGlanceButton bot={{ ...bot, canonicalChat: true, workMode: 'agent-duplex' }} cloudHome={false} />);
    const trigger = screen.getByTestId('bot-glance-button');
    expect(screen.queryByTestId('bot-activity-button')).toBeNull();
    expect(trigger.getAttribute('aria-label')).toContain('bots.duplex.active:2');
    expect(trigger.querySelector('[data-agent-activity-badge="waiting"]')?.textContent).toBe('2');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
  });

  it('opens activity history for the same partner from within the overview', () => {
    const close = vi.fn();
    renderWithRouter(<BotActivityHistoryLink botId={bot.id} sessionId={bot.sessionId} onClose={close} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.activity.title' }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(h.toggleActivity).toHaveBeenCalledExactlyOnceWith({
      botId: 'bot-1', rootSessionId: 's1', rightSidebarCollapsed: false, visibleTabId: null,
    });
    expect(h.toggle).not.toHaveBeenCalled();
  });

  it('renders nothing when the partner has no main chat session', () => {
    renderWithRouter(<BotGlanceButton bot={{ ...bot, sessionId: null }} cloudHome={false} />);
    expect(screen.queryByTestId('bot-glance-button')).toBeNull();
  });

  it('ensures an overview glance tab when switching partners with an open right sidebar', () => {
    let collapsed = false;
    const view = renderWithRouter(<BotGlanceButton bot={bot} cloudHome={false}
      rightSidebarHost={host({ isCollapsed: () => collapsed })} />);
    expect(h.ensure).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', bot });
    collapsed = true;
    view.rerender(<BotGlanceButton bot={bot} cloudHome={false}
      rightSidebarHost={host({ isCollapsed: () => collapsed })} />);
    collapsed = false;
    view.rerender(<BotGlanceButton bot={{ ...bot, sessionId: 's2' }} cloudHome={false}
      rightSidebarHost={host({ isCollapsed: () => collapsed })} />);
    expect(h.ensure).toHaveBeenLastCalledWith({ sessionId: 's2', bot: { ...bot, sessionId: 's2' } });
  });
});
