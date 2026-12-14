// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import i18n from '@/i18n';

const editorProps = vi.hoisted(() => ({ last: null as null | Record<string, unknown> }));
vi.mock('../BotModelChainEditor', () => ({
  BotModelChainEditor: (props: {
    value: unknown[];
    disabled?: boolean;
    followOption?: { active: boolean; onSelect: () => void };
    onChange: (next: Array<Record<string, unknown>>) => void;
  }) => {
    editorProps.last = props as unknown as Record<string, unknown>;
    return (
      <div>
        <button
          type="button"
          onClick={() => props.onChange([{
            harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low', fastMode: false,
          }])}
        >
          choose-model
        </button>
        <button
          type="button"
          onClick={() => props.onChange([{
            harness: 'claude', providerId: 'anthropic', model: 'opus', effort: 'high', fastMode: false,
          }])}
        >
          choose-model-2
        </button>
        {props.followOption ? (
          <button type="button" onClick={() => props.followOption!.onSelect()}>follow-default</button>
        ) : null}
      </div>
    );
  },
}));

const store = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  reset: vi.fn(),
}));
vi.mock('../botStore', () => ({
  getBotRouterModel: store.get,
  setBotRouterModel: store.set,
  resetBotRouterModel: store.reset,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 1 }));
vi.mock('@/lib/localCatalogSnapshot', () => ({
  preloadLocalCatalogSnapshot: vi.fn(),
  refreshLocalCatalogSnapshot: vi.fn(),
  startLocalCatalogRecovery: () => () => {},
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));

import { AgentBotMainChatModelControl } from '../AgentBotMainChatModelControl';

const route = {
  harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low', fastMode: false,
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

afterEach(cleanup);

beforeEach(async () => {
  await i18n.changeLanguage('en');
  store.get.mockReset().mockResolvedValue(null);
  store.set.mockReset().mockResolvedValue(undefined);
  store.reset.mockReset().mockResolvedValue(undefined);
  toast.error.mockReset();
});

describe('AgentBotMainChatModelControl', () => {
  it('reads and writes only the main-chat model while leaving the default as a one-click follow option', async () => {
    render(<MemoryRouter initialEntries={['/bots/bot-a/session/s1']}>
      <AgentBotMainChatModelControl botId="bot-a" />
    </MemoryRouter>);
    await waitFor(() => expect(editorProps.last?.disabled).toBe(false));
    expect(store.get).toHaveBeenCalledWith('bot-a');
    expect(editorProps.last?.value).toEqual([]);
    expect(editorProps.last?.followOption).toMatchObject({ active: true });
    expect(editorProps.last).toMatchObject({
      localOnly: true,
      allowPluginEngines: false,
      allowModelGroups: false,
      allowFastMode: false,
    });

    fireEvent.click(screen.getByText('choose-model'));
    await waitFor(() => expect(store.set).toHaveBeenCalledWith('bot-a', route));
    expect(editorProps.last?.value).toEqual([route]);
    expect(editorProps.last?.followOption).toMatchObject({ active: false });

    fireEvent.click(screen.getByText('follow-default'));
    await waitFor(() => expect(store.reset).toHaveBeenCalledWith('bot-a'));
    expect(editorProps.last?.value).toEqual([]);
    expect(editorProps.last?.followOption).toMatchObject({ active: true });
  });

  it('keeps a newer selection when an older save fails', async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    store.set.mockImplementationOnce(() => first).mockImplementationOnce(() => Promise.resolve());
    render(<MemoryRouter initialEntries={['/bots/bot-a/session/s1']}>
      <AgentBotMainChatModelControl botId="bot-a" />
    </MemoryRouter>);
    await waitFor(() => expect(editorProps.last?.disabled).toBe(false));
    fireEvent.click(screen.getByText('choose-model'));
    fireEvent.click(screen.getByText('choose-model-2'));
    await waitFor(() => expect(store.set).toHaveBeenCalledTimes(1));
    rejectFirst(new Error('older save failed'));
    await waitFor(() => expect(store.set).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(editorProps.last?.value).toEqual([{
      harness: 'claude', providerId: 'anthropic', model: 'opus', effort: 'high', fastMode: false,
    }]));
    expect(toast.error).not.toHaveBeenCalled();
    expect(store.get).toHaveBeenCalledTimes(1);
  });

  it('restores the persisted main-chat model when a save fails', async () => {
    store.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    store.set.mockRejectedValueOnce(new Error('save failed'));
    render(<MemoryRouter initialEntries={['/bots/bot-a/session/s1']}>
      <AgentBotMainChatModelControl botId="bot-a" />
    </MemoryRouter>);
    await waitFor(() => expect(editorProps.last?.disabled).toBe(false));
    fireEvent.click(screen.getByText('choose-model'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(editorProps.last?.value).toEqual([]));
  });

  it('opens the activity model page from the main-chat switcher', async () => {
    render(<MemoryRouter initialEntries={['/bots/bot-a/session/s1?keep=1']}>
      <AgentBotMainChatModelControl botId="bot-a" />
      <LocationProbe />
    </MemoryRouter>);
    await waitFor(() => expect(editorProps.last?.disabled).toBe(false));
    fireEvent.click(screen.getByText('Activity'));
    await waitFor(() => expect(screen.getByTestId('location').textContent)
      .toBe('/bots/bot-a/session/s1?keep=1&settings=1&settingsPage=model'));
  });
});
