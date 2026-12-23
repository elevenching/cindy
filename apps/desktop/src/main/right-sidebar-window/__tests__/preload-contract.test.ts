import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { MAKER_PUSH } from '../../maker-ipc/channels';
import {
  RSB_WINDOW_COMMAND_CHANNEL,
  RSB_WINDOW_CONTEXT_CHANGED_CHANNEL,
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
} from '../../../shared/rightSidebarWindow';

const PRELOAD_PATH = path.resolve(
  process.cwd().toLowerCase().endsWith((path.sep + 'apps' + path.sep + 'desktop').toLowerCase())
    ? process.cwd()
    : path.join(process.cwd(), 'apps', 'desktop'),
  'src/preload/sidebarWindowPreload.ts',
);

const bridge = vi.hoisted(() => ({
  expose: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
  send: vi.fn(), sendSync: vi.fn(), getPathForFile: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: {
    invoke: bridge.invoke, on: bridge.on, removeListener: bridge.removeListener, send: bridge.send, sendSync: bridge.sendSync,
  },
  webUtils: { getPathForFile: bridge.getPathForFile },
}));

it('delivers the original member notification generation to the detached sidebar', async () => {
  const previous = process.argv;
  process.argv = [...previous, '--cindy-host-client-mode'];
  try { await import('../../../preload/sidebarWindowPreload'); } finally { process.argv = previous; }
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const receive = vi.fn();
  const release = api.localDb.orcaWorkflows.onHostMembersChanged(receive);
  const [channel, deliver] = bridge.on.mock.calls.findLast(([channel]) => channel === 'host-client:orca-members-changed')!;
  const owner = { dataOwnerId: 'account', ownerGeneration: 3 };
  deliver({}, ['lead'], owner);
  expect(receive).toHaveBeenCalledExactlyOnceWith(['lead'], owner);
  release();
  expect(bridge.removeListener).toHaveBeenCalledWith(channel, deliver);
});

it('routes detached file previews and thumbnails through their dedicated IPCs', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const filePath = path.resolve('report.pdf');
  const thumbnail = { dataUrl: null, byteSize: 64 };
  bridge.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(thumbnail);
  expect(await api.openSystemPreview(filePath)).toBe(true);
  expect(await api.getFileThumbnail({ path: filePath, size: 128 })).toBe(thumbnail);
  expect(bridge.invoke.mock.calls).toEqual([
    ['file:system-preview', filePath], ['file:thumbnail', { path: filePath, size: 128 }],
  ]);
});

it('lists last-turn changes in detached reviews without exposing mutations', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.maker.listTurnChangeSets).toBeTypeOf('function');
  const rows = [{ id: 'turn-1', anchorClientId: 'user-1' }];
  bridge.invoke.mockClear().mockResolvedValueOnce(rows);
  await expect(api.maker.listTurnChangeSets('session-1')).resolves.toBe(rows);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:turn-change-sets:list', 'session-1');
  expect(api.maker.applyTurnChangeSet).toBeUndefined();
  bridge.invoke.mockRejectedValueOnce(new Error('read failed'));
  await expect(api.maker.listTurnChangeSets('session-1')).rejects.toThrow('read failed');
});

it('reads indexed thread pages through the detached sidebar preload', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const input = { groupId: 'group-1', scope: 'mine', before: '100', limit: 20 };
  const page = { ok: true, threads: [], hasMore: false, nextBefore: null };
  bridge.invoke.mockClear().mockResolvedValueOnce(page);
  await expect(api.maker.chatServer.listThreads(input)).resolves.toBe(page);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:chat-server:listThreads', input);
  const editInput = { groupId: 'group-1', messageId: 'm-1', text: 'edited', expectedRevision: 1, clientId: 'op-1' };
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true, revision: 2 });
  await expect(api.maker.chatServer.editMessage(editInput)).resolves.toEqual({ ok: true, revision: 2 });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:chat-server:editMessage', editInput);
});

