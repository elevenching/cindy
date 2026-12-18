// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  target: null as { sessionId: string; rootId: string; title: string; focusKey: string; owner: unknown } | null,
  rows: [{ rootId: 'goal-1', title: '整理旧目标', canSupplement: true, sourceClientId: 'goal-source-message' }] as Array<{ rootId: string; title: string; canSupplement: boolean; sourceClientId?: string }>,
  clear: vi.fn(),
  focus: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string; id?: string }) => options?.title
      ? `${key} ${options.title}` : options?.id ? `${key}:${options.id}` : key,
  }),
}));
vi.mock('../useAgentBotActivities', () => ({
  useAgentBotActivities: () => ({ rows: h.rows }),
}));
vi.mock('../agentBotActivityTarget', () => ({
  useAgentBotActivityTarget: () => h.target,
  clearAgentBotActivityTarget: h.clear,
  clearAgentBotActivityTargetForRoot: vi.fn(),
  setAgentBotActivityTarget: vi.fn(),
}));
vi.mock('@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent', () => ({
  requestChatTaskFocus: h.focus,
}));

import { AgentBotActivityComposerTarget, AgentBotActivityReference } from '../AgentBotActivityWorkspace';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('shows the referenced target title in the composer and locates its original message', () => {
  h.target = { sessionId: 'lead', rootId: 'goal-1', title: '旧标题', focusKey: 'focus', owner: {} };
  const view = render(<AgentBotActivityComposerTarget sessionId="lead" botId="bot-1" />);
  const reference = view.container.querySelector<HTMLElement>('[data-agent-bot-goal-reference="goal-1"]');
  expect(reference).toBeTruthy();
  expect(reference?.textContent).toContain('bots.duplex.supplementTo 整理旧目标');
  fireEvent.click(within(reference!).getByRole('button', { name: 'bots.duplex.supplementTo 整理旧目标' }));
  expect(h.focus).toHaveBeenCalledWith('lead', 'goal-source-message', 'goal-reference');
  fireEvent.click(screen.getByRole('button', { name: 'bots.duplex.cancelSupplement' }));
  expect(h.clear).toHaveBeenCalledWith(h.target);
});

it('falls back to the original message id when no target title is available', () => {
  render(<AgentBotActivityReference goalId="activity-root-1234567890" messageId="source-message-abcdefghij" title="" onLocate={h.focus} />);
  expect(screen.getByRole('button').textContent).toBe('bots.duplex.supplementTo bots.duplex.referenceMessageFallback:source-m');
  expect(screen.getByRole('button').closest('[data-agent-bot-goal-message]')?.getAttribute('data-agent-bot-goal-message')).toBe('source-message-abcdefghij');
});
