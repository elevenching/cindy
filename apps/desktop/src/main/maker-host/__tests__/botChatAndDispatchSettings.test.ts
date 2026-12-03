/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1) createBotChatSettingsStore（读/写/重置 bot-chat-settings.json）与 resolveBotFollowUpBehavior；
 *   2) createBotDispatchModelStore（读/写/重置 bot-dispatch-model-settings.json，拒绝远程设备路由）；
 *   3) resolveBuddyDispatchSendParams（把伙伴派发模型配置转成 sendToSessionInternal 路由参数）。
 * - Bug／规则依据：docs/product-rules/cindy-bots-runtime.md「回复对应的消息」「本机伙伴活动（个人 Dev）」与
 *   docs/dev-rules/configuration-and-overrides.md §2（默认值与 override 分离，恢复默认删除覆盖文件）。
 * - 现有覆盖缺口：新增的伙伴运行中发送偏好（1B）与伙伴派发执行任务模型（2B）此前尚无存储与路由单测。
 * - 最小失败输入：1B 写回 follow 未删除覆盖文件导致后续跟随失效；2B 接受远程 agentDeviceId 或 modelGroup 同时透传 agentDeviceId: null 触发 INVALID_ARGS。
 * - tier：unit（纯内存依赖注入 + os.tmpdir 隔离临时目录，不启动 Electron 或数据库）。
 */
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
import { createBotDispatchModelStore } from '../bot-dispatch-model-settings-store.js';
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

    // Owner B stays isolated at default.
    expect(store.readBotChatSettingsState({ rootPath: ownerB }).value).toEqual({ followUpBehavior: 'follow' });

    const steered = await store.writeBotChatSettings({ followUpBehavior: 'steer' }, { rootPath: ownerA });
    expect(steered.value).toEqual({ followUpBehavior: 'steer' });
    expect(steered.isCustomized).toBe(true);

    // Returning to default removes the override file.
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
    const store = createBotDispatchModelStore({ legacyUserDataDir: () => tempDir, log: state.log });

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
    const store = createBotDispatchModelStore({ legacyUserDataDir: () => tempDir, log: state.log });

    await expect(store.writeBotDispatchModelSettings([], { rootPath: ownerA }))
      .rejects.toThrow('valid route');
    await expect(store.writeBotDispatchModelSettings([{ ...codexSolMedium, agentDeviceId: 'remote-mac' }], { rootPath: ownerA }))
      .rejects.toThrow('local route');
  });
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