it('lets the sidebar retry a shared model catalog without exposing share mutations', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const retry = { action: 'retry-model-catalog', agentDeviceId: 'share:s1' };
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true });
  await expect(api.providerShare.command(retry)).resolves.toEqual({ ok: true });
  await expect(api.providerShare.command({ action: 'leave', memberId: 'm1' })).rejects.toThrow('Unsupported model catalog operation');
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('provider-share:command', retry);
});

it('forwards only the activity tab, conversation and navigation target over the detached bridge', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  bridge.invoke.mockClear().mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  const message = { type: 'message', messageClientId: 'result' } as const;
  const supplement = { type: 'supplement', activityRootId: 'activity-a' } as const;
  await expect(api.sidebarTabWindow.navigateActivity('tab-activity', 'chat-a', message)).resolves.toBe(true);
  await expect(api.sidebarTabWindow.navigateActivity('tab-activity', 'chat-a', supplement)).resolves.toBe(true);
  expect(bridge.invoke.mock.calls).toEqual([
    ['sidebar-tab-window:navigate-activity-message', 'tab-activity', 'chat-a', message],
    ['sidebar-tab-window:navigate-activity-message', 'tab-activity', 'chat-a', supplement],
  ]);
});

it('delivers a detached activity supplement with its original activity, quote and attachment', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const payload = {
    clientId: 'buddy-parallel:12345678-1234-1234-1234-123456789abc',
    text: 'Supplement', activityRootId: 'activity-1', replyToClientId: 'reply-1',
    files: [{ id: 'file-1', name: 'notes.txt', category: 'file', mimeType: 'text/plain', path: '/attachments/notes.txt' }],
  };
  bridge.invoke.mockClear().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('archived'));
  await expect(api.maker.input.sendParallelBuddy('main-chat', payload)).resolves.toBeUndefined();
  await expect(api.maker.input.sendParallelBuddy('main-chat', payload)).rejects.toThrow('archived');
  expect(bridge.invoke.mock.calls).toEqual([
    ['maker:buddy-parallel:send', 'main-chat', payload],
    ['maker:buddy-parallel:send', 'main-chat', payload],
  ]);
});

it('prepares picked attachments without exposing arbitrary local path reads to the sidebar', async () => {
  const previous = process.argv;
  process.argv = previous.filter(arg => arg !== '--cindy-host-client-mode');
  // reset-modules: earlier tests load the preload module in host-client mode; this contract needs a fresh non-host-client instance
  vi.resetModules();
  try { await import('../../../preload/sidebarWindowPreload'); } finally { process.argv = previous; }
  const api = bridge.expose.mock.calls.findLast(([name]) => name === 'electronAPI')![1];
  bridge.invoke.mockClear();
  await expect(api.peekFileHeader({ filePath: '/unselected' })).rejects.toThrow('Choose this attachment');
  expect(bridge.invoke).not.toHaveBeenCalled();
  const picked = '/uploads/example.image';
  const staged = '/attachments/example.image';
  bridge.getPathForFile.mockReturnValueOnce(picked);
  const file = { name: 'example.image' };
  expect(api.getFilePath(file)).toBe(picked);
  bridge.invoke.mockResolvedValueOnce({ success: true, data: 'AA==' });
  await expect(api.peekFileHeader({ filePath: picked, bytes: 8 })).resolves.toMatchObject({ success: true });
  bridge.invoke.mockResolvedValueOnce({ success: true, path: staged });
  await api.stageChatAttachment({ sourcePath: picked, suggestedName: 'example.image' });
  const image = { sessionId: 'activity-thread', sourcePath: staged, originalName: 'example.image' };
  await api.cacheImageFromPath(image);
  await api.readFileForAttachment({ filePath: staged, encoding: 'base64' });
  await api.cleanupStagedChatAttachments([staged]);
  expect(bridge.invoke.mock.calls).toEqual([
    ['peek-file-header', { filePath: picked, bytes: 8 }],
    ['chat-attachment:stage', { sourcePath: picked, suggestedName: 'example.image' }],
    ['image-cache:from-path', image],
    ['read-file-for-attachment', { filePath: staged, encoding: 'base64' }],
    ['chat-attachment:cleanup', [staged]],
  ]);
});

