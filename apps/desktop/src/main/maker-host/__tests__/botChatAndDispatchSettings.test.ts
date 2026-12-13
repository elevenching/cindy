import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  ownerScope: 'owner-a',
  log: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock('electron', () => ({
  app: { getPath: () => state.userDataDir },
}));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => state.log },
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.ownerScope,
  getActiveAppSession: () => ({ dataOwnerId: null }),
  ownerScopedUserDataPath: () => state.userDataDir,
}));

import { resolveBotFollowUpBehavior } from '../../../shared/botChatSettings.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { createBotChatSettingsStore } from '../bot-chat-settings-store.js';
import { createBotDispatchModelStore } from '../bot-dispatch-model-settingsCore.js';
import { resolveBuddyDispatchSendParams } from '../../maker-ipc/buddyDispatchModelRoute.js';

let tempDir = '';

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bot-chat-dispatch-'));
  state.userDataDir = tempDir;
  state.ownerScope = 'owner-a';
  state.log.info.mockClear();
  state.log.warn.mockClear();
});

afterEach(async () => {
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

describe('createBotChatSettingsStore (1B)', () => {
  it('defaults to follow without creating an override file, persists queue/steer, and deletes override on follow', async () => {
    const ownerA = path.join(tempDir, 'owner-a');
    const ownerB = path.join(tempDir, 'owner-b');
    const store = createBotChatSettingsStore({ legacyUserDataDir: () => tempDir, log: state.log });

    const initial = store.readBotChatSettingsState({ rootPath: ownerA });
    expect(initial.value).toEqual({ followUpBehavior: 'follow' });
    expect(initial.isCustomized).toBe(false);
    await expect(fs.stat(path.join(ownerA, 'bot-chat-settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    const queued = await store.writeBotChatSettings({ followUpBehavior: 'queue' }, { rootPath: ownerA });
    expect(queued.value).toEqual({ followUpBehavior: 'queue' });
    expect(queued.isCustomized).toBe(true);
    const saved = JSON.parse(await fs.readFile(path.join(ownerA, 'bot-chat-settings.json'), 'utf8'));
    expect(saved).toEqual({ followUpBehavior: 'queue' });

    expect(store.readBotChatSettingsState({ rootPath: ownerB }).value).toEqual({ followUpBehavior: 'follow' });

    const steered = await store.writeBotChatSettings({ followUpBehavior: 'steer' }, { rootPath: ownerA });
    expect(steered.value).toEqual({ followUpBehavior: 'steer' });
    expect(steered.isCustomized).toBe(true);

    const restored = await store.writeBotChatSettings({ followUpBehavior: 'follow' }, { rootPath: ownerA });
    expect(restored.value).toEqual({ followUpBehavior: 'follow' });
    expect(restored.isCustomized).toBe(false);
    await expect(fs.stat(path.join(ownerA, 'bot-chat-settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid followUpBehavior values and resolves effective behavior independently of global steer', async () => {
    const ownerA = path.join(tempDir, 'owner-a');
    const store = createBotChatSettingsStore({ legacyUserDataDir: () => tempDir, log: state.log });
    await expect(store.writeBotChatSettings({ followUpBehavior: 'invalid' }, { rootPath: ownerA }))
      .rejects.toThrow('followUpBehavior');

    expect(resolveBotFollowUpBehavior('follow', 'steer')).toBe('steer');
    expect(resolveBotFollowUpBehavior('follow', 'queue')).toBe('queue');
    expect(resolveBotFollowUpBehavior('queue', 'steer')).toBe('queue');
    expect(resolveBotFollowUpBehavior('steer', 'queue')).toBe('steer');
  });
});

describe('createBotDispatchModelStore (2B)', () => {
  const codexSolMedium: BotModelRoute = {
    harness: 'codex',
    model: 'gpt-6.2-sol',
    providerId: 'openai',
    effort: 'medium',
    fastMode: false,
  };

  it('defaults to unset (null), persists a single local route with effort, and removes override on reset', async () => {
    const ownerA = path.join(tempDir, 'owner-a');
    const store = createBotDispatchModelStore({ legacyUserDataDir: () => tempDir, isCustomModelGroup: () => false, log: state.log });

    expect(store.readBotDispatchModelSettingsState({ rootPath: ownerA })).toMatchObject({
      value: { modelChain: [] },
      isCustomized: false,
    });
    expect(store.readEffectiveBotDispatchRoute({ rootPath: ownerA })).toBeNull();

    const written = await store.writeBotDispatchModelSettings([codexSolMedium], { rootPath: ownerA });
    expect(written.isCustomized).toBe(true);
    expect(written.value.modelChain).toEqual([codexSolMedium]);
    expect(store.readEffectiveBotDispatchRoute({ rootPath: ownerA })).toEqual(codexSolMedium);

    const onDisk = JSON.parse(await fs.readFile(path.join(ownerA, 'bot-dispatch-model-settings.json'), 'utf8'));
    expect(onDisk.modelChain).toEqual([codexSolMedium]);

    const reset = await store.resetBotDispatchModelSettings({ rootPath: ownerA });
    expect(reset.isCustomized).toBe(false);
    expect(reset.value.modelChain).toEqual([]);
    expect(store.readEffectiveBotDispatchRoute({ rootPath: ownerA })).toBeNull();
    await expect(fs.stat(path.join(ownerA, 'bot-dispatch-model-settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects empty routes and remote device routes', async () => {
    const ownerA = path.join(tempDir, 'owner-a');
    const store = createBotDispatchModelStore({ legacyUserDataDir: () => tempDir, isCustomModelGroup: () => false, log: state.log });

    await expect(store.writeBotDispatchModelSettings([], { rootPath: ownerA }))
      .rejects.toThrow('valid route');
    await expect(store.writeBotDispatchModelSettings([{ ...codexSolMedium, agentDeviceId: 'remote-mac' }], { rootPath: ownerA }))
      .rejects.toThrow('local route');
  });
});

it('follows a custom group for both settings and dispatch when a saved model carried its own tuning', async () => {
  const store = createBotDispatchModelStore({
    legacyUserDataDir: () => tempDir,
    isCustomModelGroup: (id) => id === 'dispatch-group',
    log: state.log,
  });
  const settingsFile = path.join(tempDir, 'bot-dispatch-model-settings.json');
  const savedRoute = {
    harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', modelGroup: 'dispatch-group', effort: 'max', fastMode: true,
  };
  const groupRoute = { ...savedRoute, effort: '', fastMode: false };
  await fs.writeFile(settingsFile, JSON.stringify({ modelChain: [savedRoute] }));

  expect(store.readBotDispatchModelSettingsState().value.modelChain).toEqual([groupRoute]);
  expect(resolveBuddyDispatchSendParams(store.readEffectiveBotDispatchRoute())).toEqual({
    modelGroup: 'dispatch-group',
    execution: { fastMode: false },
  });
  expect(JSON.parse(await fs.readFile(settingsFile, 'utf8')).modelChain).toEqual([savedRoute]);

  expect((await store.writeBotDispatchModelSettings([savedRoute])).value.modelChain).toEqual([groupRoute]);
  expect(JSON.parse(await fs.readFile(settingsFile, 'utf8')).modelChain).toEqual([groupRoute]);

  const mergedRoute = { ...savedRoute, modelGroup: 'merged-source' };
  await store.writeBotDispatchModelSettings([mergedRoute]);
  expect(store.readEffectiveBotDispatchRoute()).toEqual(mergedRoute);
});

describe('resolveBuddyDispatchSendParams (2B)', () => {
  it.each([
    [
      'unset route without requireLocal',
      null,
      undefined,
      {},
    ],
    [
      'unset route with requireLocal',
      null,
      { requireLocal: true },
      { agentDeviceId: null },
    ],
    [
      'Codex GPT-6.2-Sol medium local route',
      { harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', effort: 'medium', fastMode: false } as BotModelRoute,
      { requireLocal: true },
      {
        agentDeviceId: null,
        execution: {
          agentKind: 'codex',
          model: 'gpt-6.2-sol',
          providerId: 'openai',
          effort: 'medium',
          fastMode: false,
        },
      },
    ],
    [
      'Claude route maps harness to claude-code',
      { harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fastMode: true } as BotModelRoute,
      undefined,
      {
        agentDeviceId: null,
        execution: {
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: true,
        },
      },
    ],
    [
      'ACP plugin engine route clears fastMode',
      { harness: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:demo', effort: 'high', fastMode: true } as BotModelRoute,
      { requireLocal: true },
      {
        agentDeviceId: null,
        execution: {
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:demo',
          effort: 'high',
          fastMode: false,
        },
      },
    ],
    [
      'Model group route omits conflicting agentDeviceId',
      { harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', effort: 'medium', fastMode: false, modelGroup: 'grp-1' } as BotModelRoute,
      { requireLocal: true },
      {
        modelGroup: 'grp-1',
        execution: { effort: 'medium', fastMode: false },
      },
    ],
  ])('%s', (_label, route, options, expected) => {
    expect(resolveBuddyDispatchSendParams(route, options)).toEqual(expected);
  });
});
