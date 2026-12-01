/**
 * stickyTurnHeader.test.tsx
 * ---------------------------------------------------------------------------
 * 依据：桌面普通任务长流滚动时需要将当前回合的用户指令与执行状态行联合吸顶，并在流内与完成后保留每回合 HH:MM:SS 总耗时。
 * 覆盖缺口：turnHeaderModel 纯单测无法验证 MessageStream 真实挂载下的 TurnStatusRow、每秒计时隔离更新、StickyTurnHeader 滚动显示/折叠/退场及伙伴会话隔离。
 * 最小失败输入：1) 流式运行时向下滚动但 StickyTurnHeader 未出现或长文案无折叠开关；2) 结束运行后累计耗时归零或丢失；3) simplifiedBotConversation 下误挂载 TurnStatusRow / StickyTurnHeader；4) 切换 sessionId 后串用上一任务耗时。
 * tier: unit
 * 实测耗时：~120ms
 */
// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';
import type { ChatMessage } from '@/lib/makerChatStore';
import { requestPageTextNavigation } from '@/lib/pageTextAccess';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { TopRightChipStack, TopRightChipStackProvider } from '@/components/chat/TopRightChipStack';
import { MessageStream } from '@/components/chat/MessageStream';
import type { TurnExecutionContext } from '@/components/chat/turnHeaderModel';
import type { TurnClockConfig } from '@/components/chat/TurnClockContext';
import { Tooltip } from '@/components/ui/tooltip';
import type { PluginEngineView } from '../../../../shared/pluginEngines';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'chat.turnHeader.stickyAriaLabel') return 'Current instruction and status';
      if (key === 'chat.userMessage.expandLongMessage') return 'Show full message';
      if (key === 'chat.userMessage.collapseLongMessage') return 'Collapse';
      if (key === 'chat.turnHeader.imageCount' && opts?.count != null) {
        return `${String(opts.count)} image(s)`;
      }
      if (key === 'chat.userMessage.attachmentPrefix') return 'Attachments: ';
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/components/chat/GhostToolCard', () => ({
  GhostToolCard: () => null,
  MailCardEditor: () => null,
  CARD_EXPAND_TOGGLE_EVENT: 'xdt-card-expand-toggle',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/components/chat/MessageNavRail', () => ({
  MessageNavRail: () => null,
}));

const pluginEngines: readonly PluginEngineView[] = [
  {
    key: 'antigravity:default',
    providerId: 'acp-plugin:antigravity:default',
    name: 'Antigravity',
    models: [{ id: 'orchestrator-neon', displayName: 'Google AI / Orchestrator (Neon)' }],
    defaultModel: 'orchestrator-neon',
    efforts: [],
    defaultEffort: null,
    reportsUsage: false,
    supportsResume: true,
    capabilities: { streaming: true },
  } as unknown as PluginEngineView,
];

const turnExecution: TurnExecutionContext = {
  agentKind: 'acp',
  providerId: 'acp-plugin:antigravity:default',
  model: 'orchestrator-neon',
  pluginEngines,
  providers: [],
};

function wrapTestProviders(children: ReactNode) {
  return (
    <MemoryRouter>
      <Tooltip.Provider>{children}</Tooltip.Provider>
    </MemoryRouter>
  );
}

function makeMessages({
  userContent = 'Audit task stream layout and keep total turn elapsed time visible.',
  streaming = true,
  turnDurationMs,
}: {
  userContent?: string;
  streaming?: boolean;
  turnDurationMs?: number;
} = {}): ChatMessage[] {
  const start = new Date('2026-11-30T10:00:00.000Z').getTime();
  return [
    {
      clientId: 'u-1',
      role: 'user',
      content: userContent,
      createdAt: new Date(start).toISOString(),
      executionModel: {
        agentKind: 'acp',
        providerId: 'acp-plugin:antigravity:default',
        model: 'orchestrator-neon',
      },
    },
    {
      clientId: 't-1',
      role: 'tool_use',
      content: '',
      toolUseId: 'tu-1',
      toolName: 'Read',
      toolInput: { file_path: 'src/MessageStream.tsx' },
      createdAt: new Date(start + 1_000).toISOString(),
    },
    {
      clientId: 'tr-1',
      role: 'tool_result',
      content: 'ok',
      toolUseId: 'tu-1',
      createdAt: new Date(start + 4_000).toISOString(),
    },
    {
      clientId: 'a-1',
      role: 'assistant',
      content: 'Inspecting the message viewport geometry and turn status rendering.',
      isStreaming: streaming,
      createdAt: new Date(start + 6_000).toISOString(),
      ...(turnDurationMs !== undefined
        ? { turnUsageDetails: { turnDurationMs } as ChatMessage['turnUsageDetails'] }
        : {}),
    },
  ];
}