it('reads and refreshes plugin engine model and effort choices in activity popouts', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const engines = [{
    providerId: 'acp-plugin:demo:local', name: 'Demo ACP',
    models: [{ id: 'neon', efforts: ['medium', 'high'] }],
  }];
  bridge.invoke.mockClear().mockResolvedValueOnce(engines);
  await expect(api.maker.listPluginEngines()).resolves.toEqual(engines);
  await api.maker.refreshPluginEngines('demo');
  expect(bridge.invoke.mock.calls).toEqual([
    ['maker:list-plugin-engines'],
    ['maker:refresh-plugin-engines', 'demo'],
  ]);
  const receive = vi.fn();
  const unsubscribe = api.maker.onPluginEnginesChanged(receive);
  const listener = bridge.on.mock.calls.findLast(([channel]) => channel === 'maker:plugin-engines-changed')![1];
  listener({}, engines);
  expect(receive).toHaveBeenCalledExactlyOnceWith(engines);
  unsubscribe();
  expect(bridge.removeListener).toHaveBeenCalledWith('maker:plugin-engines-changed', listener);
  expect(api.maker.setPluginEnginePrefs).toBeUndefined();
});

it('saves only versioned buddy model settings from the detached composer', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const bots = api.localDb.bots;
  const route = { harness: 'acp', model: 'new-model', providerId: 'acp-plugin:demo:local', effort: 'high', fastMode: false };
  const selection = { ...route, modelChain: [route], modelChainOverride: [route], agentDeviceId: null };
  bridge.invoke.mockClear();
  await bots.getModelChainSettings();
  await bots.update({
    id: 'buddy', acceptSavedModelSelectionVersion: 3, name: 'ignored', enabled: false,
    capabilities: { ...selection, permissions: 'auto', memory: false },
  });
  await bots.update({ id: 'buddy', acceptSavedModelSelectionVersion: 4, capabilities: { modelChainOverride: null } });
  await expect(bots.update({ id: 'buddy', capabilities: selection })).rejects.toThrow('versioned');
  await expect(bots.update({ id: 'buddy', acceptSavedModelSelectionVersion: 4, capabilities: { permissions: 'auto' } })).rejects.toThrow('model selection');
  expect(bridge.invoke.mock.calls).toEqual([
    ['local-db:bots:model-chain-settings-get'],
    ['local-db:bots:update', { id: 'buddy', acceptSavedModelSelectionVersion: 3, capabilities: selection }],
    ['local-db:bots:update', { id: 'buddy', acceptSavedModelSelectionVersion: 4, capabilities: { modelChainOverride: null } }],
  ]);
  expect(bots.setModelChainSettings).toBeUndefined();
});

it('keeps the activity thread id when forwarding model and effort choices', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const selection = { effort: 'high', fastMode: false, taskChoice: true };
  bridge.invoke.mockClear().mockResolvedValueOnce({ deferred: true });
  await expect(api.maker.setModel('activity-thread', 'model-a', 'provider-a', 4, selection)).resolves.toEqual({ deferred: true });
  await api.maker.setEffort('activity-thread', 'medium', { taskChoice: true });
  await api.maker.switchSessionAgent('activity-thread', 'codex', 'model-b', null, 'medium', false);
  const binding = { sessionId: 'activity-thread', selection: { id: 'group-a' } };
  await api.modelGroups.bindSession(binding);
  expect(bridge.invoke.mock.calls).toEqual([
    ['maker:set-model', 'activity-thread', 'model-a', 'provider-a', 4, selection],
    ['maker:set-effort', 'activity-thread', 'medium', { taskChoice: true }],
    ['maker:switch-session-agent', 'activity-thread', 'codex', 'model-b', null, 'medium', false],
    ['model-groups:bind-session', binding],
  ]);
  expect(api.modelGroups.set).toBeUndefined();
});

