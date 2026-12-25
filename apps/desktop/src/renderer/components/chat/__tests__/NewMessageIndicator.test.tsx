// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JumpToBottomChip } from '../JumpToBottomChip';
import { NewMessageIndicator } from '../NewMessageIndicator';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { count?: number }) => `${key}:${opts?.count ?? ''}` }),
}));

afterEach(() => {
  cleanup();
});

describe('floating bottom stream indicators', () => {
  it('renders NewMessageIndicator with an opaque elevated surface, primary text, offset, and click handler', () => {
    const onClick = vi.fn();
    render(<NewMessageIndicator visible count={1} bottomOffset={6} onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'chat.newMessageIndicator.aria:1' });
    expect(button.getAttribute('data-wallpaper-opaque')).toBe('true');
    expect(button.className).toContain('bg-[var(--surface-elevated)]');
    expect(button.className).toContain('text-[var(--text-primary)]');
    expect(button.className).not.toContain('bg-[hsl(var(--content-area))]');
    expect(button.parentElement?.style.bottom).toBe('6px');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders JumpToBottomChip with the same opaque elevated surface, primary text, offset, and click handler', () => {
    const onClick = vi.fn();
    render(<JumpToBottomChip visible bottomOffset={14} onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'chat.jumpToBottom:' });
    expect(button.getAttribute('data-wallpaper-opaque')).toBe('true');
    expect(button.className).toContain('bg-[var(--surface-elevated)]');
    expect(button.className).toContain('text-[var(--text-primary)]');
    expect(button.className).not.toContain('bg-[hsl(var(--content-area))]');
    expect(button.parentElement?.style.bottom).toBe('14px');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
