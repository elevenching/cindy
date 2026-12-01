import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import wallpaper from '../../../src/renderer/assets/wallpapers/cindy-window.webp';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import { SessionComposerRegion } from '../../../src/renderer/features/cc-agent/SessionComposerRegion';
import { TopRightChipStack, TopRightChipStackProvider } from '../../../src/renderer/components/chat/TopRightChipStack';
import type { TurnClockConfig } from '../../../src/renderer/components/chat/TurnClockContext';
import type { TurnExecutionContext } from '../../../src/renderer/components/chat/turnHeaderModel';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import { useWallpaperBackground } from '../../../src/renderer/hooks/useWallpaperBackground';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';

const BASE_MS = Date.parse('2026-11-30T10:00:00.000Z');
const RUNNING_ELAPSED_MS = 3 * 3600_000 + 15 * 60_000 + 28_000;
const COMPLETED_ACP_MS = 2 * 60_000 + 8_000;
const COMPLETED_CC_MS = 95_000;
const NEXT_TURN_START_MS = BASE_MS + RUNNING_ELAPSED_MS + 4_000;
let fixtureTurnStartMs = BASE_MS;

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
  providers: [
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', displayName: 'Claude Sonnet 4.6' },
        ],
      },
    },
  ],
};

function makeFillerTools(prefix: string, startOffsetMs: number, count: number): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-t-${i}`;
    const tu = `tu-${prefix}-${i}`;
    out.push(
      {
        clientId: id,
        role: 'tool_use',
        content: '',
        toolUseId: tu,
        toolName: 'Read',
        toolInput: { file_path: `apps/desktop/src/renderer/components/chat/module-${i}.ts` },
        createdAt: new Date(BASE_MS + startOffsetMs + i * 2000).toISOString(),
      },
      {
        clientId: `${id}-res`,
        role: 'tool_result',
        content: 'File read completed successfully.',
        toolUseId: tu,
        createdAt: new Date(BASE_MS + startOffsetMs + i * 2000 + 1000).toISOString(),
      },
    );
  }
  return out;
}

function makeRunningMessages(longPrompt: boolean): ChatMessage[] {
  const prompt = longPrompt
    ? 'Please audit the entire task conversation stream layout across desktop and split panes, verify that each turn preserves its executor identity and model attribution when switching mid-task, ensure the total wall clock remains visible as HH:MM:SS both live and after completion, and pin this active prompt together with its status bar cleanly at the viewport top during long tool output scrolling without shifting virtualization geometry.'
    : 'Inspect MessageStream sticky header alignment and verify total turn clock preservation across engines.';

  return [
    {
      clientId: 'u-active',
      role: 'user',
      content: prompt,
      createdAt: new Date(BASE_MS).toISOString(),
      executionModel: {
        agentKind: 'acp',
        providerId: 'acp-plugin:antigravity:default',
        model: 'orchestrator-neon',
      },
    },
    ...makeFillerTools('run', 1_000, 6),
    {
      clientId: 'a-narration-1',
      role: 'assistant',
      content:
        'Checked MessageViewportGeometry and confirmed direct children of itemsRef are measured continuously, so pinning the sticky header outside the scroll container avoids layout shift.\n\n- Verified `--content-area` and `--border-default` layers\n- Confirmed `TurnElapsedValue` isolates 1-second timer updates\n- Auditing scroll container padding and chip clearance at compact width',
      createdAt: new Date(BASE_MS + 15_000).toISOString(),
    },
    ...makeFillerTools('run2', 18_000, 6),
    {
      clientId: 'a-narration-2',
      role: 'assistant',
      content:
        'Verified scroll anchoring and top-right chip interaction rules:\n\n1. Checked `MessageViewportGeometry` row measurement invariants when `itemsRef` mounts in-flow `turn_status` rows.\n2. Confirmed `ActiveTurnClockProvider` isolates 1-second timer updates via `useSyncExternalStore` so markdown bodies do not re-render per tick.\n3. Confirmed `.wallpaper-sticky-turn-header` uses opaque/frosted background rules so scrolled messages stay occluded underneath.\n4. Audited `PrevMessageJumpChip` suppression while the active running turn prompt is already pinned at top.',
      createdAt: new Date(BASE_MS + 25_000).toISOString(),
    },
    ...makeFillerTools('run3', 28_000, 5),
    {
      clientId: 'a-narration-3',
      role: 'assistant',
      content:
        'Cross-checked historical session projections across built-in engines and ACP plugins:\n\n- Claude Code / Codex / Pi read `turnDurationMs` from persisted turn usage details when available.\n- Historical ACP turns without `turnDurationMs` fall back cleanly to the response timestamp span.\n- Mid-session engine switches preserve the original executor and model badge on earlier turns via `executionModel`.',
      createdAt: new Date(BASE_MS + 32_000).toISOString(),
    },
    {
      clientId: 'a-live',
      role: 'assistant',
      content:
        'Running final verification across light and dark mode surfaces and measuring bounding boxes for inline and sticky turn status rows across every supported viewport width.\n\nChecking compact split-pane layout bounds and keyboard expand/collapse focus ring discipline.',
      isStreaming: true,
      createdAt: new Date(BASE_MS + 35_000).toISOString(),
    },
  ];
}

function makeSimulatedStream(longPrompt: boolean, step: number): ChatMessage[] {
  const messages = makeRunningMessages(longPrompt);
  if (step === 0) return messages;

  const live = messages.pop()!;
  messages.push(...makeFillerTools('stream-update', 35_000, 1), {
    ...live,
    content: `${live.content}\n\nNew simulated output received.`,
    ...(step === 2 ? {
      isStreaming: false,
      turnUsageDetails: { turnDurationMs: RUNNING_ELAPSED_MS } as ChatMessage['turnUsageDetails'],
    } : {}),
  });
  if (step === 1) return messages;

  return [
    ...messages,
    ...makeRunningMessages(true).map((message): ChatMessage => ({
      ...message,
      clientId: `next-${message.clientId}`,
      ...(message.toolUseId ? { toolUseId: `next-${message.toolUseId}` } : {}),
      createdAt: new Date(NEXT_TURN_START_MS + Date.parse(message.createdAt) - BASE_MS).toISOString(),
      ...(message.role === 'user' ? {
        content: `Follow-up turn. ${message.content}`,
        executionModel: {
          agentKind: 'cc',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      } : {}),
    })),
  ];
}

function makeCompletedMultiTurnMessages(): ChatMessage[] {
  return [
    {
      clientId: 'u-turn-1',
      role: 'user',
      content: 'Analyze turn duration storage in localDb session queries.',
      createdAt: new Date(BASE_MS).toISOString(),
      executionModel: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
    },
    {
      clientId: 'a-turn-1',
      role: 'assistant',
      content: 'Confirmed `local-db:sessions:get` exposes `turnElapsedMs`, `activeTurnStartedAt`, and `lastTurnEndedAt`.',
      createdAt: new Date(BASE_MS + 95_000).toISOString(),
      turnUsageDetails: { turnDurationMs: COMPLETED_CC_MS } as ChatMessage['turnUsageDetails'],
    },
    {
      clientId: 'switch-1',
      role: 'assistant',
      content: '',
      systemCardType: 'agent-switch',
      systemCardData: { fromAgentKind: 'cc', toAgentKind: 'acp' },
      createdAt: new Date(BASE_MS + 110_000).toISOString(),
    },
    {
      clientId: 'u-turn-2',
      role: 'user',
      content: 'Now implement the sticky turn header and run component verification.',
      createdAt: new Date(BASE_MS + 120_000).toISOString(),
      executionModel: {
        agentKind: 'acp',
        providerId: 'acp-plugin:antigravity:default',
        model: 'orchestrator-neon',
      },
    },
    ...makeFillerTools('done2', 122_000, 2),
    {
      clientId: 'a-turn-2',
      role: 'assistant',
      content: 'Implemented `StickyTurnHeader`, `TurnStatusRow`, and `TurnClockContext`; all checks passed cleanly.',
      createdAt: new Date(BASE_MS + 120_000 + COMPLETED_ACP_MS).toISOString(),
    },
  ];
}

function Fixture({ caseName }: { caseName: string }) {
  const isCompanion = caseName.startsWith('companion');
  const isWallpaper = caseName.endsWith('wallpaper');
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [streamStep, setStreamStep] = useState(0);
  useWallpaperBackground({
    background: isWallpaper ? `url("${wallpaper}")` : undefined,
    visibility: 0.35,
    blur: caseName === 'companion-blurred-wallpaper' ? 6 : 0,
    reducedMotion: true,
  });
  const isCompleted = caseName === 'completed-multi';
  const isLongPrompt = caseName === 'long-prompt' || caseName === 'long-prompt-narrow';
  const isNarrow = caseName.endsWith('narrow');
  const messages = useMemo(
    () => isCompanion
      ? Array.from({ length: 18 }, (_, index): ChatMessage => ({
          clientId: `companion-${index}`,
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: index % 2 === 0
            ? '请继续整理这份工作计划。'
            : '我已整理本轮的工作进展，正在逐项核对剩余内容。',
          createdAt: new Date(BASE_MS + index * 60_000).toISOString(),
          turnCompleted: true,
        }))
      : isCompleted ? makeCompletedMultiTurnMessages() : makeSimulatedStream(isLongPrompt, streamStep),
    [isCompanion, isCompleted, isLongPrompt, streamStep],
  );
  const turnStartMs = streamStep === 2 ? NEXT_TURN_START_MS : BASE_MS;

  const turnClock: TurnClockConfig = useMemo(
    () => ({
      sessionId: `sticky-${caseName}`,
      enabled: true,
      turnKey: turnStartMs,
      running: !isCompleted,
      endedAt: isCompleted ? BASE_MS + 120_000 + COMPLETED_ACP_MS : null,
      fallbackStartedAt: isCompleted ? null : turnStartMs,
    }),
    [caseName, isCompleted, turnStartMs],
  );

  // Align horizontal padding with CCAgentSessionView on both desktop and narrow split panes.
  const contentWidth = isNarrow ? 'calc(100% - 24px)' : 'min(880px, calc(100% - 48px))';
  const containerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    containerRef.current?.focus();
  }, []);

  return (
    <TopRightChipStackProvider>
      <div
        ref={containerRef}
        tabIndex={-1}
        data-ui-page-subject
        className="relative flex h-full w-full flex-col overflow-hidden bg-content-area text-foreground"
      >
        <div className="min-h-0 flex-1">
          <MessageStream
            sessionId={`sticky-${caseName}`}
            workingDir="/Users/demo/cindy"
            historyLoaded
            simplifiedBotConversation={isCompanion}
            isSessionStreaming={!isCompleted && !isCompanion}
            messages={messages}
            contentWidth={contentWidth}
            turnExecution={isCompanion ? undefined : turnExecution}
            turnClock={isCompanion ? undefined : turnClock}
            bottomPadding={16}
          />
        </div>
        <SessionComposerRegion>
          <textarea aria-label="Task input" rows={composerExpanded ? 5 : 1} className="w-4/5 resize-none rounded-xl border border-[var(--border-default)] bg-[var(--chat-input-bg)] p-3" />
          {isCompanion && (
            <button type="button" data-ui-page-control onClick={() => setComposerExpanded(!composerExpanded)}>Toggle input height</button>
          )}
        </SessionComposerRegion>
        {isLongPrompt && streamStep < 2 && (
          <button
            type="button"
            data-ui-page-control
            className="absolute bottom-1 left-1"
            onClick={() => {
              if (streamStep === 1) fixtureTurnStartMs = NEXT_TURN_START_MS;
              setStreamStep(streamStep + 1);
            }}
          >
            {streamStep === 0 ? 'Simulate streaming output' : 'Simulate next turn'}
          </button>
        )}
        <TopRightChipStack />
      </div>
    </TopRightChipStackProvider>
  );
}

void mountPage({
  route: '/cc-agent/sticky-turn-header',
  host: (ctx) => {
    const isCompleted = ctx.case === 'completed-multi';
    return {
      accessibilitySupport: {
        getSync: () => false,
        onChanged: subscription('ax'),
      },
      onWindowHiddenChange: subscription('window-hidden'),
      onSelectionContextMenuAddToChat: subscription('selection-quote'),
      ghosts: {
        listSync: () => ({ ghosts: [] }),
        onChanged: subscription('ghosts'),
      },
      localDb: {
        sessions: {
          get: async () => ({
            id: `sticky-${ctx.case}`,
            activeTurnStartedAt: fixtureTurnStartMs,
            lastTurnEndedAt: isCompleted ? BASE_MS + 120_000 + COMPLETED_ACP_MS : null,
            turnElapsedMs: isCompleted ? COMPLETED_ACP_MS
              : fixtureTurnStartMs === BASE_MS ? RUNNING_ELAPSED_MS : 1_000,
          }),
        },
      },
    };
  },
  render: (ctx) => <Fixture caseName={ctx.case} />,
});