it('streams inline dictation through the detached window without granting global voice controls', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const voice = api.voiceInput;
  const start = { recordingId: 'recording-1', sourceLanguage: 'zh' };
  const chunk = { pcm16k: new ArrayBuffer(4) };
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true, runId: 'voice-1' });
  bridge.send.mockClear();
  await expect(voice.start(start)).resolves.toEqual({ ok: true, runId: 'voice-1' });
  const onEvent = vi.fn();
  const unsubscribe = voice.onEvent(onEvent);
  const listener = bridge.on.mock.calls.findLast(([channel]) => channel === 'voice-input:event')![1];
  const event = { type: 'final', runId: 'voice-1', text: '补充测试' };
  listener({}, event);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(event, undefined);
  unsubscribe();
  expect(bridge.removeListener).toHaveBeenCalledWith('voice-input:event', listener);
  voice.appendAudio(chunk);
  await voice.drainAudioQueue();
  await voice.stop();
  await voice.cancel({ runId: 'voice-1' });
  expect(bridge.send).toHaveBeenCalledExactlyOnceWith('voice-input:audio', chunk);
  expect(bridge.invoke.mock.calls).toEqual([
    ['voice-input:start', start], ['voice-input:audio-drain'], ['voice-input:stop'], ['voice-input:cancel', { runId: 'voice-1' }],
  ]);
  for (const key of ['setGlobalShortcut', 'pasteIntoFocusedTarget', 'setModelSelection', 'getHistory', 'migrateLegacyRendererData']) {
    expect(voice).not.toHaveProperty(key);
  }
});

it('lets the detached tab composer dictate through the voice input bridge', async () => {
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  const receive = vi.fn();
  const release = api.voiceInput.onEvent(receive);
  const [, deliver] = bridge.on.mock.calls.findLast(([channel]) => channel === 'voice-input:event')!;
  bridge.invoke.mockClear().mockResolvedValueOnce({ ok: true, runId: 'run-1' });
  await expect(api.voiceInput.start({ recordingId: 'rec-1' })).resolves.toEqual({ ok: true, runId: 'run-1' });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('voice-input:start', { recordingId: 'rec-1' });
  const pcm16k = new ArrayBuffer(8);
  api.voiceInput.appendAudio({ pcm16k });
  expect(bridge.send).toHaveBeenCalledWith('voice-input:audio', { pcm16k });
  deliver({}, { type: 'transcript', runId: 'run-1' });
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'transcript', runId: 'run-1' }, undefined);
  release();
  expect(bridge.removeListener).toHaveBeenCalledWith('voice-input:event', deliver);
});

let source = '';
try {
  source = readFileSync(PRELOAD_PATH, 'utf-8').replace(/\r\n/g, '\n');
} catch {
}

function exposedTopLevelKeys(src: string): string[] {
  const start = src.indexOf("contextBridge.exposeInMainWorld('electronAPI'");
  if (start < 0) return [];
  const open = src.indexOf('{', start);
  const body = open < 0 ? null : readBalancedObject(src, open);
  return body === null ? [] : objectKeys(body, 2);
}

function exposedNestedKeys(src: string, parent: string): string[] {
  const body = extractBlock(src, parent);
  return body === null ? [] : objectKeys(body);
}

it('exposes the same bound plugin App operations to the detached renderer', () => {
  expect(exposedNestedKeys(source, 'maker')).toEqual(expect.arrayContaining(['mcpApps', 'onPluginUiAction', 'onPluginUiState']));
});

it('derives Worker preference scope through the detached preload', async () => {
  bridge.sendSync.mockImplementation(channel => channel === 'worker-prefs:owner-scope-key' ? 'a'.repeat(20) : null);
  await import('../../../preload/sidebarWindowPreload');
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.workerPrefsOwnerScopeKey('detached-owner')).toBe('a'.repeat(20));
  expect(bridge.sendSync).toHaveBeenCalledWith('worker-prefs:owner-scope-key', 'detached-owner');
  expect(topLevel).toContain('workerPrefsOwnerScopeKey');
});

