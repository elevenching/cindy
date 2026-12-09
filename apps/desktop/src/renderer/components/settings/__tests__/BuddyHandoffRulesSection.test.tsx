// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  state: {
    value: '',
    customized: false,
    revision: 'r1' as string | null,
    syncScope: 'account-cloud' as 'account-cloud' | 'account-local',
    synced: true,
    ownerKey: 'owner-a:1',
  },
  save: vi.fn(),
  reset: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useBuddyHandoffRules', () => ({
  useBuddyHandoffRules: () => ({ ...fixture.state, setValue: fixture.save, resetValue: fixture.reset }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: fixture.success, error: fixture.error } }));

import { BUDDY_HANDOFF_RULES_MAX_LENGTH } from '../../../../shared/appPreferenceControl';
import { BuddyHandoffRulesEditor, BuddyHandoffRulesSection } from '../BuddyHandoffRulesSection';

const editor = () => screen.getByRole('textbox', { name: 'settings.buddyHandoffRules.ariaLabel' }) as HTMLTextAreaElement;
const saveButton = () => screen.getByRole('button', { name: 'settings.buddyHandoffRules.save' }) as HTMLButtonElement;
const resetButton = () => screen.getByRole('button', { name: 'settings.buddyHandoffRules.reset' }) as HTMLButtonElement;

beforeEach(() => {
  vi.resetAllMocks();
  fixture.state = {
    value: '',
    customized: false,
    revision: 'r1',
    syncScope: 'account-cloud',
    synced: true,
    ownerKey: 'owner-a:1',
  };
  fixture.save.mockResolvedValue(undefined);
  fixture.reset.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('BuddyHandoffRulesSection', () => {
  it('renders honest sync scope metadata across cloud synced, cloud pending, and local-only modes', () => {
    const view = render(<BuddyHandoffRulesSection />);
    expect(view.container.textContent).toContain('settings.buddyHandoffRules.scopeCloudSynced');

    fixture.state = { ...fixture.state, synced: false };
    view.rerender(<BuddyHandoffRulesSection />);
    expect(view.container.textContent).toContain('settings.buddyHandoffRules.scopeCloudPending');

    fixture.state = { ...fixture.state, syncScope: 'account-local', synced: false };
    view.rerender(<BuddyHandoffRulesSection />);
    expect(view.container.textContent).toContain('settings.buddyHandoffRules.scopeLocalOnly');
  });

  it('submits updated rules with current revision and resets customized rules cleanly', async () => {
    fixture.state = { ...fixture.state, value: 'Original rule', customized: true };
    render(<BuddyHandoffRulesSection />);
    expect(resetButton().disabled).toBe(false);

    fireEvent.change(editor(), { target: { value: 'Updated rule' } });
    fireEvent.click(saveButton());
    expect(fixture.save).toHaveBeenCalledWith('Updated rule', 'r1');
    await waitFor(() => expect(fixture.success).toHaveBeenCalledWith('settings.buddyHandoffRules.toast.saved'));

    fireEvent.click(resetButton());
    expect(fixture.reset).toHaveBeenCalledWith('r1');
    await waitFor(() => expect(fixture.success).toHaveBeenCalledTimes(2));
  });

  it('guards against over-limit text, external revision conflict while dirty, and account switches', () => {
    const view = render(
      <BuddyHandoffRulesEditor
        value="Initial"
        ready={true}
        unavailable={false}
        customized={true}
        revision="r1"
        syncScope="account-cloud"
        synced={true}
        ownerKey="owner-a:1"
        setValue={fixture.save}
        resetValue={fixture.reset}
      />,
    );

    fireEvent.change(editor(), { target: { value: 'a'.repeat(BUDDY_HANDOFF_RULES_MAX_LENGTH + 1) } });
    expect(saveButton().disabled).toBe(true);

    fireEvent.change(editor(), { target: { value: 'Local draft' } });
    view.rerender(
      <BuddyHandoffRulesEditor
        value="Remote update"
        ready={true}
        unavailable={false}
        customized={true}
        revision="r2"
        syncScope="account-cloud"
        synced={true}
        ownerKey="owner-a:1"
        setValue={fixture.save}
        resetValue={fixture.reset}
      />,
    );
    expect(editor().value).toBe('Local draft');
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('hostSettings.changed');

    view.rerender(
      <BuddyHandoffRulesEditor
        value=""
        ready={true}
        unavailable={false}
        customized={false}
        revision="r3"
        syncScope="account-local"
        synced={false}
        ownerKey="owner-b:2"
        setValue={fixture.save}
        resetValue={fixture.reset}
      />,
    );
    expect(editor().value).toBe('');
  });
});
