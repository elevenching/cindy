import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a' }),
  activeOwnerScopeKey: () => 'owner-a:1',
  ownerScopedUserDataPath: () => '/nonexistent',
}));

import {
  createAgentBotRouterModelStore,
  normalizeAgentBotRouterModelRoute,
  normalizeAgentBotRouterModelSettings,
} from '../agent-bot-router-model-settingsCore';

const roots: string[] = [];
const log = { info: vi.fn(), warn: vi.fn() };

async function testRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-bot-router-model-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

beforeEach(() => {
  log.info.mockReset();
  log.warn.mockReset();
});

describe('Agent Bot main-chat model settings', () => {
  it('keeps one local model per Agent Bot and leaves other bots following the default', async () => {
    const rootPath = await testRoot();
    const store = createAgentBotRouterModelStore({ legacyUserDataDir: () => rootPath, log });
    expect(store.readBotRouterModel('bot-a', { rootPath })).toBeNull();
    const written = await store.writeBotRouterModel('bot-a', {
      harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low', fastMode: true,
    }, { rootPath });
    expect(written).toEqual({
      harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: 'low', fastMode: false,
    });
    expect(store.readBotRouterModel('bot-a', { rootPath })).toEqual(written);
    expect(store.readBotRouterModel('bot-b', { rootPath })).toBeNull();
    expect(JSON.parse(await fs.readFile(path.join(rootPath, 'agent-bot-router-model-settings.json'), 'utf8')))
      .toEqual({ bots: { 'bot-a': written } });
    await store.resetBotRouterModel('bot-a', { rootPath });
    expect(store.readBotRouterModel('bot-a', { rootPath })).toBeNull();
  });

  it('rejects ACP, remote, grouped, and non-local routes', () => {
    expect(normalizeAgentBotRouterModelRoute({
      harness: 'acp', providerId: 'plugin:demo', model: 'remote', effort: '', fastMode: false,
    })).toBeNull();
    expect(normalizeAgentBotRouterModelRoute({
      harness: 'codex', providerId: 'openai', model: 'gpt-5.6-sol', effort: '', fastMode: false,
      agentDeviceId: 'device-b',
    })).toBeNull();
    expect(normalizeAgentBotRouterModelRoute({
      harness: 'claude', providerId: 'anthropic', model: 'opus', effort: '', fastMode: false,
      modelGroup: 'group-a',
    })).toBeNull();
    expect(normalizeAgentBotRouterModelRoute({
      harness: 'claude', providerId: 'anthropic', model: 'opus', effort: 'high', fastMode: true,
    })).toEqual({ harness: 'claude', providerId: 'anthropic', model: 'opus', effort: 'high', fastMode: false });
  });

  it('keeps existing settings readable and drops malformed entries without migration', () => {
    expect(normalizeAgentBotRouterModelSettings({
      bots: {
        'bot-a': { harness: 'pi', providerId: null, model: 'pi-model', effort: '', fastMode: false },
        'bad id!': { harness: 'pi', providerId: null, model: 'x', effort: '', fastMode: false },
        'bot-b': { harness: 'acp', providerId: 'plugin:demo', model: 'x', effort: '', fastMode: false },
        'bot-c': { harness: 'codex', model: '' },
      },
    })).toEqual({
      bots: { 'bot-a': { harness: 'pi', providerId: null, model: 'pi-model', effort: '', fastMode: false } },
    });
    expect(normalizeAgentBotRouterModelSettings(null)).toEqual({ bots: {} });
  });

  it('throws for an invalid saved model', async () => {
    const rootPath = await testRoot();
    const store = createAgentBotRouterModelStore({ legacyUserDataDir: () => rootPath, log });
    await expect(store.writeBotRouterModel('bot-a', {
      harness: 'acp', providerId: 'plugin:demo', model: 'demo', effort: '', fastMode: false,
    }, { rootPath })).rejects.toThrow('local Codex, Claude Code, or Pi');
    expect(await fs.readdir(rootPath)).toEqual([]);
  });
});