function extractBlock(src: string, key: string): string | null {
  const re = new RegExp(`(?:^|\\n)[ \\t]*${key}[ \\t]*:[ \\t]*\\{`, 'm');
  const match = re.exec(src);
  if (!match) return null;
  const open = src.indexOf('{', match.index + match[0].length - 1);
  return readBalancedObject(src, open);
}

function readBalancedObject(src: string, open: number): string | null {
  if (open < 0 || src[open] !== '{') return null;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = open; i < src.length; i += 1) {
    const char = src[i];
    const next = src[i + 1];
    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return null;
}

function objectKeys(body: string, baseIndent?: number): string[] {
  const candidates = [...body.matchAll(/^([ \t]*)([A-Za-z_$][\w$]*)[ \t]*:/gm)];
  if (candidates.length === 0) return [];
  const indent = baseIndent ?? Math.min(...candidates.map((match) => match[1].length));
  return candidates
    .filter((match) => match[1].length === indent)
    .map((match) => match[2]);
}

const topLevel = exposedTopLevelKeys(source);
const rswKeys = exposedNestedKeys(source, 'rightSidebarWindow');
const deviceLinkKeys = exposedNestedKeys(source, 'deviceLink');
const mirrorCacheKeys = exposedNestedKeys(source, 'mirrorCache');
const localDbBody = extractBlock(source, 'localDb') ?? '';
const localDbKeys = objectKeys(localDbBody);
const rightSidebarTabsKeys = exposedNestedKeys(localDbBody, 'rightSidebarTabs');
const subagentRunsKeys = exposedNestedKeys(localDbBody, 'subagentRuns');
const orcaWorkflowKeys = exposedNestedKeys(localDbBody, 'orcaWorkflows');
const gitReviewKeys = exposedNestedKeys(source, 'gitReview');
const makerKeys = exposedNestedKeys(source, 'maker');
const fileBrowserKeys = exposedNestedKeys(source, 'fileBrowser');
const terminalKeys = exposedNestedKeys(source, 'terminal');
const processMonitorKeys = exposedNestedKeys(source, 'processMonitor');
const nativePopupKeys = exposedNestedKeys(source, 'rsbNativePopup');
const ghostKeys = exposedNestedKeys(source, 'ghosts');