let resizeCallbacks: Array<() => void> = [];
let rafQueue = new Map<number, FrameRequestCallback>();
let rafSeq = 0;

function flushRafs() {
  const callbacks = [...rafQueue.values()];
  rafQueue.clear();
  for (const cb of callbacks) cb(16);
}

const makeRect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
    x: 0,
    y: top,
    toJSON() {},
  }) as DOMRect;

function previewExtra(element: HTMLElement): number {
  const style = element.closest<HTMLElement>('[data-sticky-turn-layer]')?.style;
  return (parseFloat(style?.getPropertyValue('--sticky-turn-text-extra') ?? '') || 0)
    + (parseFloat(style?.getPropertyValue('--sticky-turn-gap') ?? '') || 0);
}

describe('MessageStream TurnStatusRow and StickyTurnHeader', () => {
  let userRectTop = 24;
  let inlineStatusBottom = 142;
  let stickyTextClipped = false;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T10:00:05.000Z'));
    userRectTop = 24;
    inlineStatusBottom = 142;
    stickyTextClipped = false;
    resizeCallbacks = [];
    rafQueue = new Map();
    rafSeq = 0;

    vi.stubGlobal('CSS', {
      escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('electronAPI', {
      accessibilitySupport: { getSync: () => false, onChanged: () => () => {} },
      onWindowHiddenChange: () => () => {},
      onSelectionContextMenuAddToChat: () => () => {},
      localDb: { sessions: { get: vi.fn(async () => null) } },
    });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute('data-scroll-container')) {
        return makeRect(0, 500);
      }
      if (this.hasAttribute('data-user-msg-id') || this.hasAttribute('data-user-message-bubble')) {
        return makeRect(userRectTop, 48);
      }
      if (this.hasAttribute('data-sticky-turn-layer')) {
        return makeRect(0, 80 + previewExtra(this));
      }
      if (this.hasAttribute('data-sticky-turn-prompt')) {
        return makeRect(10, 26 + previewExtra(this));
      }
      if (this.getAttribute('data-turn-status-variant') === 'inline') {
        return makeRect(inlineStatusBottom - 16, 16);
      }
      if (this.getAttribute('data-turn-status-variant') === 'sticky') {
        return makeRect(50 + previewExtra(this), 16);
      }
      return makeRect(100, 48);
    });

    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-sticky-turn-text')) {
          return stickyTextClipped ? 140 : 40;
        }
        if (this.hasAttribute('data-scroll-container')) return 1200;
        return 40;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-sticky-turn-text')) return 40;
        if (this.hasAttribute('data-scroll-container')) return 500;
        return 40;
      },
    });
  });

  afterEach(() => {
    shareSelectionStore.exit();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders inline TurnStatusRow, ticks live HH:MM:SS, and preserves elapsed total on completion', async () => {
    const startMs = new Date('2026-11-30T10:00:00.000Z').getTime();
    const clockRunning: TurnClockConfig = {
      sessionId: 'sess-1',
      enabled: true,
      turnKey: startMs,
      running: true,
      fallbackStartedAt: startMs,
    };

    const view = render(
      wrapTestProviders(
        <div className="h-[500px]">
          <MessageStream
            sessionId="sess-1"
            workingDir="/tmp/project"
            historyLoaded
            isSessionStreaming
            messages={makeMessages({ streaming: true })}
            turnExecution={turnExecution}
            turnClock={clockRunning}
          />
        </div>,
      ),
    );

    const inlineRow = view.container.querySelector(
      '[data-turn-status-row="u-1"][data-turn-status-variant="inline"]',
    );
    expect(inlineRow).toBeTruthy();
    expect(inlineRow?.getAttribute('data-turn-status-variant')).toBe('inline');
    expect(inlineRow?.textContent).toContain('Antigravity');
    expect(inlineRow?.textContent).toContain('Google AI / Orchestrator (Neon)');
    expect(inlineRow?.querySelector('[data-turn-elapsed]')?.textContent).toBe('00:00:05');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(inlineRow?.querySelector('[data-turn-elapsed]')?.textContent).toBe('00:00:08');

    // Finish turn without persisted turnDurationMs (ACP pattern) and verify elapsed remains fixed.
    view.rerender(
      wrapTestProviders(
        <div className="h-[500px]">
          <MessageStream
            sessionId="sess-1"
            workingDir="/tmp/project"
            historyLoaded
            isSessionStreaming={false}
            messages={makeMessages({ streaming: false })}
            turnExecution={turnExecution}
            turnClock={{
              sessionId: 'sess-1',
              enabled: true,
              turnKey: startMs,
              running: false,
              endedAt: startMs + 8_000,
            }}
          />
        </div>,
      ),
    );

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(
      view.container.querySelector('[data-turn-status-row="u-1"] [data-turn-elapsed]')?.textContent,
    ).toBe('00:00:08');
  });

  it('pins StickyTurnHeader on downward scroll, toggles long-prompt collapse/expand, and hides cleanly', async () => {
    const startMs = new Date('2026-11-30T10:00:00.000Z').getTime();
    stickyTextClipped = true;
    const longPrompt =
      'Please inspect every package and trace how session elapsed timers, work groups, and sticky turn headers behave across engines during long runs.';

    const view = render(
      wrapTestProviders(
        <TopRightChipStackProvider>
          <div className="relative h-[500px]">
            <MessageStream
              sessionId="sess-sticky"
              workingDir="/tmp/project"
              historyLoaded
              isSessionStreaming
              messages={makeMessages({ userContent: longPrompt, streaming: true })}
              turnExecution={turnExecution}
              turnClock={{
                sessionId: 'sess-sticky',
                enabled: true,
                turnKey: startMs,
                running: true,
                fallbackStartedAt: startMs,
              }}
            />
            <TopRightChipStack />
          </div>
        </TopRightChipStackProvider>,
      ),
    );

    // Not scrolled above top -> no sticky header yet.
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();

    const scroller = view.container.querySelector('[data-scroll-container]') as HTMLDivElement;
    const scroll = async (offset: number) => {
      scroller.scrollTop = offset;
      userRectTop = 24 - offset;
      inlineStatusBottom = 142 - offset;
      await act(async () => {
        fireEvent.scroll(scroller);
        flushRafs();
      });
    };
    const inlineStatus = view.container.querySelector('[data-turn-status-variant="inline"]');
    const inlineMessage = view.container.querySelector('[data-render-item-key="msg-u-1"]');
    await scroll(12);
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();
    expect(view.container.querySelector('[data-sticky-turn-travel]')).toBeNull();
    expect(inlineStatus?.hasAttribute('inert')).toBe(false);

    // Use the same readable preview while the prompt is approaching the dock.
    await scroll(75);
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();
    const traveling = view.container.querySelector('[data-sticky-turn-travel]');
    expect(traveling?.textContent).toContain(longPrompt);
    expect(inlineStatus?.hasAttribute('inert')).toBe(true);

    await scroll(76);

    const stickyHeader = view.container.querySelector('[data-sticky-turn-header]');
    expect(stickyHeader).toBe(traveling);
    expect(stickyHeader?.textContent).toContain(longPrompt);
    expect(stickyHeader?.textContent).toContain('00:00:05');
    expect(inlineStatus?.hasAttribute('inert')).toBe(true);
    expect(inlineMessage?.hasAttribute('inert')).toBe(true);

    // Expand & collapse long prompt inside sticky bubble.
    const toggleBtn = stickyHeader?.querySelector('[data-sticky-turn-toggle]') as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(stickyHeader?.querySelector('[data-sticky-turn-text]')?.className).toContain(
      'line-clamp-2',
    );

    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(stickyHeader?.querySelector('[data-sticky-turn-text]')?.className).toContain(
      'max-h-[35vh]',
    );

    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // Enter share selection mode -> sticky header hides so checkboxes stay clear.
    await act(async () => {
      shareSelectionStore.enter('sess-sticky', 'u-1');
    });
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();

    await act(async () => {
      shareSelectionStore.exit();
    });
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeTruthy();

    // Scroll back up to top -> sticky header dismisses.
    await scroll(12);
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();
    expect(inlineStatus?.hasAttribute('inert')).toBe(false);
    expect(inlineMessage?.hasAttribute('inert')).toBe(false);

    // Re-scroll down then complete the turn -> sticky header disappears once finished.
    await scroll(220);
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeTruthy();

    view.rerender(
      wrapTestProviders(
        <TopRightChipStackProvider>
          <div className="relative h-[500px]">
            <MessageStream
              sessionId="sess-sticky"
              workingDir="/tmp/project"
              historyLoaded
              isSessionStreaming={false}
              messages={makeMessages({ userContent: longPrompt, streaming: false })}
              turnExecution={turnExecution}
              turnClock={{
                sessionId: 'sess-sticky',
                enabled: true,
                turnKey: startMs,
                running: false,
                endedAt: startMs + 5_000,
              }}
            />
            <TopRightChipStack />
          </div>
        </TopRightChipStackProvider>,
      ),
    );
    expect(view.container.querySelector('[data-sticky-turn-header]')).toBeNull();
  });

  // FindInPageBar tests only dispatch the request. An assistant match 80px
  // from the unoccluded viewport top would be hidden by a taller sticky layer.
  it('keeps a page-text match below the sticky header when the jump starts and settles', async () => {
    const view = render(wrapTestProviders(
      <div className="h-[500px]">
        <MessageStream
          sessionId="sess-sticky-find"
          workingDir="/tmp/project"
          historyLoaded
          isSessionStreaming
          messages={makeMessages({ streaming: false }).filter(({ role }) => role === 'user' || role === 'assistant')}
          turnExecution={turnExecution}
        />
      </div>,
    ));
    const scroller = view.container.querySelector<HTMLElement>('[data-scroll-container]')!;
    const sticky = view.container.querySelector<HTMLElement>('[data-sticky-turn-layer]')!;
    let stickyHeight = 120;
    vi.spyOn(sticky, 'getBoundingClientRect').mockImplementation(() => makeRect(0, stickyHeight));
    inlineStatusBottom = -78;
    scroller.scrollTop = 220;
    await act(async () => {
      fireEvent.scroll(scroller);
      flushRafs();
    });
    expect(sticky.hasAttribute('data-sticky-turn-header')).toBe(true);

    const match = view.getByText('Inspecting the message viewport geometry and turn status rendering.');
    const item = match.closest<HTMLElement>('[data-message-client-id]')!;
    vi.spyOn(item, 'getBoundingClientRect').mockImplementation(() => makeRect(440 - scroller.scrollTop, 48));
    const range = document.createRange();
    range.selectNodeContents(match.firstChild!);
    range.getBoundingClientRect = () => makeRect(456 - scroller.scrollTop, 16);

    await act(async () => {
      expect(requestPageTextNavigation(range)).toBe(true);
    });
    expect(range.getBoundingClientRect().top).toBeGreaterThanOrEqual(stickyHeight);

    stickyHeight = 220;
    await act(async () => {
      resizeCallbacks.forEach((callback) => callback());
      fireEvent(scroller, new Event('scrollend'));
      flushRafs();
    });
    expect(range.getBoundingClientRect().top).toBeGreaterThanOrEqual(stickyHeight);
  });

  it('excludes companion chats (simplifiedBotConversation) and resets clock when switching sessions', () => {
    const startA = new Date('2026-11-30T10:00:00.000Z').getTime();
    const botView = render(
      wrapTestProviders(
        <div className="h-[500px]">
          <MessageStream
            sessionId="bot-1"
            workingDir="/tmp/project"
            historyLoaded
            simplifiedBotConversation
            isSessionStreaming
            messages={makeMessages({ streaming: true })}
            turnExecution={turnExecution}
            turnClock={{
              sessionId: 'bot-1',
              enabled: true,
              turnKey: startA,
              running: true,
              fallbackStartedAt: startA,
            }}
          />
        </div>,
      ),
    );
    expect(botView.container.querySelector('[data-turn-status-row]')).toBeNull();
    expect(botView.container.querySelector('[data-sticky-turn-header]')).toBeNull();
    botView.unmount();

    const startB = new Date('2026-11-30T10:00:05.000Z').getTime();
    const sessionView = render(
      wrapTestProviders(
        <div className="h-[500px]">
          <MessageStream
            sessionId="sess-a"
            workingDir="/tmp/project"
            historyLoaded
            isSessionStreaming={false}
            messages={makeMessages({ streaming: false, turnDurationMs: 95_000 })}
            turnExecution={turnExecution}
            turnClock={{
              sessionId: 'sess-a',
              enabled: true,
              turnKey: startA,
              running: false,
              endedAt: startA + 95_000,
            }}
          />
        </div>,
      ),
    );
    expect(
      sessionView.container.querySelector('[data-turn-status-row="u-1"] [data-turn-elapsed]')
        ?.textContent,
    ).toBe('00:01:35');

    sessionView.rerender(
      wrapTestProviders(
        <div className="h-[500px]">
          <MessageStream
            sessionId="sess-b"
            workingDir="/tmp/project"
            historyLoaded
            isSessionStreaming={false}
            messages={[
              {
                clientId: 'u-b',
                role: 'user',
                content: 'New task turn',
                createdAt: new Date(startB).toISOString(),
                executionModel: {
                  agentKind: 'acp',
                  providerId: 'acp-plugin:antigravity:default',
                  model: 'orchestrator-neon',
                },
              },
              {
                clientId: 'a-b',
                role: 'assistant',
                content: 'Instant reply',
                createdAt: new Date(startB + 1_000).toISOString(),
              },
            ]}
            turnExecution={turnExecution}
            turnClock={{
              sessionId: 'sess-b',
              enabled: true,
              turnKey: startB,
              running: false,
            }}
          />
        </div>,
      ),
    );

    expect(
      sessionView.container.querySelector('[data-turn-status-row="u-b"] [data-turn-elapsed]')
        ?.textContent,
    ).toBe('00:00:01');
  });
});
