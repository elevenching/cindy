import { describe, expect, it } from 'vitest';
import { HistoryViewController } from '@cindy/maker-shared/message-window';
import { buildMessageStreamRenderProjection } from '../components/chat/MessageStream';
import type { ChatMessage, HistoryChatMessage } from '../lib/makerChatStore';
import type { TurnChangeSetSummary } from '../../shared/turnChangeSet';

// Unit: use MessageStream's production entry so history selection and option
// forwarding are included. Extracting only the callback lost its renderOptions
// binding after refactoring; keep all card content/order/page-boundary assertions.
const changeSet: TurnChangeSetSummary = {
  id: 'changes-1', sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex',
  providerTurnId: 'turn-1', cwd: 'C:/fixture', state: 'complete', workspaceState: 'applied',
  isReversible: true, incompleteReasons: [], createdAt: 1, completedAt: 2,
  files: Array.from({ length: 5 }, (_, i) => ({ id: `file-${i}`, path: `note-${i}.txt`,
    oldPath: null, status: 'modified' as const, additions: 1, deletions: 1 })),
  fileCount: 5, additions: 5, deletions: 5,
};
async function render(rows: ChatMessage[], streaming = false) {
  const messages: HistoryChatMessage[] = rows.map((row, index) => ({
    ...row, id: row.clientId, createdAt: new Date(index * 1000).toISOString(),
  }));
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages }],
      hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  try {
    await view.refresh();
    return buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [],
      isSessionStreaming: streaming, generatedFilesItemCache: new Map(),
      renderOptions: { workingDir: 'C:/fixture', turnChangeSets: [changeSet] },
      buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
    }).items;
  } finally {
    view.setActive(false);
  }
}
describe('history-view changed files cards', () => {
  it('keeps the completed five-file card before the next streaming turn', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'user-2', role: 'user', content: 'Continue' },
      { clientId: 'answer-2', role: 'assistant', content: 'Streaming', isStreaming: true },
    ];
    const items = await render(rows, true);
    const cards = items.filter(item => item.type === 'turn_changes');
    expect(cards).toHaveLength(1);
    expect(cards[0].changeSet.files).toHaveLength(5);
    expect(items.map(item => item.key)).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-user-2', 'msg-answer-2',
    ]);
    expect((await render(rows.slice(0, 2))).filter(item => item.type === 'turn_changes')).toHaveLength(1);
  });
  it('keeps the review card after the reviewed turn and its changed-files card', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'review:run-1', role: 'assistant', content: 'P1 finding', systemCardType: 'review' },
    ];
    expect((await render(rows)).map(item => item.key)).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-review:run-1',
    ]);
  });
  it('does not pull a changed-files card from a turn outside the loaded history', async () => {
    expect((await render([{ clientId: 'user-2', role: 'user', content: 'Another page' }]))
      .filter(item => item.type === 'turn_changes')).toEqual([]);
  });

  it('aggregates change sets across cross-engine auto-resume rows in the same user turn', async () => {
    const acpChanges: TurnChangeSetSummary = {
      id: 'changes-acp',
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'acp',
      providerTurnId: null,
      cwd: 'C:/fixture',
      state: 'partial',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: ['turn-failed'],
      createdAt: 1,
      completedAt: 2,
      files: [
        { id: 'f1', path: 'shared.ts', oldPath: null, status: 'modified', additions: 4, deletions: 1 },
        { id: 'f2', path: 'first.ts', oldPath: null, status: 'added', additions: 10, deletions: 0 },
      ],
      fileCount: 2,
      additions: 14,
      deletions: 1,
    };
    const codexChanges: TurnChangeSetSummary = {
      id: 'changes-codex',
      sessionId: 'session-1',
      anchorClientId: 'user-auto-resume',
      provider: 'codex',
      providerTurnId: 'turn-codex',
      cwd: 'C:/fixture',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: false,
      incompleteReasons: [],
      createdAt: 3,
      completedAt: 4,
      files: [
        { id: 'f3', path: 'shared.ts', oldPath: null, status: 'modified', additions: 3, deletions: 2 },
        { id: 'f4', path: 'second.ts', oldPath: null, status: 'modified', additions: 5, deletions: 0 },
      ],
      fileCount: 2,
      additions: 8,
      deletions: 2,
    };

    const messages: HistoryChatMessage[] = [
      { id: 'user-1', clientId: 'user-1', role: 'user', content: 'Implement feature', createdAt: new Date(1000).toISOString() },
      { id: 'sw-1', clientId: 'sw-1', role: 'assistant', content: '', systemCardType: 'agent-switch', createdAt: new Date(2000).toISOString() },
      { id: 'user-auto-resume', clientId: 'user-auto-resume', role: 'user', content: 'Continue', isSyntheticTrigger: true, createdAt: new Date(3000).toISOString() },
      { id: 'answer-2', clientId: 'answer-2', role: 'assistant', content: 'Done', createdAt: new Date(4000).toISOString() },
    ];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages }], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const items = buildMessageStreamRenderProjection({
        historyView: view,
        historySnapshot: view.getSnapshot(),
        historyLiveMessages: [],
        isSessionStreaming: false,
        generatedFilesItemCache: new Map(),
        renderOptions: { workingDir: 'C:/fixture', turnChangeSets: [acpChanges, codexChanges] },
        buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
      }).items;
      const cards = items.filter((item) => item.type === 'turn_changes');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        key: 'turnchanges-changes-acp+changes-codex',
        reviewChangeSetIds: ['changes-acp', 'changes-codex'],
        changeSet: {
          anchorClientId: 'user-1',
          state: 'complete',
          isReversible: false,
          fileCount: 3,
          additions: 22,
          deletions: 3,
        },
      });
      expect(cards[0]!.changeSet.files.map((f) => f.path)).toEqual([
        'shared.ts',
        'first.ts',
        'second.ts',
      ]);
    } finally {
      view.setActive(false);
    }
  });

  it('preserves undoability when only the auto-resume attempt produced file changes', async () => {
    const emptyAcpAttempt: TurnChangeSetSummary = {
      id: 'changes-acp-empty',
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'acp',
      providerTurnId: null,
      cwd: 'C:/fixture',
      state: 'partial',
      workspaceState: 'applied',
      isReversible: false,
      incompleteReasons: ['opaque-tool', 'turn-failed'],
      createdAt: 1,
      completedAt: 2,
      files: [],
      fileCount: 0,
      additions: 0,
      deletions: 0,
    };
    const codexChanges: TurnChangeSetSummary = {
      ...changeSet,
      id: 'changes-codex-only',
      anchorClientId: 'user-auto-resume',
      createdAt: 3,
      completedAt: 4,
    };
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'user-auto-resume', role: 'user', content: 'Continue', isSyntheticTrigger: true },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
    ];
    const messages: HistoryChatMessage[] = rows.map((row, index) => ({
      ...row, id: row.clientId, createdAt: new Date(index * 1000).toISOString(),
    }));
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages }], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const cards = buildMessageStreamRenderProjection({
        historyView: view,
        historySnapshot: view.getSnapshot(),
        historyLiveMessages: [],
        isSessionStreaming: false,
        generatedFilesItemCache: new Map(),
        renderOptions: { workingDir: 'C:/fixture', turnChangeSets: [emptyAcpAttempt, codexChanges] },
        buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
      }).items.filter((item) => item.type === 'turn_changes');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        key: 'turnchanges-changes-codex-only',
        reviewChangeSetIds: ['changes-codex-only'],
        changeSet: {
          state: 'complete',
          isReversible: true,
          fileCount: 5,
        },
      });
    } finally {
      view.setActive(false);
    }
  });

  it('downgrades to partial and disables undo when a trailing auto-resume had opaque-tool writes', async () => {
    const initialChanges: TurnChangeSetSummary = {
      ...changeSet,
      id: 'changes-initial',
      anchorClientId: 'user-1',
      createdAt: 1,
      completedAt: 2,
    };
    const trailingOpaque: TurnChangeSetSummary = {
      id: 'changes-trailing-opaque',
      sessionId: 'session-1',
      anchorClientId: 'user-auto-resume',
      provider: 'acp',
      providerTurnId: null,
      cwd: 'C:/fixture',
      state: 'partial',
      workspaceState: 'applied',
      isReversible: false,
      incompleteReasons: ['opaque-tool'],
      createdAt: 3,
      completedAt: 4,
      files: [],
      fileCount: 0,
      additions: 0,
      deletions: 0,
    };
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'user-auto-resume', role: 'user', content: 'Continue', isSyntheticTrigger: true },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
    ];
    const messages: HistoryChatMessage[] = rows.map((row, index) => ({
      ...row, id: row.clientId, createdAt: new Date(index * 1000).toISOString(),
    }));
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages }], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const cards = buildMessageStreamRenderProjection({
        historyView: view,
        historySnapshot: view.getSnapshot(),
        historyLiveMessages: [],
        isSessionStreaming: false,
        generatedFilesItemCache: new Map(),
        renderOptions: { workingDir: 'C:/fixture', turnChangeSets: [initialChanges, trailingOpaque] },
        buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
      }).items.filter((item) => item.type === 'turn_changes');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        changeSet: {
          state: 'partial',
          isReversible: false,
          incompleteReasons: ['opaque-tool'],
        },
      });
    } finally {
      view.setActive(false);
    }
  });
});