describe('sidebarWindowPreload 椤跺眰濂戠害', () => {
  it('鏆撮湶 chrome 鑳藉姏', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['platform']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowMinimize']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowMaximize']));
    expect(topLevel).toEqual(expect.arrayContaining(['onWindowMaximizedChange']));
    expect(topLevel).toEqual(expect.arrayContaining(['getWindowMaximizedState']));
    expect(topLevel).toEqual(expect.arrayContaining(['windowClose']));
    expect(topLevel).toEqual(expect.arrayContaining(['logToMain']));
    expect(topLevel).toEqual(expect.arrayContaining(['appearanceSettings']));
    expect(topLevel).toEqual(expect.arrayContaining(['localThemes']));
    expect(topLevel).toEqual(expect.arrayContaining(['appShortcuts']));
    expect(topLevel).toEqual(expect.arrayContaining(['theme']));
    expect(topLevel).toEqual(expect.arrayContaining(['onFullscreenChange']));
    expect(topLevel).toEqual(expect.arrayContaining(['getFullscreenState']));
    expect(topLevel).toEqual(expect.arrayContaining(['search']));
  });

  it('鏆撮湶 AuthProvider 鎵€闇€鐨勬渶灏忚璇佺姸鎬?bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining([
      'authHasPersistedSessionHintSync',
      'authInitialize',
      'authGetLoginState',
      'authGetAccountDeletionAvailability',
      'authGetAccountDeletionStatus',
      'onAuthStateChange',
      'onAuthSessionExpired',
    ]));
    for (const key of [
      'authDispatchLoginAction',
      'authLogout',
      'authEnterLocal',
      'authExitLocal',
      'authRequestAccountDeletionChallenge',
      'authConfirmAccountDeletion',
      'authClearAccountDeletionReceipt',
      'authConsumeAccountDeletionRestoredNotice',
    ]) {
      expect(topLevel).not.toEqual(expect.arrayContaining([key]));
    }
  });

  it('鏆撮湶 rightSidebarWindow 鍛藉悕绌洪棿', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['rightSidebarWindow']));
  });

  it('鏆撮湶 RSB tab 鎸佷箙鍖?+ browser bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['localDb']));
    expect(topLevel).toEqual(expect.arrayContaining(['rsbBrowserBridge']));
    expect(topLevel).toEqual(expect.arrayContaining(['onRsbBrowserCommand']));
    const browserKeys = exposedNestedKeys(source, 'rsbBrowserBridge');
    expect(browserKeys).toEqual(expect.arrayContaining([
      'report', 'release', 'snapshot', 'captureScreenshot', 'captureScreenshotData',
      'onPin', 'onUnpin', 'onTabOpRequest', 'tabOpResult', 'setActiveSession',
      'setForeground', 'forceKill', 'onResourceEvent',
    ]));
  });

  it('鏆撮湶鍒嗙鍙充晶鏍忓疄闄呮寕杞介潰鏉挎墍闇€鐨勬渶灏?bridge', () => {
    expect(topLevel).toEqual(expect.arrayContaining([
      'fileBrowser', 'terminal', 'gitReview', 'processMonitor', 'rsbNativePopup',
      'openExternal', 'openFileInBrowser', 'openPath', 'showItemInFolder',
      'copyMediaToClipboard', 'openMediaWithDefaultApp', 'saveMediaAs',
      'cacheMediaForSession', 'readImageBytes', 'readCachedImageAsBase64',
      'getFilePath', 'cacheImageFromBuffer', 'maker', 'localDb', 'ghosts',
    ]));
    expect(fileBrowserKeys).toEqual(expect.arrayContaining([
      'listDir', 'listAllFiles', 'readFile', 'writeFile', 'createFile', 'createFolder',
      'deleteEntry', 'renameEntry', 'stat', 'startWatch', 'stopWatch', 'onEvent',
      'fetchRemote', 'readCached', 'cachePut', 'onTransferProgress', 'chatFetch', 'chatDownload',
      'chatCancel', 'chatStat', 'chatResolveHome',
    ]));
    expect(terminalKeys).toEqual(expect.arrayContaining([
      'create', 'write', 'resize', 'dispose', 'restart', 'onData', 'onExit',
    ]));
    expect(gitReviewKeys).toEqual(expect.arrayContaining([
      'get', 'summary', 'commits', 'commitDiff', 'branchDiff', 'fileDiff', 'imagePreview',
      'markdownPreview', 'openFile', 'stageFile', 'unstageFile', 'discardFile', 'stageHunk',
      'unstageHunk', 'discardHunk', 'stageAll', 'unstageAll', 'discardAll', 'commit', 'push',
    ]));
    expect(processMonitorKeys).toEqual(expect.arrayContaining([
      'subscribe', 'unsubscribe', 'terminate', 'onSample',
    ]));
    expect(nativePopupKeys).toEqual(expect.arrayContaining([
      'claim', 'setBounds', 'command', 'close', 'onEvent',
    ]));
    expect(ghostKeys).toEqual(expect.arrayContaining([
      'listSync', 'reload', 'setEnabled', 'resolvePanelMedia', 'acquirePanelSlot', 'releasePanelSlot', 'runtimeStates',
      'onChanged', 'onRuntimeChanged', 'onPreviewMedia',
      'unreadSync', 'clearUnread', 'onBadge', 'onUnreadSnapshot',
    ]));
  });

  it('涓嶆毚闇?maker / agent / voice / login 鑷不鑳藉姏', () => {
    const forbidden = [
      'agent', 'login', 'settings',
      'updater', 'chat', 'session',
      'resourceUsageWindow', 'ghostPanelWindow',
      'pluginMarket', 'deepLink', 'gitContext',
      'safeStorageStore', 'safeStorageRead', 'safeStorageRemove',
    ];
    for (const key of forbidden) {
      expect(topLevel).not.toEqual(expect.arrayContaining([key]));
    }
    for (const key of [
      'install', 'uninstall', 'inspect', 'devRuntime', 'devCall',
      'approve', 'revokeApproval', 'setErrandConfig', 'listCardsBySession',
    ]) {
      expect(ghostKeys).not.toEqual(expect.arrayContaining([key]));
    }
  });

  it('RSB browser bridge contract', () => {
    const browserKeys = exposedNestedKeys(source, 'rsbBrowserBridge');
    expect(browserKeys).toEqual(expect.arrayContaining([
      'report', 'release', 'snapshot', 'captureScreenshot', 'captureScreenshotData',
      'onPin', 'onUnpin', 'onTabOpRequest', 'tabOpResult', 'setActiveSession',
      'setForeground', 'forceKill', 'onResourceEvent',
    ]));
  });
});

