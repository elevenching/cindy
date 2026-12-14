// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityContextDisclosure } from '../ActivityContextDisclosure';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && typeof options === 'object' && 'count' in options ? `${key}:${String(options.count)}` : key,
  }),
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));

afterEach(cleanup);

describe('ActivityContextDisclosure', () => {
  it('stays collapsed by default and expands to show handed-over excerpts and guidance', () => {
    const { container } = render(<ActivityContextDisclosure entries={[
      { kind: 'background', role: 'assistant', text: '原调查报告' },
      { kind: 'background', role: 'user', text: '只改后端的建议原文' },
      { kind: 'guidance', text: '本轮已授权实施并交付，仅改后端。' },
    ]} />);
    const toggle = screen.getByRole('button', { name: 'bots.activity.attachedContextCount:3' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('[data-activity-context-entry]')).toHaveLength(0);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('[data-activity-context-entry]')).toHaveLength(3);
    expect(screen.getByText('bots.activity.attachedContextCompanion')).toBeTruthy();
    expect(screen.getByText('bots.activity.attachedContextYou')).toBeTruthy();
    expect(screen.getByText('bots.activity.attachedContextGuidance')).toBeTruthy();
    expect(screen.getByText('原调查报告')).toBeTruthy();
    expect(screen.getByText('只改后端的建议原文')).toBeTruthy();
    expect(screen.getByText('本轮已授权实施并交付，仅改后端。')).toBeTruthy();
  });

  it('renders nothing when there is no handed-over context', () => {
    const { container } = render(<ActivityContextDisclosure entries={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