describe('deviceLink 閺堚偓鐏忓繗绻欑粙瀣╃窗鐠囨繃藟閹?', () => {
  it('閸欘亝姣氶棁鑼剁箼缁嬪绱扮拠婵嗗灙鐞涖劋绗岄梹婊冨剼缂傛挸鐡ㄩ幍鈧棁鈧懗钘夊', () => {
    expect(topLevel).toEqual(expect.arrayContaining(['deviceLink']));
    expect(deviceLinkKeys).toEqual(expect.arrayContaining([
      'getState', 'listDevices', 'invoke', 'subscribe', 'unsubscribe',
      'onPresenceChanged', 'onStatusChanged', 'onRemotePush', 'onAccessRevoked',
      'onControlTargetChanged', 'onResponsivenessChanged', 'mirrorCache',
    ]));
    expect(mirrorCacheKeys).toEqual(expect.arrayContaining([
      'getMessages', 'putMessages', 'getSessionList', 'putSessionList', 'clear',
    ]));
  });

  it('娑撳秵姣氶棁鑼额啎婢跺洨顓搁悶鍡曠瑢閺夊啴妾?mutation', () => {
    for (const key of [
      'setEnabled', 'setKeepAwake', 'setDeviceControlEnabled', 'renameDevice',
      'deleteDevice', 'openLink', 'closeLink', 'disconnectAll', 'revoke', 'restore',
    ]) {
      expect(deviceLinkKeys).not.toEqual(expect.arrayContaining([key]));
    }
  });
});

describe('rightSidebarWindow 鍛藉悕绌洪棿', () => {
  it('rightSidebarWindow namespace contract', () => {
    expect(rswKeys).toEqual(expect.arrayContaining(['getState']));
    expect(rswKeys).toEqual(expect.arrayContaining(['open']));
    expect(rswKeys).toEqual(expect.arrayContaining(['close']));
    expect(rswKeys).toEqual(expect.arrayContaining(['setDetached']));
    expect(rswKeys).toEqual(expect.arrayContaining(['getContext']));
    expect(rswKeys).toEqual(expect.arrayContaining(['ready']));
    expect(rswKeys).toEqual(expect.arrayContaining(['rendererReady']));
    expect(rswKeys).toEqual(expect.arrayContaining(['presentationReady']));
    expect(rswKeys).toEqual(expect.arrayContaining(['refreshContext']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onStateChanged']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onContextChanged']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onTabHandoff']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onCommand']));
    expect(rswKeys).toEqual(expect.arrayContaining(['sendCommand']));
    expect(rswKeys).toEqual(expect.arrayContaining(['onVisibilityChanged']));
  });
});

describe('sidebar nested namespace contract', () => {
  it('localDb nested namespace contract', () => {
    expect(localDbKeys).toEqual(
      expect.arrayContaining(['sessions', 'messages', 'sessionShare', 'rightSidebarTabs', 'subagentRuns']),
    );
    expect(exposedNestedKeys(localDbBody, 'sessionShare')).toEqual(['classifyPath']);
    expect(exposedNestedKeys(localDbBody, 'sessions')).toEqual(
      expect.arrayContaining(['get', 'list', 'resolveReferences', 'ackInterrupted']),
    );
    expect(exposedNestedKeys(localDbBody, 'messages')).toEqual(
      expect.arrayContaining([
        'list', 'around', 'aroundClientId', 'navIndex', 'estimatedSessionValue',
        'onCreated', 'onDeleted', 'onErrorPersisted',
      ]),
    );
    expect(rightSidebarTabsKeys).toEqual(expect.arrayContaining([
      'list', 'ensureSingleton', 'upsert', 'close', 'setActive', 'reorder',
    ]));
    expect(subagentRunsKeys).toEqual(expect.arrayContaining(['list', 'detail', 'onChanged']));
    expect(orcaWorkflowKeys).toEqual(expect.arrayContaining([
      'getByLeadSession', 'getByWorkerSession', 'listWorkersByLead', 'listWorkersByLeads',
      'createWorker', 'switchFocus', 'idleWorker', 'archiveWorker', 'endTeam',
      'getCollaborationSettings', 'listExecutionDevices', 'onOrcaWorkerChanged',
    ]));
  });
  it('maker capability contract', () => {
    expect(makerKeys).toEqual(expect.arrayContaining([
      'listTurnChangeSets', 'getTurnChangeSets', 'getWorkflowProgress', 'listSessionBackgroundTasks', 'stopAgentTask',
      'getPendingInteractions', 'listBotGroups', 'getBotGroup', 'stopBotGroupRound',
      'onBotGroupChanged', 'chatServer', 'send', 'input',
    ]));
    expect(localDbKeys).toEqual(expect.arrayContaining(['bots']));
    expect(makerKeys).not.toContain('iosSimulator');
    expect(source).toContain("action?.type !== 'retryAttachment'");
    for (const channel of [
      'maker:event',
      'maker:status-changed',
      'maker:input:projection',
      'maker:interaction-request',
      'maker:interaction-dismissed',
    ]) {
      expect(source).toContain(`onPayloadWithMetadata('${channel}', cb)`);
    }
  });
});

describe('RSB 子窗口通道名与 main 推送一致', () => {
  it('preload 的订阅调用使用 main 实际发送的 state/context/command 通道', () => {
    const rightSidebarWindowBody = extractBlock(source, 'rightSidebarWindow') ?? '';
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_STATE_CHANGED_CHANNEL, cb)');
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL, cb)');
    expect(rightSidebarWindowBody).toContain('onPayload(RSB_WINDOW_COMMAND_CHANNEL, cb)');
    expect(rightSidebarWindowBody).not.toMatch(/onPayload\(\s*['"`]/);
    expect(MAKER_PUSH.RSB_WINDOW_STATE_CHANGED).toBe(RSB_WINDOW_STATE_CHANGED_CHANNEL);
    expect(MAKER_PUSH.RSB_WINDOW_CONTEXT_CHANGED).toBe(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL);
    expect(MAKER_PUSH.RSB_WINDOW_COMMAND).toBe(RSB_WINDOW_COMMAND_CHANNEL);
  });

  it('不再出现不存在的 maker:push:* 通道名', () => {
    expect(source).not.toContain('maker:push:');
  });

  it('guest 浏览器快捷键命令与 main 端常量一致', () => {
    expect(source).toContain("onPayload('rsb:browser-command'");
    const securitySource = readFileSync(
      path.join(path.dirname(PRELOAD_PATH), '..', 'main', 'webview-security.ts'),
      'utf-8',
    );
    expect(securitySource).toContain("RSB_BROWSER_COMMAND_CHANNEL = 'rsb:browser-command'");
  });
});
